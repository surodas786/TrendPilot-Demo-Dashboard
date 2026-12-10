import { z } from 'zod';
import type { Candle } from './market';
import { Decimal } from './decimal';
import { adxSettingsSchema, wilderAdx, type AdxSettings, type DiConfirmationScope } from './adx';

/**
 * Trend strength and direction filter, FIXED and CONDITIONAL modes (migration 0044).
 *
 * Evaluated once per signal from the signal bar's OWN completed candle and the completed candles
 * before it (never the newest candle at decision time, never an unfinished candle). +DI, −DI and ADX
 * come from one Wilder DMI calculation (wilderAdx). Every comparison uses full floating-point
 * precision; rounding is for display only.
 *
 * Pure functions: window selection and validation, the reading, the rules and the readable text.
 * Candle loading, caching and logging live in @trendpilot/db (market/dmiFilter.ts).
 *
 * Passing this filter never creates a signal or opens a trade by itself: every other enabled entry
 * check still applies, and the filter is never consulted for exits.
 */

/** Bump when the calculation or the window changes; part of the cache key and recorded with every decision. */
export const DMI_CALC_VERSION = 'WILDER_DMI_V1';

/** Structured reason codes of this filter (signal_decisions.reason for a skip; detail.adx.filterReason always). */
export const DMI_FILTER_REASONS = [
  'FILTER_DISABLED',
  'FILTER_PASSED',
  'ADX_BELOW_FIXED_MINIMUM',
  'ADX_BELOW_CONDITIONAL_LOWER',
  'ADX_NOT_RISING',
  'DI_DIRECTION_MISMATCH',
  'DI_EQUAL',
  'DI_DIFFERENCE_BELOW_MINIMUM',
  'INDICATOR_DATA_UNAVAILABLE',
  'INDICATOR_DATA_INVALID'
] as const;
export type DmiFilterReason = (typeof DMI_FILTER_REASONS)[number];
export type DmiBlockReason = Exclude<DmiFilterReason, 'FILTER_DISABLED' | 'FILTER_PASSED'>;

export const DMI_REASON_TEXT: Record<DmiFilterReason, string> = {
  FILTER_DISABLED: 'The trend strength and direction filter is off for this strategy version.',
  FILTER_PASSED: 'The trend strength and direction filter passed. Other entry checks still apply; this is not an executed trade.',
  ADX_BELOW_FIXED_MINIMUM: 'ADX on the signal candle is below the fixed minimum. New entry skipped; exits are unaffected.',
  ADX_BELOW_CONDITIONAL_LOWER: 'ADX on the signal candle is below the conditional lower bound. New entry skipped; exits are unaffected.',
  ADX_NOT_RISING: 'ADX is in the conditional range but did not rise strictly on the required consecutive completed candles. New entry skipped; exits are unaffected.',
  DI_DIRECTION_MISMATCH: 'DI direction does not agree with the signal (Long needs +DI > −DI, Short needs −DI > +DI). New entry skipped; exits are unaffected.',
  DI_EQUAL: '+DI equals −DI on the signal candle, which confirms neither direction. New entry skipped; exits are unaffected.',
  DI_DIFFERENCE_BELOW_MINIMUM: 'DI direction agrees with the signal, but the gap between +DI and −DI is smaller than the configured minimum DI difference. New entry skipped; exits are unaffected.',
  INDICATOR_DATA_UNAVAILABLE: 'The completed candles needed for ADX/DI on the signal candle were not available (missing signal candle, gap or not enough history). New entry skipped; exits are unaffected.',
  INDICATOR_DATA_INVALID: 'The candle data or indicator values for the signal candle were invalid (non-finite values, impossible OHLC or zero range). New entry skipped; exits are unaffected.'
};

/**
 * Warm-up of the signal-candle modes, in periods of the longer length. Wilder smoothing keeps
 * (1 − 1/n)^k ≈ e^(−k/n) of its seed's deviation after k candles. Measured against TA-Lib with long
 * history (test/fixtures/dmi_reference_talib.json): the 0043 warm-up of 6 periods (114 candles for
 * 14/14) is off by up to 0.17 ADX points, enough to flip a decision at a threshold; 10 periods
 * (170 candles for 14/14) stay within 0.004. See docs/ADX_ENTRY_FILTER.md.
 */
export const DMI_STABILITY_PERIODS = 10;

/**
 * Completed candles evaluated per decision, ending with the signal candle: DI seed + ADX seed +
 * DMI_STABILITY_PERIODS × the longer period, plus one candle per required ADX rise so the OLDEST
 * ADX value compared in the rising check has the full warm-up too. A FIXED window (not "all stored
 * history") makes the value reproducible: the same candles give the same reading on every worker and
 * retry. Largest allowed (20, 20, rise 10): 40 + 200 + 10 = 250 ≤ the feed's 300-candle backfill.
 */
