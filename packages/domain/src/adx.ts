import { z } from 'zod';
import type { Candle } from './market';
import type { DmiBlockReason } from './dmiFilter';

/**
 * Optional ADX entry filter (strategy-version setting, independent of EMA 200).
 *
 * ADX measures trend STRENGTH only; it never chooses Long or Short and never guarantees a profitable
 * trade. When enabled on a strategy version it gates every NEW entry (first entries and the opening
 * leg of a reversal). It never blocks or delays a close, stop loss, take profit, trailing exit,
 * liquidation protection or a manual risk-reducing action.
 *
 * Pure functions only: the calculation, the entry-permission state machine and the gate decision.
 * Persistence (adx_filter_states) and candle loading live in @trendpilot/db.
 */

/* ───────────────────────── configuration ───────────────────────── */

/**
 * Trend strength and direction filter modes (migration 0044).
 *
 * - OFF: the whole ADX/DI filter is bypassed (no candle read; hidden DI settings never block).
 * - FIXED: ADX ≥ fixedAdxMinimum; DI agreement only with diConfirmationScope = ALL_ENTRIES.
 * - CONDITIONAL: below the lower bound skip; between lower (incl.) and upper (excl.) optionally
 *   require strictly rising ADX and DI agreement; at/above the upper bound pass the strength check.
 * - LEGACY_HYSTERESIS: the 4 Dec 2026 stateful filter (activation ≥ threshold on N on-time bars,
 *   blocked again below the blocking threshold). Kept ONLY so versions that had ADX on before
 *   migration 0044 behave exactly as before. It is not offered for new configurations in the UI.
 *
 * FIXED and CONDITIONAL are evaluated per signal from the signal bar's own closed candle and the
 * preceding closed candles (see dmiFilter.ts). They hold no state between signals.
 */
export const ADX_MODES = ['OFF', 'FIXED', 'CONDITIONAL', 'LEGACY_HYSTERESIS'] as const;
export type AdxMode = (typeof ADX_MODES)[number];
/** Modes an administrator can choose for a new configuration. */
export const ADX_SELECTABLE_MODES = ['OFF', 'FIXED', 'CONDITIONAL'] as const;
export const DI_CONFIRMATION_SCOPES = ['OFF', 'CONDITIONAL_RANGE_ONLY', 'ALL_ENTRIES'] as const;
export type DiConfirmationScope = (typeof DI_CONFIRMATION_SCOPES)[number];

export const ADX_MODE_LABELS: Record<AdxMode, string> = {
  OFF: 'Off',
  FIXED: 'Fixed threshold',
  CONDITIONAL: 'Conditional (range, rising ADX, DI)',
  LEGACY_HYSTERESIS: 'Legacy hysteresis (before 9 Dec 2026)'
};
export const DI_SCOPE_LABELS: Record<DiConfirmationScope, string> = {
  OFF: 'Off',
  CONDITIONAL_RANGE_ONLY: 'Only in the conditional range',
  ALL_ENTRIES: 'All entries'
};

export const ADX_LIMITS = {
  /** DI length and ADX smoothing: whole numbers in this range (bounded lookback, see adxWarmupBars). */
  periodMin: 2,
  periodMax: 30,
  thresholdMin: 0,
  thresholdMax: 100,
  confirmationMin: 1,
  confirmationMax: 10,
  /**
   * FIXED / CONDITIONAL: DI length and ADX smoothing at most 20, so the decision window
   * (dmiWindowBars, 10 warm-up periods) always fits the feed's 300-candle backfill.
   */
  signalCandlePeriodMax: 20,
  /** Rising-ADX check: consecutive increases (n increases need n + 1 completed candles). */
  riseCountMin: 1,
  riseCountMax: 10,
  /** Minimum directional DI difference, in DI points (not a percentage). */
  minimumDiDifferenceMin: 0,
  minimumDiDifferenceMax: 100
} as const;

/** Testing defaults, not validated or optimized settings for any pair. ADX is off unless an administrator turns it on. */
export const ADX_DEFAULTS = {
  mode: 'OFF',
  enabled: false,
  diLength: 14,
  adxSmoothing: 14,
  fixedAdxMinimum: 25,
  conditionalAdxLower: 20,
  conditionalAdxUpper: 25,
  requireAdxRising: true,
  adxRiseCount: 2,
  diConfirmationScope: 'OFF',
  /** 0 = any agreeing DI direction passes (the behaviour before this setting existed). */
  minimumDiDifference: 0,
  activationThreshold: 25,
  blockingThreshold: 20,
  confirmationBars: 2,
  /** The analysis timeframe is always the strategy version's own timeframe. */
  timeframeMode: 'STRATEGY'
} as const;

