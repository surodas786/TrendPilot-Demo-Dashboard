import { and, desc, eq, isNull, lte, notInArray, sql } from 'drizzle-orm';
import {
  LEGACY_EXCHANGES,
  candleSyncFailing,
  Decimal,
  EMA_MAX_WINDOW,
  emaReadiness,
  FEED_POLICY,
  FEED_STATE_TEXT,
  isForeignPublicSource,
  newestClosedBarOpen,
  quoteAgeState,
  quoteSourceLabel,
  type CandleSyncRecord,
  type EmaReadiness,
  type FeedState
} from '@trendpilot/domain';
import type { Executor } from '../client';
import { instruments, marketCandles, marketFeedEvents, marketFeedStatus, marketQuotes, orderBlocks, serviceHeartbeats, strategyVersions } from '../schema';
import type { TickerStreamStatus } from './mexcWs';

/** Admin read model for MKT-02 feed health. Contract-level only; no investor data. */

export interface ContractMismatch {
  field: string;
  platform: string;
  exchange: string;
}

export interface FeedHealthDto {
  instrumentId: string;
  /** MEXC or BITUNIX: the venue this contract trades on (BTCUSDT exists once per exchange). */
  exchange: string;
  symbol: string;
  exchangeSymbol: string;
  /** A numeric exchange market ID (legacy rows only); null for symbol-addressed exchanges. */
  marketId: number | null;
  /** Currency prices are quoted in (USDT, USDC). */
  quoteCurrency: string;
  instrumentStatus: string;
  /** Source of the newest stored quote for this contract (whatever wrote it). */
  latestQuote: { source: string; channel: string | null; sourceLabel: string; asOf: string; ageSeconds: number; bid: string; ask: string; mark: string; last: string; freshness: 'FRESH' | 'STALE' } | null;
  feed: {
    /** The instrument's own public feed: MEXC_PUBLIC for MEXC pairs, BITUNIX_PUBLIC for Bitunix pairs. */
    source: 'MEXC_PUBLIC' | 'BITUNIX_PUBLIC';
    state: FeedState;
    stateText: string;
    /** The stored state can lag when the feed process is stopped; this flags that case. */
    reporting: boolean;
    stateSince: string | null;
    lastQuoteAt: string | null;
    lastSuccessAt: string | null;
    consecutiveFailures: number;
    nextRetryAt: string | null;
    lastError: string | null;
    clockOffsetMs: number | null;
    /** Channel of the newest written quote (WS, REST_FALLBACK, REST_POLL). */
    quoteChannel: string | null;
    /** Newest WebSocket ticker receipt for this contract (repeats included). */
    lastStreamAt: string | null;
    lastCandleOpen: Record<string, string>;
    contractMismatches: ContractMismatch[];
    contractCheckedAt: string | null;
    updatedAt: string;
  } | null;
}