export const dmiWindowBars = (s: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>) =>
  s.diLength + s.adxSmoothing + DMI_STABILITY_PERIODS * Math.max(s.diLength, s.adxSmoothing) + s.adxRiseCount;

/**
 * Data causes of INDICATOR_DATA_UNAVAILABLE / INDICATOR_DATA_INVALID (recorded as `cause`; the
 * top-level reason stays one of the two so a data failure is never confused with an ADX threshold).
 *
 * UNAVAILABLE (waiting or a refetch can help): SOURCE_UNRESOLVED, NO_CANDLES, SIGNAL_CANDLE_MISSING,
 * SIGNAL_CANDLE_UNFINISHED, CANDLE_HISTORY_GAP, INDICATOR_WARMUP_INSUFFICIENT.
 * INVALID: CANDLE_TIMESTAMP_INVALID, CANDLE_OHLC_INVALID, CANDLE_SOURCE_CHANGED, INDICATOR_NON_FINITE,
 * INDICATOR_ZERO_RANGE.
 *
 * Decisions recorded before 10 Dec 2026 used SIGNAL_CANDLE_NOT_AVAILABLE, GAP, INSUFFICIENT_HISTORY,
 * MISALIGNED_TIMESTAMP, INVALID_CANDLE, NON_FINITE_INDICATOR, ZERO_RANGE and SOURCE_CHANGED (see
 * DMI_LEGACY_CAUSES).
 */
export const DMI_UNAVAILABLE_CAUSES = ['SOURCE_UNRESOLVED', 'NO_CANDLES', 'SIGNAL_CANDLE_MISSING', 'SIGNAL_CANDLE_UNFINISHED', 'CANDLE_HISTORY_GAP', 'INDICATOR_WARMUP_INSUFFICIENT'] as const;
export const DMI_INVALID_CAUSES = ['CANDLE_TIMESTAMP_INVALID', 'CANDLE_OHLC_INVALID', 'CANDLE_SOURCE_CHANGED', 'INDICATOR_NON_FINITE', 'INDICATOR_ZERO_RANGE'] as const;
export type DmiUnavailableCause = (typeof DMI_UNAVAILABLE_CAUSES)[number];
export type DmiInvalidCause = (typeof DMI_INVALID_CAUSES)[number];
export type DmiDataCause = DmiUnavailableCause | DmiInvalidCause;

/** Old cause names (decisions before 10 Dec 2026) → current names, for reading old records. */
export const DMI_LEGACY_CAUSES: Record<string, DmiDataCause> = {
  SIGNAL_CANDLE_NOT_AVAILABLE: 'SIGNAL_CANDLE_MISSING',
  GAP: 'CANDLE_HISTORY_GAP',
  INSUFFICIENT_HISTORY: 'INDICATOR_WARMUP_INSUFFICIENT',
  MISALIGNED_TIMESTAMP: 'CANDLE_TIMESTAMP_INVALID',
  INVALID_CANDLE: 'CANDLE_OHLC_INVALID',
  NON_FINITE_INDICATOR: 'INDICATOR_NON_FINITE',
  ZERO_RANGE: 'INDICATOR_ZERO_RANGE',
  SOURCE_CHANGED: 'CANDLE_SOURCE_CHANGED'
};

export const DMI_CAUSE_TEXT: Record<DmiDataCause, string> = {
  SOURCE_UNRESOLVED: 'No candle source is configured for this exchange.',
  NO_CANDLES: 'No stored candles at or before the signal candle.',
  SIGNAL_CANDLE_MISSING: 'The signal candle itself is not stored yet.',
  SIGNAL_CANDLE_UNFINISHED: 'The signal candle had not closed at decision time.',
  CANDLE_HISTORY_GAP: 'A candle inside the required history is missing.',
  INDICATOR_WARMUP_INSUFFICIENT: 'Not enough consecutive completed candles for the ADX/DI warm-up.',
  CANDLE_TIMESTAMP_INVALID: 'A candle timestamp is not a valid candle open time for this timeframe (alignment, units or a conflicting duplicate).',
  CANDLE_OHLC_INVALID: 'A candle has impossible OHLC values.',
  CANDLE_SOURCE_CHANGED: 'The required history mixes candles of different sources.',
  INDICATOR_NON_FINITE: 'The ADX/DI calculation produced a non-finite value.',
  INDICATOR_ZERO_RANGE: 'Every candle in the DI smoothing window had zero true range, so +DI and −DI are undefined (0/0).'
};

/** OHLC rules a candle can break (CANDLE_OHLC_INVALID `rule`). */
export type CandleOhlcRule = 'NON_FINITE' | 'NON_POSITIVE' | 'HIGH_BELOW_LOW' | 'CLOSE_OUTSIDE_RANGE' | 'OPEN_OUTSIDE_RANGE';

