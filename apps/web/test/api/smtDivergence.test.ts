// SMT divergence end to end (migration 0050): admin settings, the shared persisted analysis, entries of
// every mode on real alerts (Paper simulator), reversals, exits while SMT blocks entries, late and
// missing candles, the recheck at submission, restart and parallel workers, investor isolation.
// Real API handlers, database, dispatch and job loop; no exchange is ever called.
import { readFileSync } from 'node:fs';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  completeSmtObservations,
  getVersion,
  FIXTURE_IDS,
  installLiveTestSeam,
  listSmtStatus,
  recordMarketTick,
  refreshSmtContext,
  refreshSmtContexts,
  resolveSmtContext,
  schema,
  smtGateFor
} from '@trendpilot/db';
import { adxDefaults, buildTradingViewPayload, PAPER_TEMPLATE, smtDefaults, type SignalAction, type SmtGateDetail, type SmtPrice } from '@trendpilot/domain';
import { SMT_LONG_DETECT, smtLongSeries } from '../../../../packages/domain/test/fixtures/smtScenarios';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as closePos from '@/app/v1/me/positions/[id]/close/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as routes from '@/app/v1/admin/signal-routes/route';
import * as signalsApi from '@/app/v1/me/signals/route';
import * as versions from '@/app/v1/admin/strategy-packages/[id]/versions/route';
import * as versionApi from '@/app/v1/admin/strategy-versions/[id]/route';
import * as publishApi from '@/app/v1/admin/strategy-versions/[id]/publish/route';
import * as webhook from '@/app/v1/webhooks/tradingview/[ingressToken]/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, userId, USERS, VERSION } from '../helpers';
import { ALL_DAYS, clock, cookies, D, drain, M15, plus, work } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;

// 15m candles: bearish SMT (XAU breaks, XAG does not) detected at the close of candle 50.
const { xau, xag } = smtLongSeries();
const DETECT = SMT_LONG_DETECT;
const T0 = new Date('2026-11-08T00:00:00Z');
const bar = (k: number) => new Date(T0.getTime() + k * M15);
const closeOf = (k: number) => bar(k + 1);

let mexcXau: string;
let mexcXag: string;
let bxXau: string;
let bxXag: string;
const SMT = { mode: 'OBSERVE', comparisonExchange: 'MEXC', comparisonSymbol: 'XAGUSDT' };
const version: Record<'OFF' | 'OBSERVE' | 'BLOCK' | 'REQUIRE' | 'BLOCK_REVERSE', string> = {} as never;

const candleRows = (instrumentId: string, c: SmtPrice[], from: number, to: number, source = 'FIXTURE') =>
  c.slice(from, to + 1).map((p, i) => ({ instrumentId, interval: '15', openTime: bar(from + i), open: p.close, high: p.high, low: p.low, close: p.close, closed: true, source }));
