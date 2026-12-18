import { z } from 'zod';
import { Decimal } from './decimal';

/**
 * Optional SMT divergence analysis between two positively correlated contracts (XAU and XAG) of ONE
 * exchange and timeframe. Method: CONFIRMED PIVOTS only (no liquidity-sweep or rolling-range logic).
 *
 * SMT is additional market context. It never creates an order, never overrides another entry check and
 * never applies to exits. An event describes the pair: it does not say that either market will reverse
 * or which one to trade.
 *
 * This file is pure: settings, the deterministic candle-by-candle engine and the entry decision.
 * Candle loading and persistence live in @trendpilot/db (market/smt.ts). Rules: docs/SMT_DIVERGENCE.md.
 */

/* ───────────────────────── settings ───────────────────────── */

export const SMT_MODES = ['OFF', 'OBSERVE', 'BLOCK_OPPOSING', 'REQUIRE_SUPPORTING'] as const;
export type SmtMode = (typeof SMT_MODES)[number];
export type SmtPolicy = 'BLOCK_OPPOSING' | 'REQUIRE_SUPPORTING';
export const SMT_MODE_LABELS: Record<SmtMode, string> = { OFF: 'Off', OBSERVE: 'Observe', BLOCK_OPPOSING: 'Block opposing', REQUIRE_SUPPORTING: 'Require supporting' };
export const isSmtEnforcing = (m: SmtMode): m is SmtPolicy => m === 'BLOCK_OPPOSING' || m === 'REQUIRE_SUPPORTING';

/** STRATEGY = the strategy's own entry timeframe. Only timeframes whose candles are ingested. */
export const SMT_TIMEFRAMES = ['STRATEGY', '5m', '15m'] as const;
export type SmtTimeframe = (typeof SMT_TIMEFRAMES)[number];

/** Positively correlated base assets that may be compared. Inverse pairs are not supported. */
export const SMT_CORRELATED_BASES: readonly (readonly [string, string])[] = [['XAG', 'XAU']];
export const smtCounterpartBase = (base: string): string | null => {
  for (const [x, y] of SMT_CORRELATED_BASES) {
    if (base === x) return y;
    if (base === y) return x;
  }
  return null;
};

export const SMT_LIMITS = {
  pivotMin: 1,
  pivotMax: 10,
  toleranceMin: 0,
  toleranceMax: 10,
  minSwingBpsMax: 1000,
  validityMin: 1,
  validityMax: 100,
  lookbackMin: 10,
  lookbackMax: 200,
  minCorrelationMin: 0.01,
  minCorrelationMax: 1
} as const;

export interface SmtSettings {
  mode: SmtMode;
  /** Exchange and platform symbol of the comparison contract (e.g. BITUNIX, XAGUSDT); null only while OFF. */
  comparisonExchange: string | null;
  comparisonSymbol: string | null;
  timeframe: SmtTimeframe;
  pivotLeft: number;
  pivotRight: number;
  /** Maximum distance between two matched pivots, in analysis candles. */
  pairToleranceCandles: number;
  /** A swing must change by MORE than this (basis points, per instrument). 0 = any strict change. */
  minSwingBps: number;
  /** Event lifetime in analysis candles, counted from detection. */
  validityCandles: number;
  correlationEnabled: boolean;
  /** Number of close-to-close log returns. */
  correlationLookback: number;
  minCorrelation: number;
}

/** Trial settings, not optimized trading parameters. */
export const SMT_DEFAULTS: SmtSettings = {
  mode: 'OFF',
  comparisonExchange: null,
  comparisonSymbol: null,
  timeframe: 'STRATEGY',
  pivotLeft: 2,
  pivotRight: 2,
  pairToleranceCandles: 2,
  minSwingBps: 0,
  validityCandles: 3,
  correlationEnabled: false,
  correlationLookback: 50,
  minCorrelation: 0.5
};
export const smtDefaults = (): SmtSettings => ({ ...SMT_DEFAULTS });

const decimalsOk = (max: number) => (v: number) => {
  const s = String(v);
  return !/e/i.test(s) && (s.split('.')[1]?.length ?? 0) <= max;
};
const whole = (label: string, min: number, max: number) =>
  z.number({ error: `${label} must be a whole number.` }).int(`${label} must be a whole number.`).min(min, `${label} must be at least ${min}.`).max(max, `${label} must be at most ${max}.`);

/**
 * The SMT block of a strategy-version draft. Omitted block = OFF. Every sent value is validated in
 * every mode; a missing value takes its default, an invalid one is an error (never replaced).
 */