/** Initial DI scope when an administrator explicitly selects conditional mode. */
export const CONDITIONAL_DEFAULT_DI_SCOPE: DiConfirmationScope = 'CONDITIONAL_RANGE_ONLY';

export interface AdxSettings {
  mode: AdxMode;
  /** mode !== 'OFF' (kept for older readers and the adx_enabled column). */
  enabled: boolean;
  diLength: number;
  adxSmoothing: number;
  fixedAdxMinimum: number;
  conditionalAdxLower: number;
  conditionalAdxUpper: number;
  requireAdxRising: boolean;
  adxRiseCount: number;
  diConfirmationScope: DiConfirmationScope;
  /**
   * Minimum directional DI difference in DI points, applied wherever DI confirmation is required
   * (per diConfirmationScope): Long needs +DI > −DI and (+DI − −DI) ≥ this; Short needs −DI > +DI and
   * (−DI − +DI) ≥ this. Ignored when the scope is OFF. 0 keeps the plain direction check.
   */
  minimumDiDifference: number;
  /** LEGACY_HYSTERESIS only. */
  activationThreshold: number;
  blockingThreshold: number;
  confirmationBars: number;
  timeframeMode: 'STRATEGY';
}

const decimals = (n: number) => {
  const s = String(n);
  if (/e/i.test(s)) return 99;
  return s.includes('.') ? s.split('.')[1]!.length : 0;
};
const threshold = (label: string) =>
  z
    .number({ error: `${label} must be a number.` })
    .finite(`${label} must be a finite number.`)
    .min(ADX_LIMITS.thresholdMin, `${label} must be between 0 and 100.`)
    .max(ADX_LIMITS.thresholdMax, `${label} must be between 0 and 100.`)
    .refine((v) => decimals(v) <= 2, `${label}: at most 2 decimal places.`);
const period = (label: string) =>
  z
    .number({ error: `${label} must be a whole number.` })
    .int(`${label} must be a whole number.`)
    .min(ADX_LIMITS.periodMin, `${label} must be at least ${ADX_LIMITS.periodMin}.`)
    .max(ADX_LIMITS.periodMax, `${label} must be at most ${ADX_LIMITS.periodMax} (bounded candle history).`);
const wholeIn = (label: string, min: number, max: number) =>
  z
    .number({ error: `${label} must be a whole number.` })
    .int(`${label} must be a whole number.`)
    .min(min, `${label} must be at least ${min}.`)
    .max(max, `${label} must be at most ${max}.`);

/**
 * The ADX block of a strategy-version draft. Every value is validated whether or not it applies to
 * the selected mode (a hidden value is kept and must still be valid); nothing invalid is replaced by
 * a default. Older clients that send only `enabled` (no `mode`) keep their meaning: enabled → the
 * legacy hysteresis filter, disabled → OFF. Omitting the whole block means OFF with the defaults.
 */
