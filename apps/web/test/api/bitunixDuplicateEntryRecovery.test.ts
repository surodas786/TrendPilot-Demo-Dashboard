// 7 Dec 2026 incident (Bitunix XAGUSDT, Hedge mode, two investors): one TrendPilot entry was sent
// three times under the same clientId because get_order_detail by clientId stayed empty for ~2
// minutes while the private WebSocket had already pushed the order as FILLED; Bitunix accepted each
// repeat. One investor's three orders merged into one leg (TrendPilot position then OPEN with 0
// contracts forever); the other's became three SHORT legs (position never linked, every close
// refused as ambiguous, exchange-side closes never reconciled).
//
// Reproduced through the REAL flow (Live gates, reservation, paper.submit / paper.close jobs, Bitunix
// venue, private sync, close API, recovery tool) against a MOCKED Bitunix exchange. No real order is
// ever sent: MockBitunixExchange records every place_order it receives.
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyBitunixEvent,
  applyBitunixRecovery,
  assessLiveReconciliation,
  BitunixQuoteWriter,
  closeOutcome,
  evaluateAndReserveEntry,
  getMyDashboard,
  ExchangePriceCache,
  installBitunixTestSeam,
  installLiveTestSeam,
  listMyHoldings,
  parseBitunixPrivateFrame,
  planBitunixRecovery,
  requestExit,
  schema,
  syncBitunixConnection,
  type ConnectionRow
} from '@trendpilot/db';
import { Decimal } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as conn from '@/app/v1/me/exchange-connection/route';
import * as activate from '@/app/v1/me/live/activate/route';
import * as closePos from '@/app/v1/me/positions/[id]/close/route';
import * as command from '@/app/v1/me/commands/[id]/route';
import * as trades from '@/app/v1/me/trades/[id]/route';
import * as bitunixInstrument from '@/app/v1/admin/instruments/bitunix/route';
import * as approve from '@/app/v1/admin/live/connections/[id]/approve/route';
import * as capabilities from '@/app/v1/admin/live/capabilities/route';
import * as contracts from '@/app/v1/admin/live/contracts/[id]/route';
import * as platform from '@/app/v1/admin/live/platform/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, teardown, userId, USERS } from '../helpers';
import { MockBitunixExchange } from '../bitunixOrderMock';
import { MockMexc } from '../mexcMock';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, openFromAlert, plus, publishVersion } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const D = (v: Decimal.Value) => new Decimal(v);
const LIMITS = { maxOrderContracts: '1', maxOrderNotionalUsdt: '500', maxLeverage: 10, maxExposureUsdt: '1000' };
const FAST = { lookup: { attempts: 1, delayMs: 0 }, confirm: { attempts: 2, delayMs: 0 } };
const exch: Record<string, MockBitunixExchange> = {};
const exOf = (ownerId: string) => (exch[ownerId] ??= new MockBitunixExchange());
const mexc = new MockMexc();
const cache = new ExchangePriceCache();
let idA: string;
let idB: string;
let bxInstrument: string;
let blockA: string;
let versionId: string;
let bar = new Date('2026-12-07T09:15:00Z');

const bxConn = async (ownerId: string): Promise<ConnectionRow> => (await direct.db.select().from(schema.exchangeConnections).where(and(eq(schema.exchangeConnections.ownerId, ownerId), eq(schema.exchangeConnections.exchange, 'BITUNIX'))))[0]!;
const bxAccount = async (ownerId: string) => (await direct.db.select().from(schema.paperAccounts).where(eq(schema.paperAccounts.ownerId, ownerId))).find((a) => a.mode === 'LIVE' && a.exchange === 'BITUNIX')!;
const intent = async (id: string) => (await direct.db.select().from(schema.orderIntents).where(eq(schema.orderIntents.id, id)))[0]!;
const position = async (id: string) => (await direct.db.select().from(schema.positions).where(eq(schema.positions.id, id)))[0]!;
const openPositions = async (ownerId = idA) => (await direct.db.select().from(schema.positions).where(and(eq(schema.positions.ownerId, ownerId), eq(schema.positions.mode, 'LIVE')))).filter((p) => p.status === 'OPEN');
const exitsOf = async (positionId: string) => direct.db.select().from(schema.positionExits).where(eq(schema.positionExits.positionId, positionId));
const jobOf = async (kind: string, intentId: string) => (await direct.db.select().from(schema.jobs).where(eq(schema.jobs.dedupeKey, `${kind}:${intentId}`)))[0];
const sync = async (ownerId = idA) => syncBitunixConnection(direct.db, (await bxConn(ownerId)).id, exOf(ownerId), { now: () => clock.now, intents: FAST });
const postsFor = (ownerId: string, clientId?: string) => exOf(ownerId).posts.filter((p) => !clientId || p.clientId === clientId);
const unhalt = async (ownerId = idA) => direct.db.update(schema.exchangeConnections).set({ entriesHalted: false, haltReason: null }).where(eq(schema.exchangeConnections.id, (await bxConn(ownerId)).id));

