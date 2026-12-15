// Lighter removal (15 Dec 2026): migration 0049 on real rows, the exposure guard, idempotency, kept
// history, and the backend refusing every new Lighter configuration. Mocks / test DB only.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lighterExposure, MIGRATIONS_DIR } from '@trendpilot/db';
import { exchangeUnavailableReason, isExchangeId, LIGHTER_REMOVED_TEXT, parseExchangeId, PAPER_EXCHANGES } from '@trendpilot/domain';
import * as connectionRoute from '@/app/v1/me/exchange-connection/route';
import * as connectionSync from '@/app/v1/me/exchange-connection/sync/route';
import * as connectionVerify from '@/app/v1/me/exchange-connection/verify/route';
import * as liveActivate from '@/app/v1/me/live/activate/route';
import * as liveSync from '@/app/v1/me/live/sync/route';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as blockResume from '@/app/v1/me/order-blocks/[id]/resume/route';
import { liveStatusFor } from '@/server/live';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, USERS, userId } from '../helpers';
import { testDatabaseUrl } from '../testDb';

const MIGRATION = readFileSync(path.join(MIGRATIONS_DIR, '0049_m39_remove_lighter.sql'), 'utf8');

/** Runs migration 0049 the way the migrator does: every statement in ONE transaction. */
async function migrate(): Promise<void> {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const stmt of MIGRATION.split('--> statement-breakpoint').map((x) => x.trim()).filter(Boolean)) await c.query(stmt);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}

const rows = async <T,>(q: ReturnType<typeof sql>) => (await direct.db.execute(q)).rows as T[];
const one = async (q: ReturnType<typeof sql>) => Number(((await direct.db.execute(q)).rows[0] as { n: string }).n);

let A: string; // Lighter only
let B: string; // MEXC + Lighter
let lighterInst: string;
let lighterBlock: string;
let lighterAccount: string;
let cookieA: string;

beforeAll(async () => {
  await resetAndSeed();
  await direct.db.execute(sql`CREATE TABLE IF NOT EXISTS legacy_lighter_removal (id bigserial)`); // created by 0049; emptied per run
  await direct.db.execute(sql`TRUNCATE legacy_lighter_removal`);
  A = await userId(USERS.investorA.email);
  B = await userId(USERS.investorB.email);
  cookieA = await signIn(USERS.investorA.email);
  // A Lighter contract, published and on the Live allowlist (as before the removal).
  const [inst] = await rows<{ id: string }>(sql`
    INSERT INTO instruments
    SELECT (jsonb_populate_record(NULL::instruments, to_jsonb(i) || jsonb_build_object('id', gen_random_uuid(), 'symbol', 'BTCUSDC', 'quote', 'USDC', 'exchange', 'LIGHTER', 'exchange_symbol', 'BTC', 'exchange_market_id', 1, 'status', 'PUBLISHED', 'live_allowed', true, 'revision', 1))).*
      FROM instruments i WHERE i.id = ${BTC}
    RETURNING id`);
  lighterInst = inst!.id;
  // Connections: A has Lighter only; B has MEXC and Lighter. Sealed fields are placeholders, never real keys.
  await direct.db.execute(sql`INSERT INTO exchange_connections (owner_id, exchange, account_ref, api_key_sealed, secret_sealed, key_fingerprint, status, live_enabled, approved_at)
    VALUES (${A}, 'LIGHTER', 'acct-a', 'sealed-a', 'sealed-a2', 'fp-a', 'VERIFIED', true, now()),
           (${B}, 'LIGHTER', 'acct-b', 'sealed-b', 'sealed-b2', 'fp-b', 'VERIFIED', false, null),
           (${B}, 'MEXC', 'acct-bm', 'sealed-m', 'sealed-m2', 'fp-m', 'VERIFIED', false, null)`);
  // An ACTIVE Paper block of A, moved onto the Lighter contract (as created before the removal).
  const r = await call(blocks.POST, { method: 'POST', path: '/v1/me/order-blocks', cookie: cookieA, body: blockBody() });
  expect(r.status).toBe(201);
  lighterBlock = r.body.id;
  await direct.db.execute(sql`UPDATE order_blocks SET instrument_id = ${lighterInst}, status = 'ACTIVE' WHERE id = ${lighterBlock}`);
  // An enabled Lighter route target.
  await direct.db.execute(sql`INSERT INTO signal_route_targets (route_id, instrument_id, exchange, enabled) SELECT id, ${lighterInst}, 'LIGHTER', true FROM signal_routes ORDER BY created_at LIMIT 1`);
  // History: a Lighter Paper account with a CLOSED position and its intent (must be kept unchanged).
  const [acct] = await rows<{ id: string }>(sql`INSERT INTO paper_accounts (owner_id, mode, exchange, wallet_balance, currency) VALUES (${A}, 'PAPER', 'LIGHTER', '1000', 'USDC') RETURNING id`);
  lighterAccount = acct!.id;
  await insertPosition('CLOSED', 'FILLED');
}, 180_000);