export const adxSettingsSchema = z
  .object({
    mode: z.enum(ADX_MODES, { error: 'Mode must be OFF, FIXED or CONDITIONAL.' }).optional(),
    enabled: z.boolean({ error: 'Enable ADX filter must be true or false.' }).optional(),
    diLength: period('DI length'),
    adxSmoothing: period('ADX smoothing'),
    fixedAdxMinimum: threshold('Fixed ADX minimum').optional(),
    conditionalAdxLower: threshold('Conditional lower bound').optional(),
    conditionalAdxUpper: threshold('Conditional upper bound').optional(),
    requireAdxRising: z.boolean({ error: 'Require rising ADX must be true or false.' }).optional(),
    adxRiseCount: wholeIn('Rise count', ADX_LIMITS.riseCountMin, ADX_LIMITS.riseCountMax).optional(),
    diConfirmationScope: z.enum(DI_CONFIRMATION_SCOPES, { error: 'DI confirmation scope must be OFF, CONDITIONAL_RANGE_ONLY or ALL_ENTRIES.' }).optional(),
    minimumDiDifference: z
      .number({ error: 'Minimum DI difference must be a number.' })
      .finite('Minimum DI difference must be a finite number.')
      .min(ADX_LIMITS.minimumDiDifferenceMin, 'Minimum DI difference must be between 0 and 100 DI points.')
      .max(ADX_LIMITS.minimumDiDifferenceMax, 'Minimum DI difference must be between 0 and 100 DI points.')
      .refine((v) => decimals(v) <= 2, 'Minimum DI difference: at most 2 decimal places.')
      .optional(),
    activationThreshold: threshold('Activation threshold').optional(),
    blockingThreshold: threshold('Blocking threshold').optional(),
    confirmationBars: wholeIn('Confirmation bars', ADX_LIMITS.confirmationMin, ADX_LIMITS.confirmationMax).optional(),
    /** Only the strategy timeframe is supported. */
    timeframeMode: z.literal('STRATEGY', { error: 'The ADX timeframe follows the strategy timeframe (STRATEGY).' }).default('STRATEGY')
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mode === undefined && v.enabled === undefined) ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Choose the filter mode (OFF, FIXED or CONDITIONAL).' });
    if (v.mode !== undefined && v.enabled !== undefined && v.enabled !== (v.mode !== 'OFF')) {
      ctx.addIssue({ code: 'custom', path: ['enabled'], message: `enabled=${v.enabled} contradicts mode ${v.mode}. Send the mode only.` });
    }
    const mode: AdxMode = v.mode ?? (v.enabled ? 'LEGACY_HYSTERESIS' : 'OFF');
    const lower = v.conditionalAdxLower ?? ADX_DEFAULTS.conditionalAdxLower;
    const upper = v.conditionalAdxUpper ?? ADX_DEFAULTS.conditionalAdxUpper;
    if (Number.isFinite(lower) && Number.isFinite(upper) && !(upper > lower)) {
      ctx.addIssue({ code: 'custom', path: ['conditionalAdxUpper'], message: 'The conditional upper bound must be greater than the lower bound.' });
    }
    const act = v.activationThreshold ?? ADX_DEFAULTS.activationThreshold;
    const blk = v.blockingThreshold ?? ADX_DEFAULTS.blockingThreshold;
    if (Number.isFinite(blk) && Number.isFinite(act) && !(blk < act)) {
      ctx.addIssue({ code: 'custom', path: ['blockingThreshold'], message: 'Blocking threshold must be strictly below the activation threshold.' });
    }
    if (mode === 'FIXED' || mode === 'CONDITIONAL') {
      for (const k of ['diLength', 'adxSmoothing'] as const) {
        if (Number.isFinite(v[k]) && v[k] > ADX_LIMITS.signalCandlePeriodMax) {
          ctx.addIssue({ code: 'custom', path: [k], message: `${k === 'diLength' ? 'DI length' : 'ADX smoothing'} must be at most ${ADX_LIMITS.signalCandlePeriodMax} in Fixed and Conditional mode (the warm-up must fit the 300-candle history).` });
        }
      }
    }
    if (mode === 'FIXED' && v.diConfirmationScope === 'CONDITIONAL_RANGE_ONLY') {
      ctx.addIssue({ code: 'custom', path: ['diConfirmationScope'], message: 'Fixed mode has no conditional range: choose DI confirmation Off or All entries.' });
    }
    if (mode === 'LEGACY_HYSTERESIS' && v.diConfirmationScope !== undefined && v.diConfirmationScope !== 'OFF') {
      ctx.addIssue({ code: 'custom', path: ['diConfirmationScope'], message: 'The legacy hysteresis filter has no DI confirmation. Choose Fixed or Conditional mode to use DI.' });
    }
  })
  .transform((v): AdxSettings => {
    const mode: AdxMode = v.mode ?? (v.enabled ? 'LEGACY_HYSTERESIS' : 'OFF');
    return {
      mode,
      enabled: mode !== 'OFF',
      diLength: v.diLength,
      adxSmoothing: v.adxSmoothing,
      fixedAdxMinimum: v.fixedAdxMinimum ?? ADX_DEFAULTS.fixedAdxMinimum,
      conditionalAdxLower: v.conditionalAdxLower ?? ADX_DEFAULTS.conditionalAdxLower,
      conditionalAdxUpper: v.conditionalAdxUpper ?? ADX_DEFAULTS.conditionalAdxUpper,
      requireAdxRising: v.requireAdxRising ?? ADX_DEFAULTS.requireAdxRising,
      adxRiseCount: v.adxRiseCount ?? ADX_DEFAULTS.adxRiseCount,
      diConfirmationScope: v.diConfirmationScope ?? (mode === 'CONDITIONAL' ? CONDITIONAL_DEFAULT_DI_SCOPE : 'OFF'),
      minimumDiDifference: v.minimumDiDifference ?? ADX_DEFAULTS.minimumDiDifference,
      activationThreshold: v.activationThreshold ?? ADX_DEFAULTS.activationThreshold,
      blockingThreshold: v.blockingThreshold ?? ADX_DEFAULTS.blockingThreshold,
      confirmationBars: v.confirmationBars ?? ADX_DEFAULTS.confirmationBars,
      timeframeMode: 'STRATEGY'
    };
  });

export const adxDefaults = (): AdxSettings => ({ ...ADX_DEFAULTS });