export const smtSettingsSchema = z
  .object({
    mode: z.enum(SMT_MODES, { error: 'Mode must be OFF, OBSERVE, BLOCK_OPPOSING or REQUIRE_SUPPORTING.' }),
    comparisonExchange: z.string().trim().toUpperCase().min(1).max(20).nullable().default(null),
    comparisonSymbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{4,24}$/, 'Choose a comparison symbol such as XAGUSDT.').nullable().default(null),
    timeframe: z.enum(SMT_TIMEFRAMES, { error: 'Analysis timeframe must be STRATEGY, 5m or 15m.' }).default(SMT_DEFAULTS.timeframe),
    pivotLeft: whole('Pivot left candles', SMT_LIMITS.pivotMin, SMT_LIMITS.pivotMax).default(SMT_DEFAULTS.pivotLeft),
    pivotRight: whole('Pivot right candles', SMT_LIMITS.pivotMin, SMT_LIMITS.pivotMax).default(SMT_DEFAULTS.pivotRight),
    pairToleranceCandles: whole('Pivot-pair timing difference', SMT_LIMITS.toleranceMin, SMT_LIMITS.toleranceMax).default(SMT_DEFAULTS.pairToleranceCandles),
    minSwingBps: z
      .number({ error: 'Minimum swing difference must be a number.' })
      .min(0, 'Minimum swing difference must be 0 or more basis points.')
      .max(SMT_LIMITS.minSwingBpsMax, `Minimum swing difference must be at most ${SMT_LIMITS.minSwingBpsMax} basis points.`)
      .refine(decimalsOk(2), 'Minimum swing difference: at most 2 decimal places.')
      .default(SMT_DEFAULTS.minSwingBps),
    validityCandles: whole('Event validity', SMT_LIMITS.validityMin, SMT_LIMITS.validityMax).default(SMT_DEFAULTS.validityCandles),
    correlationEnabled: z.boolean({ error: 'Return-correlation check must be true or false.' }).default(SMT_DEFAULTS.correlationEnabled),
    correlationLookback: whole('Correlation lookback', SMT_LIMITS.lookbackMin, SMT_LIMITS.lookbackMax).default(SMT_DEFAULTS.correlationLookback),
    minCorrelation: z
      .number({ error: 'Minimum correlation must be a number.' })
      .min(SMT_LIMITS.minCorrelationMin, 'Minimum correlation must be positive (0.01 to 1).')
      .max(SMT_LIMITS.minCorrelationMax, 'Minimum correlation must be at most 1.')
      .refine(decimalsOk(2), 'Minimum correlation: at most 2 decimal places.')
      .default(SMT_DEFAULTS.minCorrelation)
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mode === 'OFF') return;
    if (!v.comparisonExchange) ctx.addIssue({ code: 'custom', path: ['comparisonExchange'], message: 'Choose the comparison exchange.' });
    if (!v.comparisonSymbol) ctx.addIssue({ code: 'custom', path: ['comparisonSymbol'], message: 'Choose the comparison symbol.' });
  });

export const SMT_HELP_TEXT = [
  'Bearish SMT: one market makes a higher swing high while the other makes a lower corresponding swing high.',
  'Bullish SMT: one market makes a lower swing low while the other makes a higher corresponding swing low.',
  'An event describes the pair. It does not prove that either market will reverse and does not say which one to trade.',
  'SMT never opens a trade by itself and never overrides another entry check. Exits are never filtered.'
] as const;

/** Candles that must close after the later matched pivot before its match is final (more for flat tops/bottoms). */
export const smtDetectionDelayCandles = (s: Pick<SmtSettings, 'pivotRight' | 'pairToleranceCandles'>) => s.pivotRight + s.pairToleranceCandles;

export function smtSummary(s: SmtSettings | null | undefined): string {
  if (!s || s.mode === 'OFF') return 'SMT off';
  const corr = s.correlationEnabled ? `, corr ≥${s.minCorrelation} over ${s.correlationLookback}` : '';
  return `SMT ${SMT_MODE_LABELS[s.mode].toLowerCase()} vs ${s.comparisonExchange}:${s.comparisonSymbol}${s.timeframe === 'STRATEGY' ? '' : ` ${s.timeframe}`} (pivots ${s.pivotLeft}/${s.pivotRight}, ±${s.pairToleranceCandles}, >${s.minSwingBps} bps, valid ${s.validityCandles}${corr})`;
}

export const SMT_MODE_EFFECT: Record<SmtMode, string> = {
  OFF: 'SMT is not evaluated.',
  OBSERVE: 'Observing only: events and hypothetical decisions are recorded. Orders are not affected.',
  BLOCK_OPPOSING:
    'Enforcing entry decisions: an active bearish event blocks new Longs and an active bullish event blocks new Shorts. No active event passes. Missing data, missing pivot pairs or insufficient correlation skip the entry.',
  REQUIRE_SUPPORTING: 'Enforcing entry decisions: a Long needs an active bullish event and a Short an active bearish event. Anything else skips the entry.'
};

/* ───────────────────────── canonical comparison pair ───────────────────────── */

export interface SmtMarketRef {
  exchange: string;
  symbol: string;
  base: string;
  quote: string;
}
export type SmtPairProblem = 'COMPARISON_NOT_CONFIGURED' | 'EXCHANGE_MISMATCH' | 'PAIR_NOT_SUPPORTED';

/**
 * The comparison pair of a traded contract. The configured contract names the pair, so a version that
 * trades both legs needs one setting: trading XAUUSDT or XAGUSDT with comparison XAGUSDT both give the
 * pair XAGUSDT~XAUUSDT (sorted), hence the same analysis and the same events. Never another exchange.
 */
export function smtPairFor(
  m: SmtMarketRef,
  s: Pick<SmtSettings, 'comparisonExchange' | 'comparisonSymbol'>
): { ok: true; counterpart: string; symbolA: string; symbolB: string; pairKey: string } | { ok: false; cause: SmtPairProblem } {
  if (!s.comparisonExchange || !s.comparisonSymbol) return { ok: false, cause: 'COMPARISON_NOT_CONFIGURED' };
  if (m.exchange !== s.comparisonExchange) return { ok: false, cause: 'EXCHANGE_MISMATCH' };
  const other = smtCounterpartBase(m.base);
  if (!other) return { ok: false, cause: 'PAIR_NOT_SUPPORTED' };
  const counterpart = `${other}${m.quote}`;
  if (s.comparisonSymbol !== counterpart && s.comparisonSymbol !== m.symbol) return { ok: false, cause: 'PAIR_NOT_SUPPORTED' };
  const [symbolA, symbolB] = [m.symbol, counterpart].sort() as [string, string];
  return { ok: true, counterpart, symbolA, symbolB, pairKey: `${m.exchange}:${symbolA}~${symbolB}` };
}

