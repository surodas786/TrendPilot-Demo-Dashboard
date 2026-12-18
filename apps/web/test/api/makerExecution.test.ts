// Maker-first execution through the REAL flow (entry evaluation → paper.submit → entry.maker →
// booking; tp.limit; paper.close) with the Live guard and the Bitunix venue against a stateful mocked
// exchange (resting Post Only orders, depth, cancels, batches, roleType). Nothing reaches a real
// exchange. Covers: book-side selection, full fill, no fill → fallback, partial fill → remainder only,
// fill during cancellation, price guard, Post Only rejection on a moving book, uncertain placement,
// opposite signal and stop-out during a pending entry, restart / duplicate nudges, split TP legs with
// partial fills and a refused child, already-executable targets, urgent exits while legs rest,
// cleanup, investor isolation, and the unchanged market path with the flag off.
import { writeFileSync } from 'node:fs';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  BitunixQuoteWriter,
  evaluateAndReserveEntry,
  ExchangePriceCache,
  installBitunixTestSeam,
  installLiveTestSeam,
  listMakerEntries,
  nudgeMakerEntry,
  readPendingOrders,
  releaseIntent,
  reviveMakerJobs,
  requestExit,
  schema,
  supersedeMakerEntries,
  syncBitunixConnection,
  type ConnectionRow
} from '@trendpilot/db';
import { Decimal } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as support from '@/app/v1/me/order-blocks/execution-support/route';
import * as makerList from '@/app/v1/me/maker-executions/route';
import * as legsRoute from '@/app/v1/me/positions/[id]/take-profit-legs/route';
import * as tradeRoute from '@/app/v1/me/trades/[id]/route';
import * as conn from '@/app/v1/me/exchange-connection/route';
import * as activate from '@/app/v1/me/live/activate/route';
import * as bitunixInstrument from '@/app/v1/admin/instruments/bitunix/route';
import * as approve from '@/app/v1/admin/live/connections/[id]/approve/route';
import * as capabilities from '@/app/v1/admin/live/capabilities/route';
import * as contracts from '@/app/v1/admin/live/contracts/[id]/route';
import * as platform from '@/app/v1/admin/live/platform/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, teardown, userId, USERS } from '../helpers';
import { MockBitunixMakerExchange } from '../bitunixMakerMock';
import { MockMexc } from '../mexcMock';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, openFromAlert, plus, publishVersion } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const D = (v: Decimal.Value) => new Decimal(v);
const LIMITS = { maxOrderContracts: '1', maxOrderNotionalUsdt: '500', maxLeverage: 10, maxExposureUsdt: '1000' };
const UNRESOLVED = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'] as const;
const exch: Record<string, MockBitunixMakerExchange> = {};
const mexc = new MockMexc();
const blockOf: Record<string, string> = {};
let idA: string;
let idB: string;
let bxInstrument: string;
let versionId: string;
let bar = new Date('2026-11-08T09:15:00Z');
const cache = new ExchangePriceCache();
const savedFlag = process.env.MAKER_EXECUTION;

const exOf = (ownerId: string) => {
  if (!exch[ownerId]) {
    const x = new MockBitunixMakerExchange();
    x.nowMs = () => clock.now.getTime();
    exch[ownerId] = x;
  }
  return exch[ownerId]!;
};
const bxConn = async (ownerId: string): Promise<ConnectionRow> => (await direct.db.select().from(schema.exchangeConnections).where(and(eq(schema.exchangeConnections.ownerId, ownerId), eq(schema.exchangeConnections.exchange, 'BITUNIX'))))[0]!;
const latestIntent = async (ownerId: string) => (await direct.db.select().from(schema.orderIntents).where(and(eq(schema.orderIntents.ownerId, ownerId), eq(schema.orderIntents.kind, 'OPEN'))).orderBy(desc(schema.orderIntents.createdAt)).limit(1))[0]!;
const execOf = async (intentId: string) => (await direct.db.select().from(schema.entryExecutions).where(eq(schema.entryExecutions.intentId, intentId)))[0]!;
const ordersOf = (intentId: string) => direct.db.select().from(schema.venueOrders).where(eq(schema.venueOrders.intentId, intentId)).orderBy(schema.venueOrders.createdAt);
const legsOf = (positionId: string) => direct.db.select().from(schema.venueOrders).where(eq(schema.venueOrders.positionId, positionId)).orderBy(schema.venueOrders.createdAt);
const openPos = async (ownerId: string) => (await direct.db.select().from(schema.positions).where(and(eq(schema.positions.ownerId, ownerId), eq(schema.positions.mode, 'LIVE'), eq(schema.positions.status, 'OPEN'))))[0];
const targets = (positionId: string) => direct.db.select().from(schema.positionTargets).where(eq(schema.positionTargets.positionId, positionId)).orderBy(schema.positionTargets.ordinal);
const market = (x: MockBitunixMakerExchange) => x.posts.filter((p) => p.orderType === 'MARKET');

const MAKER = { mode: 'MAKER_FIRST', makerWaitSeconds: 45, maxAdverseDeviationPct: '0.05', repricing: { enabled: false, intervalSeconds: null, maxAttempts: null } };
const SPLIT = { mode: 'SPLIT', levels: [{ id: 't1', movePct: '1', closePct: '50' }, { id: 't2', movePct: '2', closePct: '50' }], allocationPct: '100' };
const OFF = { mode: 'OFF', levels: [] };

async function setExecution(ownerId: string, entry: Record<string, unknown> | null, tp: 'MARKET' | 'MAKER_LIMIT' = 'MARKET', takeProfit: Record<string, unknown> = OFF, marketFallback = false) {
  const execution = entry ? { entry, takeProfit: marketFallback ? { mode: tp, marketFallback: true } : { mode: tp } } : null;
  await direct.db.update(schema.orderBlocks).set({ execution, takeProfitLong: takeProfit, takeProfitShort: takeProfit }).where(eq(schema.orderBlocks.id, blockOf[ownerId]!));
}

/** Advances the clock (the exchange clock follows it) and runs every due job. */
async function step(seconds: number) {
  clock.now = plus(clock.now, seconds);
  setTestClock(() => clock.now);
  return drain(clock.now);
}

/** A few 1 s ticks: cancel confirmation, fallback and booking each run as their own step. */
async function settle(n = 4) {
  for (let i = 0; i < n; i++) await step(1);
}

async function bitunixQuote(bid = '63999.9', ask = '64000.1', mark = '64000') {
  const at = clock.now;
  cache.putBook('BITUNIX', 'BTCUSDT', { bid, ask, last: mark, exchangeTimeMs: at.getTime(), receivedAt: at });
  cache.putMark('BITUNIX', 'BTCUSDT', { mark, index: mark, exchangeTimeMs: at.getTime(), receivedAt: at });
  const w = new BitunixQuoteWriter(direct.db, cache, { minIntervalMs: 0 });
  await w.refresh();
  await w.onUpdate('BTCUSDT', at);
}

/** A new alert bar, a fresh Bitunix quote, the real entry evaluation for the owner's block, then the submit job. */
async function enter(ownerId: string, side: 'LONG' | 'SHORT' = 'LONG') {
  bar = new Date(bar.getTime() + M15);
  clock.now = plus(new Date(bar.getTime() + M15), 3);
  setTestClock(() => clock.now);
  expect(await deliver(side === 'LONG' ? 'BULLISH_FLIP' : 'BEARISH_FLIP', bar, '64000.0')).toBe(202);
  await drain(clock.now);
  await bitunixQuote();
  const [event] = await direct.db.select().from(schema.signalEvents).orderBy(desc(schema.signalEvents.receivedAt)).limit(1);
  const [block] = await direct.db.select().from(schema.orderBlocks).where(eq(schema.orderBlocks.id, blockOf[ownerId]!));
  const [version] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, versionId));
  const out = await direct.db.transaction((tx) => evaluateAndReserveEntry(tx, { event: event!, block: block!, version: version!, side, now: clock.now }));
  expect(out).toMatchObject({ status: 'ENTRY_APPROVED' });
  await drain(clock.now);
  return latestIntent(ownerId);
}

