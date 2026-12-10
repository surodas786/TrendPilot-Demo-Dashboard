import { z } from 'zod';
import type { Candle } from './market';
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

export type DmiDataProblem =
  | { reason: 'INDICATOR_DATA_UNAVAILABLE'; cause: 'SOURCE_UNRESOLVED' | 'SIGNAL_CANDLE_NOT_AVAILABLE' | 'SIGNAL_CANDLE_UNFINISHED' | 'GAP' | 'INSUFFICIENT_HISTORY' | 'NO_CANDLES'; detail?: Record<string, unknown> }
  | { reason: 'INDICATOR_DATA_INVALID'; cause: 'MISALIGNED_TIMESTAMP' | 'INVALID_CANDLE' | 'NON_FINITE_INDICATOR' | 'ZERO_RANGE' | 'SOURCE_CHANGED'; detail?: Record<string, unknown> };

/**
 * Selects the exact window for a decision: consecutive, aligned, closed candles of one source ending
 * at the signal bar. Candles must be oldest first and may contain more history than needed.
 * `now` guards against an "unfinished" candle flagged closed early (close time after now).
 */
export function selectDmiWindow(i: { candles: Candle[]; signalBarOpen: Date; intervalMs: number; bars: number; now: Date }): { ok: true; window: Candle[] } | { ok: false; problem: DmiDataProblem } {
  const { intervalMs, bars } = i;
  const sig = i.signalBarOpen.getTime();
  const relevant = i.candles.filter((c) => c.openTime.getTime() <= sig);
  if (!relevant.length) return { ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'NO_CANDLES' } };
  if (relevant.some((c) => c.openTime.getTime() % intervalMs !== 0)) return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'MISALIGNED_TIMESTAMP' } };
  const byOpen = new Map(relevant.map((c) => [c.openTime.getTime(), c]));
  const signal = byOpen.get(sig);
  if (!signal) {
    const newest = relevant[relevant.length - 1]!;
    return { ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_NOT_AVAILABLE', detail: { newestStoredCandleOpen: newest.openTime.toISOString() } } };
  }
  if (!signal.closed || sig + intervalMs > i.now.getTime()) return { ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_UNFINISHED' } };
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
    if (sourceChanged) return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'SOURCE_CHANGED', detail: { at: new Date(brokeAt!).toISOString(), required: bars, available: run.length } } };
    const older = brokeAt !== null && relevant.some((c) => c.openTime.getTime() < brokeAt!);
    return {
      ok: false,
      problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: older ? 'GAP' : 'INSUFFICIENT_HISTORY', detail: { required: bars, available: run.length, missingCandleOpen: brokeAt !== null ? new Date(brokeAt).toISOString() : null } }
    };
  }
  run.reverse();
  return { ok: true, window: run };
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
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Computes the reading over a window from selectDmiWindow. Invalid candles or undefined values are never treated as valid. */
export function computeDmiReading(window: Candle[], s: Pick<AdxSettings, 'diLength' | 'adxSmoothing' | 'adxRiseCount'>): { ok: true; reading: DmiReading } | { ok: false; problem: DmiDataProblem } {
  for (const c of window) {
    const o = Number(c.open), h = Number(c.high), l = Number(c.low), cl = Number(c.close);
    if (![o, h, l, cl].every(Number.isFinite) || h < l || h < Math.max(o, cl) || l > Math.min(o, cl) || l < 0) {
      return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'INVALID_CANDLE', detail: { candleOpen: c.openTime.toISOString(), open: c.open, high: c.high, low: c.low, close: c.close } } };
    }
  }
  const series = wilderAdx(window, s.diLength, s.adxSmoothing);
  const last = series[series.length - 1]!;
  const tail = series.slice(-(s.adxRiseCount + 1));
  if (tail.length < s.adxRiseCount + 1 || tail.some((p) => !finite(p.adx)) || !finite(last.plusDi) || !finite(last.minusDi)) {
    return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'NON_FINITE_INDICATOR' } };
  }
  if (!(last.trRma! > 0)) return { ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'ZERO_RANGE', detail: { note: 'Every candle in the DI smoothing window had zero range: +DI and −DI are undefined (0/0).' } } };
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
      bars: window.length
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
export function dmiReadable(i: { side: 'LONG' | 'SHORT'; settings: Pick<AdxSettings, 'mode' | 'fixedAdxMinimum' | 'conditionalAdxLower' | 'conditionalAdxUpper' | 'adxRiseCount'>; reading: Pick<DmiReading, 'adx' | 'plusDi' | 'minusDi'> | null; evaluation: DmiEvaluation | null; problem?: DmiDataProblem | null }): string {
  const who = i.side === 'LONG' ? 'Long' : 'Short';
  if (!i.reading || !i.evaluation) {
    const p = i.problem;
    return `${who} entry skipped: ${p?.reason === 'INDICATOR_DATA_INVALID' ? 'indicator data invalid' : 'indicator data unavailable'}${p ? ` (${p.cause})` : ''}.`;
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
