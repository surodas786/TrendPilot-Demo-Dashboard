// Trend strength and direction filter, FIXED / CONDITIONAL modes (migration 0044): the rules,
// boundaries, DI agreement, data handling of the signal-candle window, settings validation and the
// DMI calculation against an independent reference (TA-Lib; fixtures/generate_dmi_reference.py).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ADX_DEFAULTS,
  adxRulePreview,
  adxSettingsSchema,
  adxSummary,
  computeDmiReading,
  diAgreementOf,
  DMI_CALC_VERSION,
  dmiReadable,
  dmiWindowBars,
  evaluateDmiRules,
  fmtIndicator,
  observationCandidateSchema,
  selectDmiWindow,
  strictlyRising,
  wilderAdx,
  type AdxSettings,
  type Candle
} from '../src';

const base = adxSettingsSchema.parse({ mode: 'CONDITIONAL', diLength: 14, adxSmoothing: 14 });
const fixed = (patch: Partial<AdxSettings> = {}): AdxSettings => ({ ...adxSettingsSchema.parse({ mode: 'FIXED', diLength: 14, adxSmoothing: 14 }), ...patch });
const cond = (patch: Partial<AdxSettings> = {}): AdxSettings => ({ ...base, ...patch });
/** A reading with ADX history (oldest → newest; the last is the signal candle). */
const rd = (adxSeries: number[], plusDi = 30, minusDi = 10) => ({ adx: adxSeries.at(-1)!, adxSeries, plusDi, minusDi });

/* ───────────────────────── settings ───────────────────────── */