/** Missing or partial stored configuration behaves as OFF (backward compatibility). */
export function adxSettingsOf(raw: unknown): AdxSettings {
  const r = adxSettingsSchema.safeParse(raw);
  return r.success ? r.data : adxDefaults();
}

/** Uses the stateful legacy machinery (adx_filter_states, worker refresh, submission rechecks). */
export const isLegacyAdx = (s: Pick<AdxSettings, 'mode'> | null | undefined) => s?.mode === 'LEGACY_HYSTERESIS';
/** Evaluated per signal from the signal candle (FIXED / CONDITIONAL). */
export const isSignalCandleAdx = (s: Pick<AdxSettings, 'mode'> | null | undefined) => s?.mode === 'FIXED' || s?.mode === 'CONDITIONAL';

const n2 = (v: number) => String(v);
const timesWord = (n: number) => (n === 1 ? 'one ADX rise' : n === 2 ? 'two consecutive ADX rises' : `${n} consecutive ADX rises`);

/** Short text, e.g. "ADX off", "ADX(14,14) ≥25", "ADX(14,14) <20 skip · 20–25 rising×2 + DI · ≥25 pass". */
export function adxSummary(s: Partial<Pick<AdxSettings, 'mode' | 'enabled' | 'diLength' | 'adxSmoothing' | 'fixedAdxMinimum' | 'conditionalAdxLower' | 'conditionalAdxUpper' | 'requireAdxRising' | 'adxRiseCount' | 'diConfirmationScope' | 'minimumDiDifference' | 'activationThreshold' | 'blockingThreshold' | 'confirmationBars'>> | null | undefined): string {
  const mode = s?.mode ?? (s?.enabled ? 'LEGACY_HYSTERESIS' : 'OFF');
  if (!s || mode === 'OFF') return 'ADX off';
  const p = `ADX(${s.diLength},${s.adxSmoothing})`;
  if (mode === 'LEGACY_HYSTERESIS') return `${p} ≥${s.activationThreshold} on ${s.confirmationBars} bar${s.confirmationBars === 1 ? '' : 's'}, <${s.blockingThreshold} blocks (legacy)`;
  const gap = s.minimumDiDifference ? ` gap≥${s.minimumDiDifference}` : '';
  if (mode === 'FIXED') return `${p} ≥${s.fixedAdxMinimum}${s.diConfirmationScope === 'ALL_ENTRIES' ? ` + DI${gap} on all entries` : ''}`;
  const mid = [s.requireAdxRising ? `rising×${s.adxRiseCount}` : null, s.diConfirmationScope !== 'OFF' ? `DI${gap}` : null].filter(Boolean).join(' + ') || 'pass';
  return `${p} <${s.conditionalAdxLower} skip · ${s.conditionalAdxLower}–${s.conditionalAdxUpper} ${mid} · ≥${s.conditionalAdxUpper} pass${s.diConfirmationScope === 'ALL_ENTRIES' ? ` + DI${gap}` : ''}`;
}

/** Plain-language rule preview generated from the settings (strategy editor, version list, docs). */
export function adxRulePreview(s: AdxSettings): string[] {
  const tail = 'Other enabled entry checks still apply. Exits are never filtered.';
  if (s.mode === 'OFF') return ['Trend strength and direction filter off: ADX and DI are not checked.', tail];
  if (s.mode === 'LEGACY_HYSTERESIS') {
    return [
      `Legacy hysteresis: entries open after ADX ≥ ${n2(s.activationThreshold)} on ${s.confirmationBars} consecutive on-time closed candles, and stop when ADX falls below ${n2(s.blockingThreshold)}.`,
      'DI direction is not checked.',
      tail
    ];
  }
  const gapText = s.minimumDiDifference > 0 ? ` with a difference of at least ${n2(s.minimumDiDifference)} DI points` : '';
  const g = s.minimumDiDifference > 0 ? n2(s.minimumDiDifference) : null;
  const diRule = g ? `Long: +DI > −DI and +DI − −DI ≥ ${g}; Short: −DI > +DI and −DI − +DI ≥ ${g}` : 'Long: +DI > −DI; Short: −DI > +DI';
  if (s.mode === 'FIXED') {
    return [
      `Below ADX ${n2(s.fixedAdxMinimum)}: skip entry.`,
      `At ADX ${n2(s.fixedAdxMinimum)} or above: pass the strength check${s.diConfirmationScope === 'ALL_ENTRIES' ? ` and require DI agreement (${diRule})` : ''}.`,
      tail
    ];
  }
  const rangeReq = [s.requireAdxRising ? timesWord(s.adxRiseCount) : null, s.diConfirmationScope !== 'OFF' ? `DI agreement${gapText}` : null].filter(Boolean) as string[];
  return [
    `Below ADX ${n2(s.conditionalAdxLower)}: skip entry.`,
    `From ADX ${n2(s.conditionalAdxLower)} to below ${n2(s.conditionalAdxUpper)}: ${rangeReq.length ? `require ${rangeReq.join(' and ')}` : 'pass the strength check (no extra condition)'}.`,
    `At ADX ${n2(s.conditionalAdxUpper)} or above: pass the strength check${s.diConfirmationScope === 'ALL_ENTRIES' ? ` and require DI agreement${gapText}` : ''}.`,
    tail
  ];
}

