import { and, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { hostname } from 'node:os';
import { candleOpenConventionFor, checkCandleOhlc, dmiCauseRecoverable, dmiRecoveryFetchDue, DMI_RECOVERY_MAX_FETCHES, dmiWindowBars, emaCandleWaitAllowed, type AdxSettings, type CandleInterval } from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { instruments, marketCandles, orderBlocks, signalDecisions, signalEvents, strategyVersions } from '../schema';
import type { MexcKline } from './mexcPublic';
import { adxSourceFor } from './adx';
import { dmiReadingAt, type DmiReadingResult } from './dmiFilter';
import { claimDmiRecoveryFetch, countDmiRecoveryWait, dmiRecoveryFetchState, dmiRecoveryKey, finishDmiRecoveryFetch } from './dmiRecoveryState';
import { adxSettingsOfVersion } from '../repos/catalog';

/**
 * Bounded recovery of the candles the FIXED / CONDITIONAL ADX/DI filter needs for ONE signal candle.
 *
 * It extends the dispatcher's existing candle wait (EMA_CANDLE_RETRY_MS re-dispatch, bounded by
 * emaCandleWaitAllowed: ≤ EMA_CANDLE_WAIT_SECONDS after the close and never past the version's signal
 * max age, both measured from the signal's close time stored with the event); it adds no retry loop of
 * its own. Before each dispatch run (outside the dispatch
 * transaction, like refreshAdxForEvent) the window of every pending ADX entry is checked; when the
 * problem is one waiting can fix (dmiCauseRecoverable) the window is refetched from the contract's own
 * exchange public kline API (dmiRecoveryFetchDue: ≤ 4 requests per signal candle, backoff 3/6/12 s,
 * ≥ 150 ms between this process's requests to one exchange), each candle is validated (alignment, closed at `now`,
 * OHLC) and only valid candles that are new or changed are written, as that exchange's own source.
 * Invalid fetched candles are never written and nothing is invented or interpolated. If a refetch
 * returns the same failing data, the problem is persistent and the entry is decided at once.
 *
 * Limits that hold across worker restarts, duplicate jobs and several workers (all in the database):
 * the wait window (signal close time + emaCandleWaitAllowed), the four refetch attempts (a request is
 * sent only after its attempt row is inserted into market_candle_recovery_fetches) and the persistent
 * flag. Process-local, for diagnostics only: the wait count and the 150 ms request spacing.
 *
 * Only market data is written; no decision, intent or order is created here, so recovery can never
 * duplicate an entry (the dispatcher's (event, block, step) key and entryDecided still decide once).
 */

export interface DmiRecoverySource {
  klines(apiKey: string, interval: CandleInterval, fromOpen: Date, toOpen: Date): Promise<MexcKline[]>;
}

const sources = new Map<string, DmiRecoverySource>();
const lastRequestAt = new Map<string, number>();
export const DMI_RECOVERY_MIN_SPACING_MS = 150;

/** Registers (or removes) the public kline source used for recovery on one exchange. */
export function configureDmiRecoverySource(exchange: string, source: DmiRecoverySource | null) {
  if (source) sources.set(exchange, source);
  else sources.delete(exchange);
}
export const dmiRecoverySourceConfigured = (exchange: string) => sources.has(exchange);

const signatureOf = (r: DmiReadingResult) => (r.problem ? `${r.problem.cause}|${String((r.problem.detail as Record<string, unknown> | undefined)?.failingCandleOpen ?? '')}` : 'OK');
/** A signal candle not published yet is always worth another try (inside the wait); these are not. */
const PERSISTENT_IF_UNCHANGED = new Set(['CANDLE_OHLC_INVALID', 'CANDLE_HISTORY_GAP', 'INDICATOR_WARMUP_INSUFFICIENT', 'NO_CANDLES']);

export type DmiRecoveryAction = 'NOT_NEEDED' | 'NOT_RECOVERABLE' | 'PERSISTENT' | 'NOT_DUE' | 'NO_SOURCE' | 'FETCH_FAILED' | 'FETCHED';

export interface DmiRecoveryStep {
  action: DmiRecoveryAction;
  reading: DmiReadingResult;
  fetched?: number;
  written?: number;
  rejected?: { openTime: string; rule: string }[];
}

type Inst = { id: string; exchange: string; exchangeSymbol: string; exchangeMarketId?: number | null };

/** One recovery step for a signal candle (idempotent; safe to call from several dispatch runs). */
export async function recoverDmiWindow(
  db: Executor,
  i: { instrument: Inst; interval: string; settings: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>; signalBarOpen: Date; now: Date }
): Promise<DmiRecoveryStep> {
  const before = await dmiReadingAt(db, { instrument: i.instrument, interval: i.interval, settings: i.settings, signalBarOpen: i.signalBarOpen, now: i.now });
  if (before.ok) return { action: 'NOT_NEEDED', reading: before };
  if (!before.problem || !dmiCauseRecoverable(before.problem.cause)) return { action: 'NOT_RECOVERABLE', reading: before };
  const target = { instrumentId: i.instrument.id, interval: i.interval, signalBarOpen: i.signalBarOpen };
  const st = await dmiRecoveryFetchState(db, target);
  if (st.persistent) return { action: 'PERSISTENT', reading: before };
  const nowMs = i.now.getTime();
  if (!dmiRecoveryFetchDue(st.fetches, st.lastFetchAtMs, nowMs)) return { action: 'NOT_DUE', reading: before };
  const src = sources.get(i.instrument.exchange);
  const sourceName = adxSourceFor(i.instrument.exchange);
  if (!src || !sourceName) return { action: 'NO_SOURCE', reading: before };

  const interval = i.interval as CandleInterval;
  const ms = Number(i.interval) * 60_000;
  const bars = dmiWindowBars(i.settings) + 1; // + the candle before the window (open-is-previous-close check)
  const from = new Date(i.signalBarOpen.getTime() - (bars - 1) * ms);
  // Claim the attempt first (durable): only the run that inserted the row sends the request.
  const attempt = st.fetches + 1;
  if (attempt > DMI_RECOVERY_MAX_FETCHES) return { action: 'NOT_DUE', reading: before };
  const claimed = await claimDmiRecoveryFetch(db, { ...target, attempt, windowBars: bars, at: i.now, by: `${hostname()}:${process.pid}`, causeBefore: signatureOf(before) });
  if (!claimed) return { action: 'NOT_DUE', reading: before };

  // Exchange rate limit (Bitunix: 10 requests / s / IP): keep this process's recovery requests ≥ 150 ms apart.
  const wait = (lastRequestAt.get(i.instrument.exchange) ?? 0) + DMI_RECOVERY_MIN_SPACING_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, DMI_RECOVERY_MIN_SPACING_MS)));
  lastRequestAt.set(i.instrument.exchange, Date.now());

  const apiKey = i.instrument.exchange === 'LIGHTER' ? String(i.instrument.exchangeMarketId ?? '') : i.instrument.exchangeSymbol;
  let rows: MexcKline[];
  try {
    rows = await src.klines(apiKey, interval, from, i.signalBarOpen);
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 160);
    await finishDmiRecoveryFetch(db, { ...target, attempt, outcome: 'FETCH_FAILED', error: msg, causeAfter: signatureOf(before) });
    return { action: 'FETCH_FAILED', reading: before };
  }

  // Validate before writing: aligned, inside the requested range, closed at `now`, sane OHLC (the
  // same check as the calculation, with the previous fetched candle's close). Deterministic order.
  const byOpen = new Map<number, MexcKline>();
  for (const r of rows) byOpen.set(r.openTime.getTime(), r);
  const sorted = [...byOpen.values()].sort((a, b) => a.openTime.getTime() - b.openTime.getTime());
  const valid: MexcKline[] = [];
  const rejected: { openTime: string; rule: string }[] = [];
  for (const [k, r] of sorted.entries()) {
    const t = r.openTime.getTime();
    if (t % ms !== 0 || t < from.getTime() || t > i.signalBarOpen.getTime()) {
      rejected.push({ openTime: r.openTime.toISOString(), rule: 'OUT_OF_RANGE_OR_MISALIGNED' });
      continue;
    }
    if (t + ms > nowMs) {
      rejected.push({ openTime: r.openTime.toISOString(), rule: 'NOT_CLOSED' });
      continue;
    }
    // Previous close only from the consecutive candle; the open exception is the exchange's own convention.
    const prev = k > 0 && sorted[k - 1]!.openTime.getTime() === t - ms ? sorted[k - 1]!.close : null;
    const v = checkCandleOhlc(r, prev, candleOpenConventionFor(sourceName));
    // The first fetched candle has no fetched predecessor: its open is only checked if inside the range.
    if (!v.ok && !(k === 0 && v.rule === 'OPEN_OUTSIDE_RANGE')) {
      rejected.push({ openTime: r.openTime.toISOString(), rule: v.rule });
      continue;
    }
    valid.push(r);
  }
  let changedCount = 0;
  if (valid.length) {
    const existing = await db
      .select()
      .from(marketCandles)
      .where(and(eq(marketCandles.instrumentId, i.instrument.id), eq(marketCandles.interval, i.interval), gte(marketCandles.openTime, from), lte(marketCandles.openTime, i.signalBarOpen)));
    const have = new Map(existing.map((r) => [r.openTime.getTime(), r]));
    const changed = valid.filter((c) => {
      const o = have.get(c.openTime.getTime());
      // Numeric comparison: stored numerics come back zero-padded ("45.470000000000").
      return !o || !o.closed || o.source !== sourceName || Number(o.open) !== Number(c.open) || Number(o.high) !== Number(c.high) || Number(o.low) !== Number(c.low) || Number(o.close) !== Number(c.close);
    });
    for (const c of changed) {
      await db
        .insert(marketCandles)
        .values({ instrumentId: i.instrument.id, interval: i.interval, openTime: c.openTime, open: c.open, high: c.high, low: c.low, close: c.close, closed: true, source: sourceName })
        .onConflictDoUpdate({ target: [marketCandles.instrumentId, marketCandles.interval, marketCandles.openTime], set: { open: c.open, high: c.high, low: c.low, close: c.close, closed: true, source: sourceName } });
    }
    changedCount = changed.length;
  }
  const after = await dmiReadingAt(db, { instrument: i.instrument, interval: i.interval, settings: i.settings, signalBarOpen: i.signalBarOpen, now: i.now });
  // The exchange returned the same failing data: not transient, stop waiting for this candle (all processes).
  const persistent = !after.ok && !!after.problem && PERSISTENT_IF_UNCHANGED.has(after.problem.cause) && signatureOf(after) === signatureOf(before);
  await finishDmiRecoveryFetch(db, { ...target, attempt, outcome: 'FETCHED', fetched: rows.length, written: changedCount, persistent, causeAfter: signatureOf(after) });
  return { action: 'FETCHED', reading: after, fetched: rows.length, written: changedCount, rejected };
}