function orderFrame(ownerId: string, clientId: string, status: string) {
  const o = exOf(ownerId).orders.get(clientId)!;
  const iso = (ms: number) => new Date(ms).toISOString();
  return parseBitunixPrivateFrame(
    { ch: 'order', ts: o.mtime, data: { event: 'UPDATE', orderId: o.orderId, clientId, symbol: o.symbol, side: o.side, type: 'MARKET', qty: o.qty, dealAmount: o.tradeQty, averagePrice: o.price, fee: '0.01', orderStatus: status, ctime: iso(o.ctime), mtime: iso(o.mtime), positionMode: 'HEDGE' } },
    clock.now,
    () => 1
  )[0]!;
}

async function bitunixQuote(mark = '64000') {
  const at = clock.now;
  cache.putBook('BITUNIX', 'BTCUSDT', { bid: D(mark).minus('0.1').toFixed(), ask: D(mark).plus('0.1').toFixed(), last: mark, exchangeTimeMs: at.getTime(), receivedAt: at });
  cache.putMark('BITUNIX', 'BTCUSDT', { mark, index: mark, exchangeTimeMs: at.getTime(), receivedAt: at });
  const w = new BitunixQuoteWriter(direct.db, cache, { minIntervalMs: 0 });
  await w.refresh();
  await w.onUpdate('BTCUSDT', at);
}

/** A new alert bar, a fresh quote, then the real entry evaluation (reservation + paper.submit job) for A. */
async function enter(side: 'LONG' | 'SHORT'): Promise<string> {
  // Time only moves forward (tests advance the clock): the next bar starts after the current time.
  while (bar.getTime() + M15 <= clock.now.getTime()) bar = new Date(bar.getTime() + M15);
  bar = new Date(bar.getTime() + M15);
  clock.now = plus(new Date(bar.getTime() + M15), 3);
  setTestClock(() => clock.now);
  for (const x of Object.values(exch)) x.nowMs = () => clock.now.getTime();
  expect(await deliver(side === 'SHORT' ? 'BEARISH_FLIP' : 'BULLISH_FLIP', bar, '64000.0')).toBe(202);
  await drain(clock.now);
  await bitunixQuote();
  const [event] = await direct.db.select().from(schema.signalEvents).orderBy(desc(schema.signalEvents.receivedAt)).limit(1);
  const [block] = await direct.db.select().from(schema.orderBlocks).where(eq(schema.orderBlocks.id, blockA));
  const [version] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, versionId));
  const out = await direct.db.transaction((tx) => evaluateAndReserveEntry(tx, { event: event!, block: block!, version: version!, side, now: clock.now }));
  expect(out).toMatchObject({ status: 'ENTRY_APPROVED' });
  return out.intentId!;
}

/** Advances the clock and runs due jobs (quote refreshed so the Live guard sees a fresh price). */
async function tick(seconds: number) {
  clock.now = plus(clock.now, seconds);
  await bitunixQuote();
  await drain(clock.now);
}

/** A flat Bitunix account and no open TrendPilot position for A (closed on "Bitunix" + synced). */
async function flatten() {
  const x = exOf(idA);
  for (const leg of [...x.positions.values()]) x.closeLegManually(leg.positionId, { price: x.fillPrice.BTCUSDT! });
  await tick(5);
  expect((await sync()).ok).toBe(true);
  for (const p of await openPositions()) await direct.db.update(schema.positions).set({ status: 'CLOSED', closedAt: clock.now, contracts: '0', marginUsdt: '0' }).where(eq(schema.positions.id, p.id)); // test cleanup only
  x.acceptsDuplicateClientIds = false;
  x.separateLegs = false;
  x.clientLookupLag = 0;
  await unhalt();
}

beforeAll(async () => {
  await openFromAlert({ a: null, b: null });
  idA = await userId(A);
  idB = await userId(B);
  mexc.positionMode = 2;
  installLiveTestSeam({ requesterFor: () => mexc, bitunixRequesterFor: (c) => exOf(c.ownerId), transportEnabled: true, confirm: { attempts: 2, delayMs: 0 } });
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
  for (const c of ['OPEN_WITH_ATTACHED_STOP', 'REDUCE_ONLY_CLOSE', 'STOP_RESIZE_AFTER_PARTIAL_CLOSE', 'CANCEL_STOP', 'BITUNIX_OPEN_WITH_ATTACHED_STOP', 'BITUNIX_HEDGE_CLOSE_BY_POSITION'])
    expect((await call(capabilities.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { capability: c, state: 'PILOT_ACCEPTED', evidence: 'test: mocked exchange' } })).status).toBe(200);
  expect((await call(platform.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { enabled: true, note: 'test' } })).status).toBe(200);
  for (const [who, key] of [['a', 'bitunix-key-A-1111'], ['b', 'bitunix-key-B-2222']] as const)
    expect((await call(conn.PUT, { method: 'PUT', cookie: cookies[who], body: { exchange: 'BITUNIX', accountRef: `bx-${who}`, apiKey: key, secretKey: `${key}-secret` } })).body.connection).toMatchObject({ status: 'VERIFIED', positionMode: 'HEDGE' });
  expect((await call(approve.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: (await bxConn(idA)).id }, body: LIMITS })).status).toBe(200);
  expect((await call(activate.POST, { method: 'POST', path: '/v1/me/live/activate?exchange=BITUNIX', cookie: cookies.a })).status).toBe(200);
  expect((await sync()).ok).toBe(true);
  expect((await sync(idB)).ok).toBe(true);
  const created = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.a, body: blockBody({ instrumentId: bxInstrument, strategyVersionId: versionId, mode: 'LIVE', orderCostUsdt: '20', leverage: 10, weekdays: ALL_DAYS }) });
  expect(created.status).toBe(201);
  blockA = created.body.id;
  expect((await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies.a, params: { id: blockA }, ifMatch: created.body.revision })).status).toBe(200);
});
beforeEach(() => {
  for (const x of Object.values(exch)) {
    x.next = {};
    x.detailFailures = 0;
  }
});
afterAll(async () => {
  installLiveTestSeam(null);
  installBitunixTestSeam(null);
  setTestClock(null);
  await teardown();
});

