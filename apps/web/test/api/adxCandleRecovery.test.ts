// ADX/DI entry filter: candle validation and bounded data recovery (10 Dec 2026 INVALID_CANDLE incident,
// Bitunix XAGUSDT 5m). Real API handlers, database, dispatch and job loop. The exchange's public kline
// API is a stub registered with configureDmiRecoverySource; no exchange is ever called and no Live
// transport is reachable.
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { clearDmiCache, clearDmiRecoveryState, configureDmiRecoverySource, enqueueJob, recoverDmiWindow, installLiveTestSeam, schema, SIGNAL_DISPATCH_JOB } from '@trendpilot/db';
import { adxSettingsSchema, computeDmiReading, dmiWindowBars, evaluateDmiRules, selectDmiWindow, type AdxSettings, type Candle } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as signalsApi from '@/app/v1/me/signals/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, userId, USERS } from '../helpers';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, plus, publishVersion, tick } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const B0 = new Date('2030-03-04T00:00:00Z');
const bar = (k: number) => new Date(B0.getTime() + k * M15);
const closeOf = (b: Date) => new Date(b.getTime() + M15);
const SOURCE = 'MEXC_PUBLIC'; // BTC is a MEXC contract: its own exchange's public candles

/** The v6 settings of the incident (Hull Suite 5 Min v6), on this suite's 15m contract. */
const V6 = { mode: 'CONDITIONAL', diLength: 14, adxSmoothing: 14, conditionalAdxLower: 18, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', minimumDiDifference: 7, timeframeMode: 'STRATEGY' };
const v6 = adxSettingsSchema.parse(V6);
const BARS = dmiWindowBars(v6);

/* Bitunix-style candles: every open is the previous close; high/low cover only the candle's own trades,
   so after a jump between candles the open lies outside [low, high] (the incident pattern). */
const FIRST = -400;
const LAST = 200;
const GEN: Candle[] = (() => {
  let x = 20261210;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  // Prices in the range of the shared Paper fixtures (the simulated quote is mid ± 0.5).
  let prevClose = 45470;
  const out: Candle[] = [];
  for (let k = FIRST; k <= LAST; k++) {
    const drift = [30, 0, -30, 5][Math.floor((k - FIRST) / 40) % 4]!;
    const jump = k % 23 === 0 ? 80 : 0;
    const first = Math.round((prevClose + jump) * 10) / 10; // first trade of the candle
    const close = Math.round((first + drift + (rnd() - 0.5) * 100) * 10) / 10;
    const high = Math.round((Math.max(first, close) + rnd() * 40) * 10) / 10;
    const low = Math.round((Math.min(first, close) - rnd() * 40) * 10) / 10;
    out.push({ openTime: bar(k), open: String(prevClose), high: String(high), low: String(low), close: String(close), closed: true, source: SOURCE });
    prevClose = close;
  }
  return out;
})();
const gen = (k: number) => GEN[k - FIRST]!;
const priceAt = (k: number) => gen(k).close;
const oldRuleRejects = (c: Candle) => Number(c.open) > Number(c.high) || Number(c.open) < Number(c.low);

function expected(k: number, side: 'LONG' | 'SHORT', s: AdxSettings = v6) {
  const w = selectDmiWindow({ candles: GEN, signalBarOpen: bar(k), intervalMs: M15, bars: BARS, now: plus(closeOf(bar(k)), 3) });
  if (!w.ok) throw new Error(`no window at ${k}: ${JSON.stringify(w.problem)}`);
  const r = computeDmiReading(w.window, s, w.prior);
  if (!r.ok) throw new Error(`no reading at ${k}: ${JSON.stringify(r.problem)}`);
  return { reading: r.reading, e: evaluateDmiRules(s, side, r.reading), window: w.window };
}
function findBar(from: number, pred: (k: number) => boolean): number {
  for (let k = from; k < LAST; k++) if (pred(k)) return k;
  throw new Error(`no bar from ${from}`);
}

async function storeCandles(from: number, to: number, o: { skip?: number[]; patch?: Record<number, Partial<Candle>> } = {}) {
  const rows = [];
  for (let k = from; k <= to; k++) {
    if (o.skip?.includes(k)) continue;
    const c = { ...gen(k), ...(o.patch?.[k] ?? {}) };
    rows.push({ instrumentId: BTC, interval: '15', openTime: c.openTime, open: c.open, high: c.high, low: c.low, close: c.close, closed: true, source: SOURCE });
  }
  for (let i = 0; i < rows.length; i += 400) await direct.db.insert(schema.marketCandles).values(rows.slice(i, i + 400)).onConflictDoNothing();
}

/** Stub of the exchange's public kline API (what BitunixKlineSource / MexcPublicClient return). */
const stub = {
  calls: 0,
  mode: 'serve' as 'serve' | 'fail',
  /** Also return the still-forming candle (a misbehaving API). */
  forming: false,
  patch: {} as Record<number, Partial<Candle>>,
  async klines(_symbol: string, _interval: string, from: Date, to: Date) {
    this.calls += 1;
    if (this.mode === 'fail') throw new Error('GET /api/v1/futures/market/kline: HTTP 503');
    return GEN.filter((c) => c.openTime >= from && c.openTime <= to && (this.forming || c.openTime.getTime() + M15 <= clock.now.getTime())).map((c) => {
      const k = Math.round((c.openTime.getTime() - B0.getTime()) / M15);
      const p = { ...c, ...(this.patch[k] ?? {}) };
      return { openTime: p.openTime, open: p.open, high: p.high, low: p.low, close: p.close };
    });
  },
  reset() {
    this.calls = 0;
    this.mode = 'serve';
    this.forming = false;
    this.patch = {};
  }
};

async function fresh() {
  await resetAndSeed();
  clearDmiCache();
  clearDmiRecoveryState();
  stub.reset();
  configureDmiRecoverySource('MEXC', stub);
  clock.now = plus(closeOf(bar(-1)), 3);
  setTestClock(() => clock.now);
  cookies.a = await signIn(A);
  cookies.b = await signIn(B);
  cookies.admin = await signIn(USERS.admin.email);
}

async function makeBlock(who: 'a' | 'b', strategyVersionId: string, o: Record<string, unknown> = {}) {
  const defaults = who === 'a' ? { orderCostUsdt: '100', leverage: 10 } : { orderCostUsdt: '50', leverage: 5, stop: { type: 'PERCENT', value: '3', basis: 'LAST' } };
  const c = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body: blockBody({ strategyVersionId, weekdays: ALL_DAYS, ...defaults, ...o }) });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const r = await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: c.body.id }, ifMatch: c.body.revision });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string };
}