export type DmiDataProblem =
  | { reason: 'INDICATOR_DATA_UNAVAILABLE'; cause: DmiUnavailableCause; detail?: Record<string, unknown> }
  | { reason: 'INDICATOR_DATA_INVALID'; cause: DmiInvalidCause; detail?: Record<string, unknown> };

/**
 * How an exchange's kline `open` relates to its high and low.
 *
 *   STRICT (default: MEXC, Lighter, FIXTURE and any other source): the open must lie inside
 *   [low, high].
 *   BITUNIX_OPEN_IS_PREVIOUS_CLOSE (source BITUNIX_PUBLIC only): Bitunix Futures klines set every
 *   candle's open to the previous candle's close, while high and low cover only the trades inside the
 *   candle. After a jump between candles the open therefore lies outside [low, high]; that candle is
 *   the exchange's own published data, not corruption.
 *
 * Measured 10 Dec 2026 on the public APIs, 5m candles (scripts/ops/candle-open-convention.mjs):
 *   Bitunix XAGUSDT / XAUUSDT / BTCUSDT: 30 / 35 / 21 of 1,000 candles with the open outside
 *     [low, high], every one with open = the previous consecutive close exactly.
 *   MEXC BTC_USDT / ETH_USDT / SILVER_USDT / XAUT_USDT: open = previous close too, but 0 of 1,000
 *     outside [low, high] (MEXC's high and low include the open).
 *   Lighter markets 0 and 1: 0 of 500 outside (the open is the first trade).
 * So the exception is a Bitunix convention and is applied to Bitunix candles only.
 */
