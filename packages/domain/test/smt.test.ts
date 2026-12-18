// SMT divergence engine (docs/SMT_DIVERGENCE.md): pure, no database. Covers detection in either market,
// neutral and boundary cases, pivot and matching delays, no look-ahead, the event lifecycle, the
// correlation check, the entry decisions of every mode, and the settings.
import { describe, expect, it } from 'vitest';
import {
  advanceSmt,
  createSmtState,
  ENTRY_REASON_TEXT,
  evaluateSmtGate,
  PAPER_TEMPLATE,
  SMT_BLOCK_REASONS,
  SMT_MAX_PLATEAU,
  smtConfigKey,
  smtConfigOf,
  smtCorrelation,
  smtDefaults,
  smtMove,
  smtPairFor,
  smtSettingsSchema,
  versionDraftSchemaFor,
  type SmtBar,
  type SmtConfig,
  type SmtCorrelation,
  type SmtDirection,
  type SmtEvent,
  type SmtMode,
  type SmtPrice,
  type SmtSettings,
  type SmtState,
  type SmtTrace
} from '../src/index';
import { barsOf, bearishXagBreaks, bearishXauBreaks, bothConfirm, bullishXagBreaks, bullishXauBreaks, invalidatedLater, pathCandles, SMT_CFG, SMT_T0, unmatchedSwing } from './fixtures/smtScenarios';

const MS = 300_000;
const open = (k: number) => new Date(SMT_T0 + k * MS).toISOString();
const closeMs = (k: number) => SMT_T0 + (k + 1) * MS;
const close = (k: number) => new Date(closeMs(k)).toISOString();
const run = (bars: SmtBar[], cfg: SmtConfig = SMT_CFG) => advanceSmt(createSmtState(), bars, cfg);
const of = <T extends SmtTrace['type']>(t: SmtTrace[], type: T) => t.filter((x) => x.type === type) as Extract<SmtTrace, { type: T }>[];
const eventsOf = (bars: SmtBar[], cfg?: SmtConfig) => of(run(bars, cfg).trace, 'EVENT').map((x) => x.event);
/** Both markets from lists of highs (lows far below and always falling, so only highs swing). */
const flatLows = (highs: number[]): SmtPrice[] => highs.map((h, k) => ({ high: String(h), low: String(50 - k * 0.001), close: String(h - 1) }));
const pivotsOf = (highs: number[], cfg: SmtConfig = SMT_CFG) => of(run(barsOf(flatLows(highs), flatLows(highs)), cfg).trace, 'PIVOT').filter((p) => p.market === 'a' && p.swing === 'HIGH');
const idx = (ms: number) => (ms - SMT_T0) / MS;

describe('divergence in either market', () => {
  it('bearish: XAU breaks its high, XAG does not confirm; every timestamp is recorded', () => {
    const [e, ...rest] = eventsOf(bearishXauBreaks().bars);
    expect(rest).toHaveLength(0);
    expect(e).toMatchObject({ direction: 'BEARISH', swing: 'HIGH', breaker: 'XAUUSDT', nonConfirming: 'XAGUSDT', method: 'CONFIRMED_PIVOTS', timeframe: '5m', minSwingBps: 0, correlation: null, status: 'ACTIVE' });
    // XAG's current pivot is one candle later than XAU's: matched inside the tolerance of 2.
    expect(e!.b).toMatchObject({ symbol: 'XAUUSDT', previous: { time: open(5), price: '4031', confirmedAt: close(7) }, current: { time: open(15), price: '4041', confirmedAt: close(17) }, move: 'UP' });
    expect(e!.a).toMatchObject({ symbol: 'XAGUSDT', previous: { time: open(5), price: '50.62', confirmedAt: close(7) }, current: { time: open(16), price: '50.42', confirmedAt: close(18) }, move: 'DOWN' });
    expect(Number(e!.b.changeBps)).toBeCloseTo(10_000 * (4041 / 4031 - 1), 3);
    // Later pivot (16) + tolerance 2 + right 2 = close of candle 20; expiry counts from detection.
    expect(e!.matchedAt).toEqual({ previous: close(9), current: close(20) });
    expect(e!.detectedAt).toBe(close(20));
    expect(e!.expiresAt).toBe(close(23));
    expect(e!.invalidationPrice).toBe('50.62');
  });
  it('the other three combinations', () => {
    expect(eventsOf(bearishXagBreaks().bars)).toMatchObject([{ direction: 'BEARISH', breaker: 'XAGUSDT', nonConfirming: 'XAUUSDT' }]);
    expect(eventsOf(bullishXagBreaks().bars)).toMatchObject([{ direction: 'BULLISH', swing: 'LOW', breaker: 'XAGUSDT', nonConfirming: 'XAUUSDT' }]);
    expect(eventsOf(bullishXauBreaks().bars)).toMatchObject([{ direction: 'BULLISH', breaker: 'XAUUSDT', nonConfirming: 'XAGUSDT' }]);
  });
  it('both markets confirming the same move is no SMT', () => {
    const r = run(bothConfirm().bars);
    expect(of(r.trace, 'EVENT')).toHaveLength(0);
    expect(r.state.high.pairs).toBe(2);
  });
  it('price scale does not matter: multiplying one market by 1000 gives the same events', () => {
    const base = bearishXauBreaks().bars;
    const scaled = base.map((x) => ({ ...x, a: { high: String(Number(x.a.high) * 1000), low: String(Number(x.a.low) * 1000), close: String(Number(x.a.close) * 1000) } }));
    const [e] = eventsOf(base);
    const [s] = eventsOf(scaled);
    expect(s!.id).toBe(e!.id);
    expect(Number(s!.a.changeBps)).toBeCloseTo(Number(e!.a.changeBps), 3);
  });
});