afterAll(teardown);

let seq = 0;
async function insertPosition(status: 'OPEN' | 'CLOSED', intentState: string): Promise<string> {
  // The signal event and entry decision an opening intent links to (as the entry job writes them).
  const at = new Date(Date.UTC(2026, 11, 1, 0, 15 * ++seq));
  const [ev] = await rows<{ id: string }>(sql`
    INSERT INTO signal_events (ingress_namespace, route_id, stream_key, action, source_exchange, source_symbol, interval, instrument_id, package_id, bar_open_at, bar_close_at, alert_fired_at, received_at, reference_price, disposition, correlation_id)
    SELECT 'tv', r.id, ${`lighter-test-${seq}`}, r.action, r.source_exchange, r.source_symbol, r.interval, r.instrument_id, r.package_id, ${at}, ${new Date(at.getTime() + 900_000)}, ${at}, ${at}, '65000', 'DISPATCH', ${`lighter-test-${seq}`}
      FROM signal_routes r ORDER BY r.created_at LIMIT 1
    RETURNING id`);
  const [d] = await rows<{ id: string }>(sql`
    INSERT INTO signal_decisions (event_id, owner_id, order_block_id, strategy_version_id, step, status, detail, evaluated_at, correlation_id)
    SELECT ${ev!.id}, ${A}, ${lighterBlock}, strategy_version_id, 'ENTRY_V1', 'ENTRY_APPROVED', '{}'::jsonb, ${at}, 'lighter-test' FROM order_blocks WHERE id = ${lighterBlock}
    RETURNING id`);
  const [i] = await rows<{ id: string }>(sql`
    INSERT INTO order_intents (owner_id, paper_account_id, order_block_id, instrument_id, decision_id, mode, kind, side, client_order_id, contracts, quantity, expected_price, stop_price, stop_basis, leverage, margin_mode, reserved_usdt, sizing, settings_snapshot, state)
    VALUES (${A}, ${lighterAccount}, ${lighterBlock}, ${lighterInst}, ${d!.id}, 'PAPER', 'OPEN', 'LONG', ${`tp-lighter-${status}-${seq}`}, '0.01', '0.01', '65000', '64000', 'MARK', 10, 'ISOLATED', '65', '{}'::jsonb, '{}'::jsonb, ${intentState})
    RETURNING id`);
  const [p] = await rows<{ id: string }>(sql`
    INSERT INTO positions (owner_id, paper_account_id, instrument_id, order_block_id, open_intent_id, mode, side, status, contracts, initial_contracts, quantity, avg_entry_price, leverage, margin_mode, margin_usdt, liquidation_estimate, stop_price, stop_basis, settings_snapshot, opened_at)
    VALUES (${A}, ${lighterAccount}, ${lighterInst}, ${lighterBlock}, ${i!.id}, 'PAPER', 'LONG', ${status}, '0.01', '0.01', '0.01', '65000', 10, 'ISOLATED', '65', '58000', '64000', 'MARK', '{}'::jsonb, now())
    RETURNING id`);
  return p!.id;
}

describe('domain registry', () => {
  it('Lighter is no longer an exchange: not parsed, not Paper, removal reason everywhere', () => {
    expect(isExchangeId('LIGHTER')).toBe(false);
    expect(parseExchangeId('LIGHTER')).toBeNull();
    expect(PAPER_EXCHANGES).toEqual(['MEXC']);
    expect(exchangeUnavailableReason('LIGHTER')).toBe(LIGHTER_REMOVED_TEXT);
  });
});