export type CandleOpenConvention = 'STRICT' | 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE';
export const candleOpenConventionFor = (source: string | null | undefined): CandleOpenConvention => (source === 'BITUNIX_PUBLIC' ? 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE' : 'STRICT');

/**
 * Exact decimal equality of two price strings ("47.1" = "47.100000000000"). decimal.js keeps every
 * digit of a parsed string, so no binary floating-point rounding is involved; anything that is not a
 * finite decimal is never equal.
 */
export function sameDecimal(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  try {
    const x = new Decimal(a.trim());
    const y = new Decimal(b.trim());
    return x.isFinite() && y.isFinite() && x.eq(y);
  } catch {
    return false;
  }
}

/**
 * OHLC check of one completed candle. Values must be finite and positive, high ≥ low and the close
 * inside [low, high]. The open must be inside [low, high] too. Under BITUNIX_OPEN_IS_PREVIOUS_CLOSE
 * (see CandleOpenConvention) one exception applies: an open outside the range is accepted when it
 * equals the previous CONSECUTIVE candle's close exactly (sameDecimal). Callers pass previousClose
 * only for the candle exactly one interval earlier; null otherwise.
 *
 * Wilder ADX/DI never reads the open (only high, low, close and the previous close; the true range
 * max(H − L, |H − prev C|, |L − prev C|) keeps the jump between candles), so the values are used
 * unchanged: nothing is widened, clamped or invented.
 *
 * An open outside the range that is not the previous close, has no verifiable previous candle, or
 * comes from any other exchange is rejected (OPEN_OUTSIDE_RANGE).
 */
export function checkCandleOhlc(
  c: Pick<Candle, 'open' | 'high' | 'low' | 'close'>,
  previousClose: string | null,
  convention: CandleOpenConvention = 'STRICT'
): { ok: true; openIsPreviousClose: boolean } | { ok: false; rule: CandleOhlcRule } {
  const o = Number(c.open), h = Number(c.high), l = Number(c.low), cl = Number(c.close);
  if (![o, h, l, cl].every(Number.isFinite)) return { ok: false, rule: 'NON_FINITE' };
  if (!(o > 0 && h > 0 && l > 0 && cl > 0)) return { ok: false, rule: 'NON_POSITIVE' };
  // Range comparisons in exact decimals too (a string comparison would be lexical; Number could tie).
  let dO: Decimal, dH: Decimal, dL: Decimal, dC: Decimal;
  try {
    [dO, dH, dL, dC] = [c.open, c.high, c.low, c.close].map((v) => new Decimal(String(v).trim())) as [Decimal, Decimal, Decimal, Decimal];
  } catch {
    return { ok: false, rule: 'NON_FINITE' };
  }
  if (dH.lt(dL)) return { ok: false, rule: 'HIGH_BELOW_LOW' };
  if (dC.gt(dH) || dC.lt(dL)) return { ok: false, rule: 'CLOSE_OUTSIDE_RANGE' };
  if (dO.gt(dH) || dO.lt(dL)) {
    return convention === 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE' && sameDecimal(previousClose, c.open) ? { ok: true, openIsPreviousClose: true } : { ok: false, rule: 'OPEN_OUTSIDE_RANGE' };
  }
  return { ok: true, openIsPreviousClose: false };
}

/** Before 2000-01-01 in ms: a timestamp in seconds (or garbage) read as milliseconds. */
const MIN_PLAUSIBLE_OPEN_MS = 946_684_800_000;

/**
 * Selects the exact window for a decision: consecutive, aligned, closed candles of one source ending
 * at the signal bar. Candles may arrive in any order and may contain more history than needed;
 * identical duplicates collapse, conflicting duplicates (same open time, different values) are
 * rejected. Candles opening after the signal bar (later or forming candles) are ignored. `now` guards
 * against an "unfinished" candle flagged closed early (close time after now). `prior` is the
 * consecutive closed candle before the window (same source), when present, for the open-is-previous-
 * close check of the window's first candle.
 */
export function selectDmiWindow(i: { candles: Candle[]; signalBarOpen: Date; intervalMs: number; bars: number; now: Date }): { ok: true; window: Candle[]; prior: Candle | null } | { ok: false; problem: DmiDataProblem } {
  const { intervalMs, bars } = i;
  const sig = i.signalBarOpen.getTime();
  const relevant = i.candles.filter((c) => c.openTime.getTime() <= sig);
  if (!relevant.length) return { ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'NO_CANDLES' } };
  const badTime = relevant.find((c) => !Number.isFinite(c.openTime.getTime()) || c.openTime.getTime() < MIN_PLAUSIBLE_OPEN_MS || c.openTime.getTime() % intervalMs !== 0);
  if (badTime) {
    const t = badTime.openTime.getTime();
    return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_TIMESTAMP_INVALID', detail: { rule: Number.isFinite(t) && t < MIN_PLAUSIBLE_OPEN_MS ? 'IMPLAUSIBLE_TIME_UNITS' : 'NOT_ALIGNED_TO_TIMEFRAME', openTimeMs: Number.isFinite(t) ? t : null } } };
  }
  const byOpen = new Map<number, Candle>();
  for (const c of relevant) {
    const t = c.openTime.getTime();
    const prev = byOpen.get(t);
    if (prev && (prev.open !== c.open || prev.high !== c.high || prev.low !== c.low || prev.close !== c.close || prev.closed !== c.closed || (prev.source ?? null) !== (c.source ?? null))) {
      return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_TIMESTAMP_INVALID', detail: { rule: 'CONFLICTING_DUPLICATE', failingCandleOpen: c.openTime.toISOString() } } };
    }
    byOpen.set(t, c);
  }
  const signal = byOpen.get(sig);
  if (!signal) {
    const newest = Math.max(...byOpen.keys());
    return { ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_MISSING', detail: { failingCandleOpen: new Date(sig).toISOString(), newestStoredCandleOpen: new Date(newest).toISOString() } } };
  }
  if (!signal.closed || sig + intervalMs > i.now.getTime()) return { ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_UNFINISHED', detail: { failingCandleOpen: new Date(sig).toISOString() } } };
  const run: Candle[] = [];
  let brokeAt: number | null = null;
  let sourceChanged = false;
  for (let t = sig; run.length < bars; t -= intervalMs) {
    const c = byOpen.get(t);
    if (!c || !c.closed) {
      brokeAt = t;
      break;
    }
    if ((c.source ?? null) !== (signal.source ?? null)) {
      brokeAt = t;
      sourceChanged = true;
      break;
    }
    run.push(c);
  }
  if (run.length < bars) {
    if (sourceChanged) return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_SOURCE_CHANGED', detail: { failingCandleOpen: new Date(brokeAt!).toISOString(), required: bars, available: run.length } } };
    const older = brokeAt !== null && relevant.some((c) => c.openTime.getTime() < brokeAt!);
    return {
      ok: false,
      problem: older
        ? { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'CANDLE_HISTORY_GAP', detail: { required: bars, available: run.length, failingCandleOpen: new Date(brokeAt!).toISOString() } }
        : { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'INDICATOR_WARMUP_INSUFFICIENT', detail: { required: bars, available: run.length, failingCandleOpen: brokeAt !== null ? new Date(brokeAt).toISOString() : null } }
    };
  }
  run.reverse();
  const p = byOpen.get(run[0]!.openTime.getTime() - intervalMs);
  const prior = p && p.closed && (p.source ?? null) === (signal.source ?? null) ? p : null;
  return { ok: true, window: run, prior };
}

export interface DmiReading {
  calcVersion: string;
  /** ADX values oldest → newest; the last one is the signal candle's (length adxRiseCount + 1). */
  adxSeries: number[];
  /** Open times matching adxSeries. */
  adxOpens: string[];
  adx: number;
  plusDi: number;
  minusDi: number;
  windowStart: string;
  windowEnd: string;
  bars: number;
  /** Open times of window candles accepted under OPEN_IS_PREVIOUS_CLOSE (see checkCandleOhlc). */
  openIsPreviousClose: string[];
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Computes the reading over a window from selectDmiWindow. Every candle is checked (checkCandleOhlc)
 * before any value is used; invalid candles or undefined values are never treated as valid.
 *
 * Zero denominators (wilderAdx): a candle with zero range is valid; RMA(TR) = 0 over the whole DI
 * smoothing window makes +DI and −DI 0/0, which is reported as INDICATOR_ZERO_RANGE and never read as
 * a trend; +DI + −DI = 0 gives DX = 0 (no strength). Neither can produce a qualifying trend.
 */
export function computeDmiReading(window: Candle[], s: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>, prior: Candle | null = null): { ok: true; reading: DmiReading } | { ok: false; problem: DmiDataProblem } {
  const openIsPreviousClose: string[] = [];
  for (const [k, c] of window.entries()) {
    // window is consecutive (selectDmiWindow); prior is exactly one interval before window[0] or null.
    const prevClose = k > 0 ? window[k - 1]!.close : (prior?.close ?? null);
    const v = checkCandleOhlc(c, prevClose, candleOpenConventionFor(c.source));
    if (!v.ok) {
      return {
        ok: false,
        problem: {
          reason: 'INDICATOR_DATA_INVALID',
          cause: 'CANDLE_OHLC_INVALID',
          detail: { rule: v.rule, failingCandleOpen: c.openTime.toISOString(), open: c.open, high: c.high, low: c.low, close: c.close, previousClose: prevClose, source: c.source ?? null, openConvention: candleOpenConventionFor(c.source) }
        }
      };
    }
    if (v.openIsPreviousClose) openIsPreviousClose.push(c.openTime.toISOString());
  }
  const series = wilderAdx(window, s.diLength, s.adxSmoothing);
  const last = series[series.length - 1]!;
  const tail = series.slice(-(s.adxRiseCount + 1));
  if (tail.length < s.adxRiseCount + 1 || tail.some((p) => !finite(p.adx)) || !finite(last.plusDi) || !finite(last.minusDi)) {
    return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'INDICATOR_NON_FINITE', detail: { failingCandleOpen: window.at(-1)!.openTime.toISOString() } } };
  }
  if (!(last.trRma! > 0)) return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'INDICATOR_ZERO_RANGE', detail: { failingCandleOpen: window.at(-1)!.openTime.toISOString(), note: 'Every candle in the DI smoothing window had zero true range: +DI and −DI are undefined (0/0).' } } };
  const opens = window.slice(-(s.adxRiseCount + 1)).map((c) => c.openTime.toISOString());
  return {
    ok: true,
    reading: {
      calcVersion: DMI_CALC_VERSION,
      adxSeries: tail.map((p) => p.adx!),
      adxOpens: opens,
      adx: last.adx!,
      plusDi: last.plusDi!,
      minusDi: last.minusDi!,
      windowStart: window[0]!.openTime.toISOString(),
      windowEnd: window[window.length - 1]!.openTime.toISOString(),
      bars: window.length,
      openIsPreviousClose
    }
  };
}

