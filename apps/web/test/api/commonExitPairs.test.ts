// Common Exit Definition: pair-specific overrides per exchange and trading pair (migration 0046),
// through the normal entry points (admin and investor API routes, TradingView alert → entry → market
// tick → exit worker) against the Paper simulator. No exchange is called and no Live order is placed.
//
//   - MEXC XAUUSDT and MEXC XAGUSDT use different exit configurations; the global defaults stay the
//     fallback for every pair that is not customized.
//   - The same asset on another exchange (Bitunix XAUUSDT) is configured independently.
//   - An investor who turned Sync Admin Setting off keeps their own plan (precedence unchanged).
//   - Save / reload / validation; the per-pair version check.
//   - Each position records the definition it was opened with (scope, version); later publishes for
//     future entries never change it; exits (split targets, partial trailing, stop resize) use it.
//   - Applying to existing positions reaches only the edited pair's positions.
import { readFileSync } from 'node:fs';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_IDS, recordMarketTick, schema, writeMarketFixture } from '@trendpilot/db';
import { buildTradingViewPayload, PAPER_TEMPLATE } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as blockById from '@/app/v1/me/order-blocks/[id]/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as commonExit from '@/app/v1/admin/common-exit-definition/route';
import * as commonExitPairs from '@/app/v1/admin/common-exit-definition/pairs/route';
import * as commonExitPreview from '@/app/v1/admin/common-exit-definition/preview/route';
import * as notifications from '@/app/v1/me/notifications/route';
import * as routes from '@/app/v1/admin/signal-routes/route';
import * as trade from '@/app/v1/me/trades/[id]/route';
import * as versions from '@/app/v1/admin/strategy-packages/[id]/versions/route';
import * as publishVersionApi from '@/app/v1/admin/strategy-versions/[id]/publish/route';
import * as webhook from '@/app/v1/webhooks/tradingview/[ingressToken]/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, userId, USERS } from '../helpers';
import { ALL_DAYS, clock, cookies, D, drain, exitsOf, M15, n, plus, stopOf, targetsOf } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const BAR = new Date('2026-11-08T09:15:00Z');
const PRICE = { XAU: '4000', XAG: '50' } as const;

const OFF = { enabled: false, activationPct: null, distancePct: null, closePct: null, targetClose: null, basis: 'MARK' };
const TP_OFF = { mode: 'OFF', levels: [] };
const fixed = (movePct: string, id: string) => ({ mode: 'FIXED', allocationPct: '100', levels: [{ id, movePct, closePct: '100' }] });

/** Global defaults: one 3 % target, no trailing. */
const GLOBAL_V1 = { takeProfitLong: fixed('3', 'g1'), takeProfitShort: fixed('3', 'g1s'), trailingLong: OFF, trailingShort: OFF };
/** MEXC XAUUSDT: two split targets (1 %, 2 %) on 60 % of the position, partial trailing (50 % per trigger) on the rest. */
const XAU_V1 = {
  takeProfitLong: { mode: 'SPLIT', allocationPct: '60', levels: [{ id: 'xau1', movePct: '1', closePct: '50' }, { id: 'xau2', movePct: '2', closePct: '50' }] },
  takeProfitShort: TP_OFF,
  trailingLong: { enabled: true, activationPct: '0.5', distancePct: '0.2', closePct: '50', targetClose: null, basis: 'MARK' },
  trailingShort: OFF
};
/** Bitunix XAUUSDT: a single 7 % target (must never reach MEXC XAUUSDT). */
const BX_XAU_V1 = { takeProfitLong: fixed('7', 'bx1'), takeProfitShort: TP_OFF, trailingLong: OFF, trailingShort: OFF };

let mexcXau: string;
let mexcXag: string;
let bxXau: string;
let version: string;
const ids: { aXau?: string; aXag?: string; bXau?: string } = {};