async function atCloseOf(k: number, s = 3) {
  clock.now = plus(closeOf(bar(k)), s);
  await tick(priceAt(k), { at: clock.now });
}

const eventAt = async (k: number) => (await direct.db.select().from(schema.signalEvents).where(eq(schema.signalEvents.barOpenAt, bar(k))).orderBy(sql`${schema.signalEvents.receivedAt} DESC`))[0]!;
const entryDecisions = async (eventId: string, blockId: string) =>
  direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.eventId, eventId), eq(schema.signalDecisions.orderBlockId, blockId), eq(schema.signalDecisions.step, 'ENTRY_V1')));
const intentsOf = async (blockId: string) => direct.db.select().from(schema.orderIntents).where(eq(schema.orderIntents.orderBlockId, blockId));
const storedCandle = async (k: number) => (await direct.db.select().from(schema.marketCandles).where(and(eq(schema.marketCandles.instrumentId, BTC), eq(schema.marketCandles.interval, '15'), eq(schema.marketCandles.openTime, bar(k)))))[0];

beforeAll(() => {
  installLiveTestSeam({
    requesterFor: () => {
      throw new Error('Live transport reached from a candle-recovery Paper test');
    },
    bitunixRequesterFor: () => {
      throw new Error('Live transport reached from a candle-recovery Paper test');
    },
    transportEnabled: true
  });
});