export type DmiRange = 'FIXED_AT_OR_ABOVE_MINIMUM' | 'FIXED_BELOW_MINIMUM' | 'BELOW_LOWER' | 'CONDITIONAL_RANGE' | 'AT_OR_ABOVE_UPPER';

export interface DmiEvaluation {
  pass: boolean;
  /** FILTER_PASSED or the first failed condition (strength, then rising, then DI). */
  reason: DmiFilterReason;
  /** Every failed condition, in that order. */
  failed: DmiBlockReason[];
  range: DmiRange;
  risingRequired: boolean;
  risingPassed: boolean | null;
  diRequired: boolean;
  /** null when not required (still recorded as diAgreement for information). */
  diPassed: boolean | null;
  diAgreement: 'AGREES' | 'MISMATCH' | 'EQUAL';
  /**
   * Directional difference in the signal's favour: Long +DI − −DI, Short −DI − +DI (negative when DI
   * points the other way). Always recorded; only compared with the minimum when DI is required.
   */
  diDifference: number;
  /** The configured minimum DI difference (DI points). */
  minimumDiDifference: number;
  /**
   * Outcome of the DI check: NOT_REQUIRED, PASSED, DIRECTION_MISMATCH, EQUAL, or INSUFFICIENT_GAP
   * (direction agrees but the gap is below the minimum).
   */
  diResult: 'NOT_REQUIRED' | 'PASSED' | 'DIRECTION_MISMATCH' | 'EQUAL' | 'INSUFFICIENT_GAP';
}

/** Long: +DI − −DI; Short: −DI − +DI. Never an absolute value, so a wrong-direction DI is never accepted. */
export const directionalDiDifference = (side: 'LONG' | 'SHORT', plusDi: number, minusDi: number) => (side === 'LONG' ? plusDi - minusDi : minusDi - plusDi);

export function diAgreementOf(side: 'LONG' | 'SHORT', plusDi: number, minusDi: number): DmiEvaluation['diAgreement'] {
  if (plusDi === minusDi) return 'EQUAL';
  return (side === 'LONG' ? plusDi > minusDi : minusDi > plusDi) ? 'AGREES' : 'MISMATCH';
}

