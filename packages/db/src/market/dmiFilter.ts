import {
  computeDmiReading,
  DMI_CALC_VERSION,
  DMI_CAUSE_TEXT,
  dmiRecoveryOutcome,
  EMA_CANDLE_RETRY_MS,
  type DmiRecoveryRecord,
  DMI_REASON_TEXT,
  dmiReadable,
  dmiWindowBars,
  evaluateDmiRules,
  isForeignPublicSource,
  selectDmiWindow,
  type AdxGateResult,
  type AdxSettings,
  type DmiDataProblem,
  type DmiReading
} from '@trendpilot/domain';
import type { Executor } from '../client';
import { loadClosedCandles } from '../paper/market';
import { adxSourceFor } from './adx';
import { dmiRecoveryFetchState, dmiRecoveryKey, dmiRecoveryWaitsOf, type DmiRecoveryFetchState } from './dmiRecoveryState';

/**
 * Trend strength and direction filter, FIXED / CONDITIONAL modes: candle loading, the shared market
 * cache and the decision record. See docs/ADX_ENTRY_FILTER.md.
 *
 * Candles: the order block's OWN execution contract on its own exchange (`<EXCHANGE>_PUBLIC`, or
 * FIXTURE in tests and replays), the same rule as EMA 200 and the legacy ADX filter. A Bitunix
 * XAUUSDT block uses Bitunix XAUUSDT candles of the strategy timeframe; another exchange's candles
 * are never substituted. The TradingView chart that sent the signal is recorded beside it.
 *
 * Window: the signal bar's own completed candle and the completed candles before it
 * (dmiWindowBars), never the newest candle at decision time, so a delayed alert is judged on its own
 * candle. Signal-age limits are enforced before this runs (routing screen), so a stale signal never
 * reaches it. If the signal candle is not stored yet, the dispatcher's bounded wait re-dispatches
 * (signalCandlePending); after that the entry is skipped with INDICATOR_DATA_UNAVAILABLE.
 *
 * Cache: in-process, market data only (source, contract, timeframe, periods, rise count, signal
 * candle and calculation version). No investor, account or credential data is part of a key or a
 * value. Only valid readings are cached; a failure is recomputed next time.
 */

const CACHE_MAX = 512;
const cache = new Map<string, { reading: DmiReading; candleSource: string | null }>();

export const dmiCacheKey = (i: { source: string; instrumentId: string; interval: string; settings: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>; signalBarOpen: Date }) =>
  [DMI_CALC_VERSION, i.source, i.instrumentId, `${i.interval}m`, i.settings.diLength, i.settings.adxSmoothing, i.settings.adxRiseCount, i.signalBarOpen.toISOString()].join('|');

/** Test seam: clears the shared market cache. */
export const clearDmiCache = () => cache.clear();
export const dmiCacheSize = () => cache.size;

function remember(key: string, r: { reading: DmiReading; candleSource: string | null }) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, r);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

export interface DmiReadingResult {
  ok: boolean;
  reading: DmiReading | null;
  problem: DmiDataProblem | null;
  source: string;
  candleSource: string | null;
  cached: boolean;
}