describe('equal swings and the minimum difference', () => {
  const second = (xagHigh: number, minSwingBps = 0) =>
    eventsOf(barsOf(pathCandles([[0, 90], [5, 100], [10, 95], [15, xagHigh], [25, 80]], 0, 4), pathCandles([[0, 900], [5, 1000], [10, 950], [15, 1010], [25, 800]], 0, 4)), { ...SMT_CFG, minSwingBps });
  it('an equal high is neutral with minimum 0; the smallest lower high is not', () => {
    expect(second(100)).toHaveLength(0);
    expect(second(99.9999)).toHaveLength(1);
  });
  it('a change of exactly the minimum does not count; beyond it does (both markets)', () => {
    expect(smtMove('100', '100.1', 10)).toBe('FLAT');
    expect(smtMove('100', '100.1001', 10)).toBe('UP');
    expect(smtMove('100', '99.9', 10)).toBe('FLAT');
    expect(smtMove('100', '99.8999', 10)).toBe('DOWN');
    // Exact decimals: no float rounding at the boundary.
    expect(smtMove('0.3', '0.3003', 10)).toBe('FLAT');
    expect(second(99.9, 10)).toHaveLength(0);
    expect(second(99.8999, 10)).toHaveLength(1);
    // The breaking market must also exceed it: +100 bps here.
    expect(second(99, 100)).toHaveLength(0);
    expect(second(98.9, 99.99)).toHaveLength(1);
  });
});

describe('pivots', () => {
  it('is available only when the right-hand candles have closed; pivot and confirmation times differ', () => {
    const bars = barsOf(flatLows([1, 2, 5, 3, 2, 1]), flatLows([1, 2, 5, 3, 2, 1]));
    expect(of(run(bars.slice(0, 4)).trace, 'PIVOT')).toHaveLength(0);
    const [p] = of(run(bars.slice(0, 5)).trace, 'PIVOT');
    expect(p!.pivot).toEqual({ open: SMT_T0 + 2 * MS, price: '5', confirmedAt: closeMs(4) });
    expect(p!.at).toBe(closeMs(4));
  });
  it('a flat top is one pivot at its first candle, confirmed after its last candle', () => {
    const p = pivotsOf([1, 2, 5, 5, 5, 3, 2, 1]);
    expect(p).toHaveLength(1);
    expect(p[0]!.pivot).toEqual({ open: SMT_T0 + 2 * MS, price: '5', confirmedAt: closeMs(6) });
  });
  it('a flat top that continues upward is no pivot', () => {
    expect(pivotsOf([1, 2, 5, 5, 6, 3, 2, 1]).map((p) => idx(p.pivot.open))).toEqual([4]);
  });
  it('separate equal highs inside the window: the earlier one is the pivot, the later is not', () => {
    expect(pivotsOf([1, 2, 5, 4, 5, 3, 2, 1]).map((p) => idx(p.pivot.open))).toEqual([2]);
    // Further apart than the left window they are two separate swings.
    expect(pivotsOf([1, 2, 5, 4, 3, 5, 3, 2, 1]).map((p) => idx(p.pivot.open))).toEqual([2, 5]);
  });
  it('a flat top longer than the limit is no pivot and does not block matching for ever', () => {
    const long = [1, 2, ...Array<number>(SMT_MAX_PLATEAU + 1).fill(5), 3, 2, 1];
    expect(pivotsOf(long)).toHaveLength(0);
    expect(pivotsOf([1, 2, ...Array<number>(SMT_MAX_PLATEAU).fill(5), 3, 2, 1])).toHaveLength(1);
  });
  it('candles with different left and right counts', () => {
    expect(pivotsOf([3, 1, 5, 4, 3, 2, 1], { ...SMT_CFG, left: 1, right: 3 }).map((p) => [idx(p.pivot.open), idx(p.pivot.confirmedAt)])).toEqual([[2, 6]]);
  });
});