/** Strictly rising: every consecutive pair increases (equal values fail). series oldest → newest. */
export const strictlyRising = (series: number[]) => series.length >= 2 && series.every((v, k) => k === 0 || v > series[k - 1]!);

/** The rules of FIXED and CONDITIONAL mode on a valid reading. */
export function evaluateDmiRules(s: Pick<AdxSettings, 'mode' | 'fixedAdxMinimum' | 'conditionalAdxLower' | 'conditionalAdxUpper' | 'requireAdxRising' | 'adxRiseCount' | 'diConfirmationScope'> & Partial<Pick<AdxSettings, 'minimumDiDifference'>>, side: 'LONG' | 'SHORT', r: Pick<DmiReading, 'adx' | 'adxSeries' | 'plusDi' | 'minusDi'>): DmiEvaluation {
  if (s.mode !== 'FIXED' && s.mode !== 'CONDITIONAL') throw new Error(`evaluateDmiRules: mode ${s.mode} is not a signal-candle mode.`);
  const failed: DmiBlockReason[] = [];
  const diAgreement = diAgreementOf(side, r.plusDi, r.minusDi);
  const scope: DiConfirmationScope = s.diConfirmationScope;
  let range: DmiRange;
  let risingRequired = false;
  let risingPassed: boolean | null = null;
  let diRequired = false;
  if (s.mode === 'FIXED') {
    range = r.adx >= s.fixedAdxMinimum ? 'FIXED_AT_OR_ABOVE_MINIMUM' : 'FIXED_BELOW_MINIMUM';
    if (range === 'FIXED_BELOW_MINIMUM') failed.push('ADX_BELOW_FIXED_MINIMUM');
    diRequired = scope === 'ALL_ENTRIES';
  } else if (r.adx < s.conditionalAdxLower) {
    range = 'BELOW_LOWER';
    failed.push('ADX_BELOW_CONDITIONAL_LOWER');
    // Below the lower bound the entry is skipped whatever DI says; DI is recorded for information only.
  } else if (r.adx < s.conditionalAdxUpper) {
    range = 'CONDITIONAL_RANGE';
    risingRequired = s.requireAdxRising;
    if (risingRequired) {
      risingPassed = strictlyRising(r.adxSeries.slice(-(s.adxRiseCount + 1)));
      if (!risingPassed) failed.push('ADX_NOT_RISING');
    }
    diRequired = scope === 'CONDITIONAL_RANGE_ONLY' || scope === 'ALL_ENTRIES';
  } else {
    range = 'AT_OR_ABOVE_UPPER';
    diRequired = scope === 'ALL_ENTRIES';
  }
  const minimumDiDifference = s.minimumDiDifference ?? 0;
  const diDifference = directionalDiDifference(side, r.plusDi, r.minusDi);
  let diPassed: boolean | null = null;
  let diResult: DmiEvaluation['diResult'] = 'NOT_REQUIRED';
  if (diRequired) {
    // Direction first (strict), then the gap. Full precision: no rounding or tolerance.
    if (diAgreement === 'EQUAL') {
      diResult = 'EQUAL';
      failed.push('DI_EQUAL');
    } else if (diAgreement === 'MISMATCH') {
      diResult = 'DIRECTION_MISMATCH';
      failed.push('DI_DIRECTION_MISMATCH');
    } else if (!(diDifference >= minimumDiDifference)) {
      diResult = 'INSUFFICIENT_GAP';
      failed.push('DI_DIFFERENCE_BELOW_MINIMUM');
    } else diResult = 'PASSED';
    diPassed = diResult === 'PASSED';
  }
  return { pass: failed.length === 0, reason: failed[0] ?? 'FILTER_PASSED', failed, range, risingRequired, risingPassed, diRequired, diPassed, diAgreement, diDifference, minimumDiDifference, diResult };
}

/* ───────────────────────── bounded data recovery ───────────────────────── */

/**
 * Data causes for which waiting a few seconds or refetching the window can help (a late-published
 * signal candle, a gap the candle sync or a refetch can fill, a stored candle the exchange has since
 * corrected). Timestamp, source and calculation problems are not retried.
 */
export const DMI_RECOVERABLE_CAUSES: readonly DmiDataCause[] = ['NO_CANDLES', 'SIGNAL_CANDLE_MISSING', 'SIGNAL_CANDLE_UNFINISHED', 'CANDLE_HISTORY_GAP', 'INDICATOR_WARMUP_INSUFFICIENT', 'CANDLE_OHLC_INVALID'];
export const dmiCauseRecoverable = (cause: string) => (DMI_RECOVERABLE_CAUSES as readonly string[]).includes(cause);