describe('root cause: an uncertain Bitunix entry is never sent again', () => {
  it('response lost + by-clientId reads lagging + Bitunix accepting repeats (7 Dec 2026): one order, confirmed by the pushed order ID', async () => {
    const x = exOf(idA);
    x.acceptsDuplicateClientIds = true; // as production Bitunix: no 30042 for a repeated clientId
    const id = await enter('SHORT');
    const clientId = (await intent(id)).clientOrderId;
    x.clientLookupLag = 1_000; // get_order_detail by clientId: "not found" (production: ~135 s)
    x.next = { timeout: 'AFTER_ACCEPT' };
    await drain(clock.now);
    expect(await intent(id)).toMatchObject({ state: 'SUBMITTING' });
    expect(postsFor(idA, clientId)).toHaveLength(1);
    // The private WebSocket pushes the order as FILLED: TrendPilot learns the Bitunix order ID.
    const orderId = x.orders.get(clientId)!.orderId;
    await applyBitunixEvent(direct.db, await bxConn(idA), orderFrame(idA, clientId, 'FILLED'));
    expect(await intent(id)).toMatchObject({ state: 'SUBMITTING', exchangeOrderId: orderId });
    // Past the 30 s grace (the moments production resent at +44 s and +77 s): looked up by order ID, never resent.
    await tick(44);
    await tick(33);
    expect(postsFor(idA, clientId)).toHaveLength(1);
    expect(x.allOrders.filter((o) => o.clientId === clientId)).toHaveLength(1);
    const done = await intent(id);
    expect(done).toMatchObject({ state: 'FILLED', exchangeOrderId: orderId });
    const [p] = await openPositions();
    expect(p).toMatchObject({ side: 'SHORT', contracts: done.contracts, exchangePositionRef: x.orders.get(clientId)!.positionId });
    // The REST sync and a repeated push afterwards change nothing (idempotent across REST and WS).
    expect((await sync()).ok).toBe(true);
    await applyBitunixEvent(direct.db, await bxConn(idA), orderFrame(idA, clientId, 'FILLED'));
    expect(await openPositions()).toHaveLength(1);
    expect((await direct.db.select().from(schema.fills).where(eq(schema.fills.intentId, id))).length).toBe(1);
    await flatten();
  });

  it('no evidence at all while reads lag: the job waits without spending attempts and without resending, then confirms', async () => {
    const x = exOf(idA);
    x.acceptsDuplicateClientIds = true;
    const id = await enter('SHORT');
    const clientId = (await intent(id)).clientOrderId;
    x.clientLookupLag = 1_000;
    x.next = { timeout: 'AFTER_ACCEPT' };
    await drain(clock.now);
    for (let s = 0; s < 18; s++) await tick(10); // 3 minutes of lag, re-checked every 10 s
    expect(postsFor(idA, clientId)).toHaveLength(1);
    const waiting = await intent(id);
    expect(waiting.state).toBe('SUBMITTING');
    expect(waiting.lastReconcileNote).toMatch(/AWAITING_EXCHANGE.*never resent/);
    const job = await jobOf('paper.submit', id);
    expect(job!.status).toBe('PENDING');
    expect(job!.attempts).toBeLessThan(job!.maxAttempts); // never exhausted → never DEAD
    // While it waits, the close button reports a pending (not closed) state and the monitor flags it after 5 min.
    x.clientLookupLag = 0; // Bitunix catches up
    await tick(10);
    expect(await intent(id)).toMatchObject({ state: 'FILLED' });
    expect(postsFor(idA, clientId)).toHaveLength(1);
    await flatten();
  });
});