export const ADX_HELP_TEXT = 'Allow new entries only when trend strength (and optionally direction) passes the configured rules. Existing positions continue using their configured exits.';

export const DMI_HELP_TEXT = [
  '+DI measures upward directional movement.',
  '-DI measures downward directional movement.',
  'ADX measures trend strength, regardless of direction.',
  'DI values are indicator readings, not probabilities.',
  'Long confirmation: +DI must exceed -DI. Short confirmation: -DI must exceed +DI. Equal values do not confirm direction.',
  'These filters affect entries only; exits continue independently.'
] as const;

/* ───────────────────────── Wilder ADX ───────────────────────── */

/**
 * Extra history (in multiples of the longer period) before an ADX value is trusted. Wilder RMA keeps
 * a decaying memory of its seed: after k further bars the seed weighs (1 - 1/n)^k ≈ e^(-k/n). Six
 * periods leave ≈ 0.25 % of the seed's deviation, so values agree with a long-history (TradingView)
 * calculation to well under one ADX point.
 */
export const ADX_STABILITY_PERIODS = 6;

/** First index (0-based, in a consecutive run) at which this implementation returns an ADX value. */
export const adxFirstValueIndex = (diLength: number, adxSmoothing: number) => diLength + adxSmoothing - 1;

/**
 * Consecutive closed candles required before ADX is READY: the exact valid start (DI seed needs
 * diLength+1 candles because TR/DM start at the second candle; the ADX seed needs adxSmoothing DX
 * values) plus ADX_STABILITY_PERIODS × the longer period. ADX(14,14) → 28 + 84 = 112 candles.
 * The maximum (30,30) → 60 + 180 = 240, inside the feed's 300-bar backfill.
 */
export const adxWarmupBars = (diLength: number, adxSmoothing: number) => diLength + adxSmoothing + ADX_STABILITY_PERIODS * Math.max(diLength, adxSmoothing);

export interface AdxPoint {
  /** Null until the respective Wilder seed exists (never a zero placeholder). */
  plusDi: number | null;
  minusDi: number | null;
  dx: number | null;
  adx: number | null;
  /**
   * Wilder-smoothed true range behind the DI values. 0 means every candle in the smoothing window had
   * zero range: +DI/−DI are then 0/0 (undefined). This implementation reports them as 0 (legacy
   * behaviour); the signal-candle filter treats such a reading as INDICATOR_DATA_INVALID instead.
   */
  trRma: number | null;
}

/**
 * Wilder ADX over consecutive OHLC candles (oldest first). Separate DI length and ADX smoothing.
 *
 *   for t ≥ 1: upMove = high[t] − high[t−1]; downMove = low[t−1] − low[t]
 *              +DM = upMove if upMove > downMove and upMove > 0, else 0 (−DM symmetric)
 *              TR  = max(high − low, |high − prevClose|, |low − prevClose|)
 *   WilderRMA seed = arithmetic mean of the first full period of VALID values (t = 1…n), then
 *              rma = rma + (x − rma) / n           (alpha = 1/n; not an EMA, not a rolling mean)
 *   +DI = 100 × RMA(+DM)/RMA(TR); −DI likewise; DX = 100 × |+DI − −DI| / (+DI + −DI)
 *   ADX = WilderRMA(DX, adxSmoothing), seeded with the mean of the first adxSmoothing DX values.
 *
 * Zero denominators: a window with RMA(TR) = 0 (flat candles) has +DI = −DI = 0 and DX = 0 (zero
 * strength); equal directional moves give 0 for both DM. The result is always finite.
 */