/* ───────────── independent re-implementation, used as an oracle ───────────── */

function oraclePivots(v: number[], L: number, R: number): number[] {
  const out: number[] = [];
  for (let p = L; p < v.length; p++) {
    if (v[p] === v[p - 1]) continue;
    let q = p;
    while (v[q + 1] === v[p]) q++;
    if (q + R >= v.length || q - p + 1 > SMT_MAX_PLATEAU) continue;
    if (v.slice(p - L, p).every((x) => x < v[p]!) && v.slice(q + 1, q + R + 1).every((x) => x <= v[p]!)) out.push(p);
  }
  return out;
}
/** Plain greedy matching over the complete list of pivots. */
function oraclePairs(a: number[], b: number[], tol: number): [number, number][] {
  const edges = a.flatMap((x) => b.filter((y) => Math.abs(x - y) <= tol).map((y) => [x, y] as [number, number]));
  edges.sort((e, f) => Math.abs(e[0] - e[1]) - Math.abs(f[0] - f[1]) || e[0] + e[1] - f[0] - f[1]);
  const taken: [number, number][] = [];
  for (const e of edges) if (taken.every((t) => t[0] !== e[0] && t[1] !== e[1] && (t[0] - e[0]) * (t[1] - e[1]) > 0)) taken.push(e);
  return taken.sort((e, f) => e[0] - f[0]);
}
function randomBars(seed: number, n = 260): SmtBar[] {
  let x = seed * 7919 + 17;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  let a = 500;
  let b = 4000;
  const out: SmtBar[] = [];
  for (let k = 0; k < n; k++) {
    const common = rnd() - 0.5;
    a = Math.round(a + common * 8 + (rnd() - 0.5) * 4);
    b = Math.round(b + common * 10 + (rnd() - 0.5) * 5);
    // Coarse whole-number prices: many equal highs and lows on purpose.
    const px = (c: number) => ({ high: String(c + Math.round(rnd() * 2)), low: String(c - Math.round(rnd() * 2)), close: String(c) });
    out.push({ open: SMT_T0 + k * MS, a: px(a), b: px(b) });
  }
  return out;
}
const CONFIGS: SmtConfig[] = [
  SMT_CFG,
  { ...SMT_CFG, left: 1, right: 1, tolerance: 3, validity: 6 },
  { ...SMT_CFG, left: 3, right: 2, tolerance: 0, validity: 10 },
  { ...SMT_CFG, left: 1, right: 4, tolerance: 5, minSwingBps: 5, validity: 20, correlation: { lookback: 20, minimum: 0.6 } }
];