describe('closing: the position, not the whole leg, decides', () => {
  it('shared leg (merged duplicates): a fully filled close closes the position; the rest of the leg is reported, not adopted', async () => {
    const x = exOf(idA);
    const id = await enter('SHORT');
    await drain(clock.now);
    const [p] = await openPositions();
    expect(p!.exchangePositionRef).toBeTruthy();
    // Exposure on the same leg that no TrendPilot position manages (production: 4.366 from two repeats).
    const leg = x.positions.get(p!.exchangePositionRef!)!;
    leg.qty = D(leg.qty).times(3).toFixed();
    await direct.db.transaction((tx) => requestExit(tx, { position: p!, reason: 'MANUAL_CLOSE', now: clock.now }));
    await drain(clock.now);
    const closed = await position(p!.id);
    expect(closed).toMatchObject({ status: 'CLOSED', contracts: '0.000000000000' });
    expect(closed.exitNotice).toMatch(/no TrendPilot position manages/);
    expect(D(leg.qty).gt(0)).toBe(true); // TrendPilot sent only its own quantity
    const closeIntent = (await direct.db.select().from(schema.orderIntents).where(and(eq(schema.orderIntents.positionId, p!.id), eq(schema.orderIntents.kind, 'CLOSE'))))[0]!;
    expect(D(postsFor(idA, closeIntent.clientOrderId)[0]!.qty as string).eq(p!.contracts)).toBe(true);
    // The monitor sees the leftover exposure.
    expect((await sync()).ok).toBe(true);
    const health = await assessLiveReconciliation(direct.db, clock.now, { ownerId: idA });
    expect(health.issues.find((i) => i.code === 'QUANTITY_MISMATCH')?.detail).toMatch(/exposure no TrendPilot position manages/);
    void id;
    await flatten();
  });

  it('separate legs per order + an unrelated Long: the entry links its own leg by trade evidence; a manual close touches only that leg', async () => {
    const x = exOf(idA);
    x.separateLegs = true;
    // Two SHORT legs already on the account (production: duplicated entries) and a LONG leg.
    const other = { positionId: '711111111111', symbol: 'BTCUSDT', side: 'SHORT' as const, qty: '0.0031', avgOpenPrice: '64000', ctime: clock.now.getTime(), mtime: clock.now.getTime() };
    const long = { positionId: '722222222222', symbol: 'BTCUSDT', side: 'LONG' as const, qty: '0.0050', avgOpenPrice: '64000', ctime: clock.now.getTime(), mtime: clock.now.getTime() };
    x.positions.set(other.positionId, other);
    x.positions.set(long.positionId, long);
    const id = await enter('SHORT');
    await drain(clock.now);
    const clientId = (await intent(id)).clientOrderId;
    const own = x.orders.get(clientId)!.positionId!;
    expect(own).not.toBe(other.positionId);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    expect(p!.exchangePositionRef).toBe(own); // not the other SHORT leg, not "unknown"
    // Investor closes from TrendPilot: the close names the leg; the other SHORT and the LONG stay as they were.
    const r = await call(closePos.POST, { method: 'POST', path: '/x', cookie: cookies.a, params: { id: p!.id }, headers: { 'idempotency-key': 'close-own-leg-1' } });
    expect(r.status).toBe(202);
    await drain(clock.now);
    const ci = await intent(r.body.commandId);
    expect(postsFor(idA, ci.clientOrderId)[0]).toMatchObject({ positionId: own, side: 'SELL', tradeSide: 'CLOSE' });
    expect(x.positions.get(other.positionId)!.qty).toBe('0.0031');
    expect(x.positions.get(long.positionId)!.qty).toBe('0.0050');
    expect(await position(p!.id)).toMatchObject({ status: 'CLOSED' });
    const c = await call(command.GET, { method: 'GET', path: '/x', cookie: cookies.a, params: { id: r.body.commandId } });
    expect(c.body).toMatchObject({ reference: ci.clientOrderId, exchangeOrderId: expect.any(String), outcome: { phase: 'CONFIRMED_FLAT' } });
    // Investor B cannot see A's command (isolation).
    expect((await call(command.GET, { method: 'GET', path: '/x', cookie: cookies.b, params: { id: r.body.commandId } })).status).toBe(404);
    await flatten();
  });

  it('a stale position reference is refused before sending and never closes a newer leg', async () => {
    const x = exOf(idA);
    const id = await enter('LONG');
    await drain(clock.now);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    const current = p!.exchangePositionRef!;
    await direct.db.update(schema.positions).set({ exchangePositionRef: '799999999999' }).where(eq(schema.positions.id, p!.id)); // an older, closed leg
    const before = x.posts.length;
    const r = await call(closePos.POST, { method: 'POST', path: '/x', cookie: cookies.a, params: { id: p!.id }, headers: { 'idempotency-key': 'close-stale-ref-1' } });
    expect(r.status).toBe(202);
    await drain(clock.now);
    expect(x.posts.length).toBe(before); // nothing sent
    expect(x.positions.get(current)!.qty).not.toBe('0');
    const c = await call(command.GET, { method: 'GET', path: '/x', cookie: cookies.a, params: { id: r.body.commandId } });
    expect(c.body.outcome).toMatchObject({ phase: 'REJECTED', sentToExchange: false });
    expect(c.body.outcome.message).toMatch(/no open position/i);
    await direct.db.update(schema.positions).set({ exchangePositionRef: current, exitHaltedAt: null, exitHaltReason: null, exitHaltIntentId: null }).where(eq(schema.positions.id, p!.id));
    await flatten();
  });
});