export function wilderAdx(candles: Pick<Candle, 'high' | 'low' | 'close'>[], diLength: number, adxSmoothing: number): AdxPoint[] {
  const out: AdxPoint[] = candles.map(() => ({ plusDi: null, minusDi: null, dx: null, adx: null, trRma: null }));
  if (!(diLength >= 1) || !(adxSmoothing >= 1)) return out;
  const h = candles.map((c) => Number(c.high));
  const l = candles.map((c) => Number(c.low));
  const cl = candles.map((c) => Number(c.close));
  let trR = 0, pR = 0, mR = 0, trSum = 0, pSum = 0, mSum = 0;
  let adx = 0, dxSum = 0, dxCount = 0;
  for (let t = 1; t < candles.length; t++) {
    const up = h[t]! - h[t - 1]!;
    const down = l[t - 1]! - l[t]!;
    const pdm = up > down && up > 0 ? up : 0;
    const mdm = down > up && down > 0 ? down : 0;
    const tr = Math.max(h[t]! - l[t]!, Math.abs(h[t]! - cl[t - 1]!), Math.abs(l[t]! - cl[t - 1]!));
    if (t <= diLength) {
      trSum += tr; pSum += pdm; mSum += mdm;
      if (t < diLength) continue;
      trR = trSum / diLength; pR = pSum / diLength; mR = mSum / diLength;
    } else {
      trR += (tr - trR) / diLength; pR += (pdm - pR) / diLength; mR += (mdm - mR) / diLength;
    }
    const plusDi = trR > 0 ? (100 * pR) / trR : 0;
    const minusDi = trR > 0 ? (100 * mR) / trR : 0;
    const sum = plusDi + minusDi;
    const dx = sum > 0 ? (100 * Math.abs(plusDi - minusDi)) / sum : 0;
    out[t] = { plusDi, minusDi, dx, adx: null, trRma: trR };
    if (dxCount < adxSmoothing) {
      dxSum += dx;
      dxCount += 1;
      if (dxCount === adxSmoothing) {
        adx = dxSum / adxSmoothing;
        out[t]!.adx = adx;
      }
    } else {
      adx += (dx - adx) / adxSmoothing;
      out[t]!.adx = adx;
    }
  }
  return out;
}

/* ───────────────────────── entry-permission state machine ───────────────────────── */

export type AdxPermission = 'BLOCKED' | 'ALLOWED';
export type AdxReadiness = 'WARMING_UP' | 'READY' | 'UNAVAILABLE';

/** Machine-readable ADX outcomes. Only the six blocking ones become an entry skip reason. */
export const ADX_REASONS = [
  'ADX_DISABLED',
  'ADX_WARMING_UP',
  'ADX_DATA_UNAVAILABLE',
  'ADX_DATA_STALE',
  'ADX_BELOW_ACTIVATION',
  'ADX_CONFIRMATION_PENDING',
  'ADX_BELOW_BLOCKING_THRESHOLD',
  'ADX_ENTRY_ALLOWED'
] as const;
export type AdxReason = (typeof ADX_REASONS)[number];
export type AdxBlockReason = Exclude<AdxReason, 'ADX_DISABLED' | 'ADX_ENTRY_ALLOWED'>;

export const ADX_REASON_TEXT: Record<AdxReason, string> = {
  ADX_DISABLED: 'The ADX filter is off for this strategy version.',
  ADX_WARMING_UP: 'ADX is warming up: not enough consecutive closed candles yet. New entries are blocked; exits are unaffected.',
  ADX_DATA_UNAVAILABLE: 'ADX could not be evaluated from the configured candle source (missing candles, a gap or no state yet). New entries are blocked; exits are unaffected.',
  ADX_DATA_STALE: 'The candles behind ADX are not current. New entries are blocked until fresh candles confirm again; exits are unaffected.',
  ADX_BELOW_ACTIVATION: 'Trend strength (ADX) is below the activation threshold. New entries are blocked; exits are unaffected.',
  ADX_CONFIRMATION_PENDING: 'ADX reached the activation threshold but the required consecutive confirmations are not complete yet. New entries are blocked; exits are unaffected.',
  ADX_BELOW_BLOCKING_THRESHOLD: 'ADX fell below the blocking threshold, so new entries are blocked until a fresh activation sequence completes; exits are unaffected.',
  ADX_ENTRY_ALLOWED: 'ADX entry permission is ALLOWED.'
};

/** Status labels (not every block means sideways movement: weak strength, incomplete confirmation or missing data). */
export const ADX_STATUS_LABELS = { DISABLED: 'Disabled', WARMING_UP: 'Warming up', UNAVAILABLE: 'Data unavailable', BLOCKED: 'Entry blocked', ALLOWED: 'Entry allowed', PER_SIGNAL: 'Checked on each signal candle' } as const;

export interface AdxMachineState {
  permission: AdxPermission;
  /** Consecutive qualifying candles while BLOCKED (0 when ALLOWED). */
  confirmations: number;
  /** Why the state is what it is (the last transition or reset). */
  reason: AdxReason;
}