async function store(to: number, o: { xagTo?: number; skipXag?: number[] } = {}) {
  const rows = [...candleRows(mexcXau, xau, 0, to), ...candleRows(mexcXag, xag, 0, o.xagTo ?? to).filter((r) => !(o.skipXag ?? []).some((k) => bar(k).getTime() === r.openTime.getTime()))];
  await direct.db.insert(schema.marketCandles).values(rows).onConflictDoNothing();
}
async function quote(k: number) {
  const mid = xau[k]!.close;
  await recordMarketTick(direct.db, { instrumentId: mexcXau, asOf: clock.now, bid: D(mid).minus('0.01').toFixed(), ask: D(mid).plus('0.01').toFixed(), mark: mid, last: mid, liquidityContracts: null });
}
/** The XAUUSDT alert of bar k, received 3 s after its close. */
async function alert(action: SignalAction, k: number) {
  clock.now = plus(closeOf(k), 3);
  await quote(k);
  const token = process.env.DEV_INGRESS_TOKEN!;
  const raw = JSON.stringify(buildTradingViewPayload({ action, exchange: 'MEXC', symbol: 'XAUUSDT.P', interval: '15', barOpen: bar(k), firedAt: plus(closeOf(k), 1), referencePrice: xau[k]!.close }));
  const res = await webhook.POST(new Request(`http://localhost/v1/webhooks/tradingview/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw }), { params: Promise.resolve({ ingressToken: token }) });
  expect(res.status).toBe(202);
}
const draft = (body: Record<string, unknown>) => call(versions.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: FIXTURE_IDS.package }, body: { ...PAPER_TEMPLATE, instrumentIds: [mexcXau, mexcXag], ...body } });
async function publish(body: Record<string, unknown>) {
  const d = await draft(body);
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  const p = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision });
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  return p.body.id as string;
}
async function makeBlock(who: 'a' | 'b', strategyVersionId: string, o: Record<string, unknown> = {}) {
  const c = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body: blockBody({ instrumentId: mexcXau, strategyVersionId, weekdays: ALL_DAYS, orderCostUsdt: '100', leverage: 10, ...o }) });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const r = await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: c.body.id }, ifMatch: c.body.revision });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return c.body.id as string;
}
const entryOf = async (blockId: string) => (await direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.orderBlockId, blockId), eq(schema.signalDecisions.step, 'ENTRY_V1'))).orderBy(desc(schema.signalDecisions.evaluatedAt)))[0];
const smtOf = (d: { detail: unknown } | undefined) => {
  const x = d?.detail as { smt?: SmtGateDetail; checks?: { smt?: SmtGateDetail } } | undefined;
  return x?.smt ?? x?.checks?.smt;
};
const positionsOf = async (email: string) => direct.db.select().from(schema.positions).where(eq(schema.positions.ownerId, await userId(email))).orderBy(schema.positions.openedAt);
const events = () => direct.db.select().from(schema.smtEvents).orderBy(schema.smtEvents.detectedAt);
const states = () => direct.db.select().from(schema.smtStates);

beforeAll(() => {
  installLiveTestSeam({
    requesterFor: () => {
      throw new Error('Live transport reached from an SMT Paper test');
    }
  } as never);
});

beforeEach(async () => {
  await resetAndSeed();
  clock.now = plus(closeOf(44), 0);
  setTestClock(() => clock.now);
  cookies.a = await signIn(A);
  cookies.b = await signIn(B);
  cookies.admin = await signIn(USERS.admin.email);
  const [btc] = await direct.db.select().from(schema.instruments).where(eq(schema.instruments.id, BTC));
  const { id: _i, createdAt: _c, updatedAt: _u, ...rest } = btc!;
  void [_i, _c, _u];
  const add = async (exchange: string, symbol: string, exchangeSymbol: string, base: string) =>
    (await direct.db.insert(schema.instruments).values({ ...rest, exchange, symbol, exchangeSymbol, base, quote: 'USDT', status: 'PUBLISHED', exchangeMarketId: null, priceTick: '0.01' }).returning())[0]!.id;
  mexcXau = await add('MEXC', 'XAUUSDT', 'XAU_USDT', 'XAU');
  mexcXag = await add('MEXC', 'XAGUSDT', 'XAG_USDT', 'XAG');
  bxXau = await add('BITUNIX', 'XAUUSDT', 'XAUUSDT', 'XAU');
  bxXag = await add('BITUNIX', 'XAGUSDT', 'XAGUSDT', 'XAG');
  version.OFF = await publish({});
  version.OBSERVE = await publish({ smtFilter: SMT });
  version.BLOCK = await publish({ smtFilter: { ...SMT, mode: 'BLOCK_OPPOSING' } });
  version.REQUIRE = await publish({ smtFilter: { ...SMT, mode: 'REQUIRE_SUPPORTING' } });
  version.BLOCK_REVERSE = await publish({ smtFilter: { ...SMT, mode: 'BLOCK_OPPOSING' }, oppositePolicy: 'CLOSE_AND_REVERSE' });
  for (const action of ['BULLISH_FLIP', 'BEARISH_FLIP']) {
    const r = await call(routes.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { name: `XAU 15m ${action}`, sourceExchange: 'MEXC', sourceSymbol: 'XAUUSDT.P', interval: '15', action, kind: 'ACTIONABLE', instrumentId: mexcXau, packageId: FIXTURE_IDS.package, maxSignalAgeSeconds: 120, clockToleranceSeconds: 5 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
}, 180_000);

afterAll(async () => {
  installLiveTestSeam(null as never);
  setTestClock(null);
  await teardown();
});

describe('settings', () => {
  it('the migration is re-runnable, existing versions stay OFF and untouched', async () => {
    const before = (await direct.pool.query('SELECT xmin::text, * FROM strategy_versions WHERE id = $1', [VERSION])).rows[0];
    const file = readFileSync(new URL('../../../../packages/db/migrations/0050_m40_smt_divergence.sql', import.meta.url), 'utf8');
    for (let i = 0; i < 2; i++) for (const stmt of file.split('--> statement-breakpoint')) if (stmt.replace(/--.*$/gm, '').trim()) await direct.pool.query(stmt);
    expect((await direct.pool.query('SELECT xmin::text, * FROM strategy_versions WHERE id = $1', [VERSION])).rows[0]).toEqual(before);
    expect((await getVersion(direct.db, VERSION))!.smtFilter).toEqual(smtDefaults());
    expect(before.smt_mode).toBe('OFF');
  });

  it('saves and reloads every value, through create, edit and publish', async () => {
    const full = { mode: 'OBSERVE', comparisonExchange: 'BITUNIX', comparisonSymbol: 'XAGUSDT', timeframe: '5m', pivotLeft: 3, pivotRight: 4, pairToleranceCandles: 1, minSwingBps: 2.5, validityCandles: 6, correlationEnabled: true, correlationLookback: 80, minCorrelation: 0.65 };
    const d = await draft({ instrumentIds: [bxXau, bxXag], smtFilter: full });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const get = async () => (await getVersion(direct.db, d.body.id))!;
    expect((await get()).smtFilter).toEqual(full);
    const edited = { ...full, mode: 'BLOCK_OPPOSING', timeframe: 'STRATEGY', correlationEnabled: false };
    const e = await call(versionApi.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision, body: { ...PAPER_TEMPLATE, instrumentIds: [bxXau, bxXag], smtFilter: edited } });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: e.body.revision });
    expect(await get()).toMatchObject({ status: 'PUBLISHED', smtFilter: edited });
  });

  it('checks the pair against the registry and refuses settings that could never trade', async () => {
    const issue = async (o: Record<string, unknown>) => {
      const r = await draft(o);
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      return JSON.stringify(r.body);
    };
    expect(await issue({ smtFilter: { mode: 'OBSERVE' } })).toContain('smtFilter.comparison');
    expect(await issue({ smtFilter: { ...SMT, comparisonSymbol: 'BTCUSDT' } })).toContain('XAU / XAG');
    expect(await issue({ smtFilter: { ...SMT, comparisonSymbol: 'XPTUSDT' } })).toContain('not a published pair');
    expect(await issue({ smtFilter: { ...SMT, comparisonExchange: 'BITUNIX' } })).toContain('same exchange');
    expect(await issue({ instrumentIds: [mexcXau, BTC], smtFilter: { ...SMT, mode: 'BLOCK_OPPOSING' } })).toContain('MEXC BTCUSDT');
    await direct.db.update(schema.instruments).set({ status: 'DISABLED' }).where(eq(schema.instruments.id, mexcXag));
    expect(await issue({ instrumentIds: [mexcXau], smtFilter: { ...SMT, comparisonSymbol: 'XAUUSDT' } })).toContain('XAGUSDT is not a published pair');
  });
});

describe('entries', () => {
  it('opposing event: Block opposing skips the Long, Observe enters and records it; nothing crosses investors', async () => {
    const a = await makeBlock('a', version.BLOCK);
    const b = await makeBlock('b', version.OBSERVE);
    await store(DETECT);
    await alert('BULLISH_FLIP', DETECT);
    await drain();

    const skipped = await entryOf(a);
    expect(skipped).toMatchObject({ status: 'SKIPPED', reason: 'SMT_OPPOSING_DIVERGENCE' });
    expect(smtOf(skipped)).toMatchObject({ status: 'ACTIVE', enforced: true, pass: false, comparison: { traded: 'XAUUSDT', comparison: 'XAGUSDT', timeframe: '15m' }, eventAgeSeconds: 3, event: { direction: 'BEARISH', breaker: 'XAUUSDT', nonConfirming: 'XAGUSDT', detectedAt: closeOf(DETECT).toISOString(), expiresAt: closeOf(DETECT + 3).toISOString() } });
    expect(await positionsOf(A)).toHaveLength(0);

    expect(await entryOf(b)).toMatchObject({ status: 'ENTRY_APPROVED' });
    expect(await positionsOf(B)).toMatchObject([{ side: 'LONG', status: 'OPEN' }]);
    const obs = await direct.db.select().from(schema.smtObservations);
    expect(obs).toMatchObject([{ orderBlockId: b, side: 'LONG', detail: { mode: 'OBSERVE', pass: true, hypothetical: { BLOCK_OPPOSING: { pass: false, reason: 'SMT_OPPOSING_DIVERGENCE' }, REQUIRE_SUPPORTING: { pass: false } } } }]);
    expect(obs[0]!.completedAt).not.toBeNull();

    // One shared analysis and one event for both versions; no investor, account or strategy in it.
    expect(await states()).toHaveLength(1);
    const ev = await events();
    expect(ev).toHaveLength(1);
    const shared = JSON.stringify([ev, await states()]);
    for (const secret of [a, b, await userId(A), await userId(B), version.BLOCK, version.OBSERVE]) expect(shared).not.toContain(secret);

    const mine = async (who: 'a' | 'b') => (await call(signalsApi.GET, { path: '/x', cookie: cookies[who] })).body.items;
    const [sa, sb] = [await mine('a'), await mine('b')];
    expect(sa[0].entry).toMatchObject({ reason: 'SMT_OPPOSING_DIVERGENCE', smt: { mode: 'BLOCK_OPPOSING', status: 'ACTIVE' } });
    expect(sb[0].entry.smt).toMatchObject({ mode: 'OBSERVE', status: 'ACTIVE' });
    expect(JSON.stringify(sa)).not.toContain(b);
    expect(JSON.stringify(sb)).not.toContain(a);

    const admin = await listSmtStatus(direct.db, clock.now);
    expect(admin.items).toHaveLength(1);
    expect(admin.items[0]!.uses).toHaveLength(2);
    expect(admin.observations).toEqual([{ strategyVersionId: version.OBSERVE, total: 1, pending: 0, unavailable: 0, blockOpposingWouldSkip: 1, requireSupportingWouldSkip: 1 }]);
  });

  it('a supporting event lets the Short through in both enforcing modes', async () => {
    const a = await makeBlock('a', version.REQUIRE);
    const b = await makeBlock('b', version.BLOCK);
    await store(DETECT);
    await alert('BEARISH_FLIP', DETECT);
    await drain();
    for (const id of [a, b]) expect(smtOf(await entryOf(id))).toMatchObject({ pass: true, status: 'ACTIVE' });
    expect(await positionsOf(A)).toMatchObject([{ side: 'SHORT' }]);
    expect(await positionsOf(B)).toMatchObject([{ side: 'SHORT' }]);
  });

  it('one candle before detection nothing is known yet; after expiry the event no longer counts', async () => {
    const a = await makeBlock('a', version.REQUIRE);
    const b = await makeBlock('b', version.BLOCK);
    // Candles after the signal are stored already: they must not be used.
    await store(DETECT - 1);
    await alert('BEARISH_FLIP', DETECT - 1);
    await drain();
    expect(await entryOf(a)).toMatchObject({ status: 'SKIPPED', reason: 'SMT_NO_SUPPORTING_DIVERGENCE' });
    expect(smtOf(await entryOf(a))).toMatchObject({ status: 'NO_DIVERGENCE', event: null });
    expect((await entryOf(b))!.status).toBe('ENTRY_APPROVED');
    await store(DETECT + 3);
    await alert('BEARISH_FLIP', DETECT + 3);
    await drain();
    expect(await entryOf(a)).toMatchObject({ status: 'SKIPPED', reason: 'SMT_NO_SUPPORTING_DIVERGENCE' });
    expect(smtOf(await entryOf(a))).toMatchObject({ status: 'EXPIRED', event: { status: 'EXPIRED' } });
    expect(await events()).toMatchObject([{ status: 'EXPIRED', endedAt: closeOf(DETECT + 3) }]);
  });

  it('SMT off: no analysis, no query result and no SMT record', async () => {
    const a = await makeBlock('a', version.OFF);
    await store(DETECT);
    await alert('BULLISH_FLIP', DETECT);
    await drain();
    const d = await entryOf(a);
    expect(d!.status).toBe('ENTRY_APPROVED');
    expect(JSON.stringify(d!.detail)).not.toContain('smt');
    expect(await states()).toHaveLength(0);
    expect(await direct.db.select().from(schema.smtObservations)).toHaveLength(0);
  });

  it('SMT never overrides another check: a supporting event does not rescue an ADX skip', async () => {
    const strict = await publish({ smtFilter: { ...SMT, mode: 'REQUIRE_SUPPORTING' }, adxFilter: { ...adxDefaults(), enabled: true, mode: 'FIXED', fixedAdxMinimum: 99 } });
    const a = await makeBlock('a', strict);
    await store(DETECT);
    await alert('BEARISH_FLIP', DETECT);
    for (let i = 0; i < 12; i++) {
      await drain();
      clock.now = plus(clock.now, 5);
    }
    const d = await entryOf(a);
    expect(d!.status).toBe('SKIPPED');
    expect(d!.reason).not.toMatch(/^SMT_/);
    expect(smtOf(d)).toMatchObject({ pass: true, status: 'ACTIVE' });
  });
});

describe('missing and late candles', () => {
  it('the comparison candle never arrives: Observe enters at once, enforcing waits briefly, then skips', async () => {
    const a = await makeBlock('a', version.BLOCK);
    const b = await makeBlock('b', version.OBSERVE);
    await store(DETECT, { xagTo: DETECT - 1 });
    await alert('BULLISH_FLIP', DETECT);
    await drain();
    expect((await entryOf(b))!.status).toBe('ENTRY_APPROVED');
    expect(smtOf(await entryOf(b))).toMatchObject({ status: 'UNAVAILABLE', cause: 'CANDLE_PENDING' });
    expect(await entryOf(a)).toBeUndefined();
    for (let i = 0; i < 12; i++) {
      clock.now = plus(clock.now, 5);
      await quote(DETECT);
      await drain();
    }
    expect(await entryOf(a)).toMatchObject({ status: 'SKIPPED', reason: 'SMT_DATA_UNAVAILABLE' });
    expect(smtOf(await entryOf(a))).toMatchObject({ status: 'UNAVAILABLE', causeAt: expect.stringContaining('XAGUSDT') });
    // Never evaluated with what it cannot know: after the bound the observation is closed as missed.
    expect(await completeSmtObservations(direct.db, clock.now)).toBe(0);
    expect(await completeSmtObservations(direct.db, plus(clock.now, 700))).toBe(1);
    expect((await direct.db.select().from(schema.smtObservations))[0]!.detail).toMatchObject({ cause: 'OBSERVATION_MISSED' });
  });

  it('the comparison candle arrives seconds later: the waiting entry uses it and the observation is completed', async () => {
    const a = await makeBlock('a', version.REQUIRE);
    const b = await makeBlock('b', version.OBSERVE);
    await store(DETECT, { xagTo: DETECT - 1 });
    await alert('BEARISH_FLIP', DETECT);
    await drain();
    expect(await entryOf(a)).toBeUndefined();
    await store(DETECT);
    clock.now = plus(clock.now, 6);
    await quote(DETECT);
    await drain();
    expect((await entryOf(a))!.status).toBe('ENTRY_APPROVED');
    expect(await completeSmtObservations(direct.db, clock.now)).toBe(1);
    expect((await direct.db.select().from(schema.smtObservations).where(eq(schema.smtObservations.orderBlockId, b)))[0]!.detail).toMatchObject({ status: 'ACTIVE', decisionAt: plus(closeOf(DETECT), 3).toISOString(), hypothetical: { REQUIRE_SUPPORTING: { pass: true } } });
    const items = (await call(signalsApi.GET, { path: '/x', cookie: cookies.b })).body.items;
    expect(items[0].entry.smt).toMatchObject({ status: 'ACTIVE' });
    // The entry decision itself was not rewritten.
    expect(smtOf(await entryOf(b))).toMatchObject({ cause: 'CANDLE_PENDING' });
  });

  it('a gap is never bridged: unavailable, then a fresh start behind it once enough candles exist', async () => {
    await makeBlock('a', version.BLOCK);
    await store(DETECT);
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT), 3));
    expect(await events()).toMatchObject([{ status: 'ACTIVE' }]);
    await store(DETECT + 5, { skipXag: [DETECT + 1] });
    let r = await refreshSmtContexts(direct.db, plus(closeOf(DETECT + 5), 3));
    expect(r.outcomes[0]).toMatchObject({ processed: 0, cause: 'CANDLE_MISSING' });
    expect((await states())[0]).toMatchObject({ causeSymbol: 'XAGUSDT', blockedAt: bar(DETECT + 1) });
    await store(DETECT + 12, { skipXag: [DETECT + 1] });
    r = await refreshSmtContexts(direct.db, plus(closeOf(DETECT + 12), 3));
    expect(r.outcomes[0]).toMatchObject({ restarted: true, processed: 11, cause: null });
    expect((await states())[0]!.state).toMatchObject({ high: { pairs: 0 }, active: null });
    expect(await events()).toMatchObject([{ status: 'EXPIRED', endedAt: closeOf(DETECT + 3) }]);
  });

  it('a filled gap continues with the original state and the same result as without the gap', async () => {
    await makeBlock('a', version.BLOCK);
    await store(DETECT, { skipXag: [44] });
    expect((await refreshSmtContexts(direct.db, plus(closeOf(DETECT), 3))).outcomes[0]).toMatchObject({ cause: null });
    // First start: only the unbroken run after the gap is used.
    expect((await states())[0]!.state).toMatchObject({ high: { pairs: 0 } });
    await direct.db.execute(sql`TRUNCATE smt_events, smt_states`);
    await store(43);
    await refreshSmtContexts(direct.db, plus(closeOf(43), 3));
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT), 3));
    expect((await states())[0]).toMatchObject({ cause: 'CANDLE_MISSING', lastCandleOpen: bar(43) });
    await store(DETECT);
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT), 5));
    expect(await events()).toMatchObject([{ status: 'ACTIVE', detectedAt: closeOf(DETECT) }]);
  });
});

describe('exits and reversals', () => {
  it('a reversal closes the Short while SMT blocks only the opening Long', async () => {
    const a = await makeBlock('a', version.BLOCK_REVERSE);
    await store(42);
    await alert('BEARISH_FLIP', 42);
    await drain();
    expect(await positionsOf(A)).toMatchObject([{ side: 'SHORT', status: 'OPEN' }]);
    await store(DETECT);
    await alert('BULLISH_FLIP', DETECT);
    await drain();
    await drain(plus(clock.now, 1));
    expect(await positionsOf(A)).toMatchObject([{ side: 'SHORT', status: 'CLOSED' }]);
    expect(await entryOf(a)).toMatchObject({ status: 'SKIPPED', reason: 'SMT_OPPOSING_DIVERGENCE' });
  });

  it('the stop loss and a manual close work while the SMT data is missing', async () => {
    await makeBlock('a', version.BLOCK);
    await makeBlock('b', version.OBSERVE);
    await store(42);
    await alert('BEARISH_FLIP', 42);
    await drain();
    expect(await positionsOf(A)).toMatchObject([{ status: 'OPEN' }]);
    await direct.db.delete(schema.marketCandles).where(eq(schema.marketCandles.instrumentId, mexcXag));
    clock.now = plus(clock.now, 1800);
    await refreshSmtContexts(direct.db, clock.now);
    expect((await states())[0]!.cause).not.toBeNull();
    await quote(42);
    const [pb] = await positionsOf(B);
    const r = await call(closePos.POST, { method: 'POST', path: '/x', cookie: cookies.b, params: { id: pb!.id }, headers: { 'idempotency-key': 'smt-manual-close' } });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    await drain();
    expect(await positionsOf(B)).toMatchObject([{ status: 'CLOSED' }]);
    clock.now = plus(clock.now, 10);
    await recordMarketTick(direct.db, { instrumentId: mexcXau, asOf: clock.now, bid: '4200', ask: '4200.02', mark: '4200', last: '4200', liquidityContracts: null });
    await drain();
    expect(await positionsOf(A)).toMatchObject([{ status: 'CLOSED' }]);
  });
});

describe('state', () => {
  it('an event that appears between approval and submission cancels the entry', async () => {
    await makeBlock('a', version.BLOCK);
    await store(DETECT - 1);
    await alert('BULLISH_FLIP', DETECT - 1);
    // The dispatch job only: the order is approved but not sent.
    let step = await work();
    while (!step.summary) step = await work();
    expect(step.summary).toMatchObject({ entriesApproved: 1 });
    await store(DETECT);
    clock.now = plus(closeOf(DETECT), 3);
    await refreshSmtContexts(direct.db, clock.now);
    await drain();
    expect(await direct.db.select().from(schema.orderIntents)).toMatchObject([{ state: 'CANCELLED', stateReason: 'SMT_OPPOSING_DIVERGENCE at submission' }]);
    expect(await positionsOf(A)).toHaveLength(0);
  });

  it('parallel workers, repeats and a restart give one event whose expiry never moves', async () => {
    await makeBlock('a', version.BLOCK);
    await makeBlock('b', version.OBSERVE);
    await store(DETECT + 1);
    await Promise.all(Array.from({ length: 5 }, () => refreshSmtContexts(direct.db, plus(closeOf(DETECT), 3))));
    const [first] = await events();
    expect(await events()).toHaveLength(1);
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT + 1), 3));
    expect((await events())[0]).toEqual(first);
    // State lost (the events remain): rebuilding from history adopts the stored event unchanged.
    await direct.db.update(schema.smtStates).set({ state: null, lastCandleOpen: null });
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT + 1), 5));
    expect(await events()).toEqual([first]);
    expect((await states())[0]!.state).toMatchObject({ active: { id: first!.id } });
    // Once ended it stays ended, also when history is processed again.
    await store(DETECT + 4);
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT + 4), 3));
    await direct.db.update(schema.smtStates).set({ state: null, lastCandleOpen: null });
    await refreshSmtContexts(direct.db, plus(closeOf(DETECT + 4), 5));
    expect(await events()).toMatchObject([{ id: first!.id, status: 'EXPIRED', expiresAt: first!.expiresAt }]);
  });

  it('Bitunix: its own candles only (open = previous close accepted), and a separate analysis from MEXC', async () => {
    const smt = { ...smtDefaults(), mode: 'BLOCK_OPPOSING' as const, comparisonExchange: 'BITUNIX', comparisonSymbol: 'XAGUSDT' };
    const [inst] = await direct.db.select().from(schema.instruments).where(eq(schema.instruments.id, bxXau));
    const r = await resolveSmtContext(direct.db, smt, '15m', inst!);
    if (!r.ok) throw new Error(r.cause);
    expect(r.ctx.configKey).toContain('BITUNIX:XAGUSDT~XAUUSDT|15m');
    const now = plus(closeOf(DETECT), 3);
    // MEXC has every candle; Bitunix has none: nothing is substituted.
    await store(DETECT);
    expect(await refreshSmtContext(direct.db, r.ctx, now)).toMatchObject({ processed: 0, events: [] });
    const asBitunix = (rows: ReturnType<typeof candleRows>) => rows.map((c, i) => ({ ...c, open: rows[i - 1]?.close ?? c.close }));
    await direct.db.insert(schema.marketCandles).values([...asBitunix(candleRows(bxXau, xau, 0, DETECT, 'BITUNIX_PUBLIC')), ...asBitunix(candleRows(bxXag, xag, 0, DETECT, 'BITUNIX_PUBLIC'))]);
    const out = await refreshSmtContext(direct.db, r.ctx, now);
    expect(out).toMatchObject({ processed: DETECT + 1, cause: null });
    expect(out.events.filter((e) => e.status === 'ACTIVE')).toMatchObject([{ direction: 'BEARISH', pairKey: 'BITUNIX:XAGUSDT~XAUUSDT' }]);
    const [v] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, version.BLOCK));
    const gate = (side: 'LONG' | 'SHORT', instrument: typeof inst) => smtGateFor(direct.db, { version: { ...v!, smtComparisonExchange: 'BITUNIX' }, instrument: instrument!, side, now, signal: { barOpen: bar(DETECT), interval: '15' } });
    expect(await gate('LONG', inst)).toMatchObject({ pass: false, reason: 'SMT_OPPOSING_DIVERGENCE' });
    expect(await gate('SHORT', inst)).toMatchObject({ pass: true });
    const [mexc] = await direct.db.select().from(schema.instruments).where(eq(schema.instruments.id, mexcXau));
    expect(await gate('SHORT', mexc)).toMatchObject({ pass: false, reason: 'SMT_DATA_UNAVAILABLE', detail: { cause: 'EXCHANGE_MISMATCH' } });
  });
});