afterEach(() => {
  clearDmiCache();
});

afterAll(async () => {
  configureDmiRecoverySource('MEXC', null);
  installLiveTestSeam(null);
  setTestClock(null);
  await teardown();
});

/* ═════════════════════════ the incident pattern ═════════════════════════ */

describe('incident pattern: Bitunix-style opens (previous close) inside the window are evaluated, not rejected', () => {
  let v: string;
  let blkA: { id: string };
  let k: number;

  beforeAll(async () => {
    await fresh();
    v = await publishVersion({ adxFilter: V6 });
    blkA = await makeBlock('a', v);
    // A signal whose window contains candles the old rule rejected (open outside [low, high]).
    k = findBar(0, (j) => expected(j, 'LONG').window.some(oldRuleRejects));
    await storeCandles(FIRST, k);
  }, 180_000);

  it('the decision is the ADX/DI rule result on the signal candle, with the accepted opens recorded; no refetch needed', async () => {
    const x = expected(k, 'LONG');
    expect(x.window.filter(oldRuleRejects).length).toBeGreaterThan(0);
    await atCloseOf(k, 2);
    expect(await deliver('BULLISH_FLIP', bar(k), priceAt(k))).toBe(202);
    await drain();
    const [d] = await entryDecisions((await eventAt(k)).id, blkA.id);
    const adx = (d!.detail as any).checks?.adx ?? (d!.detail as any).adx;
    expect(d!.reason).not.toBe('INDICATOR_DATA_INVALID');
    expect(adx).toMatchObject({ mode: 'CONDITIONAL', filterReason: x.e.reason, dataProblem: null, recovery: { outcome: 'NOT_NEEDED', fetches: 0 }, analysisExchange: 'MEXC', candleSource: SOURCE, timeframe: '15m', signalBarOpen: bar(k).toISOString(), signalBarClose: closeOf(bar(k)).toISOString() });
    expect(adx.openIsPreviousClose).toEqual(x.reading.openIsPreviousClose);
    expect([adx.adx, adx.plusDi, adx.minusDi]).toEqual([x.reading.adx, x.reading.plusDi, x.reading.minusDi].map((n) => Number(n.toPrecision(15))));
    expect(stub.calls).toBe(0);
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === d!.eventId);
    expect(out.entry.adx).toMatchObject({ mode: 'CONDITIONAL', dataProblem: null, recovery: { outcome: 'NOT_NEEDED' } });
    expect(out.entry.adx.plusDi).toBeCloseTo(x.reading.plusDi, 6);
  });
});

/* ═════════════════════════ bounded recovery ═════════════════════════ */