export const ADX_INITIAL_STATE: AdxMachineState = { permission: 'BLOCKED', confirmations: 0, reason: 'ADX_BELOW_ACTIVATION' };

/**
 * One valid, on-time observation of a newly completed candle. Activation includes equality (≥),
 * blocking excludes it (<): while ALLOWED, ADX exactly at the blocking threshold stays ALLOWED;
 * while BLOCKED, ADX between the two thresholds does not activate.
 */
export function stepAdxState(s: AdxMachineState, adx: number, cfg: Pick<AdxSettings, 'activationThreshold' | 'blockingThreshold' | 'confirmationBars'>): AdxMachineState {
  if (s.permission === 'BLOCKED') {
    if (adx >= cfg.activationThreshold) {
      const confirmations = s.confirmations + 1;
      return confirmations >= cfg.confirmationBars ? { permission: 'ALLOWED', confirmations: 0, reason: 'ADX_ENTRY_ALLOWED' } : { permission: 'BLOCKED', confirmations, reason: 'ADX_CONFIRMATION_PENDING' };
    }
    // A sequence that drops below activation resets; a block caused by the blocking threshold keeps
    // that explanation until ADX recovers to the activation level.
    return { permission: 'BLOCKED', confirmations: 0, reason: s.reason === 'ADX_BELOW_BLOCKING_THRESHOLD' && s.confirmations === 0 ? 'ADX_BELOW_BLOCKING_THRESHOLD' : 'ADX_BELOW_ACTIVATION' };
  }
  if (adx < cfg.blockingThreshold) return { permission: 'BLOCKED', confirmations: 0, reason: 'ADX_BELOW_BLOCKING_THRESHOLD' };
  return { permission: 'ALLOWED', confirmations: 0, reason: 'ADX_ENTRY_ALLOWED' };
}

/* ───────────────────────── timing ───────────────────────── */

/**
 * Grace after a bar's close for it to be published by the exchange, stored by the candle sync and
 * processed by the ADX refresh (Bitunix publishes ~1.5 s after close; syncs run every 2 s in the
 * first minute after a 5m boundary; the worker refreshes ADX every 5 s and again before each signal
 * dispatch). A candle processed later than this after its close was not observed on time (feed or
 * worker interruption, backfill): it is used for calculation continuity only and never counts as an
 * activation confirmation; it resets the sequence instead.
 */
export const ADX_CANDLE_GRACE_MS = 120_000;

/** Open of the newest bar that has closed at `now`. */
export const newestClosedOpen = (now: Date, intervalMs: number) => Math.floor(now.getTime() / intervalMs) * intervalMs - intervalMs;

/**
 * Oldest acceptable newest-processed bar at `now`: the newest closed bar, or the one before it while
 * the newest is still inside its publication grace. Scales with the timeframe (a 15m strategy's last
 * closed bar is naturally older than a 5m one's).
 */
export function adxFreshFloor(now: Date, intervalMs: number): number {
  const newest = newestClosedOpen(now, intervalMs);
  return now.getTime() - (newest + intervalMs) < ADX_CANDLE_GRACE_MS ? newest - intervalMs : newest;
}

/** Was this candle (open time) observed on time when processed at `now`? */
export const adxObservedOnTime = (openMs: number, intervalMs: number, now: Date) => now.getTime() - (openMs + intervalMs) <= ADX_CANDLE_GRACE_MS;

/* ───────────────────────── the entry gate ───────────────────────── */

/** The persisted state of one analysis context, as the gate reads it. */
export interface AdxStateView {
  configHash: string;
  permission: AdxPermission;
  confirmations: number;
  readiness: AdxReadiness;
  reason: AdxReason;
  /** Detail of a WARMING_UP / UNAVAILABLE readiness (e.g. INSUFFICIENT_HISTORY, GAP, STALE, NO_CANDLES). */
  readinessCause: string | null;
  lastCandleOpen: Date | null;
  lastAdx: string | null;
  lastPlusDi: string | null;
  lastMinusDi: string | null;
  source: string | null;
  updatedAt: Date;
}

/** Result of the ADX entry gate: the legacy hysteresis gate or the signal-candle (FIXED / CONDITIONAL) filter. */
export type AdxGateResult =
  | { pass: true; reason: 'ADX_DISABLED' | 'ADX_ENTRY_ALLOWED' | 'FILTER_PASSED' | 'FILTER_DISABLED'; detail: Record<string, unknown> }
  | { pass: false; reason: AdxBlockReason | DmiBlockReason; detail: Record<string, unknown> };