describe('migration 0049', () => {
  it('refuses while Lighter exposure exists and changes nothing', async () => {
    const open = await insertPosition('OPEN', 'FILLED');
    const x = await lighterExposure(direct.db);
    expect(x.blocking).toBe(true);
    expect(x.openPositions.map((p) => p.positionId)).toEqual([open]);
    await expect(migrate()).rejects.toThrow(/LIGHTER_EXPOSURE: 1 open Lighter position/);
    expect(await one(sql`SELECT count(*) AS n FROM exchange_connections WHERE exchange = 'LIGHTER' AND status = 'VERIFIED'`)).toBe(2);
    expect(await one(sql`SELECT count(*) AS n FROM order_blocks WHERE id = ${lighterBlock} AND status = 'ACTIVE'`)).toBe(1);
    expect(await one(sql`SELECT count(*) AS n FROM legacy_lighter_removal`)).toBe(0);
    // The position is never closed by the guard; resolve it here (test only) to continue.
    await direct.db.execute(sql`DELETE FROM positions WHERE id = ${open}`);
  });

  it('counts first, revokes credentials, pauses blocks, disables targets and contracts, keeps history', async () => {
    const before = await lighterExposure(direct.db);
    expect(before).toMatchObject({ blocking: false, active: { connections: 2, investorsWithConnection: 2, investorsLighterOnly: 1, activeOrderBlocks: 1, enabledRouteTargets: 1, tradableInstruments: 1 } });
    const history = { positions: await one(sql`SELECT count(*) AS n FROM positions`), intents: await one(sql`SELECT count(*) AS n FROM order_intents`), accounts: await one(sql`SELECT count(*) AS n FROM paper_accounts WHERE exchange = 'LIGHTER'`) };

    await migrate();

    const [audit] = await rows<{ metadata: Record<string, number> }>(sql`SELECT metadata FROM audit_events WHERE action = 'EXCHANGE_SUPPORT_REMOVED'`);
    expect(audit!.metadata).toMatchObject({ connectionsToRevoke: 2, investorsWithLighterConnection: 2, investorsLeftWithoutActiveExchange: 1, orderBlocksToPause: 1, routeTargetsToDisable: 1, instrumentsToDisable: 1, lighterAccountsKept: 1, lighterPositionsKept: 1 });
    // Credentials deleted (sealed fields blank), not hidden; one audit row per connection.
    const conns = await rows<{ status: string; api_key_sealed: string; secret_sealed: string; live_enabled: boolean; approved_at: Date | null }>(sql`SELECT status, api_key_sealed, secret_sealed, live_enabled, approved_at FROM exchange_connections WHERE exchange = 'LIGHTER'`);
    expect(conns).toHaveLength(2);
    for (const c of conns) expect(c).toMatchObject({ status: 'REVOKED', api_key_sealed: '', secret_sealed: '', live_enabled: false, approved_at: null });
    expect(await one(sql`SELECT count(*) AS n FROM audit_events WHERE action = 'LIVE_CONNECTION_REVOKE' AND correlation_id = 'migration-0049-remove-lighter'`)).toBe(2);
    // The backup holds no secret.
    expect(JSON.stringify(await rows(sql`SELECT before FROM legacy_lighter_removal`))).not.toMatch(/sealed/);
    // B's MEXC connection is untouched; A (Lighter only) is left with no active exchange: nothing switched.
    expect(await one(sql`SELECT count(*) AS n FROM exchange_connections WHERE owner_id = ${B} AND exchange = 'MEXC' AND status = 'VERIFIED' AND api_key_sealed = 'sealed-m'`)).toBe(1);
    expect(await one(sql`SELECT count(*) AS n FROM exchange_connections WHERE owner_id = ${A} AND status <> 'REVOKED'`)).toBe(0);
    expect(await one(sql`SELECT count(*) AS n FROM order_blocks WHERE owner_id = ${A} AND status = 'ACTIVE'`)).toBe(0);
    expect(await one(sql`SELECT count(*) AS n FROM order_blocks WHERE id = ${lighterBlock} AND status = 'PAUSED' AND instrument_id = ${lighterInst}`)).toBe(1);
    expect(await one(sql`SELECT count(*) AS n FROM signal_route_targets WHERE exchange = 'LIGHTER' AND enabled`)).toBe(0);
    expect(await one(sql`SELECT count(*) AS n FROM instruments WHERE id = ${lighterInst} AND status = 'DISABLED' AND NOT live_allowed`)).toBe(1);
    // History unchanged.
    expect({ positions: await one(sql`SELECT count(*) AS n FROM positions`), intents: await one(sql`SELECT count(*) AS n FROM order_intents`), accounts: await one(sql`SELECT count(*) AS n FROM paper_accounts WHERE exchange = 'LIGHTER'`) }).toEqual(history);
  });

  it('is repeatable: a second run changes nothing and writes no second removal record', async () => {
    const snap = async () => ({ backups: await one(sql`SELECT count(*) AS n FROM legacy_lighter_removal`), audits: await one(sql`SELECT count(*) AS n FROM audit_events`), revisions: await rows(sql`SELECT id, revision FROM exchange_connections ORDER BY id`) });
    const before = await snap();
    await migrate();
    expect(await snap()).toEqual(before);
    expect((await lighterExposure(direct.db)).active).toEqual({ connections: 0, investorsWithConnection: 0, investorsLighterOnly: 0, activeOrderBlocks: 0, enabledRouteTargets: 0, tradableInstruments: 0 });
  });

  it('the rollback script restores configuration (never credentials)', async () => {
    const c = new pg.Client({ connectionString: testDatabaseUrl() });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(readFileSync(path.join(__dirname, '../../../../scripts/ops/rollback-0049-remove-lighter.sql'), 'utf8').replace(/^\s*(BEGIN|COMMIT);\s*$/gim, ''));
      const r = await c.query(`SELECT (SELECT status FROM order_blocks WHERE id = $1) AS block, (SELECT status FROM instruments WHERE id = $2) AS inst, (SELECT bool_or(enabled) FROM signal_route_targets WHERE exchange = 'LIGHTER') AS target, (SELECT count(*) FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED') AS conns`, [lighterBlock, lighterInst]);
      expect(r.rows[0]).toMatchObject({ block: 'ACTIVE', inst: 'PUBLISHED', target: true, conns: '0' });
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });
});