/** The reading on a signal candle (shared market data; no investor data involved). */
export async function dmiReadingAt(
  db: Executor,
  i: { instrument: { id: string; exchange: string }; interval: string; settings: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>; signalBarOpen: Date; now: Date }
): Promise<DmiReadingResult> {
  const source = adxSourceFor(i.instrument.exchange);
  if (!source) return { ok: false, reading: null, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SOURCE_UNRESOLVED', detail: { exchange: i.instrument.exchange } }, source: 'UNRESOLVED', candleSource: null, cached: false };
  const key = dmiCacheKey({ source, instrumentId: i.instrument.id, interval: i.interval, settings: i.settings, signalBarOpen: i.signalBarOpen });
  const hit = cache.get(key);
  if (hit) return { ok: true, reading: hit.reading, problem: null, source, candleSource: hit.candleSource, cached: true };
  const bars = dmiWindowBars(i.settings);
  const intervalMs = Number(i.interval) * 60_000;
  // One candle more than the window: the candle before it, for the open-is-previous-close check of
  // the window's first candle. Rows are unique per (contract, timeframe, open time), newest first → sorted.
  const candles = (await loadClosedCandles(db, i.instrument.id, i.interval, i.signalBarOpen, bars + 1)).filter((c) => !isForeignPublicSource(i.instrument.exchange, c.source ?? ''));
  const w = selectDmiWindow({ candles, signalBarOpen: i.signalBarOpen, intervalMs, bars, now: i.now });
  if (!w.ok) return { ok: false, reading: null, problem: w.problem, source, candleSource: candles.at(-1)?.source ?? null, cached: false };
  const r = computeDmiReading(w.window, i.settings, w.prior);
  const candleSource = w.window.at(-1)!.source ?? null;
  if (!r.ok) return { ok: false, reading: null, problem: r.problem, source, candleSource, cached: false };
  // FIXTURE readings are test data and are not shared across tests.
  if (candleSource !== 'FIXTURE') remember(key, { reading: r.reading, candleSource });
  return { ok: true, reading: r.reading, problem: null, source, candleSource, cached: false };
}

const round = (v: number) => Number(v.toPrecision(15));

/**
 * The FIXED / CONDITIONAL gate for one new entry (signal entry or the opening leg of a reversal).
 * `settings` is the ONE validated snapshot of the pinned strategy version used for the whole decision.
 */
export async function dmiGateFor(
  db: Executor,
  i: {
    settings: AdxSettings;
    instrument: { id: string; exchange: string; exchangeSymbol: string };
    interval: string;
    side: 'LONG' | 'SHORT';
    signalBarOpen: Date;
    now: Date;
    context?: Record<string, unknown>;
    /** The signal's close and max age: classify a final data failure (recovery exhausted vs signal expired). */
    recovery?: { barCloseAt: Date | null; signalMaxAgeSeconds: number | null };
  }
): Promise<AdxGateResult> {
  const s = i.settings;
  if (s.mode === 'OFF') return { pass: true, reason: 'FILTER_DISABLED', detail: { adxFilter: 'OFF', mode: 'OFF', filterReason: 'FILTER_DISABLED' } };
  if (s.mode !== 'FIXED' && s.mode !== 'CONDITIONAL') throw new Error(`dmiGateFor: mode ${s.mode} is not a signal-candle mode.`);
  const intervalMs = Number(i.interval) * 60_000;
  const effective = {
    mode: s.mode,
    diLength: s.diLength,
    adxSmoothing: s.adxSmoothing,
    ...(s.mode === 'FIXED' ? { fixedAdxMinimum: s.fixedAdxMinimum } : { conditionalAdxLower: s.conditionalAdxLower, conditionalAdxUpper: s.conditionalAdxUpper, requireAdxRising: s.requireAdxRising, adxRiseCount: s.adxRiseCount }),
    diConfirmationScope: s.diConfirmationScope,
    minimumDiDifference: s.minimumDiDifference,
    timeframeMode: s.timeframeMode
  };
  // FIXED mode does not use the rising check, but the window includes adxRiseCount anyway so one
  // definition of the window serves both modes (the extra candles only lengthen the warm-up).
  const readingSettings = { diLength: s.diLength, adxSmoothing: s.adxSmoothing, adxRiseCount: s.adxRiseCount };
  let res: DmiReadingResult;
  try {
    res = await dmiReadingAt(db, { instrument: i.instrument, interval: i.interval, settings: readingSettings, signalBarOpen: i.signalBarOpen, now: i.now });
  } catch (e) {
    res = { ok: false, reading: null, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'NO_CANDLES', detail: { error: (e instanceof Error ? e.message : String(e)).slice(0, 200) } }, source: adxSourceFor(i.instrument.exchange) ?? 'UNRESOLVED', candleSource: null, cached: false };
  }
  const target = { instrumentId: i.instrument.id, interval: i.interval, signalBarOpen: i.signalBarOpen };
  // Refetches: the durable record (all processes). Waits: this process's diagnostic count.
  let rs: DmiRecoveryFetchState = { fetches: 0, lastFetchAtMs: null, persistent: false, lastFetchError: null };
  rs = await dmiRecoveryFetchState(db, target).catch(() => rs);
  const waits = dmiRecoveryWaitsOf(dmiRecoveryKey(target));
  const recovery: DmiRecoveryRecord = {
    outcome: dmiRecoveryOutcome({
      ok: res.ok,
      cause: res.problem?.cause ?? null,
      waits,
      fetches: rs.fetches,
      persistent: rs.persistent,
      barCloseAt: i.recovery?.barCloseAt ?? null,
      now: i.now,
      signalMaxAgeSeconds: i.recovery?.signalMaxAgeSeconds ?? null,
      retryMs: EMA_CANDLE_RETRY_MS
    }),
    waits,
    fetches: rs.fetches,
    persistent: rs.persistent,
    lastFetchError: rs.lastFetchError,
    signalAgeSeconds: i.recovery?.barCloseAt ? Math.round((i.now.getTime() - i.recovery.barCloseAt.getTime()) / 1000) : null
  };
  const base: Record<string, unknown> = {
    adxFilter: 'ON',
    mode: s.mode,
    calcVersion: DMI_CALC_VERSION,
    settings: effective,
    analysisExchange: i.instrument.exchange,
    analysisSymbol: i.instrument.exchangeSymbol,
    analysisSource: res.source,
    candleSource: res.candleSource,
    timeframe: `${i.interval}m`,
    signalDirection: i.side,
    signalBarOpen: i.signalBarOpen.toISOString(),
    signalBarClose: new Date(i.signalBarOpen.getTime() + intervalMs).toISOString(),
    adxCandleOpen: i.signalBarOpen.toISOString(),
    adxCandleClose: new Date(i.signalBarOpen.getTime() + intervalMs).toISOString(),
    decisionAt: i.now.toISOString(),
    windowBars: dmiWindowBars(readingSettings),
    recovery,
    ...(i.context ?? {})
  };
  if (!res.ok || !res.reading) {
    const p = res.problem!;
    return {
      pass: false,
      reason: p.reason,
      detail: {
        ...base,
        filterReason: p.reason,
        adxReason: p.reason,
        failedConditions: [p.reason],
        cause: p.cause,
        // Final data outcome: CANDLE_RECOVERY_EXHAUSTED / SIGNAL_EXPIRED_DURING_RECOVERY / NOT_RECOVERABLE.
        dataOutcome: recovery.outcome,
        dataProblem: { reason: p.reason, cause: p.cause, causeText: DMI_CAUSE_TEXT[p.cause], ...(p.detail ?? {}) },
        filterPassed: false,
        // No indicator value is reported when the calculation did not run on valid data.
        adx: null,
        plusDi: null,
        minusDi: null,
        reasonText: DMI_REASON_TEXT[p.reason],
        readable: dmiReadable({ side: i.side, settings: s, reading: null, evaluation: null, problem: p, recovery })
      }
    };
  }
  const r = res.reading;
  const e = evaluateDmiRules(s, i.side, r);
  const readable = dmiReadable({ side: i.side, settings: s, reading: r, evaluation: e });
  const detail: Record<string, unknown> = {
    ...base,
    filterReason: e.reason,
    adxReason: e.reason,
    failedConditions: e.failed,
    filterPassed: e.pass,
    note: e.pass ? 'Filter passed only; other entry checks decide whether an order is placed.' : null,
    // Full precision (comparisons used these exact values); display rounding happens in the UI.
    adx: round(r.adx),
    plusDi: round(r.plusDi),
    minusDi: round(r.minusDi),
    adxHistory: r.adxSeries.map((v, k) => ({ candleOpen: r.adxOpens[k], adx: round(v) })),
    range: e.range,
    risingRequired: e.risingRequired,
    risingPassed: e.risingPassed,
    diRequired: e.diRequired,
    diPassed: e.diPassed,
    diAgreement: e.diAgreement,
    // DI confirmation evidence: directional difference (Long +DI − −DI, Short −DI − +DI), the configured
    // minimum (DI points) and the outcome, so a direction mismatch is distinguishable from a too-small gap.
    diDifference: round(e.diDifference),
    minimumDiDifference: e.minimumDiDifference,
    diResult: e.diResult,
    windowStart: r.windowStart,
    windowEnd: r.windowEnd,
    openIsPreviousClose: r.openIsPreviousClose,
    cachedReading: res.cached,
    dataProblem: null,
    cause: null,
    reasonText: e.pass ? DMI_REASON_TEXT.FILTER_PASSED : DMI_REASON_TEXT[e.reason],
    readable
  };
  return e.pass ? { pass: true, reason: 'FILTER_PASSED', detail } : { pass: false, reason: e.reason as Exclude<typeof e.reason, 'FILTER_PASSED' | 'FILTER_DISABLED'>, detail };
}
