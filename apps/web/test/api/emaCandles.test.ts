// EMA_UNAVAILABLE (1 Dec 2026, BITUNIX:XAUUSDT.P / XAGUSDT.P 5m): closed-candle sync for Bitunix
// contracts and the EMA 200 evaluation at the signal cutoff. The Bitunix kline API is the real
// BitunixKlineSource over a stubbed fetch (documented shape: open time in ms as a string, newest
// first, closed bars only, `endTime` exclusive) that publishes each closed bar only after a delay,
// like the live API. The feed, database, dispatch, entry checks and worker jobs are the real ones.
import { and, desc, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BitunixKlineSource, listCandleReadiness, MarketFeed, schema, writeMarketFixture } from '@trendpilot/db';
import { Decimal, EMA_CANDLE_WAIT_SECONDS } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as signalsApi from '@/app/v1/me/signals/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, userId, USERS, VERSION } from '../helpers';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, plus, publishVersion } from '../paperReplay';

const M5 = 5 * 60_000;
const D = (v: Decimal.Value) => new Decimal(v);

/* ───────────────────────── Bitunix public kline API stand-in ───────────────────────── */

class BitunixKlineApi {
  /** A closed bar is published this long after its close (the live API lags the close slightly). */
  publishDelayMs = 2_000;
  /** Open times (ms) the exchange never has. */
  missing = new Set<number>();
  /** Answer every request with this HTTP status (an outage) instead of data. */
  failStatus: number | null = null;
  requests: string[] = [];
  now = () => clock.now.getTime();
  close(t: number) {
    return D(40).plus(D(t % 86_400_000).div(M5).times('0.01')).toFixed(3);
  }
  fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const symbol = url.searchParams.get('symbol')!;
    const ms = url.searchParams.get('interval') === '15m' ? M15 : M5;
    const end = Number(url.searchParams.get('endTime'));
    const limit = Number(url.searchParams.get('limit'));
    this.requests.push(`${symbol} ${url.searchParams.get('interval')} end=${new Date(end).toISOString()} limit=${limit}`);
    if (this.failStatus) return new Response('upstream error', { status: this.failStatus });
    const data: Record<string, string>[] = [];
    for (let t = Math.floor((end - 1) / ms) * ms; data.length < limit; t -= ms) {
      if (t + ms + this.publishDelayMs > this.now() || this.missing.has(t)) continue; // forming or not yet published
      const c = this.close(t);
      data.push({ time: String(t), open: c, high: D(c).plus('0.01').toFixed(), low: D(c).minus('0.01').toFixed(), close: c, baseVol: '1', quoteVol: '40', type: 'LAST_PRICE' });
      if (t < end - 400 * ms) break;
    }
    return new Response(JSON.stringify({ code: 0, msg: 'Success', data }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

async function bitunixInstrument(symbol: string, status: 'PUBLISHED' | 'DISABLED' = 'PUBLISHED') {
  const [row] = await direct.db
    .insert(schema.instruments)
    .values({ exchange: 'BITUNIX', symbol, exchangeSymbol: symbol, base: symbol.replace('USDT', ''), quote: 'USDT', status, contractMultiplier: '1', qtyStep: '0.001', minQty: '0.001', maxQty: '100000', priceTick: '0.001', takerFeeRate: '0.0006', leverageChoices: [1, 5, 10], suggestedStopPct: '1.5', suggestedTakeProfitPct: '3', suggestedTrailingPct: '1' })
    .returning({ id: schema.instruments.id });
  return row!.id;
}
const candlesOf = (instrumentId: string, interval = '5') =>
  direct.db.select().from(schema.marketCandles).where(and(eq(schema.marketCandles.instrumentId, instrumentId), eq(schema.marketCandles.interval, interval))).orderBy(schema.marketCandles.openTime);
const statusOf = async (instrumentId: string) => (await direct.db.select().from(schema.marketFeedStatus).where(eq(schema.marketFeedStatus.instrumentId, instrumentId)))[0];
const eventsOf = (instrumentId: string) => direct.db.select().from(schema.marketFeedEvents).where(eq(schema.marketFeedEvents.instrumentId, instrumentId));

afterAll(async () => {
  setTestClock(null);
  await teardown();
});

describe('Bitunix closed-candle sync (EMA 200 history)', () => {
  const api = new BitunixKlineApi();
  let feed: MarketFeed;
  let xag: string;
  let xau: string;
  // 12:05 Asia/Dhaka = 06:05Z: the 06:00Z 5m bar closes.
  const BAR = new Date('2026-12-01T06:00:00Z');
  const CLOSE = BAR.getTime() + M5;

  beforeAll(async () => {
    await resetAndSeed();
    clock.now = new Date(CLOSE - 60_000); // mid-bar, well before the incident bar closes
    xau = await bitunixInstrument('XAUUSDT');
    xag = await bitunixInstrument('XAGUSDT', 'DISABLED');
    feed = new MarketFeed(direct.db, { source: new BitunixKlineSource({ fetch: api.fetch, now: () => clock.now.getTime() }), exchange: 'BITUNIX', now: () => clock.now, intervals: ['5'] });
  });

  it('a published contract is backfilled with enough closed bars for EMA 200, on its own instrument and source; the forming bar is never stored', async () => {
    await feed.candleCycle();
    const cs = await candlesOf(xau);
    expect(cs.length).toBeGreaterThanOrEqual(200);
    expect(cs.every((c) => c.source === 'BITUNIX_PUBLIC' && c.closed && c.openTime.getTime() % M5 === 0)).toBe(true);
    expect(cs.at(-1)!.openTime.getTime()).toBe(BAR.getTime() - M5); // the bar now forming (06:00Z) is absent
    expect(await candlesOf(xag)).toHaveLength(0); // not published: not covered
    expect(await candlesOf(BTC, '5')).toHaveLength(0); // nothing written to another exchange's contract
  });

  it('a newly enabled contract receives its backfill on the next sync without a restart', async () => {
    await direct.db.update(schema.instruments).set({ status: 'PUBLISHED' }).where(eq(schema.instruments.id, xag));
    await feed.candleCycle();
    expect((await candlesOf(xag)).length).toBeGreaterThanOrEqual(200);
  });

  it('a bar the API has not published yet is fetched by the NEXT sync (the sync mark only advances to stored bars); no gap is reported for it', async () => {
    api.publishDelayMs = 4_000;
    clock.now = new Date(CLOSE + 3_500); // past the 3 s close grace, before the API publishes it
    await feed.candleCycle();
    expect((await candlesOf(xau)).some((c) => c.openTime.getTime() === BAR.getTime())).toBe(false);
    expect(((await statusOf(xau))!.lastCandleOpen as Record<string, string>)['5']).toBe(new Date(BAR.getTime() - M5).toISOString());
    clock.now = new Date(CLOSE + 5_500);
    await feed.candleCycle();
    const signal = (await candlesOf(xau)).find((c) => c.openTime.getTime() === BAR.getTime());
    expect(signal).toMatchObject({ closed: true, source: 'BITUNIX_PUBLIC', close: D(api.close(BAR.getTime())).toFixed(12) });
    expect(((await statusOf(xau))!.lastCandleOpen as Record<string, string>)['5']).toBe(BAR.toISOString());
    expect((await eventsOf(xau)).filter((e) => e.kind.startsWith('GAP'))).toHaveLength(0);
  });

  it('Operations readiness: both contracts have 200+ consecutive closed 5m candles through the newest closed bar', async () => {
    const rows = (await listCandleReadiness(direct.db, clock.now)).filter((r) => r.exchange === 'BITUNIX' && r.interval === '5');
    for (const id of [xau, xag]) {
      const r = rows.find((x) => x.instrumentId === id)!;
      expect(r.readiness.state, r.exchangeSymbol).toBe('READY');
      expect(r.readiness.consecutive).toBeGreaterThanOrEqual(200);
      expect(r.sync).toMatchObject({ failing: false, lastError: null });
      expect(r.sync.lastSuccessAt).toBeTruthy();
    }
  });

  it('a bar the exchange never publishes is reported once the first minute has passed', async () => {
    const next = BAR.getTime() + M5;
    api.missing.add(next);
    clock.now = new Date(next + M5 + 70_000);
    await feed.candleCycle();
    const gaps = (await eventsOf(xau)).filter((e) => e.kind === 'GAP_UNRESOLVED');
    expect(gaps.length).toBe(1);
    expect(((await statusOf(xau))!.lastCandleOpen as Record<string, string>)['5']).toBe(BAR.toISOString());
  });

  it('a failing candle sync is recorded per timeframe (readiness: sync failure) and cleared by the next successful sync', async () => {
    api.failStatus = 503;
    clock.now = new Date(CLOSE + 5 * M5 + 10_000); // several closed bars not yet stored
    const r = await feed.candleCycle();
    expect(r.find((x) => x.symbol === 'XAUUSDT')?.error).toMatch(/HTTP 503/);
    const sync = ((await statusOf(xau))!.candleSync as Record<string, { lastError: string; lastErrorAt: string; lastSuccessAt: string }>)['5']!;
    expect(sync.lastError).toMatch(/HTTP 503/);
    expect(Date.parse(sync.lastErrorAt)).toBeGreaterThan(Date.parse(sync.lastSuccessAt));
    const row = (await listCandleReadiness(direct.db, clock.now)).find((x) => x.instrumentId === xau && x.interval === '5')!;
    expect(row.readiness.state).toBe('SYNC_FAILURE');
    expect(row.sync.failing).toBe(true);
    api.failStatus = null;
    await feed.candleCycle();
    const after = (await listCandleReadiness(direct.db, clock.now)).find((x) => x.instrumentId === xau && x.interval === '5')!;
    expect(after.sync).toMatchObject({ failing: false, lastError: null });
    expect(after.readiness.behindBars).toBeLessThanOrEqual(1);
    // The bar the exchange never published (previous test) stays a hole: no invented candle fills it,
    // so readiness reports the short run and where it breaks until 200 newer bars exist.
    expect(after.readiness.state).toBe('INSUFFICIENT_HISTORY');
    expect(after.readiness.gapAt).toBe(new Date(BAR.getTime() + M5).toISOString());
  });
});

/* ───────────────────────── EMA 200 at the signal cutoff (dispatch and entry) ───────────────────────── */

describe('EMA 200 entry evaluation at the signal cutoff', () => {
  let emaVersion: string;
  let aBlock: string;
  let bBlock: string;
  const bar = new Date('2026-11-08T09:15:00Z');
  const close = new Date(bar.getTime() + M15);
  const entryOf = async (email: string) =>
    (await direct.db
      .select()
      .from(schema.signalDecisions)
      .where(and(eq(schema.signalDecisions.ownerId, await userId(email)), eq(schema.signalDecisions.step, 'ENTRY_V1')))
      .orderBy(desc(schema.signalDecisions.evaluatedAt)))[0];

  /** Fresh DB; A on an EMA 200 version, B on the fixture version (EMA off); same lineage, same contract. */
  async function setup() {
    await resetAndSeed();
    clock.now = plus(close, 3);
    setTestClock(() => clock.now);
    cookies.a = await signIn(USERS.investorA.email);
    cookies.b = await signIn(USERS.investorB.email);
    cookies.admin = await signIn(USERS.admin.email);
    emaVersion = await publishVersion({ emaFilter: 'EMA200' });
    const mk = async (cookie: string, strategyVersionId: string) => {
      const c = await call(blocks.POST, { method: 'POST', path: '/x', cookie, body: blockBody({ strategyVersionId, weekdays: ALL_DAYS }) });
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      return (await call(resume.POST, { method: 'POST', path: '/x', cookie, params: { id: c.body.id }, ifMatch: c.body.revision })).body.id as string;
    };
    aBlock = await mk(cookies.a, emaVersion);
    bBlock = await mk(cookies.b, VERSION);
  }

  it('the alert arrives before the signal bar candle: the EMA entry waits (bounded), the EMA-off entry does not; the candle arrives → evaluated through the signal bar', async () => {
    await setup();
    // History through the bar BEFORE the signal bar, plus a quote: the signal bar candle is not stored yet.
    await writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: new Date(bar.getTime() - M15), count: 260, endClose: '64990', trend: 'UP', quoteAt: clock.now });
    expect(await deliver('BULLISH_FLIP', bar, '65000.5')).toBe(202);
    const first = await drain(clock.now);
    expect(first.find((r) => r.summary)?.summary).toMatchObject({ entriesWaitingForCandle: 1, entriesApproved: 1 });
    expect(await entryOf(USERS.investorA.email)).toBeUndefined(); // not skipped: waiting
    expect(await entryOf(USERS.investorB.email)).toMatchObject({ status: 'ENTRY_APPROVED', orderBlockId: bBlock }); // EMA off: no delay
    const waiting = await direct.db.select().from(schema.jobs).where(like(schema.jobs.dedupeKey, '%:ema-candle:%'));
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.runAfter.getTime()).toBe(clock.now.getTime() + 3_000);

    // The feed stores the signal bar 4 s after the close (with a LATER bar already present, which must not be used).
    clock.now = plus(close, 4);
    await writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: bar, count: 260, endClose: '65000', trend: 'UP', quoteAt: clock.now });
    await direct.db.insert(schema.marketCandles).values({ instrumentId: BTC, interval: '15', openTime: new Date(bar.getTime() + M15), open: '1', high: '1', low: '1', close: '1', closed: true, source: 'FIXTURE' });
    clock.now = plus(close, 6);
    setTestClock(() => clock.now);
    await drain(clock.now);
    const a = await entryOf(USERS.investorA.email);
    expect(a).toMatchObject({ status: 'ENTRY_APPROVED', orderBlockId: aBlock });
    expect((a!.detail as any).checks.ema).toMatchObject({ emaFilter: 'EMA200', through: bar.toISOString(), relation: 'ABOVE', candlesUsed: 261 }); // 261 stored bars through the signal bar; the later bar is not used
    // Exactly one entry decision per block, one screen per block, no duplicate order.
    expect((await direct.db.select().from(schema.orderIntents)).length).toBe(2);
  });

  it('the candle never arrives: after the bounded wait the entry is skipped EMA_UNAVAILABLE with the specific cause; a later candle is never used', async () => {
    await setup();
    await writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: new Date(bar.getTime() - M15), count: 260, endClose: '64990', trend: 'UP', quoteAt: clock.now });
    // A candle AFTER the signal bar is stored (as if recovered later): look-ahead must not fill the hole.
    await direct.db.insert(schema.marketCandles).values({ instrumentId: BTC, interval: '15', openTime: new Date(bar.getTime() + M15), open: '65000', high: '65000', low: '65000', close: '65000', closed: true, source: 'FIXTURE' });
    expect(await deliver('BULLISH_FLIP', bar, '65000.5')).toBe(202);
    await drain(clock.now);
    for (let s = 6; s <= EMA_CANDLE_WAIT_SECONDS + 6; s += 3) {
      clock.now = plus(close, s);
      setTestClock(() => clock.now);
      await writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: new Date(bar.getTime() - M15), count: 1, endClose: '64990', trend: 'UP', quoteAt: clock.now }); // keep the quote fresh
      await drain(clock.now);
    }
    const a = await entryOf(USERS.investorA.email);
    expect(a).toMatchObject({ status: 'SKIPPED', reason: 'EMA_UNAVAILABLE' });
    const d = a!.detail as any;
    expect(d.emaDiagnostics).toMatchObject({
      cause: 'SIGNAL_CANDLE_NOT_STORED',
      exchange: 'MEXC',
      instrument: 'BTC_USDT',
      timeframe: '15m',
      required: 200,
      available: 0,
      signalCutoff: bar.toISOString(),
      latestEligibleCandle: new Date(bar.getTime() - M15).toISOString()
    });
    expect(d.emaDiagnostics).toMatchObject({ category: 'MISSING_ELIGIBLE_CANDLE', categoryLabel: 'Missing eligible candle' });
    expect(d.reasonText).toMatch(/^EMA 200 could not be calculated from aligned closed candles\. Missing eligible candle: The closed candle of the signal bar had not been stored yet/);
    expect((a!.evaluatedAt.getTime() - close.getTime()) / 1000).toBeGreaterThanOrEqual(EMA_CANDLE_WAIT_SECONDS);
    // The investor sees the explanation in Signals.
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items[0];
    expect(out.entry).toMatchObject({ status: 'SKIPPED', reason: 'EMA_UNAVAILABLE', reasonText: d.reasonText });
    expect(out.entry.ema).toMatchObject({
      filter: 'EMA200',
      diagnostics: { category: 'MISSING_ELIGIBLE_CANDLE', categoryLabel: 'Missing eligible candle', exchange: 'MEXC', instrument: 'BTC_USDT', timeframe: '15m', required: 200, available: 0, signalCutoff: bar.toISOString() }
    });
    // B (EMA off) shows the filter as off, not as a failure.
    const outB = (await call(signalsApi.GET, { path: '/x', cookie: cookies.b })).body.items[0];
    expect(outB.entry.ema).toMatchObject({ filter: 'OFF', diagnostics: null });
  });

  it('the candle sync was failing at evaluation: EMA_UNAVAILABLE is classified "Sync failure" with the sync error', async () => {
    await setup();
    await writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: new Date(bar.getTime() - 6 * M15), count: 260, endClose: '64990', trend: 'UP', quoteAt: clock.now });
    const errAt = new Date(close.getTime() - 60_000).toISOString();
    await direct.db
      .insert(schema.marketFeedStatus)
      .values({ instrumentId: BTC, source: 'MEXC_PUBLIC', exchangeSymbol: 'BTC_USDT', candleSync: { '15': { lastSuccessAt: new Date(close.getTime() - 3_600_000).toISOString(), lastAttemptAt: errAt, lastError: 'GET kline: HTTP 503', lastErrorAt: errAt } } })
      .onConflictDoUpdate({ target: [schema.marketFeedStatus.instrumentId, schema.marketFeedStatus.source], set: { candleSync: { '15': { lastSuccessAt: new Date(close.getTime() - 3_600_000).toISOString(), lastAttemptAt: errAt, lastError: 'GET kline: HTTP 503', lastErrorAt: errAt } } } });
    expect(await deliver('BULLISH_FLIP', bar, '65000.5')).toBe(202);
    await drain(clock.now);
    const a = await entryOf(USERS.investorA.email);
    expect(a).toMatchObject({ status: 'SKIPPED', reason: 'EMA_UNAVAILABLE' });
    expect((a!.detail as any).emaDiagnostics).toMatchObject({ category: 'SYNC_FAILURE', categoryLabel: 'Sync failure', cause: 'CANDLE_SYNC_FAILURE', lastCandleSync: { lastError: 'GET kline: HTTP 503' } });
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items[0];
    expect(out.entry.ema.diagnostics).toMatchObject({ categoryLabel: 'Sync failure', lastSyncError: 'GET kline: HTTP 503' });
  });

  it('insufficient warm-up, a missing candle inside the window and stale history each get their own cause (no wait when the signal bar exists)', async () => {
    const cases: { name: string; write: () => Promise<unknown>; cause: string; at?: number }[] = [
      { name: 'warm-up', write: () => writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: bar, count: 150, endClose: '65000', trend: 'UP', quoteAt: clock.now }), cause: 'INSUFFICIENT_WARMUP' },
      { name: 'gap', write: () => writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: bar, count: 260, endClose: '65000', trend: 'UP', quoteAt: clock.now, omit: [new Date(bar.getTime() - 10 * M15)] }), cause: 'MISSING_REQUIRED_CANDLE' },
      { name: 'stale', write: () => writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: new Date(bar.getTime() - 12 * M15), count: 260, endClose: '65000', trend: 'UP', quoteAt: null }), cause: 'STALE_HISTORY', at: EMA_CANDLE_WAIT_SECONDS + 3 }
    ];
    for (const c of cases) {
      await setup();
      if (c.at) clock.now = plus(close, c.at);
      await c.write();
      await writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: new Date(bar.getTime() - 20 * M15), count: 1, endClose: '65000', trend: 'UP', quoteAt: clock.now });
      expect(await deliver('BULLISH_FLIP', bar, '65000.5')).toBe(202);
      const r = await drain(clock.now);
      expect(r.find((x) => x.summary)?.summary?.entriesWaitingForCandle, c.name).toBe(0);
      const a = await entryOf(USERS.investorA.email);
      expect(a, c.name).toMatchObject({ status: 'SKIPPED', reason: 'EMA_UNAVAILABLE' });
      expect((a!.detail as any).emaDiagnostics.cause, c.name).toBe(c.cause);
      if (c.cause === 'MISSING_REQUIRED_CANDLE') expect((a!.detail as any).emaDiagnostics).toMatchObject({ available: 10, brokeAt: new Date(bar.getTime() - 10 * M15).toISOString() });
    }
  });
});