/**
 * Is this ADX entry still waiting for recoverable candle data? Read inside the dispatch transaction
 * (no network). Counts the wait (diagnostic only; the wait is bounded by the caller's
 * emaCandleWaitAllowed, and refetches by the durable attempt rows).
 */
export async function dmiDataPending(db: Executor, i: { instrument: Inst; interval: string; settings: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>; signalBarOpen: Date; now: Date }): Promise<boolean> {
  const r = await dmiReadingAt(db, { instrument: i.instrument, interval: i.interval, settings: i.settings, signalBarOpen: i.signalBarOpen, now: i.now });
  if (r.ok || !r.problem || !dmiCauseRecoverable(r.problem.cause)) return false;
  const target = { instrumentId: i.instrument.id, interval: i.interval, signalBarOpen: i.signalBarOpen };
  if ((await dmiRecoveryFetchState(db, target)).persistent) return false;
  countDmiRecoveryWait(dmiRecoveryKey(target));
  return true;
}

/**
 * Pre-dispatch recovery for one event (own short reads/writes, outside the dispatch transaction):
 * one step per (contract, ADX window) whose entry is still undecided and still inside the candle wait.
 * Never throws: a failure only leaves the entry to the normal wait and decision.
 */
export async function recoverDmiForEvent(db: Db, eventId: string, now: Date): Promise<DmiRecoveryStep[]> {
  const out: DmiRecoveryStep[] = [];
  try {
    const [event] = await db.select().from(signalEvents).where(eq(signalEvents.id, eventId));
    if (!event || event.disposition !== 'DISPATCH' || !event.barCloseAt || !event.barOpenAt) return out;
    const instrumentIds = [event.instrumentId, ...(event.targetInstrumentIds ?? []).filter((id) => id !== event.instrumentId)].filter((x): x is string => !!x);
    if (!instrumentIds.length) return out;
    const rows = await db
      .select({ block: { id: orderBlocks.id }, inst: instruments, version: strategyVersions })
      .from(orderBlocks)
      .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
      .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
      .where(and(inArray(orderBlocks.instrumentId, instrumentIds), eq(strategyVersions.packageId, event.packageId), isNull(orderBlocks.archivedAt)));
    const decided = new Set(
      (await db.select({ b: signalDecisions.orderBlockId }).from(signalDecisions).where(and(eq(signalDecisions.eventId, event.id), eq(signalDecisions.step, 'ENTRY_V1')))).map((r) => r.b)
    );
    const done = new Set<string>();
    for (const r of rows) {
      if (decided.has(r.block.id)) continue;
      const s = adxSettingsOfVersion(r.version);
      if (s.mode !== 'FIXED' && s.mode !== 'CONDITIONAL') continue;
      if (!emaCandleWaitAllowed({ barCloseAt: event.barCloseAt, now, signalMaxAgeSeconds: r.version.signalMaxAgeSeconds })) continue;
      const settings = { diLength: s.diLength, adxSmoothing: s.adxSmoothing, adxRiseCount: s.adxRiseCount };
      const k = `${r.inst.id}|${dmiWindowBars(settings)}|${s.diLength}|${s.adxSmoothing}|${s.adxRiseCount}`;
      if (done.has(k)) continue;
      done.add(k);
      out.push(
        await recoverDmiWindow(db, {
          instrument: { id: r.inst.id, exchange: r.inst.exchange, exchangeSymbol: r.inst.exchangeSymbol, exchangeMarketId: r.inst.exchangeMarketId },
          interval: event.interval,
          settings,
          signalBarOpen: event.barOpenAt,
          now
        })
      );
    }
  } catch {
    // The normal wait and decision still apply; the decision records the data problem.
  }
  return out;
}