export interface FeedEventDto {
  id: string;
  symbol: string;
  /** Exchange of the contract the event belongs to (the same symbol exists on several exchanges). */
  exchange: string;
  kind: string;
  message: string;
  windowFrom: string | null;
  windowTo: string | null;
  createdAt: string;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function listFeedHealth(db: Executor, now = new Date()): Promise<FeedHealthDto[]> {
  const rows = await db
    .select({ i: instruments, f: marketFeedStatus })
    .from(instruments)
    .leftJoin(marketFeedStatus, eq(marketFeedStatus.instrumentId, instruments.id))
    // A removed exchange (Lighter) has no feed any more: its contracts are history only.
    .where(notInArray(instruments.exchange, [...LEGACY_EXCHANGES]))
    .orderBy(instruments.symbol);
  const byInst = await latestQuoteRows(db, now);
  return rows.map(({ i, f }) => {
    const q = byInst.get(i.id);
    const asOf = q ? new Date(q.as_of) : null;
    let reporting = f ? now.getTime() - f.updatedAt.getTime() <= Math.max(FEED_POLICY.maxQuoteAgeMs, 30_000) : false;
    // Bitunix prices arrive on their own WebSocket stream; their status row is written
    // by the candle sync only and never carries a quote state. Their state is therefore judged from
    // the newest stored quote of their OWN public source, with the existing freshness limit.
    let state = (f?.state ?? 'STARTING') as FeedState;
    // Same rule when the candle sync has not written a status row yet: a healthy Bitunix stream
    // must not read "not started" just because no candle was synced for the contract.
    const ownStream = i.exchange !== 'MEXC' && !!q && q.source === `${i.exchange}_PUBLIC`;
    if ((f || ownStream) && i.exchange !== 'MEXC') {
      const own = q && q.source === `${i.exchange}_PUBLIC` && asOf ? asOf : null;
      state = own ? (quoteAgeState(own, now) === 'FRESH' ? 'HEALTHY' : 'STALE') : 'STARTING';
      reporting = state === 'HEALTHY';
    }
    return {
      instrumentId: i.id,
      exchange: i.exchange,
      symbol: i.symbol,
      exchangeSymbol: i.exchangeSymbol,
      marketId: i.exchangeMarketId ?? null,
      quoteCurrency: i.quote,
      instrumentStatus: i.status,
      latestQuote:
        q && asOf
          ? {
              source: q.source,
              channel: q.channel,
              sourceLabel: quoteSourceLabel(q.source, q.channel),
              asOf: asOf.toISOString(),
              ageSeconds: Math.max(0, Math.round((now.getTime() - asOf.getTime()) / 1000)),
              bid: q.bid,
              ask: q.ask,
              mark: q.mark,
              last: q.last,
              freshness: quoteAgeState(asOf, now) === 'FRESH' ? 'FRESH' : 'STALE'
            }
          : null,
      feed: f
        ? {
            source: i.exchange === 'BITUNIX' ? 'BITUNIX_PUBLIC' : 'MEXC_PUBLIC',
            state,
            stateText: FEED_STATE_TEXT[state] ?? state,
            reporting,
            stateSince: iso(f.stateSince),
            lastQuoteAt: iso(f.lastQuoteAt),
            lastSuccessAt: iso(f.lastSuccessAt),
            consecutiveFailures: f.consecutiveFailures,
            nextRetryAt: iso(f.nextRetryAt),
            lastError: f.lastError,
            clockOffsetMs: f.clockOffsetMs,
            quoteChannel: f.quoteChannel,
            lastStreamAt: iso(f.lastStreamAt),
            lastCandleOpen: (f.lastCandleOpen as Record<string, string> | null) ?? {},
            contractMismatches: (f.contractCheck as { mismatches?: ContractMismatch[] } | null)?.mismatches ?? [],
            contractCheckedAt: iso(f.contractCheckedAt),
            updatedAt: f.updatedAt.toISOString()
          }
        : ownStream && asOf
          ? {
              source: 'BITUNIX_PUBLIC' as const,
              state,
              stateText: FEED_STATE_TEXT[state] ?? state,
              reporting,
              stateSince: null,
              lastQuoteAt: asOf.toISOString(),
              lastSuccessAt: asOf.toISOString(),
              consecutiveFailures: 0,
              nextRetryAt: null,
              lastError: null,
              clockOffsetMs: null,
              quoteChannel: q!.channel,
              lastStreamAt: asOf.toISOString(),
              lastCandleOpen: {},
              contractMismatches: [],
              contractCheckedAt: null,
              updatedAt: asOf.toISOString()
            }
          : null
    };
  });
}

export async function listFeedEvents(db: Executor, limit = 50): Promise<FeedEventDto[]> {
  const rows = await db
    .select({ e: marketFeedEvents, symbol: instruments.symbol, exchange: instruments.exchange })
    .from(marketFeedEvents)
    .innerJoin(instruments, eq(instruments.id, marketFeedEvents.instrumentId))
    .orderBy(desc(marketFeedEvents.createdAt), desc(marketFeedEvents.id))
    .limit(Math.min(Math.max(limit, 1), 200));
  return rows.map(({ e, symbol, exchange }) => ({ id: e.id, symbol, exchange, kind: e.kind, message: e.message, windowFrom: iso(e.windowFrom), windowTo: iso(e.windowTo), createdAt: e.createdAt.toISOString() }));
}

type QuoteRow = { instrument_id: string; as_of: Date | string; bid: string; ask: string; mark: string; last: string; source: string; channel: string | null };

/** Newest quote per instrument stamped at or before now (+2 s skew), like `latestQuote`. */
async function latestQuoteRows(db: Executor, now: Date): Promise<Map<string, QuoteRow>> {
  const latest = await db.execute<QuoteRow>(sql`
    SELECT DISTINCT ON (instrument_id) instrument_id, as_of, bid, ask, mark, last, source, channel
    FROM ${marketQuotes}
    WHERE as_of <= ${new Date(now.getTime() + 2_000).toISOString()}::timestamptz
    ORDER BY instrument_id, as_of DESC`);
  return new Map(latest.rows.map((r) => [r.instrument_id, r]));
}

/** A MEXC public price on a Bitunix contract, or a Bitunix public price on a MEXC contract. */
// A public price from another exchange's feed (exact source match); defined in the domain.
export { isForeignPublicSource };

/** "74651.000000000000" → "74651" (the form the live stream pushes). */
const num = (v: string) => new Decimal(v).toFixed();

/** One contract's newest stored quote, as shown to investors and admins (live via the quote stream). */
export interface LiveQuoteDto {
  instrumentId: string;
  /** MEXC or BITUNIX. The quote below always comes from this exchange's own feed. */
  exchange: string;
  /** A numeric exchange market ID (legacy rows only); null for symbol-addressed exchanges. */
  marketId: number | null;
  /** Currency the prices are quoted in (USDT, USDC). */
  quoteCurrency: string;
  symbol: string;
  exchangeSymbol: string;
  quote: { bid: string; ask: string; mark: string; last: string; source: string; channel: string | null; sourceLabel: string; asOf: string } | null;
}

/**
 * TrendPilot's latest stored quote per contract. Reads the database only: refreshing a page never
 * calls MEXC. Investors see published contracts; admins see every contract.
 */
export async function listLatestQuotes(db: Executor, now = new Date(), o: { publishedOnly?: boolean } = {}): Promise<LiveQuoteDto[]> {
  const rows = await db
    .select({ id: instruments.id, exchange: instruments.exchange, symbol: instruments.symbol, exchangeSymbol: instruments.exchangeSymbol, marketId: instruments.exchangeMarketId, quote: instruments.quote, status: instruments.status })
    .from(instruments)
    .where(notInArray(instruments.exchange, [...LEGACY_EXCHANGES]))
    .orderBy(instruments.symbol, instruments.exchange);
  const byInst = await latestQuoteRows(db, now);
  return rows
    .filter((r) => !o.publishedOnly || r.status === 'PUBLISHED')
    .map((r) => {
      // Keyed by instrument: a Bitunix row only ever shows a quote stored for the Bitunix instrument.
      // Defence in depth: a public quote from the other exchange's feed is never shown for this row.
      const row = byInst.get(r.id);
      const q = row && !isForeignPublicSource(r.exchange, row.source) ? row : undefined;
      return {
        instrumentId: r.id,
        exchange: r.exchange,
        marketId: r.marketId ?? null,
        quoteCurrency: r.quote,
        symbol: r.symbol,
        exchangeSymbol: r.exchangeSymbol,
        quote: q ? { bid: num(q.bid), ask: num(q.ask), mark: num(q.mark), last: num(q.last), source: q.source, channel: q.channel, sourceLabel: quoteSourceLabel(q.source, q.channel), asOf: new Date(q.as_of).toISOString() } : null
      };
    });
}

/** What the running feed process reports about its ticker transport (from its heartbeat). */
export interface FeedTransportDto {
  instance: string;
  lastSeenAt: string;
  reporting: boolean;
  /** `ws` (WebSocket primary) or `rest` (legacy polling). */
  tickerSource: string | null;
  restFallback: boolean | null;
  stream: TickerStreamStatus | null;
  /** REST requests since the process started, by endpoint. */
  restCalls: Record<string, number>;
  restPausedUntil: string | null;
  /** Other feed instances reporting at the same time (should be none: one feed per deployment). */
  otherInstances: string[];
}

export async function getFeedTransport(db: Executor, now = new Date()): Promise<FeedTransportDto | null> {
  const rows = await db
    .select()
    .from(serviceHeartbeats)
    .where(and(eq(serviceHeartbeats.service, 'market-feed'), isNull(serviceHeartbeats.stoppedAt)))
    .orderBy(desc(serviceHeartbeats.lastSeenAt));
  const live = rows.filter((r) => now.getTime() - r.lastSeenAt.getTime() <= 45_000);
  const h = live[0] ?? rows[0];
  if (!h) return null;
  const d = (h.detail ?? {}) as { tickerSource?: string; restFallback?: boolean; stream?: TickerStreamStatus; restCalls?: Record<string, number>; restPausedUntil?: string | null };
  return {
    instance: h.instance,
    lastSeenAt: h.lastSeenAt.toISOString(),
    reporting: now.getTime() - h.lastSeenAt.getTime() <= 45_000,
    tickerSource: d.tickerSource ?? null,
    restFallback: d.restFallback ?? null,
    stream: d.stream ?? null,
    restCalls: d.restCalls ?? {},
    restPausedUntil: d.restPausedUntil ?? null,
    otherInstances: live.filter((r) => r.instance !== h.instance && (r.detail as { role?: string })?.role !== 'standby').map((r) => r.instance)
  };
}

/* ───────────────────────── EMA 200 candle readiness ───────────────────────── */

export interface CandleReadinessDto {
  instrumentId: string;
  exchange: string;
  symbol: string;
  exchangeSymbol: string;
  instrumentStatus: string;
  interval: '5' | '15';
  /** Order blocks on this contract whose strategy version uses EMA 200 at this timeframe. */
  emaBlocks: number;
  readiness: EmaReadiness;
  sync: CandleSyncRecord & { failing: boolean };
}

/**
 * Admin read model: would an EMA 200 signal on the most recent closed bar find its history now, per
 * published contract (or one with an EMA 200 order block) and timeframe? Uses the evaluation's own
 * rule: consecutive closed candles of the contract's own exchange source.
 */
export async function listCandleReadiness(db: Executor, now = new Date()): Promise<CandleReadinessDto[]> {
  const insts = await db.select().from(instruments).where(notInArray(instruments.exchange, [...LEGACY_EXCHANGES])).orderBy(instruments.exchange, instruments.symbol);
  const blockRows = await db
    .select({ instrumentId: orderBlocks.instrumentId, timeframe: strategyVersions.timeframe, n: sql<number>`count(*)`.mapWith(Number) })
    .from(orderBlocks)
    .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
    .where(eq(strategyVersions.emaFilter, 'EMA200'))
    .groupBy(orderBlocks.instrumentId, strategyVersions.timeframe);
  const feeds = await db.select().from(marketFeedStatus);
  const out: CandleReadinessDto[] = [];
  for (const i of insts) {
    const blocksFor = (interval: string) => blockRows.filter((b) => b.instrumentId === i.id && b.timeframe === `${interval}m`).reduce((s, b) => s + b.n, 0);
    if (i.status !== 'PUBLISHED' && !blocksFor('5') && !blocksFor('15')) continue;
    const feed = feeds.find((f) => f.instrumentId === i.id && f.source === `${i.exchange}_PUBLIC`);
    for (const interval of ['5', '15'] as const) {
      const intervalMs = Number(interval) * 60_000;
      const expectedOpen = newestClosedBarOpen(interval, now.getTime());
      const rows = await db
        .select({ openTime: marketCandles.openTime, closed: marketCandles.closed, source: marketCandles.source })
        .from(marketCandles)
        .where(and(eq(marketCandles.instrumentId, i.id), eq(marketCandles.interval, interval), lte(marketCandles.openTime, expectedOpen)))
        .orderBy(desc(marketCandles.openTime))
        .limit(EMA_MAX_WINDOW);
      const own = rows.filter((r) => !isForeignPublicSource(i.exchange, r.source));
      const sync = (feed?.candleSync as Record<string, CandleSyncRecord> | null)?.[interval] ?? {};
      const failing = candleSyncFailing(sync, now);
      out.push({
        instrumentId: i.id,
        exchange: i.exchange,
        symbol: i.symbol,
        exchangeSymbol: i.exchangeSymbol,
        instrumentStatus: i.status,
        interval,
        emaBlocks: blocksFor(interval),
        readiness: emaReadiness({ candles: own, expectedOpen, intervalMs, syncFailing: failing }),
        sync: { ...sync, failing }
      });
    }
  }
  return out;
}