/**
 * Public-API refetches of one signal candle's window: at most DMI_RECOVERY_MAX_FETCHES, the k-th
 * (k ≥ 2) no sooner than DMI_RECOVERY_BACKOFF_MS × 2^(k−2) after the previous one (3 s, 6 s, 12 s).
 * The whole wait stays inside the dispatcher's existing candle wait (emaCandleWaitAllowed: at most
 * EMA_CANDLE_WAIT_SECONDS after the close and never past the version's signal max age).
 */
export const DMI_RECOVERY_MAX_FETCHES = 4;
export const DMI_RECOVERY_BACKOFF_MS = 3_000;
export const dmiRecoveryFetchDue = (fetches: number, lastFetchAtMs: number | null, nowMs: number) =>
  fetches < DMI_RECOVERY_MAX_FETCHES && (fetches === 0 || lastFetchAtMs === null || nowMs - lastFetchAtMs >= DMI_RECOVERY_BACKOFF_MS * 2 ** (fetches - 1));

/**
 * Outcome of the recovery recorded with a decision:
 * NOT_NEEDED (first reading valid), RECOVERED (valid after waiting/refetching), NOT_RECOVERABLE (cause
 * is never retried), CANDLE_RECOVERY_EXHAUSTED (refetches returned the same bad data, or the bounded
 * wait ended), SIGNAL_EXPIRED_DURING_RECOVERY (another wait would pass the signal max age).
 */
export type DmiRecoveryOutcome = 'NOT_NEEDED' | 'RECOVERED' | 'NOT_RECOVERABLE' | 'CANDLE_RECOVERY_EXHAUSTED' | 'SIGNAL_EXPIRED_DURING_RECOVERY';
export interface DmiRecoveryRecord {
  outcome: DmiRecoveryOutcome;
  /** Dispatch runs that left the entry pending for data. */
  waits: number;
  /** Public-API refetches of the window (by this worker process). */
  fetches: number;
  /** A refetch returned the same failing data: not transient. */
  persistent: boolean;
  lastFetchError: string | null;
  /** Seconds from the signal candle close to this decision. */
  signalAgeSeconds: number | null;
}

export function dmiRecoveryOutcome(i: { ok: boolean; cause: string | null; waits: number; fetches: number; persistent: boolean; barCloseAt: Date | null; now: Date; signalMaxAgeSeconds: number | null; retryMs: number }): DmiRecoveryOutcome {
  if (i.ok) return i.waits + i.fetches > 0 ? 'RECOVERED' : 'NOT_NEEDED';
  if (!i.cause || !dmiCauseRecoverable(i.cause)) return 'NOT_RECOVERABLE';
  if (i.persistent) return 'CANDLE_RECOVERY_EXHAUSTED';
  if (i.barCloseAt && i.signalMaxAgeSeconds !== null && i.now.getTime() - i.barCloseAt.getTime() + i.retryMs >= i.signalMaxAgeSeconds * 1000) return 'SIGNAL_EXPIRED_DURING_RECOVERY';
  return 'CANDLE_RECOVERY_EXHAUSTED';
}

const OHLC_RULE_TEXT: Record<CandleOhlcRule, string> = {
  NON_FINITE: 'A price is not a finite number',
  NON_POSITIVE: 'A price is zero or negative',
  HIGH_BELOW_LOW: 'High is below low',
  CLOSE_OUTSIDE_RANGE: 'Close is outside the high–low range',
  OPEN_OUTSIDE_RANGE: 'Open is outside the high–low range and is not the previous close'
};

function recoveryText(r: DmiRecoveryRecord): string {
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const tries = `${n(r.waits, 'wait')}, ${n(r.fetches, 'refetch')}`;
  switch (r.outcome) {
    case 'RECOVERED':
      return `Data recovered after ${tries}.`;
    case 'NOT_RECOVERABLE':
      return 'Not retried (not a transient data problem).';
    case 'SIGNAL_EXPIRED_DURING_RECOVERY':
      return `Signal max age reached during recovery (${tries}).`;
    case 'CANDLE_RECOVERY_EXHAUSTED':
      return `Recovery exhausted (${tries}${r.persistent ? '; the exchange returned the same data' : ''}${r.lastFetchError ? `; last refetch error: ${r.lastFetchError}` : ''}).`;
    default:
      return '';
  }
}

/* ───────────────────────── readable explanation ───────────────────────── */

/**
 * Display value: 2 decimals, but more when 2 decimals would hide which side of a threshold it is on
 * (24.996 must never read "25.00 is below 25").
 */
export function fmtIndicator(v: number, thresholds: number[] = []): string {
  const two = v.toFixed(2);
  return thresholds.some((t) => v !== t && Number(two) === t) ? v.toFixed(6) : two;
}

const riseWords = (n: number) => (n === 1 ? 'one candle' : n === 2 ? 'two consecutive candles' : `${n} consecutive candles`);