describe('closed on Bitunix by the investor', () => {
  it('flat with fills not listed yet: Closed with fills pending (nothing estimated), then the real fill is booked once', async () => {
    const x = exOf(idA);
    const id = await enter('LONG');
    await drain(clock.now);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    const acct0 = await bxAccount(idA);
    const manual = x.closeLegManually(p!.exchangePositionRef!, { price: '64100', fee: '0.12', listTrades: false });
    await tick(5);
    expect((await sync()).ok).toBe(true);
    const pending = await position(p!.id);
    expect(pending).toMatchObject({ status: 'CLOSED', exchangeCloseState: 'FILLS_PENDING', contracts: '0.000000000000', closeReason: 'EXTERNAL_CLOSE' });
    expect(await exitsOf(p!.id)).toHaveLength(0); // no invented price, fee or P&L
    expect(pending.realizedPnlUsdt).toBe(p!.realizedPnlUsdt);
    expect(D((await bxAccount(idA)).positionMargin).lt(acct0.positionMargin)).toBe(true); // margin released
    // Bitunix lists the trade: booked with Bitunix's price, fee and P&L; a repeated sync adds nothing.
    x.trades.push({ tradeId: '888000000001', orderId: manual.orderId, positionId: p!.exchangePositionRef!, symbol: 'BTCUSDT', side: 'SELL', qty: p!.contracts.replace(/0+$/, ''), price: '64100', fee: '0.12', realizedPNL: '0.31', reduceOnly: true, clientId: manual.clientId, ctime: clock.now.getTime() });
    await tick(5);
    expect((await sync()).ok).toBe(true);
    expect((await sync()).ok).toBe(true);
    const ex = await exitsOf(p!.id);
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ exchangeFillId: `bitunix:${manual.orderId}`, reason: 'EXTERNAL_CLOSE' });
    expect(D(ex[0]!.price).eq('64100')).toBe(true);
    expect(D(ex[0]!.fee).eq('0.12')).toBe(true);
    expect(D(ex[0]!.realizedPnl).eq('0.31')).toBe(true);
    expect((await position(p!.id)).exchangeCloseState).toBeNull();
    await flatten();
  });
});