export interface SmtConfig {
  pairKey: string;
  symbolA: string;
  symbolB: string;
  interval: '5' | '15';
  left: number;
  right: number;
  tolerance: number;
  minSwingBps: number;
  validity: number;
  correlation: { lookback: number; minimum: number } | null;
}

export const smtIntervalFor = (s: Pick<SmtSettings, 'timeframe'>, strategyTimeframe: string): '5' | '15' => ((s.timeframe === 'STRATEGY' ? strategyTimeframe : s.timeframe) === '5m' ? '5' : '15');

export const smtConfigOf = (s: SmtSettings, pair: { pairKey: string; symbolA: string; symbolB: string }, strategyTimeframe: string): SmtConfig => ({
  pairKey: pair.pairKey,
  symbolA: pair.symbolA,
  symbolB: pair.symbolB,
  interval: smtIntervalFor(s, strategyTimeframe),
  left: s.pivotLeft,
  right: s.pivotRight,
  tolerance: s.pairToleranceCandles,
  minSwingBps: s.minSwingBps,
  validity: s.validityCandles,
  correlation: s.correlationEnabled ? { lookback: s.correlationLookback, minimum: s.minCorrelation } : null
});

export const SMT_CALC_VERSION = 'SMT_PIVOT_V1';
/** Identity of one shared analysis: market data parameters only (no mode, strategy, investor or account). */
export const smtConfigKey = (c: SmtConfig): string =>
  [SMT_CALC_VERSION, c.pairKey, `${c.interval}m`, `L${c.left}R${c.right}`, `T${c.tolerance}`, `M${c.minSwingBps}`, `V${c.validity}`, c.correlation ? `C${c.correlation.lookback}@${c.correlation.minimum}` : 'C-'].join('|');

/* ───────────────────────── engine types ───────────────────────── */

export interface SmtPrice {
  high: string;
  low: string;
  close: string;
}
/** One synchronized, completed candle of both markets (same open time). */
export interface SmtBar {
  /** Open time, ms. */
  open: number;
  a: SmtPrice;
  b: SmtPrice;
}
export type SmtSwing = 'HIGH' | 'LOW';
export type SmtDirection = 'BEARISH' | 'BULLISH';

export interface SmtPivot {
  /** Open of the pivot candle (the FIRST candle of a flat top/bottom), ms. */
  open: number;
  price: string;
  /** Close of the candle that confirmed it, ms. */
  confirmedAt: number;
}
export interface SmtPivotPair {
  a: SmtPivot;
  b: SmtPivot;
  /** Close of the candle at which the match was finalized, ms. */
  finalizedAt: number;
}
export interface SmtCorrelation {
  status: 'OK' | 'INSUFFICIENT' | 'UNAVAILABLE';
  value: number | null;
  cause: 'CORRELATION_HISTORY_INSUFFICIENT' | 'CORRELATION_ZERO_VARIANCE' | null;
  lookback: number;
  minimum: number;
  asOf: string;
}
export type SmtEventStatus = 'ACTIVE' | 'EXPIRED' | 'INVALIDATED' | 'SUPERSEDED';

export interface SmtEventSwing {
  symbol: string;
  previous: { time: string; price: string; confirmedAt: string };
  current: { time: string; price: string; confirmedAt: string };
  /** 10000 × (current / previous − 1), rounded to 4 decimals for display; comparisons are exact. */
  changeBps: string;
  move: 'UP' | 'DOWN';
}
export interface SmtEvent {
  /** Deterministic: configuration, direction and the four pivot times. */
  id: string;
  configKey: string;
  pairKey: string;
  timeframe: string;
  method: 'CONFIRMED_PIVOTS';
  direction: SmtDirection;
  swing: SmtSwing;
  a: SmtEventSwing;
  b: SmtEventSwing;
  /** The market that went beyond its previous extreme, and the one that did not confirm it. */
  breaker: string;
  nonConfirming: string;
  /** A later close of the non-confirming market beyond this price invalidates the event. */
  invalidationPrice: string;
  matchedAt: { previous: string; current: string };
  /** When the event became available (close of the candle that finalized the current pair). */
  detectedAt: string;
  /** Not active at or after this time. */
  expiresAt: string;
  minSwingBps: number;
  validityCandles: number;
  correlation: SmtCorrelation | null;
  status: SmtEventStatus;
  statusReason: 'VALIDITY_ENDED' | 'NON_CONFIRMING_CLOSE' | 'INVALID_AT_DETECTION' | 'NEWER_EVENT' | 'DATA_GAP' | null;
  endedAt: string | null;
}

export interface SmtSwingState {
  /** Confirmed pivots whose match is not finalized yet, oldest first. */
  a: SmtPivot[];
  b: SmtPivot[];
  last: SmtPivotPair | null;
  /** Finalized pairs so far (2 = a comparison exists). */
  pairs: number;
}
export interface SmtState {
  v: 1;
  bars: SmtBar[];
  high: SmtSwingState;
  low: SmtSwingState;
  active: SmtEvent | null;
  /** The newest event that was ever active or rejected at detection, with its final status. */
  last: SmtEvent | null;
  correlation: SmtCorrelation | null;
}