describe('matching', () => {
  it('agrees with an independent implementation; each pivot is used at most once', () => {
    let pairs = 0;
    for (const cfg of CONFIGS) for (let seed = 1; seed <= 15; seed++) {
      const bars = randomBars(seed);
      const t = run(bars, cfg).trace;
      for (const swing of ['HIGH', 'LOW'] as const) {
        const val = (m: 'a' | 'b') => bars.map((x) => (swing === 'HIGH' ? Number(x[m].high) : -Number(x[m].low)));
        const pa = oraclePivots(val('a'), cfg.left, cfg.right);
        const pb = oraclePivots(val('b'), cfg.left, cfg.right);
        for (const [m, want] of [['a', pa], ['b', pb]] as const) expect(of(t, 'PIVOT').filter((p) => p.swing === swing && p.market === m).map((p) => idx(p.pivot.open)).sort((x, y) => x - y)).toEqual(want);
        const got = of(t, 'PAIR').filter((p) => p.swing === swing).map((p) => [idx(p.pair.a.open), idx(p.pair.b.open)]);
        const want = oraclePairs(pa, pb, cfg.tolerance);
        // Everything finalized equals the global answer; only the newest swings may still be open.
        expect(got).toEqual(want.slice(0, got.length));
        for (const open of want.slice(got.length)) expect(Math.max(...open)).toBeGreaterThan(bars.length - 1 - cfg.right - cfg.tolerance - SMT_MAX_PLATEAU);
        expect(new Set(got.map((g) => g[0])).size).toBe(got.length);
        pairs += got.length;
      }
    }
    expect(pairs).toBeGreaterThan(500);
  });
  it('prefers the closest pivot and, at equal distance, the earlier pair', () => {
    const one = (peaks: number[]) => {
      const v = Array.from({ length: 20 }, (_, k) => 10 + k * 0.001);
      for (const p of peaks) v[p] = 20;
      return flatLows(v);
    };
    const cfg = { ...SMT_CFG, left: 1, right: 1, tolerance: 3 };
    const pairsOf = (a: number[], b: number[]) => of(run(barsOf(one(a), one(b)), cfg).trace, 'PAIR').filter((p) => p.swing === 'HIGH').map((p) => [idx(p.pair.a.open), idx(p.pair.b.open)]);
    expect(pairsOf([8], [6, 9])).toEqual([[8, 9]]);
    expect(pairsOf([8], [6, 10])).toEqual([[8, 6]]);
    expect(pairsOf([6, 10], [8])).toEqual([[6, 8]]);
  });
  it('waits for the matching window and for confirmation before a pair is final', () => {
    const bars = bearishXauBreaks().bars;
    for (let n = 1; n <= bars.length; n++) expect(of(run(bars.slice(0, n)).trace, 'PAIR').filter((p) => p.swing === 'HIGH')).toHaveLength(n <= 9 ? 0 : n <= 20 ? 1 : 2);
  });
  it('an unmatched swing is never replaced by an invented one', () => {
    const r = run(unmatchedSwing().bars);
    expect(of(r.trace, 'EVENT')).toHaveLength(0);
    expect(r.state.high.pairs).toBe(1);
    expect(of(r.trace, 'UNMATCHED').map((u) => [u.market, idx(u.pivot.open)])).toEqual([['b', 15], ['a', 20]]);
  });
  it('a missing candle is refused, never bridged', () => {
    const bars = bearishXauBreaks().bars;
    expect(() => run([...bars.slice(0, 8), ...bars.slice(9)])).toThrow(/consecutive/);
  });
});

describe('no look-ahead', () => {
  it('candle by candle (with the state stored and reloaded each time) equals one batch, at every point in time', () => {
    let events = 0;
    for (const cfg of CONFIGS) for (let seed = 1; seed <= 4; seed++) {
      const bars = randomBars(seed, 160);
      let st: SmtState = createSmtState();
      const trace: SmtTrace[] = [];
      for (const [k, bar] of bars.entries()) {
        const r = advanceSmt(JSON.parse(JSON.stringify(st)), [bar], cfg);
        st = r.state;
        trace.push(...r.trace);
        // Nothing is known before the close of the candle that revealed it.
        for (const t of r.trace) expect(t.at).toBe(closeMs(k));
        if (k % 20 === 19) expect(st).toEqual(run(bars.slice(0, k + 1), cfg).state);
      }
      const batch = run(bars, cfg);
      expect(st).toEqual(batch.state);
      expect(trace).toEqual(batch.trace);
      events += of(trace, 'EVENT').length;
    }
    expect(events).toBeGreaterThan(25);
  }, 30_000);
  it('changing later candles never changes what was known earlier', () => {
    const bars = randomBars(3, 160);
    const other = randomBars(99, 160);
    for (const cut of [60, 100, 140]) {
      const mixed = [...bars.slice(0, cut), ...other.slice(cut)];
      const until = (b: SmtBar[]) => run(b).trace.filter((t) => t.at <= closeMs(cut - 1));
      expect(until(mixed)).toEqual(until(bars));
    }
  });
});