describe('signal candle absent at first, recovered by the bounded refetch; one decision and at most one order per block', () => {
  let v: string;
  let blkA: { id: string };
  let blkB: { id: string };
  let k: number;

  beforeAll(async () => {
    await fresh();
    v = await publishVersion({ adxFilter: V6 });
    blkA = await makeBlock('a', v);
    blkB = await makeBlock('b', v);
    k = findBar(0, (j) => expected(j, 'LONG').e.pass);
    await storeCandles(FIRST, k - 1); // the signal candle itself is not stored
  }, 180_000);

  it('the entry stays pending while the exchange has not published the candle, then is decided on the original candle', async () => {
    stub.mode = 'fail'; // the exchange answers 503 at first (transient)
    await atCloseOf(k, 1);
    expect(await deliver('BULLISH_FLIP', bar(k), priceAt(k))).toBe(202);
    const first = await drain();
    expect(first.some((r) => (r.summary?.entriesWaitingForCandle ?? 0) >= 1)).toBe(true);
    const ev = await eventAt(k);
    expect(await entryDecisions(ev.id, blkA.id)).toHaveLength(0);
    expect(await intentsOf(blkA.id)).toHaveLength(0);
    expect(stub.calls).toBe(1);

    // Duplicate dispatch jobs for the same event (e.g. a redelivered job) while recovery is pending.
    for (const n of [1, 2]) await enqueueJob(direct.db, { kind: SIGNAL_DISPATCH_JOB, dedupeKey: `dup-${ev.id}-${n}`, payload: { eventId: ev.id, correlationId: ev.correlationId }, runAfter: clock.now });

    // 3 s later the exchange answers: the refetch stores the validated candle and the entry is decided.
    stub.mode = 'serve';
    await atCloseOf(k, 5);
    await drain();
    for (let i = 0; i < 3; i++) {
      await atCloseOf(k, 8 + i * 4);
      await drain();
    }
    for (const b of [blkA, blkB]) {
      const ds = await entryDecisions(ev.id, b.id);
      expect(ds).toHaveLength(1);
      expect(ds[0]!.status).toBe('ENTRY_APPROVED');
      const adx = (ds[0]!.detail as any).checks.adx;
      expect(adx).toMatchObject({ filterReason: 'FILTER_PASSED', adxCandleOpen: bar(k).toISOString(), recovery: { outcome: 'RECOVERED' } });
      expect(adx.recovery.fetches).toBeGreaterThanOrEqual(2);
      expect(await intentsOf(b.id)).toHaveLength(1);
    }
    const sc = (await storedCandle(k))!;
    expect([sc.open, sc.high, sc.low, sc.close].map(Number)).toEqual([gen(k).open, gen(k).high, gen(k).low, gen(k).close].map(Number));
    expect(sc).toMatchObject({ closed: true, source: SOURCE });
    expect(stub.calls).toBeLessThanOrEqual(4);
  });

  it('a later redelivery of the same alert creates nothing new', async () => {
    const before = (await direct.db.select().from(schema.orderIntents)).length;
    await deliver('BULLISH_FLIP', bar(k), priceAt(k));
    await drain();
    expect((await direct.db.select().from(schema.orderIntents)).length).toBe(before);
  });
});

describe('persistently invalid data: one refetch returns the same bad candle → decided at once, never approved', () => {
  let v: string;
  let blkA: { id: string };
  let k: number;
  let bad: number;

  beforeAll(async () => {
    await fresh();
    v = await publishVersion({ adxFilter: V6 });
    blkA = await makeBlock('a', v);
    k = findBar(0, (j) => expected(j, 'LONG').e.pass);
    bad = k - 20;
    const corrupt = { close: String(Number(gen(bad).high) + 1) }; // close above high: impossible
    await storeCandles(FIRST, k, { patch: { [bad]: corrupt } });
    stub.patch = { [bad]: corrupt }; // the exchange returns the same data
  }, 180_000);

  it('skips with CANDLE_OHLC_INVALID + CANDLE_RECOVERY_EXHAUSTED, the exact candle and rule, and no invented indicator values', async () => {
    await atCloseOf(k, 2);
    expect(await deliver('BULLISH_FLIP', bar(k), priceAt(k))).toBe(202);
    await drain();
    const ev = await eventAt(k);
    const [d] = await entryDecisions(ev.id, blkA.id);
    expect(d).toMatchObject({ status: 'SKIPPED', reason: 'INDICATOR_DATA_INVALID' });
    const adx = (d!.detail as any).adx;
    expect(adx).toMatchObject({
      cause: 'CANDLE_OHLC_INVALID',
      dataOutcome: 'CANDLE_RECOVERY_EXHAUSTED',
      dataProblem: { cause: 'CANDLE_OHLC_INVALID', rule: 'CLOSE_OUTSIDE_RANGE', failingCandleOpen: bar(bad).toISOString() },
      recovery: { outcome: 'CANDLE_RECOVERY_EXHAUSTED', fetches: 1, persistent: true },
      adx: null,
      plusDi: null,
      minusDi: null
    });
    expect(adx.readable).toContain('not an ADX/DI threshold decision');
    expect(stub.calls).toBe(1);
    expect(await intentsOf(blkA.id)).toHaveLength(0);
    // The corrupt candle was not "repaired" with invented prices.
    expect(Number((await storedCandle(bad))!.close)).toBe(Number(gen(bad).high) + 1);
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === ev.id);
    expect(out.entry.adx).toMatchObject({ dataProblem: { cause: 'CANDLE_OHLC_INVALID', rule: 'CLOSE_OUTSIDE_RANGE', failingCandleOpen: bar(bad).toISOString() }, recovery: { outcome: 'CANDLE_RECOVERY_EXHAUSTED', fetches: 1 } });
  });
});