describe('legacy incident rows: settled from exchange evidence by the scheduled sync; the operator dry run predicts it', () => {
  // Trading entries (fills, fees, margin, P&L). The Live wallet also follows Bitunix's balance through
  // EXCHANGE_BALANCE_SYNC: after a booking the next sync adds one re-alignment, then none.
  const ledgerCount = async () => (await direct.db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.ownerId, idA))).filter((l) => l.kind !== 'EXCHANGE_BALANCE_SYNC').length;
  const balanceSyncs = async () => (await direct.db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.ownerId, idA))).filter((l) => l.kind === 'EXCHANGE_BALANCE_SYNC').length;
  const dashboard = () => getMyDashboard(direct.db, { id: idA, timezone: 'UTC' }, { now: clock.now, mode: 'LIVE', exchange: 'BITUNIX' });

  it('unlinked among several legs (Shaheen): close refused as ambiguous; while the leg is open nothing is guessed; once Bitunix confirms it closed, the sync links it and books the real close exactly as the dry run previewed, once', async () => {
    const x = exOf(idA);
    x.separateLegs = true;
    const dupA = { positionId: '733333333331', symbol: 'BTCUSDT', side: 'SHORT' as const, qty: '0.0031', avgOpenPrice: '64000', ctime: clock.now.getTime(), mtime: clock.now.getTime() };
    x.positions.set(dupA.positionId, dupA);
    const id = await enter('SHORT');
    await drain(clock.now);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    const leg = p!.exchangePositionRef!;
    // As left by the earlier release: no positionId stored, opened hours ago.
    await direct.db.update(schema.positions).set({ exchangePositionRef: null, openedAt: plus(clock.now, -3 * 3600) }).where(eq(schema.positions.id, p!.id));
    const sent = x.posts.length;
    const r = await call(closePos.POST, { method: 'POST', path: '/x', cookie: cookies.a, params: { id: p!.id }, headers: { 'idempotency-key': 'close-ambiguous-1' } });
    expect(r.status).toBe(202);
    await drain(clock.now);
    expect(x.posts.length).toBe(sent);
    const c = await call(command.GET, { method: 'GET', path: '/x', cookie: cookies.a, params: { id: r.body.commandId } });
    expect(c.body.outcome).toMatchObject({ phase: 'REJECTED', sentToExchange: false, retryAllowed: false });
    expect(c.body.outcome.message).toMatch(/more than one position on this side/);

    // Leg still open on Bitunix: proven, but an old position is not linked to live exposure automatically.
    const s0 = await sync();
    expect(s0.links?.find((l) => l.positionId === p!.id)).toMatchObject({ result: 'ANOMALY', reason: expect.stringMatching(/still OPEN on Bitunix; not linked automatically/) });
    expect(await position(p!.id)).toMatchObject({ status: 'OPEN', exchangePositionRef: null });
    expect((await assessLiveReconciliation(direct.db, clock.now, { ownerId: idA })).issues.map((i) => i.code)).toContain('UNLINKED_POSITION');
    const h0 = (await listMyHoldings(direct.db, idA, clock.now)).find((h) => h.id === p!.id)!;
    expect(h0).toMatchObject({ countsAsOpen: true, venueSync: { verification: 'UNLINKED', exposure: 'UNCONFIRMED' } });

    // The investor closes it on Bitunix. Dry run first: concrete preview, nothing written, nothing sent.
    const manual = x.closeLegManually(leg, { price: '63900', fee: '0' });
    await tick(5);
    const before = await position(p!.id);
    const l0 = await ledgerCount();
    const plan = await planBitunixRecovery(direct.db, x, { paperAccountId: p!.paperAccountId }, clock.now);
    const pp = plan.positions.find((q) => q.positionId === p!.id)!;
    expect(pp).toMatchObject({ problem: 'UNLINKED', blockers: [] });
    expect(pp.actions.map((a) => a.kind)).toEqual(['LINK_LEG', 'BOOK_EXCHANGE_CLOSE']);
    expect(pp.actions[1]!.fill).toMatchObject({ exchangeFillId: `bitunix:${manual.orderId}`, reason: 'EXTERNAL_CLOSE', fee: '0' });
    expect(pp.after).toMatchObject({ status: 'CLOSED', exchangePositionRef: leg, closeReason: 'EXTERNAL_CLOSE' });
    expect(plan.exchange.unattributedExposure.map((l) => l.positionId)).toContain(dupA.positionId);
    expect(await position(p!.id)).toEqual(before);
    expect(await ledgerCount()).toBe(l0);
    expect(x.posts.length).toBe(sent);

    // The scheduled sync (no operator action): linked to the proven, closed leg; the real fill booked.
    const s1 = await sync();
    expect(s1.ok).toBe(true);
    const after = await position(p!.id);
    expect(after).toMatchObject({ status: 'CLOSED', exchangePositionRef: leg, marginUsdt: '0.00000000', closeReason: 'EXTERNAL_CLOSE' });
    const ex = await exitsOf(p!.id);
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ exchangeFillId: pp.actions[1]!.fill!.exchangeFillId, reason: 'EXTERNAL_CLOSE' });
    expect(D(ex[0]!.price).eq(pp.actions[1]!.fill!.price)).toBe(true);
    expect(D(ex[0]!.fee).eq('0')).toBe(true);
    const l1 = await ledgerCount();
    // Repeated reconciliation (REST again, operator apply): no duplicate fills, ledger entries or releases.
    expect((await sync()).ok).toBe(true);
    const b1 = await balanceSyncs();
    for (let i = 0; i < 3; i++) expect((await sync()).ok).toBe(true);
    expect(await balanceSyncs()).toBe(b1); // wallet re-aligned once, then stable
    const again = await applyBitunixRecovery(direct.db, x, { paperAccountId: p!.paperAccountId }, { userId: null, correlationId: 'test-recovery-2' }, clock.now);
    expect(again.results.find((q) => q.positionId === p!.id)).toBeUndefined();
    expect(await exitsOf(p!.id)).toHaveLength(1);
    expect(await ledgerCount()).toBe(l1);
    expect(x.posts.length).toBe(sent);
    expect((await listMyHoldings(direct.db, idA, clock.now)).find((h) => h.id === p!.id)).toBeUndefined();
    await flatten();
  });

  it('OPEN with 0 contracts (Surodas): the sync after a restart finalizes it from the booked fills once Bitunix confirms the leg closed; repeats change nothing', async () => {
    const x = exOf(idA);
    const id = await enter('SHORT');
    await drain(clock.now);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    await direct.db.transaction((tx) => requestExit(tx, { position: p!, reason: 'PROTECTION_FAILURE', now: clock.now }));
    await drain(clock.now);
    const closed = await position(p!.id);
    expect(closed.status).toBe('CLOSED');
    // As left by the earlier release: whole quantity closed by a confirmed fill, the row still OPEN.
    await direct.db.update(schema.positions).set({ status: 'OPEN', closedAt: null, closeReason: null, exchangeFlatAt: null, exchangeContracts: null }).where(eq(schema.positions.id, p!.id));
    const r = await call(closePos.POST, { method: 'POST', path: '/x', cookie: cookies.a, params: { id: p!.id }, headers: { 'idempotency-key': 'close-zero-qty-1' } });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/no remaining quantity/);
    const plan = await planBitunixRecovery(direct.db, x, { paperAccountId: p!.paperAccountId, positionId: p!.id }, clock.now);
    expect(plan.positions[0]).toMatchObject({ problem: 'ZERO_CONTRACTS_OPEN', blockers: [], after: { status: 'CLOSED', closeReason: 'PROTECTION_FAILURE' } });
    const l0 = await ledgerCount();
    const sent = x.posts.length;
    // "Restart": nothing is held in memory; the next scheduled sync alone finalizes it.
    const s = await sync();
    expect(s.links?.find((l) => l.positionId === p!.id)).toMatchObject({ result: 'FINALIZED' });
    expect(await position(p!.id)).toMatchObject({ status: 'CLOSED', closeReason: 'PROTECTION_FAILURE', closedAt: closed.closedAt, contracts: '0.000000000000' });
    for (let i = 0; i < 3; i++) expect((await sync()).ok).toBe(true);
    expect(await ledgerCount()).toBe(l0); // margin already released by the booked exit: no ledger change
    expect(await exitsOf(p!.id)).toHaveLength(1);
    expect(x.posts.length).toBe(sent);
    const audits = await direct.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'POSITION_FINALIZE_EXCHANGE_FLAT'), eq(schema.auditEvents.targetId, p!.id)));
    expect(audits).toHaveLength(1);
    const again = await applyBitunixRecovery(direct.db, x, { paperAccountId: p!.paperAccountId, positionId: p!.id }, { userId: null, correlationId: 'test-finalize-2' }, clock.now);
    expect(again.results).toHaveLength(0);
    await flatten();
  });

  it('zero local quantity WITHOUT confirmed exchange flatness stays open and unverified; a failed read is never flatness; once flat but not finalizable it leaves the open counts and exposure', async () => {
    const x = exOf(idA);
    const id = await enter('SHORT');
    await drain(clock.now);
    expect((await sync()).ok).toBe(true);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    // Local quantity reads 0 (inconsistent record, no booked exit), the leg is still open on Bitunix.
    await direct.db.update(schema.positions).set({ contracts: '0', marginUsdt: '0' }).where(eq(schema.positions.id, p!.id));
    const s = await sync();
    expect(s.links?.find((l) => l.positionId === p!.id)).toMatchObject({ result: 'ANOMALY', reason: expect.stringMatching(/not closed on a local zero alone/) });
    expect(await position(p!.id)).toMatchObject({ status: 'OPEN' });
    const h = (await listMyHoldings(direct.db, idA, clock.now)).find((q) => q.id === p!.id)!;
    expect(h).toMatchObject({ countsAsOpen: true, venueSync: { exposure: 'UNCONFIRMED', verification: 'NOTHING_MANAGED' } });
    expect((await planBitunixRecovery(direct.db, x, { paperAccountId: p!.paperAccountId, positionId: p!.id }, clock.now)).positions[0]!.blockers.join(' ')).toMatch(/does not confirm leg .* closed/);

    // Bitunix closes the leg, but the reads fail: nothing changes (an API failure is not flatness).
    x.closeLegManually(p!.exchangePositionRef!, { price: '64000' });
    x.failOn('/api/v1/futures/position/get_pending_positions');
    const failed = await sync();
    expect(failed.ok).toBe(false);
    expect(await position(p!.id)).toMatchObject({ status: 'OPEN', exchangeFlatAt: null });
    x.failures.clear();

    // Reads succeed: Bitunix confirms flat. No booked fill covers the position, so it is NOT finalized
    // and nothing is estimated, but it no longer counts as open exposure.
    await tick(5);
    const ok = await sync();
    expect(ok.ok).toBe(true);
    expect(ok.links?.find((l) => l.positionId === p!.id)).toMatchObject({ result: 'ANOMALY', reason: expect.stringMatching(/booked exits cover 0/) });
    const flat = await position(p!.id);
    expect(flat.status).toBe('OPEN');
    expect(flat.exchangeFlatAt).not.toBeNull();
    const hs = await listMyHoldings(direct.db, idA, clock.now);
    const hf = hs.find((q) => q.id === p!.id)!;
    expect(hf).toMatchObject({ countsAsOpen: false, unrealizedPnlUsdt: null, notionalUsdt: null, liquidation: null, venueSync: { exposure: 'FLAT_CONFIRMED', accounting: 'PENDING' } });
    const d = await dashboard();
    expect(d.positions).toMatchObject({ open: hs.filter((q) => q.countsAsOpen).length, flatAccountingPending: 1 });
    clock.now = plus(clock.now, 360);
    expect((await assessLiveReconciliation(direct.db, clock.now, { ownerId: idA })).issues.map((i) => i.code)).toContain('FINALIZATION_PENDING');
    await flatten();
  });

  it('confirmed flat with delayed fill history: Closed and out of every open count at once, accounting visibly pending; fills booked once after a restart; repeats add nothing', async () => {
    const x = exOf(idA);
    const id = await enter('LONG');
    await drain(clock.now);
    expect((await sync()).ok).toBe(true);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    expect((await dashboard()).positions.open).toBeGreaterThanOrEqual(1);
    const openBefore = (await dashboard()).positions.open;
    const manual = x.closeLegManually(p!.exchangePositionRef!, { price: '64100', fee: '0.12', listTrades: false });
    await tick(5);
    expect((await sync()).ok).toBe(true);
    const pend = await position(p!.id);
    expect(pend).toMatchObject({ status: 'CLOSED', exchangeCloseState: 'FILLS_PENDING' });
    expect((await listMyHoldings(direct.db, idA, clock.now)).find((h) => h.id === p!.id)).toBeUndefined();
    expect((await dashboard()).positions.open).toBe(openBefore - 1);
    const trade = await call(trades.GET, { method: 'GET', path: '/x', cookie: cookies.a, params: { id: p!.id } });
    expect(trade.body.venueSync).toMatchObject({ exposure: 'CLOSED', accounting: 'PENDING' });
    const l1 = await ledgerCount();
    // Bounded, specific diagnostics while pending; repeated syncs book nothing twice.
    for (let i = 0; i < 3; i++) expect((await sync()).ok).toBe(true);
    expect((await position(p!.id)).exchangePendingReason).toMatch(/checked leg .*: Bitunix lists \d+ trade\(s\), 0 unbooked closing order\(s\)/);
    expect(await ledgerCount()).toBe(l1);
    expect(await exitsOf(p!.id)).toHaveLength(0);
    // After 30 min checks slow to every 10 min (alerted as FILLS_PENDING_STALE).
    clock.now = plus(clock.now, 31 * 60);
    expect((await sync()).ok).toBe(true);
    const checkedAt = (await position(p!.id)).exchangeSyncedAt!;
    clock.now = plus(clock.now, 60);
    expect((await sync()).ok).toBe(true);
    expect((await position(p!.id)).exchangeSyncedAt).toEqual(checkedAt);
    expect((await assessLiveReconciliation(direct.db, clock.now, { ownerId: idA })).issues.map((i) => i.code)).toContain('FILLS_PENDING_STALE');
    // Bitunix lists the trade; after a restart the next due sync books it once.
    x.trades.push({ tradeId: '888000000002', orderId: manual.orderId, positionId: p!.exchangePositionRef!, symbol: 'BTCUSDT', side: 'SELL', qty: p!.contracts.replace(/0+$/, ''), price: '64100', fee: '0.12', realizedPNL: '0.31', reduceOnly: true, clientId: manual.clientId, ctime: clock.now.getTime() });
    clock.now = plus(clock.now, 11 * 60);
    expect((await sync()).ok).toBe(true);
    for (let i = 0; i < 2; i++) expect((await sync()).ok).toBe(true);
    const ex = await exitsOf(p!.id);
    expect(ex).toHaveLength(1);
    expect(D(ex[0]!.price).eq('64100')).toBe(true);
    expect(await ledgerCount()).toBe(l1 + 2); // realized P&L + fee, once
    const done = await call(trades.GET, { method: 'GET', path: '/x', cookie: cookies.a, params: { id: p!.id } });
    expect(done.body.venueSync).toMatchObject({ exposure: 'CLOSED', accounting: 'COMPLETE' });
    await flatten();
  });
});