describe('event lifecycle', () => {
  const statusAt = (bars: SmtBar[], k: number, cfg?: SmtConfig) => run(bars.slice(0, k + 1), cfg).state;
  it('expires a fixed number of candles after detection', () => {
    const bars = bearishXauBreaks().bars;
    expect(statusAt(bars, 19).active).toBeNull();
    expect(statusAt(bars, 20).active).not.toBeNull();
    expect(statusAt(bars, 22).active).not.toBeNull();
    expect(statusAt(bars, 23)).toMatchObject({ active: null, last: { status: 'EXPIRED', statusReason: 'VALIDITY_ENDED', endedAt: close(23) } });
  });
  it('is invalidated when the non-confirming market closes beyond its previous swing', () => {
    const { bars } = invalidatedLater();
    expect(statusAt(bars, 21).active).toMatchObject({ direction: 'BEARISH' });
    // XAG closes at 51 on candle 22, above 50.62.
    expect(statusAt(bars, 22)).toMatchObject({ active: null, last: { status: 'INVALIDATED', statusReason: 'NON_CONFIRMING_CLOSE', endedAt: close(22) } });
    // The configured minimum moves the invalidation level: 50.62 plus 20 bps.
    const tolerant = { ...SMT_CFG, minSwingBps: 20 };
    expect(statusAt(bars, 21, tolerant).active?.invalidationPrice).toBe('50.72124');
  });
  it('an event that is already invalid when it could be detected never becomes active', () => {
    const bars = bearishXauBreaks().bars.map((x, k) => (k === 19 ? { ...x, a: { ...x.a, close: '50.7' } } : x));
    for (let k = 19; k < bars.length; k++) expect(statusAt(bars, k).active).toBeNull();
    expect(eventsOf(bars)).toMatchObject([{ status: 'INVALIDATED', statusReason: 'INVALID_AT_DETECTION', endedAt: close(20) }]);
  });
  it('a close beyond the previous swing between the two matched swings also makes it invalid from the start', () => {
    // XAG spikes on candle 11: a pivot of its own, with no XAU high in reach, so it stays unmatched.
    const spike = (close: string) => bearishXauBreaks().bars.map((x, k) => (k === 11 ? { ...x, a: { ...x.a, high: '50.7', close } } : x));
    expect(of(run(spike('50.65')).trace, 'UNMATCHED').map((u) => idx(u.pivot.open))).toContain(11);
    expect(eventsOf(spike('50.65'))).toMatchObject([{ status: 'INVALIDATED', statusReason: 'INVALID_AT_DETECTION' }]);
    // Only a close counts, not the wick.
    expect(eventsOf(spike('50.62'))).toMatchObject([{ status: 'ACTIVE' }]);
  });
  it('a new opposite event supersedes the active one', () => {
    // Bearish highs at 5/15, then bullish lows at 10/20: XAU up on both, XAG down on both.
    const bars = barsOf(pathCandles([[0, 50], [5, 50.6], [10, 50.2], [15, 50.4], [20, 50], [32, 50.5]], 0.02, 3), pathCandles([[0, 4000], [5, 4030], [10, 4010], [15, 4040], [20, 4020], [32, 4045]], 1, 2));
    const cfg = { ...SMT_CFG, validity: 20 };
    const r = run(bars.slice(0, 26), cfg);
    const [bear, bull] = of(r.trace, 'EVENT').map((t) => t.event);
    expect(bear).toMatchObject({ direction: 'BEARISH', detectedAt: close(19) });
    expect(bull).toMatchObject({ direction: 'BULLISH', detectedAt: close(24) });
    expect(r.state.active?.id).toBe(bull!.id);
    expect(r.changed.find((e) => e.id === bear!.id)).toMatchObject({ status: 'SUPERSEDED', statusReason: 'NEWER_EVENT', endedAt: close(24) });
  });
  it('a genuinely new event of the same direction has its own ID and expiry; the old one keeps its own', () => {
    // Highs at 5 / 15 / 25: XAU higher each time, XAG lower each time.
    const bars = barsOf(pathCandles([[0, 50], [5, 50.8], [10, 50.2], [15, 50.6], [20, 50.1], [25, 50.4], [32, 50]], 0.02, 3), pathCandles([[0, 4000], [5, 4030], [10, 4010], [15, 4040], [20, 4012], [25, 4050], [32, 4005]], 1, 2));
    const r = run(bars.slice(0, 30), { ...SMT_CFG, validity: 20 });
    const bears = of(r.trace, 'EVENT').map((t) => t.event).filter((e) => e.direction === 'BEARISH');
    expect(bears).toHaveLength(2);
    expect(new Set(bears.map((e) => e.id)).size).toBe(2);
    expect(r.state.active).toMatchObject({ id: bears[1]!.id, expiresAt: close(49) });
    expect(r.changed.find((e) => e.id === bears[0]!.id)).toMatchObject({ expiresAt: close(39) });
  });
  it('IDs are deterministic and differ by configuration', () => {
    const bars = bearishXauBreaks().bars;
    expect(eventsOf(bars)[0]!.id).toBe(eventsOf(bars)[0]!.id);
    expect(eventsOf(bars, { ...SMT_CFG, validity: 5 })[0]!.id).not.toBe(eventsOf(bars)[0]!.id);
  });
});