/** Readable sentence for logs and the investor Signals page, e.g. "Long entry skipped: ADX 22.06 is in the conditional range. ADX did not rise for two consecutive candles." */
export function dmiReadable(i: { side: 'LONG' | 'SHORT'; settings: Pick<AdxSettings, 'mode' | 'fixedAdxMinimum' | 'conditionalAdxLower' | 'conditionalAdxUpper' | 'adxRiseCount'>; reading: Pick<DmiReading, 'adx' | 'plusDi' | 'minusDi'> | null; evaluation: DmiEvaluation | null; problem?: DmiDataProblem | null; recovery?: DmiRecoveryRecord | null }): string {
  const who = i.side === 'LONG' ? 'Long' : 'Short';
  if (!i.reading || !i.evaluation) {
    const p = i.problem;
    const head = `${who} entry skipped: ${p?.reason === 'INDICATOR_DATA_INVALID' ? 'candle data invalid' : 'candle data unavailable'} (not an ADX/DI threshold decision)`;
    if (!p) return `${head}.`;
    const d = (p.detail ?? {}) as Record<string, unknown>;
    const at = typeof d.failingCandleOpen === 'string' ? ` on the candle opening ${d.failingCandleOpen}` : '';
    const rule = p.cause === 'CANDLE_OHLC_INVALID' && typeof d.rule === 'string' ? ` ${OHLC_RULE_TEXT[d.rule as CandleOhlcRule] ?? d.rule} (O ${d.open} H ${d.high} L ${d.low} C ${d.close}${d.previousClose ? `, previous close ${d.previousClose}` : ''})` : '';
    const rec = i.recovery && i.recovery.outcome !== 'NOT_NEEDED' ? ` ${recoveryText(i.recovery)}` : '';
    return `${head}: ${p.cause}${at}.${rule ? `${rule}.` : ''}${rec}`;
  }
  const s = i.settings;
  const th = s.mode === 'FIXED' ? [s.fixedAdxMinimum] : [s.conditionalAdxLower, s.conditionalAdxUpper];
  const adx = `ADX ${fmtIndicator(i.reading.adx, th)}`;
  const di = `+DI ${fmtIndicator(i.reading.plusDi, [i.reading.minusDi])} ${i.reading.plusDi > i.reading.minusDi ? '>' : i.reading.plusDi < i.reading.minusDi ? '<' : '='} -DI ${fmtIndicator(i.reading.minusDi, [i.reading.plusDi])}`;
  const e = i.evaluation;
  const where =
    e.range === 'BELOW_LOWER'
      ? `${adx} is below the conditional lower bound ${s.conditionalAdxLower}`
      : e.range === 'CONDITIONAL_RANGE'
        ? `${adx} is in the conditional range`
        : e.range === 'AT_OR_ABOVE_UPPER'
          ? `${adx} is at or above ${s.conditionalAdxUpper}`
          : e.range === 'FIXED_BELOW_MINIMUM'
            ? `${adx} is below the fixed minimum ${s.fixedAdxMinimum}`
            : `${adx} is at or above the fixed minimum ${s.fixedAdxMinimum}`;
  const parts: string[] = [];
  if (e.risingRequired) parts.push(e.risingPassed ? `ADX rose on ${riseWords(s.adxRiseCount)}` : `ADX did not rise for ${riseWords(s.adxRiseCount)}`);
  if (e.diRequired) {
    const gapTh = e.minimumDiDifference > 0 ? ` (difference ${fmtIndicator(e.diDifference, [e.minimumDiDifference])}, minimum ${e.minimumDiDifference})` : '';
    parts.push(
      e.diResult === 'PASSED'
        ? `${di}${gapTh}`
        : e.diResult === 'EQUAL'
          ? `${di} (equal DI confirms neither direction)`
          : e.diResult === 'INSUFFICIENT_GAP'
            ? `${di} agrees with ${who}, but the DI difference ${fmtIndicator(e.diDifference, [e.minimumDiDifference])} is below the minimum ${e.minimumDiDifference}`
            : `${di} (does not confirm ${who})`
    );
  }
  if (e.pass) return `${who} entry passed filter: ${[where, ...parts].join(', ')}. Other entry checks still apply.`;
  return `${who} entry skipped: ${where}.${parts.length ? ` ${parts.join('. ')}.` : ''}`;
}

/* ───────────────────────── observation (candidate configuration) ───────────────────────── */

/** Observation candidate: a FIXED or CONDITIONAL configuration (OFF and the stateful legacy mode are not observable). */
export const observationCandidateSchema = adxSettingsSchema.refine((s) => s.mode === 'FIXED' || s.mode === 'CONDITIONAL', { message: 'The candidate must use Fixed or Conditional mode.', path: ['mode'] });

/** Admin request body for PUT /v1/admin/strategy-versions/{id}/adx-observation. */
export const adxObservationBodySchema = z.object({ enabled: z.boolean({ error: 'Enabled must be true or false.' }), candidate: observationCandidateSchema }).strict();