describe('isolation and monitoring', () => {
  it("one investor's records, commands, recovery and health never include another's", async () => {
    const id = await enter('LONG');
    await drain(clock.now);
    const [p] = (await openPositions()).filter((q) => q.openIntentId === id);
    expect(await listMyHoldings(direct.db, idB, clock.now).then((h) => h.filter((x) => x.id === p!.id))).toHaveLength(0);
    expect((await call(closePos.POST, { method: 'POST', path: '/x', cookie: cookies.b, params: { id: p!.id }, headers: { 'idempotency-key': 'b-closes-a-1' } })).status).toBe(404);
    const planB = await planBitunixRecovery(direct.db, exOf(idB), { paperAccountId: (await bxAccount(idB)).id }, clock.now);
    expect(planB.positions).toHaveLength(0);
    expect(planB.exchange.openLegs).toHaveLength(0);
    const healthB = await assessLiveReconciliation(direct.db, clock.now, { ownerId: idB });
    expect(healthB.issues.filter((i) => i.positionId === p!.id || i.ownerEmail === A)).toHaveLength(0);
    expect(exOf(idB).posts).toHaveLength(0);
    await flatten();
  });

  it('flags a stale sync, and a TrendPilot client ID executed more than once', async () => {
    const c = await bxConn(idA);
    await direct.db.update(schema.exchangeConnections).set({ lastSyncOkAt: plus(clock.now, -700) }).where(eq(schema.exchangeConnections.id, c.id));
    for (const orderId of ['2129891226505007104', '2129891411457052672'])
      await direct.db.insert(schema.exchangeAccountEvents).values({ connectionId: c.id, ownerId: idA, exchange: 'BITUNIX', source: 'WS', kind: 'ORDER', origin: 'TRENDPILOT', symbol: 'BTCUSDT', exchangeOrderId: orderId, dedupKey: `test-dup:${orderId}`, detail: { clientId: 'adf7b302c85b4e7c9b250ea34053568f' }, createdAt: clock.now } as never);
    const h = await assessLiveReconciliation(direct.db, clock.now, { ownerId: idA });
    expect(h.connections[0]).toMatchObject({ status: 'STALE' });
    expect(h.issues.find((i) => i.code === 'SYNC_STALE')).toMatchObject({ level: 'ERROR' });
    expect(h.issues.find((i) => i.code === 'DUPLICATE_CLIENT_ORDER')?.detail).toMatch(/executed 2 times/);
    expect((await sync()).ok).toBe(true);
  });
});