describe('backend refuses new Lighter configuration', () => {
  it('connection save, verify, sync and Live activation on LIGHTER are 400 with the removal reason', async () => {
    const put = await call(connectionRoute.PUT, { method: 'PUT', path: '/v1/me/exchange-connection?exchange=LIGHTER', cookie: cookieA, body: { exchange: 'LIGHTER', environment: 'MAINNET', accountIndex: 1, apiKeyIndex: 2, apiPrivateKey: 'x'.repeat(80) } });
    expect(put.status).toBe(400);
    expect(JSON.stringify(put.body)).toContain('Lighter is no longer supported');
    expect(await one(sql`SELECT count(*) AS n FROM exchange_connections WHERE owner_id = ${A} AND status <> 'REVOKED'`)).toBe(0);
    for (const [h, p] of [
      [connectionVerify.POST, '/v1/me/exchange-connection/verify?exchange=lighter'],
      [connectionSync.POST, '/v1/me/exchange-connection/sync?exchange=LIGHTER'],
      [liveActivate.POST, '/v1/me/live/activate?exchange=LIGHTER'],
      [liveSync.POST, '/v1/me/live/sync?exchange=LIGHTER']
    ] as const) {
      const r = await call(h as never, { method: 'POST', path: p, cookie: cookieA, body: {} });
      expect(r.status, p).toBe(400);
      expect(JSON.stringify(r.body), p).toContain('Lighter is no longer supported');
    }
  });

  it('a block on a Lighter contract cannot be created or resumed', async () => {
    await direct.db.execute(sql`UPDATE instruments SET status = 'PUBLISHED' WHERE id = ${lighterInst}`); // even if re-published by hand
    const create = await call(blocks.POST, { method: 'POST', path: '/v1/me/order-blocks', cookie: cookieA, body: blockBody({ instrumentId: lighterInst, mode: 'LIVE' }) });
    expect([400, 422], JSON.stringify(create.body)).toContain(create.status);
    expect(JSON.stringify(create.body)).toContain('Lighter is no longer supported');
    const [b] = await rows<{ revision: number }>(sql`SELECT revision FROM order_blocks WHERE id = ${lighterBlock}`);
    const resume = await call(blockResume.POST, { method: 'POST', path: '/x', cookie: cookieA, params: { id: lighterBlock }, ifMatch: b!.revision });
    expect(resume.status).toBe(409);
    expect(JSON.stringify(resume.body)).toContain('Lighter is no longer supported');
    await direct.db.execute(sql`UPDATE instruments SET status = 'DISABLED' WHERE id = ${lighterInst}`);
  });

  it('a Lighter-only investor sees the removal notice and no active exchange; nothing is switched', async () => {
    const s = await liveStatusFor(A);
    expect(s.legacyLighter).toEqual({ notice: LIGHTER_REMOVED_TEXT, hasOtherExchange: false });
    expect(s.connection).toBeNull();
    expect(s.bitunix).toBeNull();
    expect(s.exchanges.map((e) => e.exchange)).toEqual(['MEXC']);
    expect((await liveStatusFor(B)).legacyLighter).toMatchObject({ hasOtherExchange: true });
  });
});