describe('return correlation', () => {
  const closes = (a: number[], b: number[]): SmtBar[] => a.map((x, k) => ({ open: SMT_T0 + k * MS, a: { high: String(x), low: String(x), close: String(x) }, b: { high: String(b[k]), low: String(b[k]), close: String(b[k]) } }));
  const walk = Array.from({ length: 21 }, (_, k) => 100 + Math.sin(k * 1.7) * 3);
  const c = { lookback: 20, minimum: 0.5 };
  it('uses log returns, not price levels', () => {
    expect(smtCorrelation(closes(walk, walk.map((x) => x * 80)), c, 0)).toMatchObject({ status: 'OK' });
    expect(smtCorrelation(closes(walk, walk.map((x) => x * 80)), c, 0).value).toBeCloseTo(1, 9);
    expect(smtCorrelation(closes(walk, walk.map((x) => 10_000 / x)), c, 0)).toMatchObject({ status: 'INSUFFICIENT' });
    expect(smtCorrelation(closes(walk, walk.map((x) => 10_000 / x)), c, 0).value).toBeCloseTo(-1, 9);
    // Two rising price levels (level correlation near 1) with opposite alternating returns.
    const up = Array.from({ length: 21 }, (_, k) => 100 + k + (k % 2 ? 0.9 : -0.9));
    const dn = Array.from({ length: 21 }, (_, k) => 100 + k - (k % 2 ? 0.9 : -0.9));
    expect(smtCorrelation(closes(up, dn), c, 0).value!).toBeLessThan(0);
  });
  it('too little history or constant returns is unavailable, not zero', () => {
    expect(smtCorrelation(closes(walk.slice(1), walk.slice(1)), c, 0)).toMatchObject({ status: 'UNAVAILABLE', value: null, cause: 'CORRELATION_HISTORY_INSUFFICIENT' });
    expect(smtCorrelation(closes(walk, walk.map(() => 50)), c, 0)).toMatchObject({ status: 'UNAVAILABLE', cause: 'CORRELATION_ZERO_VARIANCE' });
    const growth = Array.from({ length: 21 }, (_, k) => 100 * 1.001 ** k);
    expect(smtCorrelation(closes(walk, growth), c, 0)).toMatchObject({ status: 'UNAVAILABLE', cause: 'CORRELATION_ZERO_VARIANCE' });
  });
  it('is recorded on the event at detection', () => {
    const e = eventsOf(bearishXauBreaks().bars, { ...SMT_CFG, correlation: { lookback: 15, minimum: 0.5 } })[0]!;
    expect(e.correlation).toMatchObject({ status: 'OK', asOf: close(20), lookback: 15, minimum: 0.5 });
  });
});

/* ───────────── entry decisions ───────────── */

const settings = (mode: SmtMode, o: Partial<SmtSettings> = {}): SmtSettings => ({ ...smtDefaults(), mode, comparisonExchange: 'BITUNIX', comparisonSymbol: 'XAGUSDT', ...o });
const READY = { a: [], b: [], last: null, pairs: 2 };
const event = (direction: SmtDirection, o: Partial<SmtEvent> = {}): SmtEvent => ({ ...eventsOf(direction === 'BEARISH' ? bearishXauBreaks().bars : bullishXagBreaks().bars)[0]!, ...o });
const stateWith = (o: Partial<SmtState> = {}): SmtState => ({ ...createSmtState(), high: READY, low: READY, ...o });
const gate = (mode: SmtMode, side: 'LONG' | 'SHORT', state: SmtState | null, o: Partial<SmtSettings> & { nowMs?: number } = {}) => {
  const { nowMs = closeMs(20) + 5_000, ...s } = o;
  return evaluateSmtGate({ settings: settings(mode, s), side, data: state ? { ok: true, state } : { ok: false, cause: 'CANDLE_MISSING' }, now: new Date(nowMs), comparison: { exchange: 'BITUNIX', traded: 'XAUUSDT', comparison: 'XAGUSDT', pairKey: 'k', timeframe: '5m' }, configKey: 'k' });
};