/** What happened on one candle (documentation, diagnostics and tests). */
export type SmtTrace =
  | { at: number; type: 'PIVOT'; swing: SmtSwing; market: 'a' | 'b'; pivot: SmtPivot }
  | { at: number; type: 'PAIR'; swing: SmtSwing; pair: SmtPivotPair }
  | { at: number; type: 'UNMATCHED'; swing: SmtSwing; market: 'a' | 'b'; pivot: SmtPivot }
  | { at: number; type: 'EVENT'; event: SmtEvent };

/** A flat top/bottom longer than this is not a swing (bounds the history a decision needs). */
export const SMT_MAX_PLATEAU = 50;
/** Candles kept in the state: covers the longest open plateau plus matching delays at the maximum settings. */
const BARS_KEPT = 150;

const emptySwing = (): SmtSwingState => ({ a: [], b: [], last: null, pairs: 0 });
export const createSmtState = (): SmtState => ({ v: 1, bars: [], high: emptySwing(), low: emptySwing(), active: null, last: null, correlation: null });

const iso = (ms: number) => new Date(ms).toISOString();
const clean = (v: string) => new Decimal(v).toFixed();

/* ───────────────────────── pivots ───────────────────────── */

/*
 * Equal-price policy. A swing high is a run of one or more CONSECUTIVE candles with the same high where
 *   - each of the `left` candles before the run has a strictly lower high, and
 *   - each of the `right` candles after the run has a high that is not above it (a separate equal high is
 *     allowed on the right and refused on the left).
 * The whole run is ONE pivot, dated at its first candle and confirmed when the `right`-th candle after
 * its LAST candle closes. So a flat top never gives two pivots, and a flat top that continues upward
 * gives none. Swing lows mirror this. Equality is exact (no tolerance).
 */
function swingValues(bars: SmtBar[], market: 'a' | 'b', swing: SmtSwing): number[] {
  // Parsing keeps equal decimals equal; lows are negated so one "high" rule serves both.
  return bars.map((x) => (swing === 'HIGH' ? Number(x[market].high) : -Number(x[market].low)));
}
const leftOk = (v: number[], p: number, left: number) => {
  if (p - left < 0) return false;
  for (let k = p - left; k < p; k++) if (!(v[k]! < v[p]!)) return false;
  return true;
};
const runStart = (v: number[], q: number) => {
  let p = q;
  while (p > 0 && v[p - 1] === v[q]) p--;
  return p;
};

/** The pivot confirmed exactly by the newest candle (its run ended `right` candles earlier), if any. */
function confirmedNow(v: number[], cfg: SmtConfig): number | null {
  const i = v.length - 1;
  const q = i - cfg.right;
  if (q < 0 || v[q + 1] === v[q]) return null;
  for (let k = q + 1; k <= i; k++) if (v[k]! > v[q]!) return null;
  const p = runStart(v, q);
  return q - p + 1 <= SMT_MAX_PLATEAU && leftOk(v, p, cfg.left) ? p : null;
}

/**
 * Index of the newest candle up to which every candle is known to be a pivot or not (-1 = none).
 * Normally `right` candles back; earlier while a flat top/bottom that may still become a pivot is open.
 */
function resolvedUpTo(v: number[], cfg: SmtConfig): number {
  const i = v.length - 1;
  const j = i - cfg.right;
  if (j < 0) return -1;
  if (v[j + 1] !== v[j]) return j;
  const p = runStart(v, j);
  let q = j;
  while (q < i && v[q + 1] === v[j]) q++;
  if (!leftOk(v, p, cfg.left) || q - p + 1 > SMT_MAX_PLATEAU) return j;
  for (let k = q + 1; k <= i; k++) if (v[k]! > v[j]!) return j;
  return p - 1;
}

/* ───────────────────────── matching ───────────────────────── */

/*
 * Candidate edges join a pivot of A and a pivot of B at most `tolerance` candles apart. They are ranked
 * by (1) smaller time distance, (2) earlier pair (smaller sum of the two open times). In rank order an
 * edge is taken unless it conflicts with a taken one; two edges conflict when they share a pivot or
 * cross in time (A earlier but B later). The result is one-to-one, order-preserving and symmetric.
 *
 * An edge is FINAL only when no later candle can change it: every candle up to `tolerance` candles after
 * its later pivot is resolved in both markets (any other partner would already be confirmed), and every
 * better-ranked conflicting edge is finally rejected. Final pairs are released in time order, once no
 * earlier pivot is undecided. Released pairs never change.
 */
function finalizePairs(s: SmtSwingState, frontier: number, tolMs: number, at: number): { pairs: SmtPivotPair[]; unmatched: { market: 'a' | 'b'; pivot: SmtPivot }[] } {
  type Edge = { a: SmtPivot; b: SmtPivot; d: number; sum: number; state: 'ACCEPT' | 'REJECT' | 'OPEN' };
  const edges: Edge[] = [];
  for (const a of s.a) {
    for (const b of s.b) {
      const d = Math.abs(a.open - b.open);
      if (d <= tolMs) edges.push({ a, b, d, sum: a.open + b.open, state: 'OPEN' });
    }
  }
  edges.sort((x, y) => x.d - y.d || x.sum - y.sum || x.a.open - y.a.open);
  const conflict = (x: Edge, y: Edge) => x.a === y.a || x.b === y.b || (x.a.open - y.a.open) * (x.b.open - y.b.open) < 0;
  for (const [k, e] of edges.entries()) {
    const better = edges.slice(0, k).filter((f) => conflict(e, f));
    if (better.some((f) => f.state === 'ACCEPT')) e.state = 'REJECT';
    else if (better.every((f) => f.state === 'REJECT') && frontier >= Math.max(e.a.open, e.b.open) + tolMs) e.state = 'ACCEPT';
  }
  const unmatched: { market: 'a' | 'b'; pivot: SmtPivot }[] = [];
  for (const market of ['a', 'b'] as const) {
    s[market] = s[market].filter((p) => {
      const done = frontier >= p.open + tolMs && edges.every((e) => e[market] !== p || e.state === 'REJECT');
      if (done) unmatched.push({ market, pivot: p });
      return !done;
    });
  }
  const pairs: SmtPivotPair[] = [];
  for (const e of edges.filter((x) => x.state === 'ACCEPT').sort((x, y) => x.sum - y.sum)) {
    if (s.a.some((p) => p.open < e.a.open) || s.b.some((p) => p.open < e.b.open)) break;
    s.a = s.a.filter((p) => p !== e.a);
    s.b = s.b.filter((p) => p !== e.b);
    pairs.push({ a: e.a, b: e.b, finalizedAt: at });
  }
  return { pairs, unmatched };
}