/**
 * Entry permission at decision time, from the persisted state (never from an unfinished candle).
 * `requiredOpen`: the bar the decision must include (a bar-close signal's own bar); without it the
 * newest closed bar at `now` (rechecks before submission, resting entry orders). The state must be
 * of the same context and configuration (hash) and have processed that bar.
 */
export function evaluateAdxGate(i: {
  settings: AdxSettings;
  state: AdxStateView | null;
  configHash: string;
  now: Date;
  intervalMs: number;
  requiredOpen?: Date | null;
  context: Record<string, unknown>;
}): AdxGateResult {
  const s = i.settings;
  if (!s.enabled) return { pass: true, reason: 'ADX_DISABLED', detail: { adxFilter: 'OFF', adxReason: 'ADX_DISABLED' } };
  const params = { diLength: s.diLength, adxSmoothing: s.adxSmoothing, activationThreshold: s.activationThreshold, blockingThreshold: s.blockingThreshold, confirmationBars: s.confirmationBars, timeframeMode: s.timeframeMode };
  const st = i.state;
  const base: Record<string, unknown> = {
    adxFilter: 'ON',
    params,
    ...i.context,
    decisionAt: i.now.toISOString(),
    adx: st?.lastAdx ?? null,
    plusDi: st?.lastPlusDi ?? null,
    minusDi: st?.lastMinusDi ?? null,
    adxCandleOpen: st?.lastCandleOpen?.toISOString() ?? null,
    adxCandleClose: st?.lastCandleOpen ? new Date(st.lastCandleOpen.getTime() + i.intervalMs).toISOString() : null,
    permission: st?.permission ?? 'BLOCKED',
    readiness: st?.readiness ?? 'UNAVAILABLE',
    confirmation: `${st?.permission === 'ALLOWED' ? s.confirmationBars : (st?.confirmations ?? 0)}/${s.confirmationBars}`,
    stateUpdatedAt: st?.updatedAt.toISOString() ?? null
  };
  const block = (reason: AdxBlockReason, cause: string | null): AdxGateResult => ({ pass: false, reason, detail: { ...base, adxReason: reason, cause, reasonText: ADX_REASON_TEXT[reason] } });
  if (!st) return block('ADX_DATA_UNAVAILABLE', 'NO_STATE');
  if (st.configHash !== i.configHash) return block('ADX_DATA_UNAVAILABLE', 'STATE_OF_ANOTHER_REVISION');
  if (st.readiness === 'WARMING_UP') return block('ADX_WARMING_UP', st.readinessCause ?? 'INSUFFICIENT_HISTORY');
  if (st.readiness === 'UNAVAILABLE') return block(st.readinessCause === 'STALE' ? 'ADX_DATA_STALE' : 'ADX_DATA_UNAVAILABLE', st.readinessCause ?? 'UNAVAILABLE');
  if (!st.lastCandleOpen) return block('ADX_DATA_UNAVAILABLE', 'NO_CANDLE_PROCESSED');
  if (i.requiredOpen && st.lastCandleOpen.getTime() < i.requiredOpen.getTime()) return block('ADX_DATA_UNAVAILABLE', 'SIGNAL_CANDLE_NOT_PROCESSED');
  if (st.lastCandleOpen.getTime() < adxFreshFloor(i.now, i.intervalMs)) return block('ADX_DATA_STALE', 'STATE_NOT_CURRENT');
  if (st.permission === 'ALLOWED') return { pass: true, reason: 'ADX_ENTRY_ALLOWED', detail: { ...base, adxReason: 'ADX_ENTRY_ALLOWED' } };
  const adx = st.lastAdx === null ? null : Number(st.lastAdx);
  if (st.confirmations > 0 || (adx !== null && adx >= s.activationThreshold)) return block('ADX_CONFIRMATION_PENDING', null);
  return block(st.reason === 'ADX_BELOW_BLOCKING_THRESHOLD' ? 'ADX_BELOW_BLOCKING_THRESHOLD' : 'ADX_BELOW_ACTIVATION', null);
}

/**
 * Identity of one analysis context and configuration revision. A different version, contract
 * (symbol/exchange), candle source, timeframe or any parameter gives a different hash, so state of
 * another context or revision is never reused.
 */
export function adxConfigHash(i: { strategyVersionId: string; instrumentId: string; source: string; interval: string; settings: AdxSettings; effectiveFrom: Date }): string {
  const s = i.settings;
  return [
    'adx-v1',
    i.strategyVersionId,
    i.instrumentId,
    i.source,
    i.interval,
    s.diLength,
    s.adxSmoothing,
    s.activationThreshold,
    s.blockingThreshold,
    s.confirmationBars,
    s.timeframeMode,
    i.effectiveFrom.toISOString()
  ].join('|');
}