/** Leaves every scope flat between scenarios (exchange and platform), releasing reservations. */
async function flat() {
  for (const id of [idA, idB]) {
    const x = exOf(id);
    x.positions.clear();
    x.tpsl = [];
    x.resting.clear();
    x.next = {};
    x.cancelMode = 'IMMEDIATE';
    x.postOnlyMode = 'CANCEL';
    x.fillDuringCancel = null;
    x.stopOnlyWhenFull = false;
    x.nextBatch = {};
    x.lookupHidden = false;
    x.posts = [];
    x.limitPosts = [];
    x.batches = [];
    x.cancels = [];
    x.setBook('BTCUSDT', [['63999.9', '0.5'], ['63999.5', '2']], [['64000.1', '0.5'], ['64000.5', '2']]);
  }
  await direct.db.update(schema.jobs).set({ status: 'DONE' }).where(and(inArray(schema.jobs.kind, ['entry.maker', 'tp.limit', 'paper.close', 'paper.submit', 'market.tick']), eq(schema.jobs.status, 'PENDING')));
  for (const i of await direct.db.select().from(schema.orderIntents).where(inArray(schema.orderIntents.state, [...UNRESOLVED])))
    await direct.db.transaction((tx) => (i.kind === 'OPEN' ? releaseIntent(tx, i, 'CANCELLED', 'TEST_RESET', clock.now) : tx.update(schema.orderIntents).set({ state: 'CANCELLED', resolvedAt: clock.now }).where(eq(schema.orderIntents.id, i.id)).then(() => undefined)));
  await direct.db.update(schema.positions).set({ status: 'CLOSED', contracts: '0', closedAt: clock.now }).where(eq(schema.positions.status, 'OPEN'));
  await direct.db.update(schema.venueOrders).set({ status: 'CANCELED' }).where(inArray(schema.venueOrders.status, ['PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING']));
  await direct.db.update(schema.entryExecutions).set({ phase: 'COMPLETE' }).where(ne(schema.entryExecutions.phase, 'COMPLETE'));
}

beforeAll(async () => {
  process.env.MAKER_EXECUTION = 'on';
  await openFromAlert({ a: null, b: null });
  idA = await userId(A);
  idB = await userId(B);
  mexc.positionMode = 2;
  installLiveTestSeam({ requesterFor: () => mexc, bitunixRequesterFor: (c) => exOf(c.ownerId), bitunixDepthFor: (c) => exOf(c.ownerId).depth, transportEnabled: true, confirm: { attempts: 2, delayMs: 0 } });
  installBitunixTestSeam({ requesterFor: (c) => exOf(c.ownerId) });
  for (const id of [idA, idB]) {
    exOf(id).usdt.available = '1000';
    exOf(id).setSettings('BTCUSDT', { longLeverage: 10, shortLeverage: 10 });
  }
  const added = await call(bitunixInstrument.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { symbol: 'BITUNIX:BTCUSDT.P' } });
  expect(added.status).toBe(200);
  bxInstrument = added.body.instrument.id;
  await direct.db.update(schema.instruments).set({ status: 'PUBLISHED', isFixture: false }).where(eq(schema.instruments.id, bxInstrument));
  versionId = await publishVersion({ instrumentIds: [BTC, bxInstrument] });
  expect((await call(contracts.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: bxInstrument }, body: { allowed: true } })).status).toBe(200);
  for (const c of ['OPEN_WITH_ATTACHED_STOP', 'REDUCE_ONLY_CLOSE', 'STOP_RESIZE_AFTER_PARTIAL_CLOSE', 'CANCEL_STOP', 'BITUNIX_OPEN_WITH_ATTACHED_STOP', 'BITUNIX_HEDGE_CLOSE_BY_POSITION', 'BITUNIX_POST_ONLY_ENTRY', 'BITUNIX_ORDER_CANCEL', 'BITUNIX_LIMIT_TP_COEXISTENCE'])
    expect((await call(capabilities.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { capability: c, state: 'PILOT_ACCEPTED', evidence: 'test: mocked exchange' } })).status).toBe(200);
  expect((await call(platform.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { enabled: true, note: 'test' } })).status).toBe(200);
  for (const [who, id, key] of [['a', idA, 'bitunix-key-A-1111'], ['b', idB, 'bitunix-key-B-2222']] as const) {
    expect((await call(conn.PUT, { method: 'PUT', cookie: cookies[who], body: { exchange: 'BITUNIX', accountRef: `bx-${who}`, apiKey: key, secretKey: `${key}-secret` } })).body.connection).toMatchObject({ status: 'VERIFIED', positionMode: 'HEDGE' });
    expect((await call(approve.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: (await bxConn(id)).id }, body: LIMITS })).status).toBe(200);
    const act = await call(activate.POST, { method: 'POST', path: '/v1/me/live/activate?exchange=BITUNIX', cookie: cookies[who] });
    expect(act.status, JSON.stringify(act.body)).toBe(200);
    expect((await syncBitunixConnection(direct.db, (await bxConn(id)).id, exOf(id))).ok).toBe(true);
    const created = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body: blockBody({ instrumentId: bxInstrument, strategyVersionId: versionId, mode: 'LIVE', orderCostUsdt: '20', leverage: 10, weekdays: ALL_DAYS, takeProfit: OFF, execution: { entry: MAKER, takeProfit: { mode: 'MARKET' } } }) });
    expect(created.status).toBe(201);
    expect(created.body.execution).toMatchObject({ entry: { mode: 'MAKER_FIRST', makerWaitSeconds: 45 } });
    blockOf[id] = created.body.id;
    expect((await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: created.body.id }, ifMatch: created.body.revision })).status).toBe(200);
  }
});
beforeEach(async () => {
  await flat();
  await setExecution(idA, MAKER);
  await setExecution(idB, null);
});
afterAll(async () => {
  if (savedFlag === undefined) delete process.env.MAKER_EXECUTION;
  else process.env.MAKER_EXECUTION = savedFlag;
  installLiveTestSeam(null);
  installBitunixTestSeam(null);
  setTestClock(null);
  await teardown();
});

describe('settings and availability', () => {
  it('maker execution is refused on a non-Bitunix pair and reports availability per pair', async () => {
    const r = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.a, body: blockBody({ instrumentId: BTC, mode: 'PAPER', execution: { entry: MAKER, takeProfit: { mode: 'MARKET' } } }) });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/Bitunix contracts only/);
    const s = await call(support.GET, { path: `/x?instrumentId=${bxInstrument}&mode=LIVE`, cookie: cookies.a });
    expect(s.body).toMatchObject({ exchange: 'BITUNIX', entry: { available: true }, takeProfit: { available: true } });
    const m = await call(support.GET, { path: `/x?instrumentId=${BTC}&mode=LIVE`, cookie: cookies.a });
    expect(m.body).toMatchObject({ exchange: 'MEXC', entry: { available: false, reason: 'EXCHANGE_NOT_SUPPORTED' } });
  });
});