/* ───────────────────────── divergence ───────────────────────── */

/** Exact: UP when current > previous × (1 + min), DOWN when current < previous × (1 − min), else FLAT. */
export function smtMove(previous: string, current: string, minSwingBps: number): 'UP' | 'DOWN' | 'FLAT' {
  const c = new Decimal(current).times(10_000);
  const p = new Decimal(previous);
  if (c.gt(p.times(new Decimal(10_000).plus(minSwingBps)))) return 'UP';
  if (c.lt(p.times(new Decimal(10_000).minus(minSwingBps)))) return 'DOWN';
  return 'FLAT';
}
export const smtChangeBps = (previous: string, current: string) => new Decimal(current).div(previous).minus(1).times(10_000).toDecimalPlaces(4).toFixed();

function detect(prev: SmtPivotPair, cur: SmtPivotPair, swing: SmtSwing, cfg: SmtConfig, correlation: SmtCorrelation | null): SmtEvent | null {
  const ma = smtMove(prev.a.price, cur.a.price, cfg.minSwingBps);
  const mb = smtMove(prev.b.price, cur.b.price, cfg.minSwingBps);
  // Equal (or within-minimum) swings are neutral: neither a break nor a non-confirmation.
  if (ma === 'FLAT' || mb === 'FLAT' || ma === mb) return null;
  const breakerIsA = swing === 'HIGH' ? ma === 'UP' : ma === 'DOWN';
  const direction: SmtDirection = swing === 'HIGH' ? 'BEARISH' : 'BULLISH';
  const pivot = (p: SmtPivot) => ({ time: iso(p.open), price: p.price, confirmedAt: iso(p.confirmedAt) });
  const side = (m: 'a' | 'b', move: 'UP' | 'DOWN'): SmtEventSwing => ({
    symbol: m === 'a' ? cfg.symbolA : cfg.symbolB,
    previous: pivot(prev[m]),
    current: pivot(cur[m]),
    changeBps: smtChangeBps(prev[m].price, cur[m].price),
    move
  });
  const key = smtConfigKey(cfg);
  const weakPrevious = breakerIsA ? prev.b.price : prev.a.price;
  const factor = swing === 'HIGH' ? new Decimal(10_000).plus(cfg.minSwingBps) : new Decimal(10_000).minus(cfg.minSwingBps);
  return {
    id: `${key}|${direction}|${[prev.a.open, prev.b.open, cur.a.open, cur.b.open].map((t) => t / 60_000).join('-')}`,
    configKey: key,
    pairKey: cfg.pairKey,
    timeframe: `${cfg.interval}m`,
    method: 'CONFIRMED_PIVOTS',
    direction,
    swing,
    a: side('a', ma),
    b: side('b', mb),
    breaker: breakerIsA ? cfg.symbolA : cfg.symbolB,
    nonConfirming: breakerIsA ? cfg.symbolB : cfg.symbolA,
    invalidationPrice: new Decimal(weakPrevious).times(factor).div(10_000).toFixed(),
    matchedAt: { previous: iso(prev.finalizedAt), current: iso(cur.finalizedAt) },
    detectedAt: iso(cur.finalizedAt),
    expiresAt: iso(cur.finalizedAt + cfg.validity * Number(cfg.interval) * 60_000),
    minSwingBps: cfg.minSwingBps,
    validityCandles: cfg.validity,
    correlation,
    status: 'ACTIVE',
    statusReason: null,
    endedAt: null
  };
}

/**
 * Does this candle's close of the non-confirming market invalidate the event? Counted from its PREVIOUS
 * pivot: a close beyond that swing before the current one (an unmatched spike) already broke it.
 */
function invalidates(e: SmtEvent, bar: SmtBar): boolean {
  const m = e.nonConfirming === e.a.symbol ? 'a' : 'b';
  if (bar.open <= Date.parse(e[m].previous.time)) return false;
  const close = new Decimal(bar[m].close);
  return e.direction === 'BEARISH' ? close.gt(e.invalidationPrice) : close.lt(e.invalidationPrice);
}

/* ───────────────────────── correlation ───────────────────────── */