const publishGlobal = (plan: unknown, expectedVersion: number | null, scope = 'FUTURE_ENTRIES') => call(commonExit.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { plan, scope, expectedVersion } });
const publishPair = (body: Record<string, unknown>) => call(commonExitPairs.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { scope: 'FUTURE_ENTRIES', ...body } });
const pairView = (exchange: string, symbol: string) => call(commonExitPairs.GET, { path: `/x?exchange=${exchange}&symbol=${symbol}`, cookie: cookies.admin });
const block = async (who: 'a' | 'b', id: string) => (await call(blockById.GET, { path: '/x', cookie: cookies[who], params: { id } })).body;
const positionOn = async (email: string, instrumentId: string) =>
  (await direct.db.select().from(schema.positions).where(and(eq(schema.positions.ownerId, await userId(email)), eq(schema.positions.instrumentId, instrumentId))).orderBy(desc(schema.positions.openedAt)))[0];
const posRow = async (id: string) => (await direct.db.select().from(schema.positions).where(eq(schema.positions.id, id)))[0]!;

async function deliverFor(symbol: 'XAUUSDT.P' | 'XAGUSDT.P', price: string) {
  const token = process.env.DEV_INGRESS_TOKEN!;
  const raw = JSON.stringify(buildTradingViewPayload({ action: 'BULLISH_FLIP', exchange: 'MEXC', symbol, interval: '15', barOpen: BAR, firedAt: plus(new Date(BAR.getTime() + M15), 1), referencePrice: price }));
  const res = await webhook.POST(new Request(`http://localhost/v1/webhooks/tradingview/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw }), { params: Promise.resolve({ ingressToken: token }) });
  return res.status;
}

/** A replayed price for one instrument (the clock moves on 10 s), then the worker runs. */
async function tickOn(instrumentId: string, mid: string) {
  clock.now = plus(clock.now, 10);
  await recordMarketTick(direct.db, { instrumentId, asOf: clock.now, bid: D(mid).minus('0.01').toFixed(), ask: D(mid).plus('0.01').toFixed(), mark: mid, last: mid, liquidityContracts: null });
  await drain();
}

async function makeBlock(who: 'a' | 'b', instrumentId: string, o: Record<string, unknown>) {
  const body = blockBody({ instrumentId, strategyVersionId: version, weekdays: ALL_DAYS, orderCostUsdt: '100', leverage: 10, ...o }) as Record<string, unknown>;
  if ('trailingLong' in o) delete body.trailing;
  if ('takeProfitLong' in o) delete body.takeProfit;
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  const c = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const r = await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: c.body.id }, ifMatch: c.body.revision });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return c.body.id as string;
}

beforeAll(async () => {
  await resetAndSeed();
  clock.now = plus(new Date(BAR.getTime() + M15), 3);
  setTestClock(() => clock.now);
  cookies.a = await signIn(A);
  cookies.b = await signIn(B);
  cookies.admin = await signIn(USERS.admin.email);
  // Three separate contracts (exchange + canonical pair): MEXC XAUUSDT, MEXC XAGUSDT, Bitunix XAUUSDT.
  const [btc] = await direct.db.select().from(schema.instruments).where(eq(schema.instruments.id, BTC));
  const { id: _i, createdAt: _c, updatedAt: _u, ...rest } = btc!;
  void _i;
  void _c;
  void _u;
  const add = async (exchange: string, symbol: string, exchangeSymbol: string, base: string) =>
    (await direct.db.insert(schema.instruments).values({ ...rest, exchange, symbol, exchangeSymbol, base, quote: 'USDT', status: 'PUBLISHED', exchangeMarketId: null, priceTick: '0.01' }).returning())[0]!.id;
  mexcXau = await add('MEXC', 'XAUUSDT', 'XAU_USDT', 'XAU');
  mexcXag = await add('MEXC', 'XAGUSDT', 'XAG_USDT', 'XAG');
  bxXau = await add('BITUNIX', 'XAUUSDT', 'XAUUSDT', 'XAU');
  const d = await call(versions.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: FIXTURE_IDS.package }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC, mexcXau, mexcXag, bxXau] } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  const p = await call(publishVersionApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision });
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  version = p.body.id;
  // Each gold/silver chart routes to its own MEXC contract.
  for (const [sym, inst] of [['XAUUSDT.P', mexcXau], ['XAGUSDT.P', mexcXag]] as const) {
    const r = await call(routes.POST, {
      method: 'POST',
      path: '/x',
      cookie: cookies.admin,
      body: { name: `${sym} 15m Bullish`, sourceExchange: 'MEXC', sourceSymbol: sym, interval: '15', action: 'BULLISH_FLIP', kind: 'ACTIONABLE', instrumentId: inst, packageId: FIXTURE_IDS.package, maxSignalAgeSeconds: 120, clockToleranceSeconds: 5 }
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
}, 180_000);

afterAll(async () => {
  setTestClock(null);
  await teardown();
});

describe('migration and compatibility', () => {
  it('0046 is additive and safe to re-run; with no override every pair follows the global definition', async () => {
    const file = readFileSync(new URL('../../../../packages/db/migrations/0046_m36_common_exit_pair_overrides.sql', import.meta.url), 'utf8');
    for (let i = 0; i < 2; i++) for (const stmt of file.split('--> statement-breakpoint')) if (stmt.replace(/--.*$/gm, '').trim()) await direct.pool.query(stmt);
    expect(await direct.db.select().from(schema.commonExitPairOverrides)).toHaveLength(0);
    const v = (await call(commonExit.GET, { path: '/x', cookie: cookies.admin })).body;
    expect(v.pairs.every((p: { override: unknown; effective: unknown }) => p.override === null && p.effective === null)).toBe(true); // nothing published yet
  });

  it('without a global definition, switching a pair to global defaults for existing positions is refused (nothing to fall back to)', async () => {
    const r = await publishPair({ exchange: 'BITUNIX', symbol: 'XAUUSDT', enabled: false, scope: 'EXISTING_POSITIONS', expectedVersion: null });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/No global Common Exit Definition is published/);
  });

  it('global defaults are published; every pair resolves to them', async () => {
    expect((await publishGlobal(GLOBAL_V1, null)).status).toBe(201);
    const v = (await call(commonExit.GET, { path: '/x', cookie: cookies.admin })).body;
    const rows = Object.fromEntries(v.pairs.map((p: { exchange: string; symbol: string; effective: unknown }) => [`${p.exchange}:${p.symbol}`, p.effective]));
    for (const k of ['MEXC:XAUUSDT', 'MEXC:XAGUSDT', 'BITUNIX:XAUUSDT', 'MEXC:BTCUSDT']) expect(rows[k], k).toEqual({ scope: 'GLOBAL', version: 1, pairVersion: null });
  });
});

describe('admin: validation, save and reload of a pair override', () => {
  it('rejects invalid input with field paths, an unknown pair, a missing plan, a stale version, and investors', async () => {
    const bad = await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, plan: { ...XAU_V1, trailingLong: { ...XAU_V1.trailingLong, closePct: '0' } }, expectedVersion: null });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body.issues)).toContain('trailingLong.closePct');
    const split = await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, plan: { ...XAU_V1, takeProfitLong: { ...XAU_V1.takeProfitLong, levels: [{ id: 'x', movePct: '1', closePct: '70' }, { id: 'y', movePct: '2', closePct: '50' }] } }, expectedVersion: null });
    expect(split.status).toBe(400);
    expect((await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, expectedVersion: null })).status).toBe(400); // customize needs a plan
    expect((await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: 'yes', plan: XAU_V1, expectedVersion: null })).status).toBe(400);
    expect((await publishPair({ exchange: 'MEXC', symbol: 'GOLD', enabled: true, plan: XAU_V1, expectedVersion: null })).status).toBe(404);
    expect((await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, plan: XAU_V1, expectedVersion: 3 })).status).toBe(409);
    expect((await call(commonExitPairs.POST, { method: 'POST', path: '/x', cookie: cookies.a, body: { exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, plan: XAU_V1, expectedVersion: null } })).status).toBe(403);
    expect((await call(commonExitPairs.GET, { path: '/x?exchange=MEXC&symbol=XAUUSDT', cookie: cookies.a })).status).toBe(403);
    expect(await direct.db.select().from(schema.commonExitPairOverrides)).toHaveLength(0);
  });

  it('saves MEXC XAUUSDT and reloads it exactly; MEXC XAGUSDT is unchanged', async () => {
    const r = await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, plan: XAU_V1, expectedVersion: null, note: 'gold' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.revision).toMatchObject({ exchange: 'MEXC', symbol: 'XAUUSDT', version: 1, enabled: true, note: 'gold' });
    const v = (await pairView('MEXC', 'XAUUSDT')).body;
    expect(v.pair).toMatchObject({ exchange: 'MEXC', symbol: 'XAUUSDT', label: 'MEXC XAUUSDT' });
    expect(v.current.plan).toEqual(XAU_V1);
    expect(v.effective).toMatchObject({ scope: 'PAIR', pairVersion: 1, pair: { exchange: 'MEXC', symbol: 'XAUUSDT' } });
    expect(v.global.version).toBe(1);
    const xag = (await pairView('MEXC', 'XAGUSDT')).body;
    expect([xag.current, xag.effective.scope, xag.effective.version]).toEqual([null, 'GLOBAL', 1]);
    const [audit] = await direct.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'common_exit_definition.pair_publish')).orderBy(desc(schema.auditEvents.createdAt)).limit(1);
    expect(audit!.metadata).toMatchObject({ exchange: 'MEXC', symbol: 'XAUUSDT', version: 1, enabled: true });
  });

  it('the same asset on another exchange is independent: Bitunix XAUUSDT gets its own settings', async () => {
    expect((await publishPair({ exchange: 'BITUNIX', symbol: 'XAUUSDT', enabled: true, plan: BX_XAU_V1, expectedVersion: null })).status).toBe(201);
    expect((await pairView('MEXC', 'XAUUSDT')).body.current.plan).toEqual(XAU_V1);
    const rows = Object.fromEntries((await call(commonExit.GET, { path: '/x', cookie: cookies.admin })).body.pairs.map((p: { exchange: string; symbol: string; effective: unknown }) => [`${p.exchange}:${p.symbol}`, p.effective]));
    expect(rows).toMatchObject({
      'MEXC:XAUUSDT': { scope: 'PAIR', pairVersion: 1 },
      'BITUNIX:XAUUSDT': { scope: 'PAIR', pairVersion: 1 },
      'MEXC:XAGUSDT': { scope: 'GLOBAL', version: 1 },
      'MEXC:BTCUSDT': { scope: 'GLOBAL', version: 1 }
    });
  });
});

describe('effective settings: pair override, global fallback, investor precedence', () => {
  beforeAll(async () => {
    ids.aXau = await makeBlock('a', mexcXau, { syncAdminExit: true });
    ids.aXag = await makeBlock('a', mexcXag, { syncAdminExit: true });
    // B keeps their own plan on the same pair (Sync Admin Setting off): a 5 % target.
    ids.bXau = await makeBlock('b', mexcXau, { syncAdminExit: false, takeProfitLong: fixed('5', 'own'), takeProfitShort: TP_OFF, trailingLong: OFF, trailingShort: OFF });
  }, 60_000);

  it('A on MEXC XAUUSDT uses the pair settings, A on MEXC XAGUSDT the global ones, B (sync off) their own', async () => {
    expect((await block('a', ids.aXau!)).effectiveExit).toMatchObject({ source: 'ADMIN', adminScope: 'PAIR', pairVersion: 1, adminVersion: null, pair: { exchange: 'MEXC', symbol: 'XAUUSDT' }, takeProfitLong: { mode: 'SPLIT', allocationPct: '60' }, trailingLong: { closePct: '50' } });
    expect((await block('a', ids.aXag!)).effectiveExit).toMatchObject({ source: 'ADMIN', adminScope: 'GLOBAL', adminVersion: 1, pairVersion: null, pair: null, takeProfitLong: { levels: [{ id: 'g1', movePct: '3' }] } });
    expect((await block('b', ids.bXau!)).effectiveExit).toMatchObject({ source: 'CUSTOM', adminScope: null, takeProfitLong: { levels: [{ id: 'own', movePct: '5' }] } });
    // The investor list resolves each block on its own pair too.
    const list = (await call(blocks.GET, { path: '/x', cookie: cookies.a })).body.items;
    expect(Object.fromEntries(list.map((b: { symbol: string; effectiveExit: { adminScope: string } }) => [b.symbol, b.effectiveExit.adminScope]))).toMatchObject({ XAUUSDT: 'PAIR', XAGUSDT: 'GLOBAL' });
  });

  it('entries record the definition they resolved: XAU pair v1, XAG global v1, B custom', async () => {
    for (const [sym, inst, price] of [['XAUUSDT.P', mexcXau, PRICE.XAU], ['XAGUSDT.P', mexcXag, PRICE.XAG]] as const) {
      await writeMarketFixture(direct.db, { instrumentId: inst, interval: '15', endBarOpen: BAR, count: 260, endClose: price, trend: 'UP', quoteAt: clock.now });
      expect(await deliverFor(sym, price)).toBe(202);
      await drain();
    }
    const aXau = (await positionOn(A, mexcXau))!;
    const aXag = (await positionOn(A, mexcXag))!;
    const bXau = (await positionOn(B, mexcXau))!;
    expect([aXau.status, aXau.exitPlanSource, aXau.exitPlanAdminScope, aXau.exitPlanPairVersion, aXau.exitPlanAdminVersion, n(aXau.trailingClosePct)]).toEqual(['OPEN', 'ADMIN', 'PAIR', 1, null, '50']);
    expect([aXag.status, aXag.exitPlanSource, aXag.exitPlanAdminScope, aXag.exitPlanPairVersion, aXag.exitPlanAdminVersion, aXag.trailingClosePct]).toEqual(['OPEN', 'ADMIN', 'GLOBAL', null, 1, null]);
    expect([bXau.status, bXau.exitPlanSource, bXau.exitPlanAdminScope, bXau.exitPlanPairVersion]).toEqual(['OPEN', 'CUSTOM', null, null]);
    // Planned exits come from each position's own plan.
    expect((await targetsOf(aXau.id)).map((t) => t.levelId)).toEqual(['xau1', 'xau2']);
    expect((await targetsOf(aXag.id)).map((t) => t.levelId)).toEqual(['g1']);
    expect((await targetsOf(bXau.id)).map((t) => t.levelId)).toEqual(['own']);
    const snap = aXau.settingsSnapshot as { exitPlan: unknown };
    expect(snap.exitPlan).toEqual({ source: 'ADMIN', adminScope: 'PAIR', adminVersion: null, pairVersion: 1, pair: { exchange: 'MEXC', symbol: 'XAUUSDT' } });
    // The trade detail shows the source.
    const d = (await call(trade.GET, { path: '/x', cookie: cookies.a, params: { id: aXau.id } })).body;
    expect(d.exitPlan).toMatchObject({ source: 'ADMIN', adminScope: 'PAIR', pairVersion: 1, pair: { exchange: 'MEXC', symbol: 'XAUUSDT' }, label: 'admin Common Exit Definition for MEXC XAUUSDT (pair version 1)' });
    expect((await call(trade.GET, { path: '/x', cookie: cookies.a, params: { id: aXag.id } })).body.exitPlan.label).toBe('admin Common Exit Definition (global version 1)');
  });
});

describe('later changes reach new entries only; open positions keep their recorded configuration', () => {
  it('XAU pair v2 (future entries): the block moves to v2, the open XAU position stays on v1; only XAU investors are notified', async () => {
    const before = (await positionOn(A, mexcXau))!;
    const targetsBefore = await targetsOf(before.id);
    const v2 = { ...XAU_V1, trailingLong: { ...XAU_V1.trailingLong, closePct: '80' } };
    const r = await publishPair({ exchange: 'MEXC', symbol: 'XAUUSDT', enabled: true, plan: v2, expectedVersion: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ linkedBlocks: 1, notifiedInvestors: 1, positions: [] });
    expect((await block('a', ids.aXau!)).effectiveExit).toMatchObject({ adminScope: 'PAIR', pairVersion: 2, trailingLong: { closePct: '80' } });
    const after = await posRow(before.id);
    expect([after.exitPlanPairVersion, n(after.trailingClosePct)]).toEqual([1, '50']);
    expect(await targetsOf(before.id)).toEqual(targetsBefore);
    const notesA = (await call(notifications.GET, { path: '/x', cookie: cookies.a })).body.items;
    expect(notesA[0]).toMatchObject({ kind: 'COMMON_EXIT_DEFINITION', title: 'Admin exit rule for MEXC XAUUSDT updated (pair version 2)' });
    expect((await call(notifications.GET, { path: '/x', cookie: cookies.b })).body.items).toHaveLength(0); // B's XAU block is not synced
  });

  it('global v2: XAG follows it for new entries, customized pairs are untouched and listed', async () => {
    const r = await publishGlobal({ ...GLOBAL_V1, takeProfitLong: fixed('4', 'g2') }, 1);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.overriddenPairs).toEqual(expect.arrayContaining([{ exchange: 'MEXC', symbol: 'XAUUSDT' }, { exchange: 'BITUNIX', symbol: 'XAUUSDT' }]));
    expect(r.body.linkedBlocks).toBe(1); // A's XAG block only
    expect((await block('a', ids.aXag!)).effectiveExit).toMatchObject({ adminScope: 'GLOBAL', adminVersion: 2, takeProfitLong: { levels: [{ id: 'g2' }] } });
    expect((await block('a', ids.aXau!)).effectiveExit).toMatchObject({ adminScope: 'PAIR', pairVersion: 2 });
    expect((await positionOn(A, mexcXag))!.exitPlanAdminVersion).toBe(1);
  });
});

describe('exits use each position’s own recorded settings', () => {
  it('a +1.2 % XAU move arms and fires the first XAU split target; the XAG position (3 % target) is not touched; the stop is resized to the remainder', async () => {
    const xau = (await positionOn(A, mexcXau))!;
    const xag = (await positionOn(A, mexcXag))!;
    const [t1] = await targetsOf(xau.id);
    expect(D(t1!.triggerPrice).div(xau.avgEntryPrice).minus(1).times(100).toDecimalPlaces(1).toNumber()).toBe(1); // 1 % from entry (the pair plan, not the global 3 % / 4 %)
    await tickOn(mexcXau, D(t1!.triggerPrice).plus('5').toFixed());
    await tickOn(mexcXau, D(t1!.triggerPrice).minus('0.5').toFixed());
    const exits = await exitsOf(xau.id);
    expect(exits.map((e) => [e.reason, n(e.contracts)])).toEqual([['TAKE_PROFIT', n(t1!.plannedContracts)]]);
    const p = await posRow(xau.id);
    expect(n(p.contracts)).toBe(D(xau.initialContracts).minus(t1!.plannedContracts).toFixed());
    const stop = await stopOf(p);
    expect([stop.status, n(stop.contracts), p.protectionStatus]).toEqual(['ACTIVE', n(p.contracts), 'PROTECTED']);
    expect(await exitsOf(xag.id)).toHaveLength(0);
  });

  it('after a worker restart (no in-memory state), trailing on XAU still uses the recorded 50 % close share, not pair v2 (80 %)', async () => {
    const xau = await posRow((await positionOn(A, mexcXau))!.id);
    expect([xau.trailingStatus, n(xau.trailingClosePct)]).toEqual(['ACTIVE', '50']); // activated at +0.5 % during the previous move
    // A new worker run reads everything from the database: push a new high, then retrace 0.2 %.
    const high = D(xau.avgEntryPrice).times('1.015').toDecimalPlaces(2).toFixed();
    await tickOn(mexcXau, high);
    await tickOn(mexcXau, D(high).times('0.997').toDecimalPlaces(2).toFixed());
    const trailingExit = (await exitsOf(xau.id)).find((e) => e.reason === 'TRAILING_TAKE_PROFIT');
    expect(trailingExit, 'a trailing exit fired').toBeTruthy();
    // The trailing pool is what the take-profit targets do not reserve; each trigger closes the RECORDED 50 % of it (rounded down to the step).
    const reserved = (await targetsOf(xau.id)).reduce((sum, t) => sum.plus(t.plannedContracts), D(0));
    const pool = D(xau.initialContracts).minus(reserved);
    expect(n(trailingExit!.contracts)).toBe(pool.times('0.5').floor().toFixed());
    expect(D(trailingExit!.contracts).lt(pool.times('0.8').floor())).toBe(true);
  });
});

describe('applying to existing positions reaches only the edited pair', () => {
  it('a MEXC XAGUSDT override applied to existing positions updates the XAG position only (XAU and B untouched)', async () => {
    const xag0 = (await positionOn(A, mexcXag))!;
    const xau0 = await posRow((await positionOn(A, mexcXau))!.id);
    const b0 = (await positionOn(B, mexcXau))!;
    const XAG_V1 = { takeProfitLong: fixed('6', 'xag1'), takeProfitShort: TP_OFF, trailingLong: OFF, trailingShort: OFF };
    const pv = await call(commonExitPreview.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { exchange: 'MEXC', symbol: 'XAGUSDT', enabled: true, plan: XAG_V1 } });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.positions.map((x: { positionId: string; status: string }) => [x.positionId, x.status])).toEqual([[xag0.id, 'WOULD_APPLY']]);
    const r = await publishPair({ exchange: 'MEXC', symbol: 'XAGUSDT', enabled: true, plan: XAG_V1, scope: 'EXISTING_POSITIONS', expectedVersion: null });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.positions.map((x: { positionId: string; status: string }) => [x.positionId, x.status])).toEqual([[xag0.id, 'APPLIED']]);
    const xag = await posRow(xag0.id);
    expect([xag.exitPlanSource, xag.exitPlanAdminScope, xag.exitPlanPairVersion, xag.exitPlanAdminVersion]).toEqual(['ADMIN', 'PAIR', 1, null]);
    expect(xag.exitPlanAppliedAt).toBeTruthy();
    expect((await targetsOf(xag0.id)).map((t) => t.levelId)).toContain('xag1');
    const xau = await posRow(xau0.id);
    expect([xau.exitPlanPairVersion, xau.exitPlanAppliedAt, n(xau.trailingClosePct)]).toEqual([1, null, n(xau0.trailingClosePct)]);
    expect((await posRow(b0.id)).exitPlanSource).toBe('CUSTOM');
  });

  it('switching MEXC XAGUSDT back to global defaults for existing positions re-applies the global plan to XAG only', async () => {
    const xag0 = (await positionOn(A, mexcXag))!;
    const r = await publishPair({ exchange: 'MEXC', symbol: 'XAGUSDT', enabled: false, scope: 'EXISTING_POSITIONS', expectedVersion: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.effective).toMatchObject({ scope: 'GLOBAL', version: 2 });
    expect(r.body.revision).toMatchObject({ enabled: false, version: 2 });
    expect(r.body.revision.plan.takeProfitLong.levels[0].id).toBe('xag1'); // kept for review
    const xag = await posRow(xag0.id);
    expect([xag.exitPlanAdminScope, xag.exitPlanAdminVersion, xag.exitPlanPairVersion]).toEqual(['GLOBAL', 2, null]);
    expect((await block('a', ids.aXag!)).effectiveExit).toMatchObject({ adminScope: 'GLOBAL', adminVersion: 2 });
  });

  it('a pre-0046 ADMIN position (no recorded scope) reads as global', async () => {
    const xag = (await positionOn(A, mexcXag))!;
    await direct.db.update(schema.positions).set({ exitPlanAdminScope: null, exitPlanPairVersion: null }).where(eq(schema.positions.id, xag.id));
    expect((await call(trade.GET, { path: '/x', cookie: cookies.a, params: { id: xag.id } })).body.exitPlan).toMatchObject({ adminScope: 'GLOBAL', adminVersion: 2, label: 'admin Common Exit Definition (global version 2)' });
    // The database refuses inconsistent records.
    await expect(direct.db.update(schema.positions).set({ exitPlanAdminScope: 'PAIR' }).where(eq(schema.positions.id, xag.id))).rejects.toThrow();
    await expect(direct.db.update(schema.positions).set({ exitPlanPairVersion: 3 }).where(eq(schema.positions.id, xag.id))).rejects.toThrow();
  });

  it('investors only see their own blocks and positions', async () => {
    const aXau = (await positionOn(A, mexcXau))!;
    expect((await call(trade.GET, { path: '/x', cookie: cookies.b, params: { id: aXau.id } })).status).toBe(404);
    expect((await call(blockById.GET, { path: '/x', cookie: cookies.b, params: { id: ids.aXau! } })).status).toBe(404);
  });
});