describe('maker-first entry', () => {
  it('Long: Post Only BUY at the best bid with the stop; full fill before the deadline → booked once as maker', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const ex = await execOf(intent.id);
    expect(ex).toMatchObject({ phase: 'LIMIT_WORKING', referencePrice: '64000.100000000000' });
    expect(x.limitPosts).toHaveLength(1);
    expect(x.limitPosts[0]).toMatchObject({ side: 'BUY', tradeSide: 'OPEN', orderType: 'LIMIT', effect: 'POST_ONLY', price: '63999.9', qty: D(intent.contracts).toFixed(), slStopType: 'MARK_PRICE' });
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    const p = await openPos(idA);
    expect(p).toMatchObject({ side: 'LONG', contracts: intent.contracts, avgEntryPrice: '63999.900000000000', protectionStatus: 'PROTECTED' });
    expect(await latestIntent(idA)).toMatchObject({ state: 'FILLED' });
    expect(await execOf(intent.id)).toMatchObject({ phase: 'COMPLETE', limitFilledContracts: intent.contracts, fallbackFilledContracts: '0.000000000000' });
    const [o] = await ordersOf(intent.id);
    expect(o).toMatchObject({ status: 'FILLED', makerContracts: intent.contracts, takerContracts: '0.000000000000' });
    expect(D(o!.fee!).gt(0)).toBe(true);
    const f = await direct.db.select().from(schema.fills).where(eq(schema.fills.intentId, intent.id));
    expect(f.map((r) => r.exchangeFillId)).toEqual([`bitunix:${o!.exchangeOrderId}`]);
    expect(market(x)).toHaveLength(0);
  });

  it('Short: Post Only SELL at the best ask; reference is the best bid', async () => {
    const x = exOf(idA);
    const intent = await enter(idA, 'SHORT');
    expect(x.limitPosts.at(-1)).toMatchObject({ side: 'SELL', tradeSide: 'OPEN', price: '64000.1', effect: 'POST_ONLY' });
    expect(await execOf(intent.id)).toMatchObject({ referencePrice: '63999.900000000000' });
  });

  it('no fill: at the deadline the limit is cancelled and confirmed, then the whole quantity goes to market within the guard', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    await step(20);
    expect(market(x)).toHaveLength(0);
    await step(26); // past the 45 s deadline
    await settle();
    const [limit, fb] = await ordersOf(intent.id);
    expect(limit).toMatchObject({ status: 'CANCELED', filledContracts: '0.000000000000', cancelRequests: 1 });
    expect(x.cancels.at(-1)).toEqual({ symbol: 'BTCUSDT', orderList: [{ clientId: limit!.clientOrderId }] });
    expect(fb).toMatchObject({ purpose: 'ENTRY_MARKET_FALLBACK', status: 'FILLED', requestedContracts: intent.contracts, takerContracts: intent.contracts });
    expect(market(x)).toHaveLength(1);
    expect(market(x)[0]).toMatchObject({ side: 'BUY', tradeSide: 'OPEN', qty: D(intent.contracts).toFixed(), clientId: fb!.clientOrderId });
    expect(await openPos(idA)).toMatchObject({ contracts: intent.contracts, protectionStatus: 'PROTECTED' });
    expect((await execOf(intent.id)).fallbackCheck).toMatchObject({ decision: { action: 'MARKET' } });
  });

  it('partial fill: only the remainder goes to market (never the original quantity); fills during cancellation count', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    await step(2);
    expect(await execOf(intent.id)).toMatchObject({ phase: 'LIMIT_WORKING', limitFilledContracts: '0.001000000000' });
    x.fillDuringCancel = '0.0005';
    await step(45);
    await settle();
    const [l, fb] = await ordersOf(intent.id);
    expect(l).toMatchObject({ filledContracts: '0.001500000000' });
    const rest = D(intent.contracts).minus('0.0015').toFixed();
    expect(fb).toMatchObject({ requestedContracts: D(rest).toFixed(12) });
    expect(market(x)[0]!.qty).toBe(rest);
    const p = await openPos(idA);
    expect(p).toMatchObject({ contracts: intent.contracts });
    // VWAP of the maker part (63999.9) and the market part (64000 in the mock).
    expect(D(p!.avgEntryPrice).gt('63999.9') && D(p!.avgEntryPrice).lt('64000')).toBe(true);
    const fills = await direct.db.select().from(schema.fills).where(eq(schema.fills.intentId, intent.id));
    expect(fills).toHaveLength(2);
    expect(await execOf(intent.id)).toMatchObject({ phase: 'COMPLETE', limitFilledContracts: '0.001500000000', fallbackFilledContracts: D(rest).toFixed(12) });
  });

  it('the price guard blocks the fallback when the market moved beyond the limit; the filled part is kept and protected', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    x.setBook('BTCUSDT', [['64100', '1']], [['64100.5', '1']]); // +0.16% from the 64000.1 reference
    await step(46);
    await settle();
    expect(market(x)).toHaveLength(0);
    const ex = await execOf(intent.id);
    expect(ex).toMatchObject({ phase: 'COMPLETE', skipReason: 'PRICE_DEVIATION_EXCEEDED' });
    expect(D(ex.skippedContracts).eq(D(intent.contracts).minus('0.001'))).toBe(true);
    expect(ex.fallbackCheck).toMatchObject({ referencePrice: '64000.100000000000', decision: { action: 'SKIP', reason: 'PRICE_DEVIATION_EXCEEDED' } });
    expect(await openPos(idA)).toMatchObject({ contracts: '0.001000000000', protectionStatus: 'PROTECTED' });
    expect((await latestIntent(idA)).stateReason).toMatch(/^MAKER_PARTIAL/);
  });

  it('nothing filled and the guard blocks: the reservation is released (intent EXPIRED), no order beyond the limit', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    x.setBook('BTCUSDT', [['64200', '1']], [['64200.5', '1']]);
    await step(46);
    await settle();
    expect(market(x)).toHaveLength(0);
    expect(await latestIntent(idA)).toMatchObject({ state: 'EXPIRED', stateReason: expect.stringMatching(/PRICE_DEVIATION_EXCEEDED/) });
    expect(await openPos(idA)).toBeUndefined();
    void intent;
  });

  it('Post Only rejected by a moving book: re-placed from a fresh book, bounded, inside the deadline', async () => {
    const x = exOf(idA);
    x.postOnlyMode = 'ERROR';
    // The first book read is stale relative to the exchange matching: simulate by crossing at placement.
    x.setBook('BTCUSDT', [['63999.9', '0.5']], [['63999.95', '0.5']]);
    const intent = await enter(idA); // tick 0.1: 63999.9 is passive here, accepted
    expect(x.limitPosts).toHaveLength(1);
    await flat();
    await setExecution(idA, MAKER);
    // Now a book that moves onto the price between read and placement (the mock rejects at the touch).
    x.postOnlyMode = 'CANCEL';
    const intent2 = await enter(idA);
    const [first] = await ordersOf(intent2.id);
    x.setBook('BTCUSDT', [['64010', '0.5']], [['64010.1', '0.5']]);
    x.confirmCancel(first!.clientOrderId); // the exchange cancelled it (Post Only)
    await step(2);
    await step(1);
    const rows = await ordersOf(intent2.id);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]!.reason).toMatch(/POST_ONLY/);
    expect(rows.at(-1)).toMatchObject({ purpose: 'ENTRY_LIMIT', price: '64010.000000000000' });
    expect((await execOf(intent2.id)).postOnlyRejections).toBe(1);
    void intent;
  });

  it('an uncertain placement is reconciled by client ID, never resent; after the visibility window it is re-placed under a new ID', async () => {
    const x = exOf(idA);
    x.next = { timeout: 'BEFORE_ACCEPT' };
    const intent = await enter(idA);
    const [u] = await ordersOf(intent.id);
    expect(u).toMatchObject({ status: 'SUBMIT_UNCERTAIN' });
    await step(10);
    expect(x.limitPosts).toHaveLength(1); // looked up, not resent
    await step(25);
    const rows = await ordersOf(intent.id);
    expect(rows[0]).toMatchObject({ status: 'NOT_AT_VENUE' });
    expect(rows[1]).toMatchObject({ status: 'OPEN' });
    expect(rows[1]!.clientOrderId).not.toBe(rows[0]!.clientOrderId);
    expect(x.limitPosts).toHaveLength(2);
  });

  it('an opposite signal while the entry works cancels the remainder; nothing goes to market', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    await step(2);
    await direct.db.transaction((tx) => supersedeMakerEntries(tx, { orderBlockIds: [blockOf[idA]!], action: 'BEARISH_FLIP', eventReceivedAt: plus(clock.now, 1), eventId: '00000000-0000-4000-8000-0000000000ff' }, clock.now));
    await settle();
    expect(market(x)).toHaveLength(0);
    expect(x.cancels.at(-1)).toEqual({ symbol: 'BTCUSDT', orderList: [{ clientId: limit!.clientOrderId }] });
    expect(await execOf(intent.id)).toMatchObject({ phase: 'COMPLETE', abandonReason: 'SUPERSEDED_BY_SIGNAL', skipReason: 'SUPERSEDED_BY_SIGNAL' });
    expect((await direct.db.select().from(schema.positions).where(eq(schema.positions.openIntentId, intent.id)))[0]).toMatchObject({ contracts: '0.001000000000' });
  });

  it('ADX blocks (or its data becomes unavailable) while the entry works: the remainder is cancelled, the filled part is kept and protected', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    await step(2);
    expect(await execOf(intent.id)).toMatchObject({ phase: 'LIMIT_WORKING' });
    // The entry's pinned version now has the ADX filter on with no usable state (e.g. its candles
    // stopped): the next step must stop adding exposure.
    const adxVersion = await publishVersion({ instrumentIds: [BTC, bxInstrument], adxFilter: { enabled: true, diLength: 14, adxSmoothing: 14, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2, timeframeMode: 'STRATEGY' } });
    await direct.db.execute(sql`UPDATE order_intents SET settings_snapshot = jsonb_set(settings_snapshot, '{strategyVersion,id}', to_jsonb(${adxVersion}::text)) WHERE id = ${intent.id}`);
    x.fillDuringCancel = '0.0005';
    await settle();
    await step(50);
    expect(market(x)).toHaveLength(0);
    expect(x.cancels.at(-1)).toEqual({ symbol: 'BTCUSDT', orderList: [{ clientId: limit!.clientOrderId }] });
    expect(await execOf(intent.id)).toMatchObject({ phase: 'COMPLETE', abandonReason: 'ADX_ENTRY_BLOCKED', skipReason: 'ADX_ENTRY_BLOCKED' });
    // The fill that raced the cancel is reconciled and booked with the rest; the stop covers it.
    expect(await openPos(idA)).toMatchObject({ contracts: '0.001500000000', protectionStatus: 'PROTECTED' });
  });

  it('the trading window ends while the entry works: remainder cancelled, a fill racing the cancel is kept and protected and logged, no market fallback', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    await step(2);
    expect(await execOf(intent.id)).toMatchObject({ phase: 'LIMIT_WORKING' });
    // The schedule saved with the entry: one window that has just ended (Dhaka 03:00–04:00 while it is afternoon there).
    await direct.db.execute(sql`UPDATE order_intents SET settings_snapshot = jsonb_set(settings_snapshot, '{block,tradingSchedule}', '{"mode":"WINDOWS","windows":[{"id":"night","start":"03:00","end":"04:00","enabled":true}]}'::jsonb) WHERE id = ${intent.id}`);
    x.fillDuringCancel = '0.0005';
    await settle();
    await step(50);
    expect(market(x)).toHaveLength(0); // never a market fallback outside the schedule
    expect(x.cancels.at(-1)).toEqual({ symbol: 'BTCUSDT', orderList: [{ clientId: limit!.clientOrderId }] });
    const ex = await execOf(intent.id);
    expect(ex).toMatchObject({ phase: 'COMPLETE', abandonReason: 'OUTSIDE_TRADING_WINDOW', skipReason: 'OUTSIDE_TRADING_WINDOW' });
    expect(ex.note).toMatch(/^BOUNDARY_FILL_RACE: 0\.0005 contract\(s\) filled while the cancel at the trading-window boundary was pending/);
    expect(ex.note).toMatch(/OUTSIDE_TRADING_WINDOW: OUTSIDE_TRADING_WINDOW \(.* Asia\/Dhaka; .*Z; rev \d+; next session starts .* 03:00\)/);
    expect(await openPos(idA)).toMatchObject({ contracts: '0.001500000000', protectionStatus: 'PROTECTED' });
    // Nothing resumes later from the expired order, even once the window reopens.
    await step(3600 * 12);
    expect(market(x)).toHaveLength(0);
    expect(x.limitPosts).toHaveLength(1); // the original limit only: no reprice, no new entry order
  });

  it('the filled part stopped out while the remainder was pending: the remainder is cancelled and can never reopen the position', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    await step(2);
    expect((await execOf(intent.id)).monitor).toMatchObject({ legSeen: '0.001' });
    x.closeOnExchange(x.legOf('BTCUSDT', 'LONG')!.positionId, { closePrice: '63000', mtime: clock.now.getTime() }); // the stop executed
    await step(2);
    await step(1);
    await step(50);
    expect(market(x)).toHaveLength(0);
    expect(x.limitPosts).toHaveLength(1);
    expect(await execOf(intent.id)).toMatchObject({ abandonReason: 'POSITION_CLOSED_DURING_ENTRY' });
    expect(x.resting.get(limit!.clientOrderId)!.status).toBe('PART_FILLED_CANCELED');
  });

  it('a partial fill whose stop is not confirmed on the leg cancels the remainder (protection-failure policy for the filled part)', async () => {
    const x = exOf(idA);
    x.stopOnlyWhenFull = true;
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    for (let i = 0; i < 5; i++) await step(2);
    expect(await execOf(intent.id)).toMatchObject({ abandonReason: 'PROTECTION_UNVERIFIED' });
    expect(market(x).filter((p) => p.tradeSide === 'OPEN')).toHaveLength(0);
  });

  it('duplicate nudges and repeated runs never duplicate orders (one pending job per entry)', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    await direct.db.transaction(async (tx) => {
      await nudgeMakerEntry(tx, intent.id, clock.now);
      await nudgeMakerEntry(tx, intent.id, clock.now);
    });
    const pending = await direct.db.select().from(schema.jobs).where(and(eq(schema.jobs.kind, 'entry.maker'), eq(schema.jobs.status, 'PENDING')));
    expect(pending.filter((j) => (j.payload as { entityId: string }).entityId === intent.id)).toHaveLength(1);
    await step(0);
    await step(0);
    expect(x.limitPosts).toHaveLength(1);
    expect((await ordersOf(intent.id)).filter((r) => r.purpose === 'ENTRY_LIMIT')).toHaveLength(1);
  });
});