/** Pearson correlation of synchronized close-to-close log returns over the newest `lookback` returns. */
export function smtCorrelation(bars: SmtBar[], c: { lookback: number; minimum: number }, at: number): SmtCorrelation {
  const base = { lookback: c.lookback, minimum: c.minimum, asOf: iso(at) };
  if (bars.length < c.lookback + 1) return { ...base, status: 'UNAVAILABLE', value: null, cause: 'CORRELATION_HISTORY_INSUFFICIENT' };
  const w = bars.slice(-(c.lookback + 1));
  const returns = (m: 'a' | 'b') => w.slice(1).map((x, k) => Math.log(Number(x[m].close) / Number(w[k]![m].close)));
  const x = returns('a');
  const y = returns('b');
  const mean = (v: number[]) => v.reduce((s, n) => s + n, 0) / v.length;
  const mx = mean(x);
  const my = mean(y);
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let k = 0; k < x.length; k++) {
    sxx += (x[k]! - mx) ** 2;
    syy += (y[k]! - my) ** 2;
    sxy += (x[k]! - mx) * (y[k]! - my);
  }
  // Float noise of constant returns is far below this; real 5m returns are far above it.
  if (!(sxx > 1e-18) || !(syy > 1e-18)) return { ...base, status: 'UNAVAILABLE', value: null, cause: 'CORRELATION_ZERO_VARIANCE' };
  const value = Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy)));
  return { ...base, status: value >= c.minimum ? 'OK' : 'INSUFFICIENT', value, cause: null };
}

/* ───────────────────────── the engine ───────────────────────── */

export const endSmtEvent = (e: SmtEvent, status: SmtEventStatus, reason: SmtEvent['statusReason'], at: number): SmtEvent => ({ ...e, status, statusReason: reason, endedAt: iso(at) });

/**
 * Advances the state over consecutive synchronized candles, oldest first. Each step sees only the
 * candles up to its own close, so a candle-by-candle replay and one batch give the same result.
 * `changed` holds every event created or ended, with its newest status. The input state is not modified.
 */
export function advanceSmt(state: SmtState, bars: SmtBar[], cfg: SmtConfig): { state: SmtState; changed: SmtEvent[]; trace: SmtTrace[] } {
  const ms = Number(cfg.interval) * 60_000;
  const tolMs = cfg.tolerance * ms;
  const keep = Math.max(BARS_KEPT, (cfg.correlation?.lookback ?? 0) + 1);
  const s: SmtState = structuredClone(state);
  const changed = new Map<string, SmtEvent>();
  const trace: SmtTrace[] = [];
  const endActive = (status: SmtEventStatus, reason: SmtEvent['statusReason'], at: number) => {
    s.last = endSmtEvent(s.active!, status, reason, at);
    s.active = null;
    changed.set(s.last.id, s.last);
  };
  const norm = (p: SmtPrice): SmtPrice => ({ high: clean(p.high), low: clean(p.low), close: clean(p.close) });

  for (const raw of bars) {
    const prevOpen = s.bars.at(-1)?.open;
    if (prevOpen !== undefined && raw.open !== prevOpen + ms) throw new Error(`SMT candles must be consecutive: ${iso(raw.open)} after ${iso(prevOpen)}.`);
    const bar: SmtBar = { open: raw.open, a: norm(raw.a), b: norm(raw.b) };
    const at = raw.open + ms;
    s.bars = [...s.bars, bar].slice(-keep);
    if (cfg.correlation) s.correlation = smtCorrelation(s.bars, cfg.correlation, at);

    // 1. The active event: expiry first, then invalidation by this candle's close.
    if (s.active && at >= Date.parse(s.active.expiresAt)) endActive('EXPIRED', 'VALIDITY_ENDED', Date.parse(s.active.expiresAt));
    if (s.active && invalidates(s.active, bar)) endActive('INVALIDATED', 'NON_CONFIRMING_CLOSE', at);

    // 2. Pivots confirmed by this candle, then matches that became final.
    const fresh: { swing: SmtSwing; prev: SmtPivotPair | null; cur: SmtPivotPair }[] = [];
    for (const swing of ['HIGH', 'LOW'] as const) {
      const sw = swing === 'HIGH' ? s.high : s.low;
      let resolved = Infinity;
      for (const market of ['a', 'b'] as const) {
        const v = swingValues(s.bars, market, swing);
        const p = confirmedNow(v, cfg);
        if (p !== null) {
          const x = s.bars[p]!;
          const pivot: SmtPivot = { open: x.open, price: swing === 'HIGH' ? x[market].high : x[market].low, confirmedAt: at };
          sw[market].push(pivot);
          trace.push({ at, type: 'PIVOT', swing, market, pivot });
        }
        resolved = Math.min(resolved, resolvedUpTo(v, cfg));
      }
      const r = finalizePairs(sw, resolved < 0 ? -Infinity : s.bars[resolved]!.open, tolMs, at);
      for (const u of r.unmatched) trace.push({ at, type: 'UNMATCHED', swing, ...u });
      for (const cur of r.pairs) {
        trace.push({ at, type: 'PAIR', swing, pair: cur });
        fresh.push({ swing, prev: sw.last, cur });
        sw.last = cur;
        sw.pairs += 1;
      }
    }

    // 3. Compare each new pair with the one before it, older swing first (tie: HIGH, then LOW).
    const laterPivot = (p: SmtPivotPair) => Math.max(p.a.open, p.b.open);
    fresh.sort((x, y) => laterPivot(x.cur) - laterPivot(y.cur));
    for (const f of fresh) {
      const e = f.prev && detect(f.prev, f.cur, f.swing, cfg, s.correlation);
      if (!e) continue;
      if (s.bars.some((x) => invalidates(e, x))) {
        // Already broken by a candle known at detection: recorded, never active, supersedes nothing.
        const dead = endSmtEvent(e, 'INVALIDATED', 'INVALID_AT_DETECTION', at);
        changed.set(dead.id, dead);
        if (!s.active) s.last = dead;
        trace.push({ at, type: 'EVENT', event: dead });
        continue;
      }
      if (s.active) endActive('SUPERSEDED', 'NEWER_EVENT', at);
      s.active = e;
      s.last = e;
      changed.set(e.id, e);
      trace.push({ at, type: 'EVENT', event: e });
    }
  }
  return { state: s, changed: [...changed.values()], trace };
}

