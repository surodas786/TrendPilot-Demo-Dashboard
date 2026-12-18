import type { SmtBar, SmtConfig, SmtPrice } from '../../src/smt';

/**
 * Hand-made XAU / XAG candles for the SMT tests and for the annotated examples in
 * docs/SMT_DIVERGENCE.md (scripts/smt-examples.ts prints them from the same data).
 *
 * A market is a path of [candle, price] knots joined by straight lines: the close is the path, the high
 * and low are a fixed distance from it, so every inner knot that turns is exactly one swing.
 */
export type Knots = [candle: number, price: number][];

export function pathCandles(knots: Knots, wick: number, decimals: number): SmtPrice[] {
  const out: SmtPrice[] = [];
  const end = knots.at(-1)![0];
  for (let k = 0; k <= end; k++) {
    const i = Math.max(1, knots.findIndex(([x]) => x >= k));
    const [x0, y0] = knots[i - 1]!;
    const [x1, y1] = knots[i]!;
    const v = y0 + ((y1 - y0) * (k - x0)) / (x1 - x0);
    out.push({ high: (v + wick).toFixed(decimals), low: (v - wick).toFixed(decimals), close: v.toFixed(decimals) });
  }
  return out;
}

export const SMT_T0 = Date.parse('2026-11-08T08:00:00Z');

/** a = XAGUSDT, b = XAUUSDT (the canonical, sorted order). */
export const barsOf = (xag: SmtPrice[], xau: SmtPrice[], t0 = SMT_T0, intervalMs = 300_000): SmtBar[] => xag.map((a, k) => ({ open: t0 + k * intervalMs, a, b: xau[k]! }));
const xau = (k: Knots) => pathCandles(k, 1, 2);
const xag = (k: Knots) => pathCandles(k, 0.02, 3);

export const SMT_CFG: SmtConfig = {
  pairKey: 'BITUNIX:XAGUSDT~XAUUSDT',
  symbolA: 'XAGUSDT',
  symbolB: 'XAUUSDT',
  interval: '5',
  left: 2,
  right: 2,
  tolerance: 2,
  minSwingBps: 0,
  validity: 3,
  correlation: null
};

export interface SmtScenario {
  name: string;
  bars: SmtBar[];
}

/** XAU makes a higher high (candle 15), XAG a lower high (candle 16). */
export const bearishXauBreaks = (): SmtScenario => ({
  name: 'Bearish SMT: XAU breaks its previous high, XAG does not confirm',
  bars: barsOf(xag([[0, 50], [5, 50.6], [10, 50.2], [16, 50.4], [26, 50]]), xau([[0, 4000], [5, 4030], [10, 4010], [15, 4040], [26, 3995]]))
});
/** XAG makes a higher high, XAU a lower high. */
export const bearishXagBreaks = (): SmtScenario => ({
  name: 'Bearish SMT: XAG breaks its previous high, XAU does not confirm',
  bars: barsOf(xag([[0, 50], [5, 50.6], [10, 50.2], [15, 50.9], [26, 49.9]]), xau([[0, 4000], [5, 4030], [10, 4010], [15, 4020], [26, 3995]]))
});
/** XAG makes a lower low (candle 16), XAU a higher low (candle 15). */
export const bullishXagBreaks = (): SmtScenario => ({
  name: 'Bullish SMT: XAG breaks its previous low, XAU does not confirm',
  bars: barsOf(xag([[0, 50.6], [5, 50], [10, 50.4], [16, 49.8], [26, 50.6]]), xau([[0, 4030], [5, 4000], [10, 4020], [15, 4008], [26, 4040]]))
});
/** XAU makes a lower low, XAG a higher low. */
export const bullishXauBreaks = (): SmtScenario => ({
  name: 'Bullish SMT: XAU breaks its previous low, XAG does not confirm',
  bars: barsOf(xag([[0, 50.6], [5, 50], [10, 50.4], [15, 50.1], [26, 50.7]]), xau([[0, 4030], [5, 4000], [10, 4020], [15, 3990], [26, 4040]]))
});
/** Both make a higher high: no divergence. */
export const bothConfirm = (): SmtScenario => ({
  name: 'Both markets make a higher high: no divergence',
  bars: barsOf(xag([[0, 50], [5, 50.6], [10, 50.2], [16, 50.9], [26, 50]]), xau([[0, 4000], [5, 4030], [10, 4010], [15, 4040], [26, 3995]]))
});
/** XAG's second high is 5 candles later than XAU's: outside the tolerance, so nothing is compared. */
export const unmatchedSwing = (): SmtScenario => ({
  name: 'The second highs are 5 candles apart: no matched pair, no comparison',
  bars: barsOf(xag([[0, 50], [5, 50.6], [10, 50.2], [20, 50.4], [30, 50]]), xau([[0, 4000], [5, 4030], [10, 4010], [15, 4040], [30, 3990]]))
});
/** Bearish as above, then XAG closes above its previous high before the event expires. */
export const invalidatedLater = (): SmtScenario => ({
  name: 'Bearish SMT, then XAG closes above its previous high: invalidated',
  bars: barsOf(xag([[0, 50], [5, 50.6], [10, 50.2], [16, 50.4], [20, 50.2], [22, 51], [26, 51.4]]), xau([[0, 4000], [5, 4030], [10, 4010], [15, 4040], [20, 4020], [26, 4060]]))
});

/**
 * Longer series for database and browser tests: both markets zigzag up together (no divergence) until
 * candle 44; then XAU makes a higher high (45) and XAG a lower one (46). Bearish SMT is detected at the
 * close of candle 50 and expires with candle 53 (2 / 2 pivots, tolerance 2, validity 3).
 */
export const SMT_LONG_DETECT = 50;
export const smtLongSeries = () => ({
  xau: xau([[0, 3990], [5, 4010], [10, 3995], [15, 4015], [20, 4000], [25, 4020], [30, 4005], [35, 4030], [40, 4010], [45, 4040], [50, 4015], [75, 3990]]),
  xag: xag([[0, 49.8], [5, 50], [10, 49.85], [15, 50.1], [20, 49.9], [25, 50.2], [30, 49.95], [35, 50.6], [40, 50.2], [46, 50.4], [51, 50.1], [75, 49.9]])
});
