import { z } from 'zod';
import type { Candle } from './market';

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

export const ADX_LIMITS = {
  /** DI length and ADX smoothing: whole numbers in this range (bounded lookback, see adxWarmupBars). */
  periodMin: 2,
  periodMax: 30,
  thresholdMin: 0,
  thresholdMax: 100,
  confirmationMin: 1,
  confirmationMax: 10
} as const;

/** Testing defaults, not validated settings for any pair. ADX is off unless an administrator turns it on. */
export const ADX_DEFAULTS = {
  enabled: false,
  diLength: 14,
  adxSmoothing: 14,
  activationThreshold: 25,
  blockingThreshold: 20,
  confirmationBars: 2,
  /** This iteration: the analysis timeframe is always the strategy version's own timeframe. */
  timeframeMode: 'STRATEGY'
} as const;

export interface AdxSettings {
  enabled: boolean;
  diLength: number;
  adxSmoothing: number;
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

/**
 * The ADX block of a strategy-version draft. Every value is validated whether or not the filter is
 * enabled (a disabled filter keeps its saved values, which must still be valid); nothing invalid is
 * replaced by a default. Omitting the whole block means "off with the defaults" (older clients).
 */
export const adxSettingsSchema = z
  .object({
    enabled: z.boolean({ error: 'Enable ADX filter must be true or false.' }),
    diLength: period('DI length'),
    adxSmoothing: period('ADX smoothing'),
    activationThreshold: threshold('Activation threshold'),
    blockingThreshold: threshold('Blocking threshold'),
    confirmationBars: z
      .number({ error: 'Confirmation bars must be a whole number.' })
      .int('Confirmation bars must be a whole number.')
      .min(ADX_LIMITS.confirmationMin, 'Confirmation bars must be at least 1.')
      .max(ADX_LIMITS.confirmationMax, `Confirmation bars must be at most ${ADX_LIMITS.confirmationMax}.`),
    /** Only the strategy timeframe is supported in this iteration. */
    timeframeMode: z.literal('STRATEGY', { error: 'The ADX timeframe follows the strategy timeframe (STRATEGY).' }).default('STRATEGY')
  })
  .strict()
  .superRefine((v, ctx) => {
    if (Number.isFinite(v.blockingThreshold) && Number.isFinite(v.activationThreshold) && !(v.blockingThreshold < v.activationThreshold)) {
      ctx.addIssue({ code: 'custom', path: ['blockingThreshold'], message: 'Blocking threshold must be strictly below the activation threshold.' });
    }
  });

export const adxDefaults = (): AdxSettings => ({ ...ADX_DEFAULTS });

/** Missing or partial stored configuration behaves as disabled (backward compatibility). */
export function adxSettingsOf(raw: unknown): AdxSettings {
  const r = adxSettingsSchema.safeParse(raw);
  return r.success ? (r.data as AdxSettings) : { ...adxDefaults(), enabled: false };
}

/** Short text: "ADX off" or "ADX(14,14) ≥25 on 2 bars, <20 blocks". */
export function adxSummary(s: Pick<AdxSettings, 'enabled' | 'diLength' | 'adxSmoothing' | 'activationThreshold' | 'blockingThreshold' | 'confirmationBars'> | null | undefined): string {
  if (!s?.enabled) return 'ADX off';
  return `ADX(${s.diLength},${s.adxSmoothing}) ≥${s.activationThreshold} on ${s.confirmationBars} bar${s.confirmationBars === 1 ? '' : 's'}, <${s.blockingThreshold} blocks`;
}

export const ADX_HELP_TEXT = 'Allow new entries only when trend strength passes the configured ADX rules. Existing positions continue using their configured exits.';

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
  const out: AdxPoint[] = candles.map(() => ({ plusDi: null, minusDi: null, dx: null, adx: null }));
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
    out[t] = { plusDi, minusDi, dx, adx: null };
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
export const ADX_STATUS_LABELS = { DISABLED: 'Disabled', WARMING_UP: 'Warming up', UNAVAILABLE: 'Data unavailable', BLOCKED: 'Entry blocked', ALLOWED: 'Entry allowed' } as const;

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

export type AdxGateResult = { pass: true; reason: 'ADX_DISABLED' | 'ADX_ENTRY_ALLOWED'; detail: Record<string, unknown> } | { pass: false; reason: AdxBlockReason; detail: Record<string, unknown> };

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