/* ───────────────────────── entry decision ───────────────────────── */

export type SmtDataCause =
  | SmtPairProblem
  | 'COMPARISON_NOT_REGISTERED'
  | 'COMPARISON_DISABLED'
  | 'ANALYSIS_NOT_STARTED'
  | 'CANDLE_PENDING'
  | 'CANDLE_MISSING'
  | 'CANDLE_INVALID'
  | 'CANDLE_SOURCE_CHANGED'
  | 'CANDLES_STALE'
  | 'CORRELATION_HISTORY_INSUFFICIENT'
  | 'CORRELATION_ZERO_VARIANCE'
  | 'OBSERVATION_MISSED'
  | 'EVALUATION_FAILED';

export const SMT_CAUSE_TEXT: Record<SmtDataCause, string> = {
  COMPARISON_NOT_CONFIGURED: 'No comparison contract is configured.',
  EXCHANGE_MISMATCH: 'The traded contract is on another exchange than the comparison contract. Candles are never taken from another exchange.',
  PAIR_NOT_SUPPORTED: 'The traded contract is not part of the configured comparison pair.',
  COMPARISON_NOT_REGISTERED: 'The comparison contract is not in the trading-pair registry.',
  COMPARISON_DISABLED: 'The comparison contract is disabled, so its candles are not collected.',
  ANALYSIS_NOT_STARTED: 'The analysis has not processed any synchronized candles yet.',
  CANDLE_PENDING: 'The newest closed candle of one of the two contracts had not been stored yet.',
  CANDLE_MISSING: 'A closed candle of one of the two contracts is missing (never forward-filled).',
  CANDLE_INVALID: 'A stored candle of one of the two contracts is invalid.',
  CANDLE_SOURCE_CHANGED: 'A stored candle comes from another source.',
  CANDLES_STALE: 'The synchronized candles are not current.',
  CORRELATION_HISTORY_INSUFFICIENT: 'Not enough synchronized candles for the return-correlation check.',
  CORRELATION_ZERO_VARIANCE: 'One market had constant returns, so the correlation is undefined.',
  OBSERVATION_MISSED: 'The candles for this signal arrived too late to evaluate it as it was.',
  EVALUATION_FAILED: 'The SMT check could not be evaluated.'
};

export type SmtStatus = 'ACTIVE' | 'NO_DIVERGENCE' | 'NOT_READY' | 'UNAVAILABLE' | 'CORRELATION_INSUFFICIENT' | 'EXPIRED' | 'INVALIDATED';
export const SMT_STATUS_LABELS: Record<SmtStatus, string> = {
  ACTIVE: 'Active divergence',
  NO_DIVERGENCE: 'No divergence',
  NOT_READY: 'Waiting for confirmed and matched pivots',
  UNAVAILABLE: 'SMT data missing or stale',
  CORRELATION_INSUFFICIENT: 'SMT interpretation suspended: correlation insufficient.',
  EXPIRED: 'Divergence expired',
  INVALIDATED: 'Divergence invalidated'
};

export const SMT_BLOCK_REASONS = ['SMT_OPPOSING_DIVERGENCE', 'SMT_NO_SUPPORTING_DIVERGENCE', 'SMT_NOT_READY', 'SMT_DATA_UNAVAILABLE', 'SMT_CORRELATION_INSUFFICIENT'] as const;
export type SmtBlockReason = (typeof SMT_BLOCK_REASONS)[number];
export const SMT_REASON_TEXT: Record<SmtBlockReason | 'SMT_PASSED', string> = {
  SMT_PASSED: 'The SMT check passed. Other entry checks still apply.',
  SMT_OPPOSING_DIVERGENCE: 'An active SMT divergence opposes this direction. New entry skipped; exits are unaffected.',
  SMT_NO_SUPPORTING_DIVERGENCE: 'This strategy requires an active supporting SMT divergence and there is none. New entry skipped; exits are unaffected.',
  SMT_NOT_READY: 'SMT does not have two matched pivot pairs to compare yet. New entry skipped; exits are unaffected.',
  SMT_DATA_UNAVAILABLE: 'Synchronized candles for the SMT check are missing, stale or invalid. New entry skipped; exits are unaffected.',
  SMT_CORRELATION_INSUFFICIENT: 'SMT interpretation suspended: correlation insufficient. New entry skipped; exits are unaffected.'
};

export type SmtVerdict = { pass: true; reason: 'SMT_PASSED' } | { pass: false; reason: SmtBlockReason };
export interface SmtComparison {
  exchange: string | null;
  traded: string;
  comparison: string | null;
  pairKey: string | null;
  /** Analysis timeframe, e.g. 5m. */
  timeframe: string;
}
export interface SmtGateDetail {
  mode: Exclude<SmtMode, 'OFF'>;
  enforced: boolean;
  status: SmtStatus;
  statusText: string;
  cause: SmtDataCause | null;
  causeText: string | null;
  /** Contract and candle behind the cause, when known. */
  causeAt: string | null;
  pass: boolean;
  reason: SmtBlockReason | 'SMT_PASSED';
  reasonText: string;
  /** What each enforcing mode would decide (recorded in every mode; the only result of OBSERVE). */
  hypothetical: Record<SmtPolicy, SmtVerdict>;
  side: 'LONG' | 'SHORT';
  comparison: SmtComparison;
  configKey: string | null;
  /** Close of the newest synchronized candle used. */
  candlesThrough: string | null;
  decisionAt: string;
  ready: { highs: boolean; lows: boolean };
  /** The active event, else the last one while it still describes the newest comparison. */
  event: SmtEvent | null;
  eventAgeSeconds: number | null;
  correlation: SmtCorrelation | null;
  /** OBSERVE only: evaluated shortly after the entry decision, once the signal candle was stored. */
  completedAt?: string;
}
/** `pass` is false only in an enforcing mode. */
export type SmtGateResult = SmtVerdict & { detail: SmtGateDetail };