describe('restart recovery', () => {
  it('a lost (DEAD) maker job is revived by the account sync; the entry resumes from its persisted state without a second order', async () => {
    const x = exOf(idA);
    const intent = await enter(idA);
    await direct.db.update(schema.jobs).set({ status: 'DEAD' }).where(and(eq(schema.jobs.kind, 'entry.maker'), eq(schema.jobs.status, 'PENDING')));
    await step(50);
    expect(market(x)).toHaveLength(0); // nothing runs without a job
    expect(await direct.db.transaction((tx) => reviveMakerJobs(tx, idA, clock.now))).toEqual({ entries: 1, takeProfits: 0 });
    expect(await direct.db.transaction((tx) => reviveMakerJobs(tx, idA, clock.now))).toEqual({ entries: 0, takeProfits: 0 }); // idempotent
    await step(0);
    await settle();
    expect(x.limitPosts).toHaveLength(1);
    expect(market(x)).toHaveLength(1); // past the deadline: cancelled, then the fallback
    expect(await execOf(intent.id)).toMatchObject({ phase: 'COMPLETE' });
  });
});

describe('isolation and compatibility', () => {
  it('two investors on the same symbol: maker entry for A, market for B; A’s cancels never touch B', async () => {
    const xa = exOf(idA);
    const xb = exOf(idB);
    const ia = await enter(idA);
    const ib = await enter(idB);
    expect(market(xb)).toHaveLength(1); // B: existing market path, unchanged payload
    expect(market(xb)[0]).toEqual({ symbol: 'BTCUSDT', qty: D(ib.contracts).toFixed(), side: 'BUY', tradeSide: 'OPEN', orderType: 'MARKET', clientId: ib.clientOrderId, slPrice: D(ib.stopPrice).toFixed(), slStopType: 'MARK_PRICE', slOrderType: 'MARKET' });
    await step(46);
    expect(xa.cancels.length).toBeGreaterThan(0);
    expect(xb.cancels).toHaveLength(0);
    expect(xb.limitPosts).toHaveLength(0);
    expect((await listMakerEntries(direct.db, idB)).map((e) => e.intentId)).not.toContain(ia.id);
    expect((await call(makerList.GET, { path: '/x', cookie: cookies.b })).body.items.some((e: { intentId: string }) => e.intentId === ia.id)).toBe(false);
  });

  it('with MAKER_EXECUTION off, a maker block executes exactly as before (market) and the reason is recorded', async () => {
    process.env.MAKER_EXECUTION = 'off';
    try {
      const x = exOf(idA);
      const intent = await enter(idA);
      expect(x.limitPosts).toHaveLength(0);
      expect(market(x)).toHaveLength(1);
      expect(await latestIntent(idA)).toMatchObject({ state: 'FILLED', lastReconcileNote: expect.stringMatching(/maker-first requested, market used \(MAKER_EXECUTION_OFF\)/) });
      expect(await direct.db.select().from(schema.entryExecutions).where(eq(schema.entryExecutions.intentId, intent.id))).toHaveLength(0);
    } finally {
      process.env.MAKER_EXECUTION = 'on';
    }
  });
});