describe('entry decisions', () => {
  const bear = stateWith({ active: event('BEARISH') });
  const bull = stateWith({ active: event('BULLISH') });
  const none = stateWith();
  const fresh = createSmtState();
  const O = 'SMT_OPPOSING_DIVERGENCE';
  const N = 'SMT_NO_SUPPORTING_DIVERGENCE';
  const W = 'SMT_NOT_READY';
  const U = 'SMT_DATA_UNAVAILABLE';
  it.each([
    ['BLOCK_OPPOSING', 'LONG', 'bearish', bear, O],
    ['BLOCK_OPPOSING', 'SHORT', 'bearish', bear, null],
    ['BLOCK_OPPOSING', 'LONG', 'bullish', bull, null],
    ['BLOCK_OPPOSING', 'SHORT', 'bullish', bull, O],
    ['BLOCK_OPPOSING', 'LONG', 'none', none, null],
    ['BLOCK_OPPOSING', 'SHORT', 'none', none, null],
    ['BLOCK_OPPOSING', 'LONG', 'not ready', fresh, W],
    ['BLOCK_OPPOSING', 'SHORT', 'unavailable', null, U],
    ['REQUIRE_SUPPORTING', 'LONG', 'bearish', bear, N],
    ['REQUIRE_SUPPORTING', 'SHORT', 'bearish', bear, null],
    ['REQUIRE_SUPPORTING', 'LONG', 'bullish', bull, null],
    ['REQUIRE_SUPPORTING', 'SHORT', 'bullish', bull, N],
    ['REQUIRE_SUPPORTING', 'LONG', 'none', none, N],
    ['REQUIRE_SUPPORTING', 'SHORT', 'not ready', fresh, W],
    ['REQUIRE_SUPPORTING', 'LONG', 'unavailable', null, U]
  ] as const)('%s %s with %s', (mode, side, _label, st, reason) => {
    const r = gate(mode, side, st);
    expect([r.pass, r.reason]).toEqual(reason ? [false, reason] : [true, 'SMT_PASSED']);
    // OBSERVE always passes, and records exactly what the enforcing mode would have decided.
    const o = gate('OBSERVE', side, st);
    expect(o.pass).toBe(true);
    expect(o.detail).toMatchObject({ enforced: false, pass: true });
    expect(o.detail.hypothetical[mode]).toEqual({ pass: r.pass, reason: r.reason });
  });
  it('distinguishes the statuses', () => {
    expect(gate('OBSERVE', 'LONG', bear).detail).toMatchObject({ status: 'ACTIVE', eventAgeSeconds: 5, event: { direction: 'BEARISH' } });
    expect(gate('OBSERVE', 'LONG', none).detail.status).toBe('NO_DIVERGENCE');
    expect(gate('OBSERVE', 'LONG', fresh).detail.status).toBe('NOT_READY');
    expect(gate('OBSERVE', 'LONG', null).detail).toMatchObject({ status: 'UNAVAILABLE', cause: 'CANDLE_MISSING' });
    const at = (bars: SmtBar[], k: number) => gate('OBSERVE', 'LONG', run(bars.slice(0, k + 1)).state, { nowMs: closeMs(k) }).detail.status;
    const bars = bearishXauBreaks().bars;
    expect(at(bars, 22)).toBe('ACTIVE');
    expect(at(bars, 23)).toBe('EXPIRED');
    expect(at(invalidatedLater().bars, 22)).toBe('INVALIDATED');
  });
  it('the expiry instant itself is no longer active, even before the next candle is processed', () => {
    const st = run(bearishXauBreaks().bars.slice(0, 21)).state;
    expect(gate('BLOCK_OPPOSING', 'LONG', st, { nowMs: closeMs(23) - 1 }).pass).toBe(false);
    const r = gate('BLOCK_OPPOSING', 'LONG', st, { nowMs: closeMs(23) });
    expect(r).toMatchObject({ pass: true, detail: { status: 'EXPIRED' } });
  });
  it('low correlation now, or at detection, suspends SMT; it is not "no divergence"', () => {
    const corr = (status: SmtCorrelation['status']): SmtCorrelation => ({ status, value: status === 'UNAVAILABLE' ? null : 0.2, cause: status === 'UNAVAILABLE' ? 'CORRELATION_HISTORY_INSUFFICIENT' : null, lookback: 20, minimum: 0.5, asOf: close(20) });
    const on = { correlationEnabled: true };
    for (const st of [stateWith({ correlation: corr('INSUFFICIENT') }), stateWith({ correlation: corr('OK'), active: event('BULLISH', { correlation: corr('INSUFFICIENT') }) })]) {
      for (const mode of ['BLOCK_OPPOSING', 'REQUIRE_SUPPORTING'] as const) expect(gate(mode, 'LONG', st, on)).toMatchObject({ pass: false, reason: 'SMT_CORRELATION_INSUFFICIENT', detail: { statusText: 'SMT interpretation suspended: correlation insufficient.' } });
      expect(gate('OBSERVE', 'LONG', st, on).pass).toBe(true);
    }
    expect(gate('BLOCK_OPPOSING', 'LONG', stateWith({ correlation: corr('UNAVAILABLE') }), on)).toMatchObject({ pass: false, reason: 'SMT_DATA_UNAVAILABLE', detail: { cause: 'CORRELATION_HISTORY_INSUFFICIENT' } });
    expect(gate('REQUIRE_SUPPORTING', 'LONG', stateWith({ correlation: corr('OK'), active: event('BULLISH', { correlation: corr('OK') }) }), on).pass).toBe(true);
  });
  it('every blocking reason has an entry text', () => {
    for (const r of SMT_BLOCK_REASONS) expect(ENTRY_REASON_TEXT[r]).toMatch(/exits are unaffected/);
  });
});