describe('settings: modes, defaults and validation', () => {
  it('initial values: OFF; 14/14; fixed 25; conditional 20–25; rising on, 2 rises; conditional mode starts with DI in the conditional range', () => {
    expect(ADX_DEFAULTS).toMatchObject({ mode: 'OFF', diLength: 14, adxSmoothing: 14, fixedAdxMinimum: 25, conditionalAdxLower: 20, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2 });
    expect(base).toMatchObject({ mode: 'CONDITIONAL', enabled: true, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', conditionalAdxLower: 20, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2 });
    expect(fixed().diConfirmationScope).toBe('OFF');
  });

  it('an older client (enabled only) keeps its meaning: enabled → LEGACY_HYSTERESIS, disabled → OFF', () => {
    expect(adxSettingsSchema.parse({ enabled: true, diLength: 14, adxSmoothing: 14 }).mode).toBe('LEGACY_HYSTERESIS');
    expect(adxSettingsSchema.parse({ enabled: false, diLength: 14, adxSmoothing: 14 }).mode).toBe('OFF');
  });

  it('rejects invalid input instead of reinterpreting it', () => {
    const ok = (b: Record<string, unknown>) => adxSettingsSchema.safeParse({ diLength: 14, adxSmoothing: 14, ...b }).success;
    expect(ok({ mode: 'FIXED', diConfirmationScope: 'CONDITIONAL_RANGE_ONLY' })).toBe(false); // not applicable to Fixed
    expect(ok({ mode: 'FIXED', diConfirmationScope: 'ALL_ENTRIES' })).toBe(true);
    expect(ok({ mode: 'CONDITIONAL', conditionalAdxLower: 25, conditionalAdxUpper: 25 })).toBe(false); // upper must be greater
    expect(ok({ mode: 'CONDITIONAL', conditionalAdxLower: 26, conditionalAdxUpper: 25 })).toBe(false);
    expect(ok({ mode: 'CONDITIONAL', adxRiseCount: 0 })).toBe(false);
    expect(ok({ mode: 'CONDITIONAL', adxRiseCount: 11 })).toBe(false);
    expect(ok({ mode: 'CONDITIONAL', adxRiseCount: 2.5 })).toBe(false);
    expect(ok({ mode: 'FIXED', fixedAdxMinimum: 100.01 })).toBe(false);
    expect(ok({ mode: 'FIXED', fixedAdxMinimum: -1 })).toBe(false);
    expect(ok({ mode: 'FIXED', fixedAdxMinimum: Number.NaN })).toBe(false);
    expect(ok({ mode: 'FIXED', fixedAdxMinimum: Number.POSITIVE_INFINITY })).toBe(false);
    expect(ok({ mode: 'FIXED', fixedAdxMinimum: 25.123 })).toBe(false);
    expect(ok({ mode: 'FIXED', diLength: 21 })).toBe(false); // warm-up must fit the 300-candle history
    expect(ok({ mode: 'CONDITIONAL', adxSmoothing: 21 })).toBe(false);
    expect(ok({ mode: 'LEGACY_HYSTERESIS', adxSmoothing: 30 })).toBe(true); // legacy bounds unchanged
    expect(ok({ mode: 'LEGACY_HYSTERESIS', diConfirmationScope: 'ALL_ENTRIES' })).toBe(false);
    expect(ok({ mode: 'OFF', enabled: true })).toBe(false); // contradiction
    expect(ok({ mode: 'MAYBE' })).toBe(false);
    expect(ok({ diLength: 14, adxSmoothing: 14 })).toBe(false); // no mode at all
    expect(ok({ mode: 'FIXED', requireAdxRising: 'yes' })).toBe(false);
  });

  it('OFF keeps hidden values (validated) and never turns them into a DI requirement', () => {
    const off = adxSettingsSchema.parse({ mode: 'OFF', diLength: 14, adxSmoothing: 14, diConfirmationScope: 'ALL_ENTRIES' });
    expect(off.enabled).toBe(false);
    expect(adxSummary(off)).toBe('ADX off');
    expect(() => evaluateDmiRules(off, 'LONG', rd([10, 9, 8]))).toThrow(); // OFF never reaches the rules
  });

  it('rule preview and summary are generated from the settings', () => {
    expect(adxRulePreview(base)).toEqual([
      'Below ADX 20: skip entry.',
      'From ADX 20 to below 25: require two consecutive ADX rises and DI agreement.',
      'At ADX 25 or above: pass the strength check.',
      'Other enabled entry checks still apply. Exits are never filtered.'
    ]);
    expect(adxRulePreview(fixed({ diConfirmationScope: 'ALL_ENTRIES' }))[1]).toContain('require DI agreement');
    expect(adxSummary(base)).toBe('ADX(14,14) <20 skip · 20–25 rising×2 + DI · ≥25 pass');
    expect(adxSummary(fixed())).toBe('ADX(14,14) ≥25');
  });

  it('the observation candidate must be Fixed or Conditional', () => {
    expect(observationCandidateSchema.safeParse({ mode: 'CONDITIONAL', diLength: 14, adxSmoothing: 14 }).success).toBe(true);
    expect(observationCandidateSchema.safeParse({ mode: 'OFF', diLength: 14, adxSmoothing: 14 }).success).toBe(false);
    expect(observationCandidateSchema.safeParse({ enabled: true, diLength: 14, adxSmoothing: 14 }).success).toBe(false);
  });
});

/* ───────────────────────── rules ───────────────────────── */

describe('FIXED mode', () => {
  it('ADX below / exactly at / above the minimum (>=, full precision)', () => {
    expect(evaluateDmiRules(fixed(), 'LONG', rd([24.999999])).failed).toEqual(['ADX_BELOW_FIXED_MINIMUM']);
    expect(evaluateDmiRules(fixed(), 'LONG', rd([25])).pass).toBe(true);
    expect(evaluateDmiRules(fixed(), 'LONG', rd([25.000001])).pass).toBe(true);
  });
  it('DI agreement only with scope ALL_ENTRIES', () => {
    expect(evaluateDmiRules(fixed(), 'LONG', rd([30], 10, 30)).pass).toBe(true); // DI disagrees, not required
    const all = fixed({ diConfirmationScope: 'ALL_ENTRIES' });
    expect(evaluateDmiRules(all, 'LONG', rd([30], 10, 30)).failed).toEqual(['DI_DIRECTION_MISMATCH']);
    expect(evaluateDmiRules(all, 'SHORT', rd([30], 10, 30)).pass).toBe(true);
    // Every failed condition is recorded.
    expect(evaluateDmiRules(all, 'LONG', rd([10], 20, 20)).failed).toEqual(['ADX_BELOW_FIXED_MINIMUM', 'DI_EQUAL']);
  });
  it('mode is not CONDITIONAL_RANGE_ONLY-aware: such a combination cannot even be configured', () => {
    expect(adxSettingsSchema.safeParse({ ...fixed(), diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', enabled: undefined }).success).toBe(false);
  });
});

describe('CONDITIONAL mode', () => {
  it('A: below the lower bound → skip (DI and rising irrelevant)', () => {
    const e = evaluateDmiRules(cond(), 'LONG', rd([10, 15, 19.999999]));
    expect(e).toMatchObject({ pass: false, range: 'BELOW_LOWER', failed: ['ADX_BELOW_CONDITIONAL_LOWER'], risingRequired: false, diRequired: false });
  });
  it('lower bound equality is inside the conditional range; upper bound equality is at/above upper', () => {
    expect(evaluateDmiRules(cond(), 'LONG', rd([18, 19, 20])).range).toBe('CONDITIONAL_RANGE');
    expect(evaluateDmiRules(cond(), 'LONG', rd([18, 19, 20])).pass).toBe(true);
    const atUpper = evaluateDmiRules(cond(), 'LONG', rd([30, 28, 25], 10, 30)); // falling, DI disagrees
    expect(atUpper).toMatchObject({ range: 'AT_OR_ABOVE_UPPER', pass: true, risingRequired: false, diRequired: false });
    expect(evaluateDmiRules(cond(), 'LONG', rd([26, 25.5, 24.999999])).range).toBe('CONDITIONAL_RANGE');
  });
  it('B: rising, flat and falling ADX (strict; equal values fail)', () => {
    expect(evaluateDmiRules(cond(), 'LONG', rd([21, 22, 22.06])).pass).toBe(true);
    expect(evaluateDmiRules(cond(), 'LONG', rd([22, 22, 22.06])).failed).toEqual(['ADX_NOT_RISING']); // flat step
    expect(evaluateDmiRules(cond(), 'LONG', rd([21, 22.06, 22.06])).failed).toEqual(['ADX_NOT_RISING']);
    expect(evaluateDmiRules(cond(), 'LONG', rd([23, 22.5, 22.06])).failed).toEqual(['ADX_NOT_RISING']); // falling
    expect(evaluateDmiRules(cond(), 'LONG', rd([21, 23, 22.06])).failed).toEqual(['ADX_NOT_RISING']); // up then down
  });
  it('configurable rise count: n rises need n + 1 values, all strictly increasing', () => {
    expect(evaluateDmiRules(cond({ adxRiseCount: 1 }), 'LONG', rd([23, 21, 22])).pass).toBe(true); // only the last step counts
    expect(evaluateDmiRules(cond({ adxRiseCount: 3 }), 'LONG', rd([20.5, 21, 22, 23])).pass).toBe(true);
    expect(evaluateDmiRules(cond({ adxRiseCount: 3 }), 'LONG', rd([21.5, 21, 22, 23])).failed).toEqual(['ADX_NOT_RISING']);
    expect(strictlyRising([1, 2, 3])).toBe(true);
    expect(strictlyRising([1, 1, 3])).toBe(false);
    expect(strictlyRising([1])).toBe(false);
  });
  it('rising requirement can be turned off', () => {
    expect(evaluateDmiRules(cond({ requireAdxRising: false }), 'LONG', rd([23, 22.5, 22])).pass).toBe(true);
  });
  it('DI agreement in the conditional range: Long +DI > −DI, Short −DI > +DI, equal fails', () => {
    expect(evaluateDmiRules(cond(), 'LONG', rd([21, 22, 23], 32.78, 14.33)).pass).toBe(true);
    expect(evaluateDmiRules(cond(), 'SHORT', rd([21, 22, 23], 32.78, 14.33)).failed).toEqual(['DI_DIRECTION_MISMATCH']);
    expect(evaluateDmiRules(cond(), 'SHORT', rd([21, 22, 23], 14.33, 32.78)).pass).toBe(true);
    expect(evaluateDmiRules(cond(), 'LONG', rd([21, 22, 23], 20, 20)).failed).toEqual(['DI_EQUAL']);
    // Both conditions fail: both are recorded (strength order: rising, then DI).
    expect(evaluateDmiRules(cond(), 'LONG', rd([23, 22, 21], 10, 30)).failed).toEqual(['ADX_NOT_RISING', 'DI_DIRECTION_MISMATCH']);
  });
  it('DI scopes: OFF never, CONDITIONAL_RANGE_ONLY only in the range, ALL_ENTRIES also at/above upper', () => {
    const disagree = (adx: number[]) => rd(adx, 10, 30);
    expect(evaluateDmiRules(cond({ diConfirmationScope: 'OFF' }), 'LONG', disagree([21, 22, 23])).pass).toBe(true);
    expect(evaluateDmiRules(cond({ diConfirmationScope: 'CONDITIONAL_RANGE_ONLY' }), 'LONG', disagree([21, 22, 23])).pass).toBe(false);
    expect(evaluateDmiRules(cond({ diConfirmationScope: 'CONDITIONAL_RANGE_ONLY' }), 'LONG', disagree([30, 31, 32])).pass).toBe(true);
    expect(evaluateDmiRules(cond({ diConfirmationScope: 'ALL_ENTRIES' }), 'LONG', disagree([30, 31, 32])).failed).toEqual(['DI_DIRECTION_MISMATCH']);
    expect(evaluateDmiRules(cond({ diConfirmationScope: 'ALL_ENTRIES' }), 'LONG', rd([30, 31, 32], 25, 25)).failed).toEqual(['DI_EQUAL']);
  });
  it('diAgreementOf', () => {
    expect(diAgreementOf('LONG', 2, 1)).toBe('AGREES');
    expect(diAgreementOf('SHORT', 2, 1)).toBe('MISMATCH');
    expect(diAgreementOf('SHORT', 1, 1)).toBe('EQUAL');
  });
});

describe('readable explanations', () => {
  it('skip and pass sentences (passing the filter is not a trade)', () => {
    const s = cond();
    const skip = rd([22.5, 22.3, 22.06], 32.78, 14.33);
    expect(dmiReadable({ side: 'LONG', settings: s, reading: skip, evaluation: evaluateDmiRules(s, 'LONG', skip) })).toBe(
      'Long entry skipped: ADX 22.06 is in the conditional range. ADX did not rise for two consecutive candles. +DI 32.78 > -DI 14.33.'
    );
    const pass = rd([21.1, 21.7, 22.06], 32.78, 14.33);
    expect(dmiReadable({ side: 'LONG', settings: s, reading: pass, evaluation: evaluateDmiRules(s, 'LONG', pass) })).toBe(
      'Long entry passed filter: ADX 22.06 is in the conditional range, ADX rose on two consecutive candles, +DI 32.78 > -DI 14.33. Other entry checks still apply.'
    );
  });
  it('a value just below a threshold is never displayed as the threshold', () => {
    expect(fmtIndicator(24.996, [25])).toBe('24.996000');
    expect(fmtIndicator(25, [25])).toBe('25.00');
    expect(fmtIndicator(22.061, [25])).toBe('22.06');
  });
});

/* ───────────────────────── candle window ───────────────────────── */

const M5 = 300_000;
const T0 = Date.parse('2030-01-07T00:00:00Z');
/** Trending 5m candles; i = bar index. */
const mk = (from: number, to: number, o: Partial<Candle> = {}): Candle[] => {
  const out: Candle[] = [];
  for (let i = from; i <= to; i++) {
    const c = 2650 + i * 0.5 + Math.sin(i / 3);
    out.push({ openTime: new Date(T0 + i * M5), open: String(c - 0.4), high: String(c + 0.6), low: String(c - 0.9), close: String(c), closed: true, source: 'BITUNIX_PUBLIC', ...o });
  }
  return out;
};

describe('signal-candle window (completed candles only)', () => {
  const s = cond();
  const bars = dmiWindowBars(s);
  const sig = 300;
  const at = (k: number) => new Date(T0 + k * M5);
  const after = (k: number, ms = 1500) => new Date(T0 + (k + 1) * M5 + ms);

  it('needs the DI and ADX seeds, 10 periods of warm-up and the rise count', () => {
    expect(bars).toBe(14 + 14 + 10 * 14 + 2);
    expect(dmiWindowBars({ diLength: 20, adxSmoothing: 20, adxRiseCount: 10 })).toBeLessThanOrEqual(300);
  });

  it('a delayed alert uses its own signal candle and earlier candles, never the newest', () => {
    const cs = mk(0, sig + 6); // six newer candles already stored
    const w = selectDmiWindow({ candles: cs, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig + 6) });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.window.at(-1)!.openTime.toISOString()).toBe(at(sig).toISOString());
    expect(w.window).toHaveLength(bars);
    expect(w.window[0]!.openTime.getTime()).toBe(at(sig - bars + 1).getTime());
  });

  it('the signal candle not published yet → INDICATOR_DATA_UNAVAILABLE (never the unfinished candle)', () => {
    const cs = mk(0, sig - 1);
    const w = selectDmiWindow({ candles: cs, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) });
    expect(w).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_NOT_AVAILABLE' } });
  });

  it('an unfinished signal candle (flag open, or close in the future) is never used', () => {
    const open = [...mk(0, sig - 1), ...mk(sig, sig, { closed: false })];
    expect(selectDmiWindow({ candles: open, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { cause: 'SIGNAL_CANDLE_UNFINISHED' } });
    expect(selectDmiWindow({ candles: mk(0, sig), signalBarOpen: at(sig), intervalMs: M5, bars, now: new Date(T0 + sig * M5 + 60_000) })).toMatchObject({ ok: false, problem: { cause: 'SIGNAL_CANDLE_UNFINISHED' } });
  });

  it('a gap is never filled; too little history is reported as such', () => {
    const gap = mk(0, sig).filter((c) => c.openTime.getTime() !== at(sig - 50).getTime());
    expect(selectDmiWindow({ candles: gap, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'GAP' } });
    expect(selectDmiWindow({ candles: mk(sig - 50, sig), signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { cause: 'INSUFFICIENT_HISTORY' } });
    expect(selectDmiWindow({ candles: [], signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { cause: 'NO_CANDLES' } });
  });

  it('misaligned timestamps and a source change inside the window are invalid', () => {
    const mis = mk(0, sig);
    mis[100] = { ...mis[100]!, openTime: new Date(mis[100]!.openTime.getTime() + 1000) };
    expect(selectDmiWindow({ candles: mis, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'MISALIGNED_TIMESTAMP' } });
    const mixed = [...mk(0, sig - 20, { source: 'FIXTURE' }), ...mk(sig - 19, sig)];
    expect(selectDmiWindow({ candles: mixed, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'SOURCE_CHANGED' } });
  });

  it('invalid OHLC, non-finite values and zero range are rejected, never treated as valid', () => {
    const w = (cs: Candle[]) => selectDmiWindow({ candles: cs, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) });
    const good = w(mk(0, sig));
    expect(good.ok && computeDmiReading(good.window, s).ok).toBe(true);
    const nan = mk(0, sig);
    nan[sig - 3] = { ...nan[sig - 3]!, high: 'NaN' };
    const r1 = w(nan);
    expect(r1.ok && computeDmiReading(r1.window, s)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'INVALID_CANDLE' } });
    const inverted = mk(0, sig);
    inverted[sig - 3] = { ...inverted[sig - 3]!, high: '1', low: '5000' };
    const r2 = w(inverted);
    expect(r2.ok && computeDmiReading(r2.window, s)).toMatchObject({ ok: false, problem: { cause: 'INVALID_CANDLE' } });
    const flat = mk(0, sig, { open: '2650', high: '2650', low: '2650', close: '2650' });
    const r3 = w(flat);
    expect(r3.ok && computeDmiReading(r3.window, s)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'ZERO_RANGE' } });
  });

  it('a reading carries the ADX history used for the rising check and the calculation version', () => {
    const w = selectDmiWindow({ candles: mk(0, sig), signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) });
    if (!w.ok) throw new Error('window');
    const r = computeDmiReading(w.window, s);
    if (!r.ok) throw new Error('reading');
    expect(r.reading.calcVersion).toBe(DMI_CALC_VERSION);
    expect(r.reading.adxSeries).toHaveLength(3);
    expect(r.reading.adxOpens.at(-1)).toBe(at(sig).toISOString());
    expect(r.reading.adx).toBe(r.reading.adxSeries.at(-1));
    expect([r.reading.adx, r.reading.plusDi, r.reading.minusDi].every(Number.isFinite)).toBe(true);
  });
});