describe('maker take profit (resting Post Only closing legs)', () => {
  async function openWithLegs() {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    const p = (await openPos(idA))!;
    return { x, intent, p };
  }

  it('split targets become one Post Only CLOSE leg each, batched, linked to position and target; software trigger skips them', async () => {
    const { x, p } = await openWithLegs();
    const legs = await legsOf(p.id);
    const ts = await targets(p.id);
    expect(ts.map((t) => [t.levelId, t.execution])).toEqual([
      ['t1', 'EXCHANGE_LIMIT'],
      ['t2', 'EXCHANGE_LIMIT']
    ]);
    expect(legs.map((l) => [l.targetLevelId, l.status, D(l.price!).toFixed(), D(l.requestedContracts).toFixed()])).toEqual(ts.map((t) => [t.levelId, 'OPEN', D(t.triggerPrice).toFixed(), D(t.plannedContracts).toFixed()]));
    expect(legs.reduce((s, l) => s.plus(l.requestedContracts), D(0)).lte(p.contracts)).toBe(true);
    expect(x.batches).toHaveLength(1);
    expect(x.batches[0]!.orderList).toEqual(expect.arrayContaining([expect.objectContaining({ side: 'BUY', tradeSide: 'CLOSE', positionId: p.exchangePositionRef, effect: 'POST_ONLY', orderType: 'LIMIT' })]));
    // A price through the first target does not make the software path close it at market.
    await bitunixQuote('64700', '64700.5', '64700');
    await step(1);
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
    const r = await call(legsRoute.GET, { path: '/x', cookie: cookies.a, params: { id: p.id } });
    expect(r.body.targets[0]).toMatchObject({ limitState: 'RESTING', exchangeConfirmed: true, exchange: { state: 'PENDING' }, label: expect.stringMatching(/^Resting on Bitunix · order \S+/) });
    expect(r.body).toMatchObject({ requested: 'MAKER_LIMIT', marketFallback: false });
    expect((await call(legsRoute.GET, { path: '/x', cookie: cookies.b, params: { id: p.id } })).status).toBe(404);
  });

  it('partial and full leg fills are booked once per trade; repeated runs do not double count; the stop follows the remainder', async () => {
    const { x, p } = await openWithLegs();
    const [l1] = await legsOf(p.id);
    x.fillResting(l1!.clientOrderId, '0.0005');
    await step(5);
    await step(5);
    let [t1] = await targets(p.id);
    expect(t1).toMatchObject({ status: 'PARTIAL', filledContracts: '0.000500000000' });
    const exits1 = await direct.db.select().from(schema.positionExits).where(eq(schema.positionExits.positionId, p.id));
    expect(exits1).toHaveLength(1);
    expect(exits1[0]).toMatchObject({ reason: 'TAKE_PROFIT', exchangeFillId: expect.stringMatching(/^bitunix-trade:/) });
    x.fillResting(l1!.clientOrderId, '1');
    await step(5);
    [t1] = await targets(p.id);
    expect(t1).toMatchObject({ status: 'DONE' });
    expect(await direct.db.select().from(schema.positionExits).where(eq(schema.positionExits.positionId, p.id))).toHaveLength(2);
    expect((await legsOf(p.id))[0]).toMatchObject({ status: 'FILLED', makerContracts: t1!.plannedContracts });
    expect(await openPos(idA)).toMatchObject({ protectionStatus: 'PROTECTED' });
  });

  async function refusedChild(fallback: boolean) {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT, fallback);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    // Refuse whichever child comes second in the batch.
    const realPost = x.post.bind(x);
    x.post = async (path: string, body: Record<string, unknown>) => {
      if (path.endsWith('/batch_order')) {
        const list = body.orderList as { clientId: string }[];
        x.nextBatch = { refuse: { [list[1]!.clientId]: { code: 30013, msg: 'Exceeded the maximum order quantity' } } };
      }
      return realPost(path, body);
    };
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    x.post = realPost;
    const p = (await openPos(idA))!;
    // A refusal that is not a Post Only race is never re-sent (before: a new leg on every 5 s run).
    const batchesBefore = x.batches.length;
    for (let i = 0; i < 4; i++) await step(6);
    expect(x.batches.length).toBe(batchesBefore);
    expect((await legsOf(p.id)).map((l) => l.status)).toEqual(['OPEN', 'REJECTED']);
    return { x, p };
  }

  it('mixed batch result, maker-only: the refused child is shown REJECTED with the exchange reason and is never closed at market; the accepted leg rests', async () => {
    const { x, p } = await refusedChild(false);
    const ts = await targets(p.id);
    expect(ts.map((t) => [t.execution, t.limitState])).toEqual([
      ['EXCHANGE_LIMIT', 'RESTING'],
      ['EXCHANGE_LIMIT', 'REJECTED']
    ]);
    expect(ts[1]!.executionNote).toMatch(/LIMIT_REFUSED: BITUNIX_30013.*Maker-only: not closed at market/);
    // The price runs through the refused target: the software trigger does not close it at market.
    await bitunixQuote('66000', '66000.5', '66000');
    await step(1);
    await step(1);
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
    const t = (await call(tradeRoute.GET, { path: '/x', cookie: cookies.a, params: { id: p.id } })).body;
    expect(t.execution.takeProfit.targets[1]).toMatchObject({ limitState: 'REJECTED', exchangeConfirmed: false, exchange: { state: 'REFUSED' }, label: expect.stringMatching(/^Rejected — LIMIT_REFUSED: BITUNIX_30013/) });
    expect(t.execution.takeProfit.targets[0]).toMatchObject({ limitState: 'RESTING', exchangeConfirmed: true, label: expect.stringMatching(/^Resting on Bitunix · order /) });
  });

  it('mixed batch result with the market fallback enabled: the refused child returns to the software trigger (taker), reported as such', async () => {
    const { p } = await refusedChild(true);
    const ts = await targets(p.id);
    expect(ts.map((t) => t.execution)).toEqual(['EXCHANGE_LIMIT', 'SOFTWARE']);
    expect(ts[1]!.executionNote).toMatch(/LIMIT_REFUSED: BITUNIX_30013.*Market fallback enabled.*taker fee/);
  });

  it('maker-only: a target the price already crossed is recorded CROSSED, nothing goes to market, and it is placed once the price moves back; the next target rests', async () => {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    x.setBook('BTCUSDT', [['64700', '1']], [['64700.5', '1']]); // beyond t1 (≈64639.8), below t2
    await bitunixQuote('64700', '64700.5', '64700');
    await step(2);
    const p = (await openPos(idA))!;
    let [t1, t2] = await targets(p.id);
    expect(t1).toMatchObject({ status: 'PENDING', execution: 'EXCHANGE_LIMIT', limitState: 'CROSSED', executionNote: expect.stringMatching(/^CROSSED: target \S+ already reached \(best bid 64700/) });
    expect(t2).toMatchObject({ execution: 'EXCHANGE_LIMIT', limitState: 'RESTING' });
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
    // Never moved to force acceptance, never sent as GTC: only the t2 leg exists, at its own price.
    expect(x.limitPosts.concat(...x.batches.map((b) => b.orderList as Record<string, unknown>[])).every((o) => o.tradeSide !== 'CLOSE' || o.effect === 'POST_ONLY')).toBe(true);
    expect((await legsOf(p.id)).filter((l) => l.targetLevelId === 't1')).toHaveLength(0);
    for (let i = 0; i < 3; i++) await step(5);
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
    // The price comes back below t1: the Post Only leg is placed at the unchanged target price.
    x.setBook('BTCUSDT', [['64500', '1']], [['64500.5', '1']]);
    await step(5);
    [t1, t2] = await targets(p.id);
    expect(t1).toMatchObject({ limitState: 'RESTING' });
    const leg1 = (await legsOf(p.id)).find((l) => l.targetLevelId === 't1')!;
    expect(D(leg1.price!).eq(t1!.triggerPrice)).toBe(true);
    void t2;
  });

  it('market fallback enabled: an already executable target closes only its share at market (taker, reason recorded); the next target rests', async () => {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT, true);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    x.setBook('BTCUSDT', [['64700', '1']], [['64700.5', '1']]); // beyond t1 (≈64639.8), below t2
    await bitunixQuote('64700', '64700.5', '64700');
    await step(2);
    const p = (await openPos(idA))!;
    const [t1, t2] = await targets(p.id);
    expect(t1).toMatchObject({ status: 'DONE', execution: 'SOFTWARE', limitState: 'MARKET_FALLBACK', executionNote: expect.stringMatching(/^MARKET_FALLBACK: .*taker fee/) });
    const close = market(x).filter((o) => o.tradeSide === 'CLOSE');
    expect(close).toHaveLength(1);
    expect(close[0]!.qty).toBe(D(t1!.plannedContracts).toFixed());
    await step(3);
    expect((await targets(p.id))[1]).toMatchObject({ execution: 'EXCHANGE_LIMIT' });
    expect((await legsOf(p.id)).filter((l) => l.targetLevelId === 't2' && l.status === 'OPEN')).toHaveLength(1);
    void t2;
  });

  it('an urgent full close while legs rest: legs cancelled and confirmed first, a racing leg fill booked, then market close of what is left; no reverse position', async () => {
    const { x, p } = await openWithLegs();
    const legs = await legsOf(p.id);
    x.fillDuringCancel = '0.0005'; // the first leg fills while its cancel is processed
    await direct.db.transaction(async (tx) => {
      const [row] = await tx.select().from(schema.positions).where(eq(schema.positions.id, p.id)).for('update');
      expect(await requestExit(tx, { position: row!, reason: 'MANUAL_CLOSE', now: clock.now })).toMatchObject({ status: 'REQUESTED' });
    });
    await step(0);
    expect(x.cancels.at(-1)).toEqual({ symbol: 'BTCUSDT', orderList: legs.map((l) => ({ clientId: l.clientOrderId })) });
    const close = market(x).filter((o) => o.tradeSide === 'CLOSE');
    expect(close).toHaveLength(1);
    expect(close[0]!.qty).toBe(D(p.contracts).minus('0.0005').toFixed());
    const [after] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, p.id));
    expect(after).toMatchObject({ status: 'CLOSED', contracts: '0.000000000000' });
    expect(x.legOf('BTCUSDT', 'LONG')).toBeUndefined();
    expect(x.legOf('BTCUSDT', 'SHORT')).toBeUndefined();
    expect((await legsOf(p.id)).every((l) => ['CANCELED', 'FILLED'].includes(l.status))).toBe(true);
    const exits = await direct.db.select().from(schema.positionExits).where(eq(schema.positionExits.positionId, p.id));
    expect(exits.map((e) => e.reason).sort()).toEqual(['MANUAL_CLOSE', 'TAKE_PROFIT']);
  });

  it('rollback: with MAKER_EXECUTION off, resting legs are cancelled and their targets return to the software path', async () => {
    const { x, p } = await openWithLegs();
    process.env.MAKER_EXECUTION = 'off';
    try {
      await step(5);
      await step(2);
      expect((await legsOf(p.id)).every((l) => l.status === 'CANCELED')).toBe(true);
      expect((await targets(p.id)).map((t) => t.execution)).toEqual(['SOFTWARE', 'SOFTWARE']);
      expect(x.cancels.length).toBeGreaterThan(0);
    } finally {
      process.env.MAKER_EXECUTION = 'on';
    }
  });

  it('positionId not linked yet: nothing is sent and the targets say so; once the position sync links the leg, the legs are placed with that positionId', async () => {
    const { x, p } = await openWithLegs();
    // Rewind to "booked, but Bitunix did not list the leg yet": no legs, no positionId.
    for (const l of await legsOf(p.id)) x.confirmCancel(l.clientOrderId);
    await direct.db.update(schema.venueOrders).set({ status: 'CANCELED' }).where(eq(schema.venueOrders.positionId, p.id));
    await direct.db.update(schema.positions).set({ exchangePositionRef: null }).where(eq(schema.positions.id, p.id));
    await direct.db.update(schema.positionTargets).set({ execution: 'EXCHANGE_LIMIT', limitState: 'PLACEMENT_PENDING' }).where(eq(schema.positionTargets.positionId, p.id));
    const { scheduleTakeProfitSync } = await import('@trendpilot/db');
    await direct.db.transaction((tx) => scheduleTakeProfitSync(tx, p.id, clock.now));
    const batches = x.batches.length;
    await step(0);
    await step(3);
    expect(x.batches.length).toBe(batches);
    expect((await targets(p.id)).map((t) => [t.execution, t.limitState])).toEqual([
      ['EXCHANGE_LIMIT', 'AWAITING_POSITION_LINK'],
      ['EXCHANGE_LIMIT', 'AWAITING_POSITION_LINK']
    ]);
    // The software trigger does not close an owned target meanwhile.
    await bitunixQuote('66000', '66000.5', '66000');
    await step(1);
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
    // The Bitunix position sync links the proven leg and wakes the take-profit job.
    await bitunixQuote();
    const syncOut = await syncBitunixConnection(direct.db, (await bxConn(idA)).id, x, { now: () => clock.now });
    expect(syncOut.ok).toBe(true);
    expect(syncOut.links).toContainEqual(expect.objectContaining({ positionId: p.id, result: 'LINKED' }));
    const [linked] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, p.id));
    expect(linked!.exchangePositionRef).toBe(p.exchangePositionRef);
    await step(1);
    const live = (await legsOf(p.id)).filter((l) => l.status === 'OPEN');
    expect(live).toHaveLength(2);
    expect(x.batches.at(-1)!.orderList).toEqual(expect.arrayContaining([expect.objectContaining({ tradeSide: 'CLOSE', positionId: p.exchangePositionRef, effect: 'POST_ONLY' })]));
    expect((await targets(p.id)).map((t) => t.limitState)).toEqual(['RESTING', 'RESTING']);
  });

  it('restart: a position whose targets are owned by limit take profit but whose job was lost (no legs yet) gets its job revived by the account sync', async () => {
    const { x, p } = await openWithLegs();
    for (const l of await legsOf(p.id)) x.confirmCancel(l.clientOrderId);
    await direct.db.update(schema.venueOrders).set({ status: 'CANCELED' }).where(eq(schema.venueOrders.positionId, p.id));
    await direct.db.update(schema.jobs).set({ status: 'DEAD' }).where(and(eq(schema.jobs.kind, 'tp.limit'), eq(schema.jobs.status, 'PENDING')));
    expect(await reviveMakerJobs(direct.db, idA, clock.now)).toMatchObject({ takeProfits: 1 });
    expect(await reviveMakerJobs(direct.db, idA, clock.now)).toMatchObject({ takeProfits: 0 }); // one pending job, not two
    await step(1);
    expect((await legsOf(p.id)).filter((l) => l.status === 'OPEN')).toHaveLength(2);
  });

  it('timeout after Bitunix accepted the batch: the legs are confirmed by client ID; a leg invisible past the window is looked up again before any replacement, so no duplicate close is placed', async () => {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    const realPost = x.post.bind(x);
    x.post = async (path: string, body: Record<string, unknown>) => {
      if (path.endsWith('/batch_order')) {
        x.nextBatch = { timeout: 'AFTER_ACCEPT' };
        x.lookupHidden = true; // accepted at Bitunix, but not visible by client ID yet
      }
      return realPost(path, body);
    };
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    x.post = realPost;
    const p = (await openPos(idA))!;
    expect((await legsOf(p.id)).map((l) => l.status)).toEqual(['SUBMIT_UNCERTAIN', 'SUBMIT_UNCERTAIN']);
    expect((await targets(p.id)).map((t) => t.limitState)).toEqual(['SUBMIT_UNCONFIRMED', 'SUBMIT_UNCONFIRMED']);
    const batches = x.batches.length;
    // Past the visibility window, still invisible, and the book is unreadable this run: no replacement.
    x.bookFailures = 100;
    await step(31);
    expect((await legsOf(p.id)).map((l) => l.status)).toEqual(['NOT_AT_VENUE', 'NOT_AT_VENUE']);
    expect(x.batches.length).toBe(batches);
    // Bitunix now shows them: they are recovered, not placed again.
    x.lookupHidden = false;
    x.bookFailures = 0;
    await step(2);
    await step(2);
    expect(x.batches.length).toBe(batches);
    expect((await legsOf(p.id)).map((l) => l.status)).toEqual(['OPEN', 'OPEN']);
    expect([...x.resting.values()].filter((o) => o.tradeSide === 'CLOSE' && o.status === 'NEW')).toHaveLength(2);
    expect((await targets(p.id)).map((t) => t.limitState)).toEqual(['RESTING', 'RESTING']);
  });

  it('maker-only: a target share below the exchange minimum is shown BELOW_MINIMUM with the reason, never enlarged and never closed at market', async () => {
    // 30 % of the 0.0031 fill is 0.0009, below a 0.002 exchange minimum; 70 % (0.0022) is placeable.
    const UNEVEN = { mode: 'SPLIT', levels: [{ id: 't1', movePct: '1', closePct: '30' }, { id: 't2', movePct: '2', closePct: '70' }], allocationPct: '100' };
    const [inst] = await direct.db.select().from(schema.instruments).where(eq(schema.instruments.id, bxInstrument));
    await direct.db.update(schema.instruments).set({ minQty: '0.002' }).where(eq(schema.instruments.id, bxInstrument));
    onTestFinished(async () => {
      await direct.db.update(schema.instruments).set({ minQty: inst!.minQty }).where(eq(schema.instruments.id, bxInstrument));
    });
    await setExecution(idA, MAKER, 'MAKER_LIMIT', UNEVEN);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    const p = (await openPos(idA))!;
    const [t1, t2] = await targets(p.id);
    expect(t1).toMatchObject({ execution: 'EXCHANGE_LIMIT', limitState: 'BELOW_MINIMUM', executionNote: expect.stringMatching(/minimum.*Maker-only: not closed at market/) });
    expect(t2).toMatchObject({ limitState: 'RESTING' });
    expect((await legsOf(p.id)).filter((l) => l.targetLevelId === 't1')).toHaveLength(0);
    await bitunixQuote('64700', '64700.5', '64700');
    await step(1);
    await step(1);
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
  });

  it('LIMIT_TAKE_PROFIT=on with MAKER_EXECUTION off: market entry, then resting Post Only target legs after the confirmed fill', async () => {
    process.env.MAKER_EXECUTION = 'off';
    process.env.LIMIT_TAKE_PROFIT = 'on';
    try {
      const MARKET_ENTRY = { mode: 'MARKET', makerWaitSeconds: null, maxAdverseDeviationPct: null, repricing: { enabled: false, intervalSeconds: null, maxAttempts: null } };
      await setExecution(idA, MARKET_ENTRY, 'MAKER_LIMIT', SPLIT);
      const x = exOf(idA);
      const intent = await enter(idA);
      expect(await ordersOf(intent.id)).toHaveLength(0); // no maker entry order
      expect(market(x).filter((o) => o.tradeSide === 'OPEN')).toHaveLength(1);
      await step(1);
      const p = (await openPos(idA))!;
      const legs = (await legsOf(p.id)).filter((l) => l.status === 'OPEN');
      expect(legs).toHaveLength(2);
      // Sized from the confirmed fill and never above it.
      expect(legs.reduce((sum, l) => sum.plus(l.requestedContracts), D(0)).lte(p.contracts)).toBe(true);
      expect(legs.every((l) => l.configRevision !== null)).toBe(true);
    } finally {
      process.env.MAKER_EXECUTION = 'on';
      delete process.env.LIMIT_TAKE_PROFIT;
    }
  });

  it('evidence chain (LIMIT_TAKE_PROFIT on, MAKER_EXECUTION off, fallback off): market entry fill → positionId + quantity → separate Post Only CLOSE limits → accepted orderIds → listed in Bitunix pending orders; stop kept', async () => {
    process.env.MAKER_EXECUTION = 'off';
    process.env.LIMIT_TAKE_PROFIT = 'on';
    try {
      const MARKET_ENTRY = { mode: 'MARKET', makerWaitSeconds: null, maxAdverseDeviationPct: null, repricing: { enabled: false, intervalSeconds: null, maxAttempts: null } };
      await setExecution(idA, MARKET_ENTRY, 'MAKER_LIMIT', SPLIT);
      // Availability as the editor shows it: entry blocked on its own switch, limit take profit active.
      const sup = await call(support.GET, { path: `/x?instrumentId=${bxInstrument}&mode=LIVE`, cookie: cookies.a });
      expect(sup.body).toMatchObject({ exchange: 'BITUNIX', entry: { available: false, reason: 'MAKER_EXECUTION_OFF' }, takeProfit: { available: true, reason: null } });
      const x = exOf(idA);
      const intent = await enter(idA);
      // 1. Entry: one MARKET OPEN with the stop attached; fill confirmed from Bitunix trades.
      const entryReq = market(x).filter((o) => o.tradeSide === 'OPEN');
      expect(entryReq).toHaveLength(1);
      expect(entryReq[0]).toMatchObject({ side: 'BUY', orderType: 'MARKET' });
      expect(entryReq[0]!.slPrice).toBeTruthy();
      expect(await ordersOf(intent.id)).toHaveLength(0); // no maker entry order
      await step(1);
      const fills = await direct.db.select().from(schema.fills).where(eq(schema.fills.intentId, intent.id));
      expect(fills.length).toBeGreaterThan(0);
      // 2. Position: confirmed Bitunix positionId and filled quantity.
      const p = (await openPos(idA))!;
      expect(p.exchangePositionRef).toBeTruthy();
      expect(p.protectionStatus).toBe('PROTECTED');
      const filled = fills.reduce((sum, f) => sum.plus(f.contracts), D(0));
      expect(D(p.contracts).eq(filled)).toBe(true);
      // 3. Separate closing-limit request(s): BUY + CLOSE + positionId, LIMIT, POST_ONLY, never above the position.
      const closeReqs: Record<string, unknown>[] = [...x.batches.flatMap((b) => (b.orderList as Record<string, unknown>[]).map((c) => ({ ...c, symbol: b.symbol }))), ...x.limitPosts.filter((o) => o.tradeSide === 'CLOSE')];
      expect(closeReqs).toHaveLength(2);
      for (const c of closeReqs) expect(c).toMatchObject({ side: 'BUY', tradeSide: 'CLOSE', positionId: p.exchangePositionRef, orderType: 'LIMIT', effect: 'POST_ONLY' });
      expect(closeReqs.reduce((sum, c) => sum.plus(String(c.qty)), D(0)).lte(p.contracts)).toBe(true);
      expect(closeReqs.every((c) => D(String(c.price)).gt(p.avgEntryPrice))).toBe(true); // Long targets above entry
      // 4. Accepted: each leg stored with the orderId Bitunix returned.
      const legs = (await legsOf(p.id)).filter((l) => l.purpose === 'TP_LIMIT');
      expect(legs.map((l) => l.status)).toEqual(['OPEN', 'OPEN']);
      expect(legs.every((l) => !!l.exchangeOrderId && l.postOnly)).toBe(true);
      expect((await targets(p.id)).map((t) => t.limitState)).toEqual(['RESTING', 'RESTING']);
      // 5. Found in Bitunix pending orders (production parser), resting NEW.
      const pending = (await readPendingOrders(x)).items;
      for (const l of legs) expect(pending.find((o) => o.orderId === l.exchangeOrderId)).toMatchObject({ clientId: l.clientOrderId, orderType: 'LIMIT', status: 'NEW' });
      // Stop protection unchanged; no market close, no fallback.
      expect(market(x).filter((o) => o.tradeSide === 'CLOSE')).toHaveLength(0);
      expect((await openPos(idA))!.protectionStatus).toBe('PROTECTED');
      if (process.env.TP_EVIDENCE_OUT) {
        const raw = (await x.get<{ orderList: Record<string, unknown>[] }>('/api/v1/futures/trade/get_pending_orders', { symbol: 'BTCUSDT' })).orderList;
        writeFileSync(
          process.env.TP_EVIDENCE_OUT,
          JSON.stringify(
            {
              environment: 'MOCK Bitunix exchange (apps/web/test/bitunixMakerMock.ts); no real order sent',
              flags: { MAKER_EXECUTION: 'off', LIMIT_TAKE_PROFIT: 'on', marketFallback: false },
              availability: sup.body,
              entryRequest: entryReq.map(({ clientId: _c, ...o }) => o),
              entryFills: fills.map((f) => ({ exchangeFillId: f.exchangeFillId, side: f.side, contracts: f.contracts, price: f.price, fee: f.fee, takerContracts: f.takerContracts })),
              position: { positionId: p.exchangePositionRef, contracts: p.contracts, avgEntryPrice: p.avgEntryPrice, stopPrice: p.stopPrice, protectionStatus: p.protectionStatus },
              closingLimitRequests: closeReqs,
              acceptedLegs: legs.map((l) => ({ target: l.targetLevelId, clientOrderId: l.clientOrderId, exchangeOrderId: l.exchangeOrderId, price: l.price, qty: l.requestedContracts, status: l.status })),
              pendingOrdersOnExchange: raw.filter((o) => legs.some((l) => l.exchangeOrderId === o.orderId))
            },
            null,
            2
          )
        );
      }
    } finally {
      process.env.MAKER_EXECUTION = 'on';
      delete process.env.LIMIT_TAKE_PROFIT;
    }
  });

  it('a partial close needing reserved quantity first cancels the legs (racing fills booked); the legs are then re-sized so they never exceed the remaining position', async () => {
    const { x, p } = await openWithLegs();
    const part = D(p.contracts).div(3).toDecimalPlaces(4, Decimal.ROUND_DOWN).toFixed();
    await direct.db.transaction(async (tx) => {
      const [row] = await tx.select().from(schema.positions).where(eq(schema.positions.id, p.id)).for('update');
      expect(await requestExit(tx, { position: row!, reason: 'MANUAL_CLOSE', now: clock.now, contracts: part })).toMatchObject({ status: 'REQUESTED' });
    });
    await step(0);
    expect(x.cancels.length).toBeGreaterThan(0);
    expect(market(x).filter((o) => o.tradeSide === 'CLOSE').map((o) => o.qty)).toEqual([part]);
    for (let i = 0; i < 3; i++) await step(2);
    const [after] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, p.id));
    const live = (await legsOf(p.id)).filter((l) => ['OPEN', 'PARTIALLY_FILLED', 'PENDING_SUBMIT', 'SUBMIT_UNCERTAIN'].includes(l.status));
    expect(live.length).toBeGreaterThan(0);
    expect(live.reduce((sum, l) => sum.plus(D(l.requestedContracts).minus(l.filledContracts)), D(0)).lte(after!.contracts)).toBe(true);
    // Exchange view agrees: resting CLOSE quantity ≤ the leg.
    const resting = [...x.resting.values()].filter((o) => o.tradeSide === 'CLOSE' && ['NEW', 'PART_FILLED'].includes(o.status));
    expect(resting.reduce((sum, o) => sum.plus(D(o.qty).minus(o.tradeQty)), D(0)).lte(x.legOf('BTCUSDT', 'LONG')!.qty)).toBe(true);
  });

  it('duplicate and out-of-order wake-ups (private pushes, nudges) never duplicate legs', async () => {
    const { x, p } = await openWithLegs();
    const { scheduleTakeProfitSync } = await import('@trendpilot/db');
    const batches = x.batches.length;
    for (let i = 0; i < 5; i++) await direct.db.transaction((tx) => scheduleTakeProfitSync(tx, p.id, clock.now));
    await step(0);
    await step(1);
    await step(6);
    expect(x.batches.length).toBe(batches);
    expect((await legsOf(p.id)).filter((l) => l.status === 'OPEN')).toHaveLength(2);
  });

  it('settings: the market fallback is a separate opt-in valid only with limit take profit', async () => {
    const [b] = await direct.db.select().from(schema.orderBlocks).where(eq(schema.orderBlocks.id, blockOf[idA]!));
    const { executionSettingsSchema } = await import('@trendpilot/domain');
    expect(executionSettingsSchema.safeParse({ entry: MAKER, takeProfit: { mode: 'MARKET', marketFallback: true } }).success).toBe(false);
    expect(executionSettingsSchema.safeParse({ entry: MAKER, takeProfit: { mode: 'MAKER_LIMIT', marketFallback: true } }).success).toBe(true);
    expect(executionSettingsSchema.parse({ entry: MAKER, takeProfit: { mode: 'MAKER_LIMIT' } }).takeProfit.marketFallback).toBeUndefined();
    void b;
  });

  it('closed outside the target legs (stop on the exchange): the leftover legs are cancelled by client ID during cleanup', async () => {
    const { x, p } = await openWithLegs();
    const legs = await legsOf(p.id);
    // TrendPilot records the close (as the sync would) → the take-profit job cleans up.
    await direct.db.update(schema.positions).set({ status: 'CLOSED', contracts: '0' }).where(eq(schema.positions.id, p.id));
    await direct.db.transaction(async (tx) => {
      const { scheduleTakeProfitSync } = await import('@trendpilot/db');
      await scheduleTakeProfitSync(tx, p.id, clock.now);
    });
    await step(0);
    expect(x.cancels.at(-1)).toEqual({ symbol: 'BTCUSDT', orderList: legs.map((l) => ({ clientId: l.clientOrderId })) });
    await step(2);
    expect((await legsOf(p.id)).every((l) => l.status === 'CANCELED')).toBe(true);
  });
});