describe('a stored corrupt candle that the exchange has since corrected is replaced with the validated data', () => {
  it('refetch corrects the candle; the entry is evaluated on valid data', async () => {
    await fresh();
    const v = await publishVersion({ adxFilter: V6 });
    const blkA = await makeBlock('a', v);
    const k = findBar(0, (j) => expected(j, 'LONG').e.pass);
    const bad = k - 5;
    await storeCandles(FIRST, k, { patch: { [bad]: { low: '0' } } });
    await atCloseOf(k, 2);
    expect(await deliver('BULLISH_FLIP', bar(k), priceAt(k))).toBe(202);
    await drain();
    const [d] = await entryDecisions((await eventAt(k)).id, blkA.id);
    expect(d!.status).toBe('ENTRY_APPROVED');
    expect((d!.detail as any).checks.adx).toMatchObject({ filterReason: 'FILTER_PASSED', recovery: { outcome: 'RECOVERED', fetches: 1 } });
    expect(Number((await storedCandle(bad))!.low)).toBe(Number(gen(bad).low));
  });
});

describe('recovery writes only missing or changed candles, validated, as the contract’s own source', () => {
  it('one missing candle → one row written; a second step finds nothing to do', async () => {
    await fresh();
    const k = 100;
    await storeCandles(FIRST, k, { skip: [k - 3] });
    clock.now = plus(closeOf(bar(k)), 2);
    const inst = { id: BTC, exchange: 'MEXC', exchangeSymbol: 'BTC_USDT' };
    const settings = { diLength: 14, adxSmoothing: 14, adxRiseCount: 2 };
    const step = await recoverDmiWindow(direct.db, { instrument: inst, interval: '15', settings, signalBarOpen: bar(k), now: clock.now });
    expect(step).toMatchObject({ action: 'FETCHED', written: 1, rejected: [] });
    expect(step.reading.ok).toBe(true);
    expect(await recoverDmiWindow(direct.db, { instrument: inst, interval: '15', settings, signalBarOpen: bar(k), now: clock.now })).toMatchObject({ action: 'NOT_NEEDED' });
    expect(stub.calls).toBe(1);
  });

  it('a fetched candle that is not closed yet, or malformed, is never written', async () => {
    await fresh();
    const k = 100;
    await storeCandles(FIRST, k - 1);
    stub.patch = { [k - 1]: { high: '1', low: '99999' } };
    stub.forming = true;
    clock.now = plus(closeOf(bar(k)), -60); // the signal candle is still forming
    const inst = { id: BTC, exchange: 'MEXC', exchangeSymbol: 'BTC_USDT' };
    const step = await recoverDmiWindow(direct.db, { instrument: inst, interval: '15', settings: { diLength: 14, adxSmoothing: 14, adxRiseCount: 2 }, signalBarOpen: bar(k), now: clock.now });
    expect(step.action).toBe('FETCHED');
    expect(step.written).toBe(0);
    expect(step.rejected).toEqual([
      { openTime: bar(k - 1).toISOString(), rule: 'HIGH_BELOW_LOW' },
      { openTime: bar(k).toISOString(), rule: 'NOT_CLOSED' }
    ]);
    expect(await storedCandle(k)).toBeUndefined();
    expect(Number((await storedCandle(k - 1))!.high)).toBe(Number(gen(k - 1).high));
  });
});