export type SmtData = { ok: true; state: SmtState } | { ok: false; cause: SmtDataCause; at?: string | null; state?: SmtState | null };

/** Is the event the outcome of the newest finalized comparison of its own swing type? */
const describesNewestPair = (e: SmtEvent, s: SmtState) => {
  const last = (e.swing === 'HIGH' ? s.high : s.low).last;
  return !!last && iso(last.a.open) === e.a.current.time && iso(last.b.open) === e.b.current.time;
};

/** The SMT entry check for one new entry (or the opening leg of a reversal). Pure. */
export function evaluateSmtGate(i: { settings: SmtSettings; side: 'LONG' | 'SHORT'; data: SmtData; now: Date; comparison: SmtComparison; configKey: string | null }): SmtGateResult {
  const mode = i.settings.mode;
  if (mode === 'OFF') throw new Error('evaluateSmtGate: SMT is off.');
  const st = i.data.state ?? null;
  const nowMs = i.now.getTime();
  const active = st?.active && nowMs < Date.parse(st.active.expiresAt) ? st.active : null;
  // Expired between two candles: the stored row follows with the next candle, the decision is exact now.
  const last = st?.active && !active ? endSmtEvent(st.active, 'EXPIRED', 'VALIDITY_ENDED', Date.parse(st.active.expiresAt)) : (st?.last ?? null);
  const ready = { highs: (st?.high.pairs ?? 0) >= 2, lows: (st?.low.pairs ?? 0) >= 2 };
  const correlation = i.settings.correlationEnabled ? (st?.correlation ?? null) : null;

  let cause: SmtDataCause | null = i.data.ok ? null : i.data.cause;
  let suspended = false;
  if (!cause && i.settings.correlationEnabled) {
    // Both must hold: now, and when the event being used was detected.
    const checks = [correlation, ...(active ? [active.correlation] : [])];
    if (checks.some((c) => !c || c.status === 'UNAVAILABLE')) cause = checks.find((c) => c?.cause)?.cause ?? 'CORRELATION_HISTORY_INSUFFICIENT';
    else suspended = checks.some((c) => c?.status === 'INSUFFICIENT');
  }

  const PASS: SmtVerdict = { pass: true, reason: 'SMT_PASSED' };
  const block = (reason: SmtBlockReason): SmtVerdict => ({ pass: false, reason });
  const decide = (p: SmtPolicy): SmtVerdict => {
    if (cause) return block('SMT_DATA_UNAVAILABLE');
    if (suspended) return block('SMT_CORRELATION_INSUFFICIENT');
    const supports = active !== null && (active.direction === 'BULLISH') === (i.side === 'LONG');
    if (p === 'BLOCK_OPPOSING') {
      if (active && !supports) return block('SMT_OPPOSING_DIVERGENCE');
      // "No opposing event" is only known once the opposing swing type could be compared.
      return (i.side === 'LONG' ? ready.highs : ready.lows) ? PASS : block('SMT_NOT_READY');
    }
    if (supports) return PASS;
    return block((i.side === 'LONG' ? ready.lows : ready.highs) ? 'SMT_NO_SUPPORTING_DIVERGENCE' : 'SMT_NOT_READY');
  };
  const hypothetical = { BLOCK_OPPOSING: decide('BLOCK_OPPOSING'), REQUIRE_SUPPORTING: decide('REQUIRE_SUPPORTING') };

  const shown = active ?? (last && st && describesNewestPair(last, st) ? last : null);
  const status: SmtStatus = cause
    ? 'UNAVAILABLE'
    : suspended
      ? 'CORRELATION_INSUFFICIENT'
      : active
        ? 'ACTIVE'
        : shown?.status === 'EXPIRED' || shown?.status === 'INVALIDATED'
          ? shown.status
          : ready.highs && ready.lows
            ? 'NO_DIVERGENCE'
            : 'NOT_READY';
  const enforced = isSmtEnforcing(mode);
  const v = enforced ? hypothetical[mode] : PASS;
  const newest = st?.bars.at(-1);
  return {
    ...v,
    detail: {
      mode,
      enforced,
      status,
      statusText: SMT_STATUS_LABELS[status],
      cause,
      causeText: cause ? SMT_CAUSE_TEXT[cause] : null,
      causeAt: i.data.ok ? null : (i.data.at ?? null),
      pass: v.pass,
      reason: v.reason,
      reasonText: enforced ? SMT_REASON_TEXT[v.reason] : 'Observing only: this entry was not affected by SMT.',
      hypothetical,
      side: i.side,
      comparison: i.comparison,
      configKey: i.configKey,
      candlesThrough: newest ? iso(newest.open + parseInt(i.comparison.timeframe, 10) * 60_000) : null,
      decisionAt: i.now.toISOString(),
      ready,
      event: shown,
      eventAgeSeconds: shown ? Math.round((nowMs - Date.parse(shown.detectedAt)) / 1000) : null,
      correlation
    }
  };
}