/* ───────────── Execution evidence (what the investor sees): the XAGUSDT 30 Nov report ───────────── */

describe('execution evidence and investor display', () => {
  const SPLIT3 = { mode: 'SPLIT', levels: [{ id: 'tp1', movePct: '0.3', closePct: '25' }, { id: 'tp2', movePct: '0.4', closePct: '25' }, { id: 'tp3', movePct: '0.5', closePct: '50' }], allocationPct: '100' };
  const trade = async (positionId: string, cookie = cookies.a) => call(tradeRoute.GET, { path: '/x', cookie, params: { id: positionId } });
  const setCapability = (capability: string, state: string) => call(capabilities.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { capability, state, evidence: 'test: mocked exchange' } });

  it('maker entry fills, then all three fixed TP closing limits are placed at once (one batch), each pending only with an exchange order ID', async () => {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT3);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    const p = (await openPos(idA))!;
    const legs = await legsOf(p.id);
    expect(legs.map((l) => [l.targetLevelId, l.status, l.action, l.postOnly])).toEqual([
      ['tp1', 'OPEN', 'CLOSE', true],
      ['tp2', 'OPEN', 'CLOSE', true],
      ['tp3', 'OPEN', 'CLOSE', true]
    ]);
    expect(legs.every((l) => l.exchangeOrderId)).toBe(true);
    expect(x.batches).toHaveLength(1); // placed together right after the entry, not when price reaches them
    expect(x.batches[0]!.orderList).toHaveLength(3);
    expect(legs.reduce((s, l) => s.plus(l.requestedContracts), D(0)).lte(p.contracts)).toBe(true);
    const t = (await trade(p.id)).body;
    expect(t.execution.entry).toMatchObject({ requested: 'MAKER_FIRST', outcome: 'MAKER_LIMIT_FILL', fee: { source: 'EXCHANGE_TRADES' }, liquidity: { classification: 'MAKER' } });
    expect(t.execution.takeProfit).toMatchObject({ requested: 'MAKER_LIMIT' });
    expect(t.execution.takeProfit.targets.map((y: any) => [y.levelId, y.exchange.state, y.exchange.orderId === legs.find((l) => l.targetLevelId === y.levelId)!.exchangeOrderId])).toEqual([
      ['tp1', 'PENDING', true],
      ['tp2', 'PENDING', true],
      ['tp3', 'PENDING', true]
    ]);
    expect(t.execution.takeProfit.targets.every((y: any) => /^Resting on Bitunix · order /.test(y.label) && y.exchangeConfirmed === true)).toBe(true);
    // Another investor cannot read this position or its legs.
    expect((await trade(p.id, cookies.b)).status).toBe(404);
  });

  it('a submission whose acceptance is not confirmed is shown as submitted, never as pending at the exchange', async () => {
    await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT3);
    const x = exOf(idA);
    const intent = await enter(idA);
    const [limit] = await ordersOf(intent.id);
    const realPost = x.post.bind(x);
    x.post = async (path: string, body: Record<string, unknown>) => {
      if (path.endsWith('/batch_order')) x.nextBatch = { timeout: 'BEFORE_ACCEPT' };
      return realPost(path, body);
    };
    x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
    await step(2);
    x.post = realPost;
    const p = (await openPos(idA))!;
    expect((await legsOf(p.id)).map((l) => l.status)).toEqual(['SUBMIT_UNCERTAIN', 'SUBMIT_UNCERTAIN', 'SUBMIT_UNCERTAIN']);
    const t = (await trade(p.id)).body;
    expect(t.execution.takeProfit.targets.map((y: any) => y.exchange.state)).toEqual(['SUBMITTING', 'SUBMITTING', 'SUBMITTING']);
    expect(t.execution.takeProfit.targets.every((y: any) => y.limitState === 'SUBMIT_UNCONFIRMED' && y.exchangeConfirmed === false && y.label === 'Submitted — waiting for Bitunix to confirm')).toBe(true);
  });

  it('limit TP requested but not verified (the 30 Nov XAGUSDT case): no closing order is sent, targets stay software and say why', async () => {
    expect((await setCapability('BITUNIX_LIMIT_TP_COEXISTENCE', 'PENDING')).status).toBe(200);
    try {
      await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT3);
      const x = exOf(idA);
      const intent = await enter(idA);
      const [limit] = await ordersOf(intent.id);
      x.fillResting(limit!.clientOrderId, D(intent.contracts).toFixed());
      await step(2);
      await step(6);
      const p = (await openPos(idA))!;
      expect(x.batches).toHaveLength(0);
      expect(await legsOf(p.id)).toHaveLength(0);
      const ts = await targets(p.id);
      expect(ts.every((t) => t.execution === 'SOFTWARE' && t.executionNote === 'limit take profit unavailable (CAPABILITY_UNVERIFIED:BITUNIX_LIMIT_TP_COEXISTENCE)')).toBe(true);
      expect((await latestIntent(idA)).executionDecision).toMatchObject({ requested: { entry: 'MAKER_FIRST', takeProfit: 'MAKER_LIMIT' }, used: 'MAKER_FIRST', takeProfitAvailable: false, takeProfitReason: 'CAPABILITY_UNVERIFIED:BITUNIX_LIMIT_TP_COEXISTENCE' });
      const t = (await trade(p.id)).body;
      expect(t.execution.takeProfit).toMatchObject({ requested: 'MAKER_LIMIT', availableAtEntry: false, unavailableReason: 'CAPABILITY_UNVERIFIED:BITUNIX_LIMIT_TP_COEXISTENCE' });
      expect(t.execution.takeProfit.targets.map((y: any) => y.exchange.state)).toEqual(['NONE', 'NONE', 'NONE']);
      expect(t.execution.takeProfit.targets.every((y: any) => y.label.startsWith('Software target'))).toBe(true);
    } finally {
      expect((await setCapability('BITUNIX_LIMIT_TP_COEXISTENCE', 'PILOT_ACCEPTED')).status).toBe(200);
    }
  });

  it('flag off: the entry is a market order with the reason, and the exchange-reported fee and taker label are kept as evidence', async () => {
    process.env.MAKER_EXECUTION = 'off';
    try {
      await setExecution(idA, MAKER, 'MAKER_LIMIT', SPLIT3);
      const x = exOf(idA);
      const intent = await enter(idA);
      expect(x.limitPosts).toHaveLength(0);
      expect(await latestIntent(idA)).toMatchObject({ executionDecision: { used: 'MARKET', reason: 'MAKER_EXECUTION_OFF', takeProfitAvailable: false, takeProfitReason: 'LIMIT_TAKE_PROFIT_OFF' } });
      const [f] = await direct.db.select().from(schema.fills).where(eq(schema.fills.intentId, intent.id));
      expect(f).toMatchObject({ feeSource: 'EXCHANGE_TRADES', makerContracts: '0.000000000000', takerContracts: D(intent.contracts).toFixed(12) });
      const p = (await openPos(idA))!;
      const t = (await trade(p.id)).body;
      expect(t.execution.entry).toMatchObject({ requested: 'MAKER_FIRST', outcome: 'MARKET', reason: 'MAKER_EXECUTION_OFF', fee: { source: 'EXCHANGE_TRADES', amount: D(f!.fee).toFixed() }, liquidity: { classification: 'TAKER' } });
      expect(t.marketData.execution).toBe('LIVE_EXCHANGE');
    } finally {
      process.env.MAKER_EXECUTION = 'on';
    }
  });

  it('no fill → market fallback, and partial fill → mixed, are reported as such', async () => {
    const x = exOf(idA);
    await enter(idA);
    await step(46);
    await settle();
    const p1 = (await openPos(idA))!;
    expect((await trade(p1.id)).body.execution.entry).toMatchObject({ outcome: 'MARKET_FALLBACK', liquidity: { classification: 'TAKER' } });
    await flat();
    await setExecution(idA, MAKER);
    const i2 = await enter(idA);
    const [limit] = await ordersOf(i2.id);
    x.fillResting(limit!.clientOrderId, '0.001');
    await step(46);
    await settle();
    const p2 = (await openPos(idA))!;
    expect((await trade(p2.id)).body.execution.entry).toMatchObject({ outcome: 'MIXED', liquidity: { classification: 'MIXED' } });
  });
});