describe('signal max age reached during recovery (same age semantics; the 120 s / configured limit is never extended)', () => {
  it('skips with SIGNAL_EXPIRED_DURING_RECOVERY after bounded refetches; never evaluated on a later candle', async () => {
    await fresh();
    const v = await publishVersion({ adxFilter: V6, signalMaxAgeSeconds: 30 });
    const blkA = await makeBlock('a', v);
    const k = findBar(0, (j) => expected(j, 'LONG').e.pass);
    await storeCandles(FIRST, k - 1);
    stub.mode = 'fail';
    for (const s of [1, 5, 11, 23]) {
      await atCloseOf(k, s);
      if (s === 1) expect(await deliver('BULLISH_FLIP', bar(k), priceAt(k))).toBe(202);
      await drain();
    }
    await atCloseOf(k, 28); // 28 + 3 s retry ≥ 30 s max age: no further wait
    await drain();
    const [d] = await entryDecisions((await eventAt(k)).id, blkA.id);
    expect(d).toMatchObject({ status: 'SKIPPED', reason: 'INDICATOR_DATA_UNAVAILABLE' });
    const adx = (d!.detail as any).adx;
    expect(adx).toMatchObject({ cause: 'SIGNAL_CANDLE_MISSING', dataOutcome: 'SIGNAL_EXPIRED_DURING_RECOVERY', adxCandleOpen: bar(k).toISOString(), dataProblem: { failingCandleOpen: bar(k).toISOString() } });
    expect(adx.recovery.fetches).toBeGreaterThanOrEqual(1);
    expect(adx.recovery.fetches).toBeLessThanOrEqual(4);
    expect(adx.recovery.lastFetchError).toContain('HTTP 503');
    expect(await intentsOf(blkA.id)).toHaveLength(0);
    // The next candle arriving later changes nothing: the decision stays on the original candle.
    await storeCandles(k, k + 1);
    await atCloseOf(k + 1, 2);
    await drain();
    expect(await entryDecisions((await eventAt(k)).id, blkA.id)).toHaveLength(1);
  });
});

describe('exits never wait for entry data: an opposite-signal close proceeds while a flat investor’s entry waits', () => {
  it('A’s Long is closed at once; B’s Short entry stays pending for data and is decided once later', async () => {
    await fresh();
    const v = await publishVersion({ adxFilter: V6, oppositePolicy: 'CLOSE_ONLY' });
    const blkA = await makeBlock('a', v);
    const kOpen = findBar(0, (j) => expected(j, 'LONG').e.pass);
    await storeCandles(FIRST, kOpen);
    await atCloseOf(kOpen, 2);
    expect(await deliver('BULLISH_FLIP', bar(kOpen), priceAt(kOpen))).toBe(202);
    await drain();
    const [open] = (await direct.db.select().from(schema.positions).where(eq(schema.positions.ownerId, await userId(A)))).filter((p) => p.status === 'OPEN');
    expect(open, 'A opened a Long').toBeTruthy();

    const blkB = await makeBlock('b', v);
    const kRev = kOpen + 3;
    await storeCandles(kOpen + 1, kRev - 1); // the opposite signal's candle is missing
    stub.mode = 'fail';
    await atCloseOf(kRev, 1);
    expect(await deliver('BEARISH_FLIP', bar(kRev), priceAt(kRev))).toBe(202);
    await drain();
    for (let i = 0; i < 3; i++) {
      await tick(priceAt(kRev));
      await drain();
    }
    const [closed] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, open!.id));
    expect(closed!.status).toBe('CLOSED');
    const ev = await eventAt(kRev);
    expect(await entryDecisions(ev.id, blkB.id)).toHaveLength(0); // still waiting for data
    expect(await entryDecisions(ev.id, blkA.id)).toHaveLength(0); // A's close is an exit (CLOSE_ONLY): no new entry

    stub.mode = 'serve';
    await atCloseOf(kRev, 40); // still inside the 45 s candle wait
    await drain();
    expect(await entryDecisions(ev.id, blkB.id)).toHaveLength(1);
  });
});