describe('settings and the canonical pair', () => {
  it('is off when omitted, with the suggested trial values', () => {
    const draft = versionDraftSchemaFor('SUPERTREND').parse({ ...PAPER_TEMPLATE, smtFilter: undefined, instrumentIds: ['00000000-0000-4000-8000-000000000001'] });
    expect(draft.smtFilter).toEqual(smtDefaults());
    expect(smtDefaults()).toMatchObject({ mode: 'OFF', timeframe: 'STRATEGY', pivotLeft: 2, pivotRight: 2, pairToleranceCandles: 2, minSwingBps: 0, validityCandles: 3, correlationEnabled: false });
  });
  it('rejects invalid values in every mode and a missing comparison when on', () => {
    expect(smtSettingsSchema.safeParse({ mode: 'OBSERVE' }).success).toBe(false);
    expect(smtSettingsSchema.safeParse(settings('OBSERVE')).success).toBe(true);
    for (const bad of [{ pivotLeft: 0 }, { pivotRight: 1.5 }, { pairToleranceCandles: -1 }, { minSwingBps: -1 }, { minSwingBps: 0.001 }, { validityCandles: 0 }, { correlationLookback: 5 }, { minCorrelation: 0 }, { minCorrelation: -0.5 }, { timeframe: '1h' }, { extra: 1 }]) expect(smtSettingsSchema.safeParse({ ...settings('OFF'), ...bad }).success, JSON.stringify(bad)).toBe(false);
  });
  it('XAU and XAG strategies share one analysis; other exchanges and assets never match', () => {
    const s = settings('OBSERVE');
    const ref = (exchange: string, base: string) => ({ exchange, symbol: `${base}USDT`, base, quote: 'USDT' });
    const key = (base: string, comparisonSymbol = 'XAGUSDT') => {
      const p = smtPairFor(ref('BITUNIX', base), { ...s, comparisonSymbol });
      return p.ok ? smtConfigKey(smtConfigOf(s, p, '5m')) : p.cause;
    };
    expect(key('XAU')).toBe(key('XAG'));
    expect(key('XAU', 'XAUUSDT')).toBe(key('XAU'));
    expect(smtPairFor(ref('MEXC', 'XAU'), s)).toEqual({ ok: false, cause: 'EXCHANGE_MISMATCH' });
    expect(key('BTC')).toBe('PAIR_NOT_SUPPORTED');
    // Unused correlation values do not split the analysis; the mode never does.
    const p = smtPairFor(ref('BITUNIX', 'XAU'), s);
    if (!p.ok) throw new Error('pair');
    expect(smtConfigKey(smtConfigOf({ ...s, mode: 'BLOCK_OPPOSING', correlationLookback: 99 }, p, '5m'))).toBe(smtConfigKey(smtConfigOf(s, p, '5m')));
    expect(smtConfigKey(smtConfigOf({ ...s, timeframe: '5m' }, p, '15m'))).toBe(smtConfigKey(smtConfigOf(s, p, '5m')));
  });
});