describe('close outcome phases (what the investor is told)', () => {
  const base = { contracts: '1', clientOrderId: 'cid', exchangeOrderId: null, job: null, stateReason: null, filledContracts: '0', submittedAt: null };
  const t0 = new Date('2026-12-07T10:00:00Z');
  it('maps recorded evidence to one phase; uncertain is never shown as closed', () => {
    expect(closeOutcome({ ...base, state: 'INTENT' }, { status: 'OPEN', exchangeCloseState: null }, t0).phase).toBe('QUEUED');
    expect(closeOutcome({ ...base, state: 'SUBMITTING', submittedAt: t0.toISOString() }, { status: 'OPEN', exchangeCloseState: null }, plus(t0, 5)).phase).toBe('SENT');
    expect(closeOutcome({ ...base, state: 'SUBMITTING', submittedAt: t0.toISOString() }, { status: 'OPEN', exchangeCloseState: null }, plus(t0, 300))).toMatchObject({ phase: 'UNCERTAIN', retryAllowed: false });
    expect(closeOutcome({ ...base, state: 'PARTIALLY_FILLED', filledContracts: '0.5', submittedAt: t0.toISOString() }, { status: 'OPEN', exchangeCloseState: null }, plus(t0, 5)).phase).toBe('PARTIAL');
    expect(closeOutcome({ ...base, state: 'REJECTED', stateReason: 'CLOSE_POSITION_MISMATCH:AMBIGUOUS' }, { status: 'OPEN', exchangeCloseState: null }, t0)).toMatchObject({ phase: 'REJECTED', sentToExchange: false });
    expect(closeOutcome({ ...base, state: 'FILLED', filledContracts: '1' }, { status: 'CLOSED', exchangeCloseState: null }, t0).phase).toBe('CONFIRMED_FLAT');
    expect(closeOutcome({ ...base, state: 'FILLED', filledContracts: '0.5' }, { status: 'OPEN', exchangeCloseState: null }, t0).phase).toBe('FILLED');
  });
});