/* ───────────────────────── reference verification (TA-Lib) ───────────────────────── */

/**
 * fixtures/dmi_reference_talib.json: 600 documented, deterministic 5m candles (LCG; see
 * generate_dmi_reference.py) and TA-Lib 0.8.4 PLUS_DI / MINUS_DI / ADX for periods 14 and 10.
 * TA-Lib uses one period for DI and ADX and seeds Wilder's sums slightly differently, so:
 *  1. with long history the two implementations must agree to 1e-4 (after 200 candles: seeds decayed);
 *  2. the signal-candle window (dmiWindowBars, no older history) must agree with TA-Lib's long-history
 *     value to 0.01 ADX/DI points on every candle from 300 on — the warm-up adequacy check.
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/dmi_reference_talib.json', import.meta.url), 'utf8')) as {
  candles: { openTime: number; open: string; high: string; low: string; close: string }[];
  reference: Record<string, { index: number; adx: number; plusDi: number; minusDi: number }[]>;
};
const refCandles: Candle[] = fx.candles.map((c) => ({ ...c, openTime: new Date(c.openTime), closed: true, source: 'FIXTURE' }));

describe('DMI against the TA-Lib reference fixture', () => {
  for (const n of [14, 10]) {
    const ref = fx.reference[String(n)]!;
    it(`(${n}, ${n}) long history: +DI, −DI and ADX agree with TA-Lib after the seeds decayed`, () => {
      const ours = wilderAdx(refCandles, n, n);
      let max = 0;
      for (const r of ref.filter((x) => x.index >= 200)) {
        const o = ours[r.index]!;
        max = Math.max(max, Math.abs(o.adx! - r.adx), Math.abs(o.plusDi! - r.plusDi), Math.abs(o.minusDi! - r.minusDi));
      }
      expect(max).toBeLessThan(1e-4);
      // The fixture spans weak and strong trends (ADX crosses the 20 and 25 thresholds).
      const adx = ref.filter((x) => x.index >= 200).map((x) => x.adx);
      expect(Math.min(...adx)).toBeLessThan(20);
      expect(Math.max(...adx)).toBeGreaterThan(25);
    });

    it(`(${n}, ${n}) signal-candle window: warm-up is adequate (within 0.01 of TA-Lib with long history)`, () => {
      const s = { diLength: n, adxSmoothing: n, adxRiseCount: 2 };
      const bars = dmiWindowBars(s);
      let max = 0;
      for (let end = 300; end < refCandles.length; end++) {
        const w = selectDmiWindow({ candles: refCandles.slice(0, end + 1), signalBarOpen: refCandles[end]!.openTime, intervalMs: M5, bars, now: new Date(refCandles[end]!.openTime.getTime() + M5 + 1000) });
        if (!w.ok) throw new Error(`window ${end}`);
        const r = computeDmiReading(w.window, s);
        if (!r.ok) throw new Error(`reading ${end}`);
        const t = ref.find((x) => x.index === end)!;
        max = Math.max(max, Math.abs(r.reading.adx - t.adx), Math.abs(r.reading.plusDi - t.plusDi), Math.abs(r.reading.minusDi - t.minusDi));
        // Older ADX values of the rising check have the same warm-up.
        const t1 = ref.find((x) => x.index === end - 2)!;
        max = Math.max(max, Math.abs(r.reading.adxSeries[0]! - t1.adx));
      }
      expect(max).toBeLessThan(0.01);
    });
  }

  it('the 0043 warm-up (6 periods, 114 candles) is NOT adequate for a fixed window: > 0.05 points off', () => {
    const ref = fx.reference['14']!;
    let max = 0;
    for (let end = 300; end < refCandles.length; end++) {
      const p = wilderAdx(refCandles.slice(end - 113, end + 1), 14, 14).at(-1)!;
      max = Math.max(max, Math.abs(p.adx! - ref.find((x) => x.index === end)!.adx));
    }
    expect(max).toBeGreaterThan(0.05);
  });
});
