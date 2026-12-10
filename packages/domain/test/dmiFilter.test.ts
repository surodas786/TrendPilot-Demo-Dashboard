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
  candleOpenConventionFor,
  checkCandleOhlc,
  computeDmiReading,
  diAgreementOf,
  dmiCauseRecoverable,
  dmiRecoveryFetchDue,
  dmiRecoveryOutcome,
  DMI_LEGACY_CAUSES,
  DMI_RECOVERY_MAX_FETCHES,
  DMI_CALC_VERSION,
  dmiReadable,
  dmiWindowBars,
  evaluateDmiRules,
  fmtIndicator,
  observationCandidateSchema,
  sameDecimal,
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
    expect(w).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_MISSING' } });
  });

  it('an unfinished signal candle (flag open, or close in the future) is never used', () => {
    const open = [...mk(0, sig - 1), ...mk(sig, sig, { closed: false })];
    expect(selectDmiWindow({ candles: open, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { cause: 'SIGNAL_CANDLE_UNFINISHED' } });
    expect(selectDmiWindow({ candles: mk(0, sig), signalBarOpen: at(sig), intervalMs: M5, bars, now: new Date(T0 + sig * M5 + 60_000) })).toMatchObject({ ok: false, problem: { cause: 'SIGNAL_CANDLE_UNFINISHED' } });
  });

  it('a gap is never filled; too little history is reported as such', () => {
    const gap = mk(0, sig).filter((c) => c.openTime.getTime() !== at(sig - 50).getTime());
    expect(selectDmiWindow({ candles: gap, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'CANDLE_HISTORY_GAP' } });
    expect(selectDmiWindow({ candles: mk(sig - 50, sig), signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { cause: 'INDICATOR_WARMUP_INSUFFICIENT' } });
    expect(selectDmiWindow({ candles: [], signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { cause: 'NO_CANDLES' } });
  });

  it('misaligned timestamps and a source change inside the window are invalid', () => {
    const mis = mk(0, sig);
    mis[100] = { ...mis[100]!, openTime: new Date(mis[100]!.openTime.getTime() + 1000) };
    expect(selectDmiWindow({ candles: mis, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_TIMESTAMP_INVALID' } });
    const mixed = [...mk(0, sig - 20, { source: 'FIXTURE' }), ...mk(sig - 19, sig)];
    expect(selectDmiWindow({ candles: mixed, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) })).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_SOURCE_CHANGED' } });
  });

  it('invalid OHLC, non-finite values and zero range are rejected, never treated as valid', () => {
    const w = (cs: Candle[]) => selectDmiWindow({ candles: cs, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig) });
    const good = w(mk(0, sig));
    expect(good.ok && computeDmiReading(good.window, s).ok).toBe(true);
    const nan = mk(0, sig);
    nan[sig - 3] = { ...nan[sig - 3]!, high: 'NaN' };
    const r1 = w(nan);
    expect(r1.ok && computeDmiReading(r1.window, s)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_OHLC_INVALID' } });
    const inverted = mk(0, sig);
    inverted[sig - 3] = { ...inverted[sig - 3]!, high: '1', low: '5000' };
    const r2 = w(inverted);
    expect(r2.ok && computeDmiReading(r2.window, s)).toMatchObject({ ok: false, problem: { cause: 'CANDLE_OHLC_INVALID' } });
    const flat = mk(0, sig, { open: '2650', high: '2650', low: '2650', close: '2650' });
    const r3 = w(flat);
    expect(r3.ok && computeDmiReading(r3.window, s)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'INDICATOR_ZERO_RANGE' } });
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

/* ───────────────────────── minimum DI difference ───────────────────────── */

describe('minimum DI difference (DI points, directional, applied per DI scope)', () => {
  const inRange = [21, 22, 23]; // conditional range, rising
  const above = [30, 31, 32]; // at/above upper
  const ev = (s: AdxSettings, side: 'LONG' | 'SHORT', plus: number, minus: number, adx = inRange) => evaluateDmiRules(s, side, rd(adx, plus, minus));

  it('defaults to 0, accepts decimals 0–100 with at most 2 decimals, rejects invalid input', () => {
    expect(ADX_DEFAULTS.minimumDiDifference).toBe(0);
    expect(base.minimumDiDifference).toBe(0);
    expect(fixed().minimumDiDifference).toBe(0);
    // A configuration saved before the setting existed (no key) reads as 0.
    expect(adxSettingsSchema.parse({ mode: 'CONDITIONAL', diLength: 14, adxSmoothing: 14, diConfirmationScope: 'ALL_ENTRIES' }).minimumDiDifference).toBe(0);
    const ok = (v: unknown) => adxSettingsSchema.safeParse({ mode: 'CONDITIONAL', diLength: 14, adxSmoothing: 14, minimumDiDifference: v }).success;
    for (const v of [0, 0.5, 2.75, 5, 99.99, 100]) expect(ok(v), String(v)).toBe(true);
    for (const v of [-0.01, -1, 100.01, 1000, 1.234, Number.NaN, Number.POSITIVE_INFINITY, '5', null, true]) expect(ok(v), String(v)).toBe(false);
    const r = adxSettingsSchema.safeParse({ mode: 'FIXED', diLength: 14, adxSmoothing: 14, minimumDiDifference: 101 });
    expect(!r.success && r.error.issues[0]!.path).toEqual(['minimumDiDifference']);
    expect(observationCandidateSchema.parse({ mode: 'FIXED', diLength: 14, adxSmoothing: 14, diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 3.5 }).minimumDiDifference).toBe(3.5);
  });

  it('Long: +DI > −DI and +DI − −DI ≥ minimum (exact threshold passes, just below fails)', () => {
    const s = cond({ minimumDiDifference: 5 });
    expect(ev(s, 'LONG', 30, 24)).toMatchObject({ pass: true, diResult: 'PASSED', diDifference: 6, minimumDiDifference: 5 });
    expect(ev(s, 'LONG', 30, 25)).toMatchObject({ pass: true, diResult: 'PASSED', diDifference: 5 }); // exactly the minimum
    expect(ev(s, 'LONG', 30, 25.01)).toMatchObject({ pass: false, reason: 'DI_DIFFERENCE_BELOW_MINIMUM', diResult: 'INSUFFICIENT_GAP', failed: ['DI_DIFFERENCE_BELOW_MINIMUM'] });
  });

  it('Short: −DI > +DI and −DI − +DI ≥ minimum', () => {
    const s = cond({ minimumDiDifference: 5 });
    expect(ev(s, 'SHORT', 20, 26)).toMatchObject({ pass: true, diResult: 'PASSED', diDifference: 6 });
    expect(ev(s, 'SHORT', 20, 25)).toMatchObject({ pass: true, diDifference: 5 });
    expect(ev(s, 'SHORT', 20, 24.99)).toMatchObject({ pass: false, reason: 'DI_DIFFERENCE_BELOW_MINIMUM', diResult: 'INSUFFICIENT_GAP' });
  });

  it('a large gap in the wrong direction is a direction mismatch, never accepted (no absolute difference)', () => {
    const s = cond({ minimumDiDifference: 5 });
    const long = ev(s, 'LONG', 10, 40);
    expect(long).toMatchObject({ pass: false, reason: 'DI_DIRECTION_MISMATCH', diResult: 'DIRECTION_MISMATCH', diDifference: -30, failed: ['DI_DIRECTION_MISMATCH'] });
    expect(ev(s, 'SHORT', 40, 10)).toMatchObject({ pass: false, reason: 'DI_DIRECTION_MISMATCH', diDifference: -30 });
  });

  it('equal DI fails as DI_EQUAL whatever the minimum (0 included): direction is strict', () => {
    expect(ev(cond({ minimumDiDifference: 0 }), 'LONG', 25, 25)).toMatchObject({ pass: false, reason: 'DI_EQUAL', diResult: 'EQUAL', diDifference: 0 });
    expect(ev(cond({ minimumDiDifference: 3 }), 'SHORT', 25, 25)).toMatchObject({ pass: false, reason: 'DI_EQUAL', diResult: 'EQUAL' });
  });

  it('minimum 0 keeps the plain direction check (existing behaviour)', () => {
    const s = cond({ minimumDiDifference: 0 });
    expect(ev(s, 'LONG', 25.000001, 25)).toMatchObject({ pass: true, diResult: 'PASSED' });
    expect(ev(cond(), 'LONG', 25.000001, 25).pass).toBe(true); // settings object without the field behaves the same
  });

  it('decimal minimums and decimal DI values compare at full precision', () => {
    const s = cond({ minimumDiDifference: 2.5 });
    expect(ev(s, 'LONG', 27.75, 25.25)).toMatchObject({ pass: true, diDifference: 2.5 }); // exact in binary
    expect(ev(s, 'LONG', 27.749, 25.25)).toMatchObject({ pass: false, reason: 'DI_DIFFERENCE_BELOW_MINIMUM' });
    expect(ev(cond({ minimumDiDifference: 0.01 }), 'SHORT', 10, 10.02).pass).toBe(true);
  });

  it('scope OFF ignores the minimum; CONDITIONAL_RANGE_ONLY applies it only inside the range; ALL_ENTRIES everywhere DI is required', () => {
    const tiny = { plus: 25.5, minus: 25 }; // agrees with Long by 0.5
    expect(ev(cond({ diConfirmationScope: 'OFF', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus)).toMatchObject({ pass: true, diRequired: false, diResult: 'NOT_REQUIRED' });
    expect(ev(cond({ diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus).reason).toBe('DI_DIFFERENCE_BELOW_MINIMUM');
    expect(ev(cond({ diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus, above)).toMatchObject({ pass: true, diResult: 'NOT_REQUIRED' });
    expect(ev(cond({ diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus, above).reason).toBe('DI_DIFFERENCE_BELOW_MINIMUM');
    // FIXED: only ALL_ENTRIES requires DI.
    expect(ev(fixed({ diConfirmationScope: 'OFF', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus, above).pass).toBe(true);
    expect(ev(fixed({ diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus, above).reason).toBe('DI_DIFFERENCE_BELOW_MINIMUM');
    // Below the conditional lower bound the strength failure stands alone (DI not evaluated as a condition).
    expect(ev(cond({ diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 10 }), 'LONG', tiny.plus, tiny.minus, [15, 16, 17]).failed).toEqual(['ADX_BELOW_CONDITIONAL_LOWER']);
  });

  it('records every failure in order (rising, then the DI gap)', () => {
    expect(ev(cond({ minimumDiDifference: 5 }), 'LONG', 26, 25, [23, 22, 21]).failed).toEqual(['ADX_NOT_RISING', 'DI_DIFFERENCE_BELOW_MINIMUM']);
  });

  it('readable text distinguishes an insufficient gap from a direction mismatch; summary and preview mention the minimum', () => {
    const s = cond({ minimumDiDifference: 5 });
    const gap = rd(inRange, 27, 25);
    expect(dmiReadable({ side: 'LONG', settings: s, reading: gap, evaluation: evaluateDmiRules(s, 'LONG', gap) })).toBe(
      'Long entry skipped: ADX 23.00 is in the conditional range. ADX rose on two consecutive candles. +DI 27.00 > -DI 25.00 agrees with Long, but the DI difference 2.00 is below the minimum 5.'
    );
    const mis = rd(inRange, 20, 25);
    expect(dmiReadable({ side: 'LONG', settings: s, reading: mis, evaluation: evaluateDmiRules(s, 'LONG', mis) })).toContain('(does not confirm Long)');
    const pass = rd(inRange, 31, 25);
    expect(dmiReadable({ side: 'LONG', settings: s, reading: pass, evaluation: evaluateDmiRules(s, 'LONG', pass) })).toContain('+DI 31.00 > -DI 25.00 (difference 6.00, minimum 5)');
    // A difference that would round onto the threshold shows more decimals.
    const near = rd(inRange, 29.999, 25);
    expect(dmiReadable({ side: 'LONG', settings: s, reading: near, evaluation: evaluateDmiRules(s, 'LONG', near) })).toContain('DI difference 4.999000 is below the minimum 5');
    expect(adxSummary(s)).toContain('DI gap≥5');
    expect(adxSummary(cond())).not.toContain('gap');
    expect(adxRulePreview(s)[1]).toContain('DI agreement with a difference of at least 5 DI points');
    expect(adxRulePreview(fixed({ diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 2.5 }))[1]).toContain('+DI − −DI ≥ 2.5; Short: −DI > +DI and −DI − +DI ≥ 2.5');
    expect(adxRulePreview(fixed({ diConfirmationScope: 'ALL_ENTRIES' }))[1]).toContain('(Long: +DI > −DI; Short: −DI > +DI)');
  });
});


/* ───────────────────────── 10 Dec 2026 INVALID_CANDLE incident (Bitunix XAGUSDT 5m) ───────────────────────── */

describe('candle validation: Bitunix open = previous close, malformed data, ordering and units', () => {
  const v6 = cond({ conditionalAdxLower: 18, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', minimumDiDifference: 7 });
  const bars = dmiWindowBars(v6);
  const sig = 300;
  const at = (k: number) => new Date(T0 + k * M5);
  const after = (k: number, ms = 1500) => new Date(T0 + (k + 1) * M5 + ms);
  const sel = (cs: Candle[], now = after(sig)) => selectDmiWindow({ candles: cs, signalBarOpen: at(sig), intervalMs: M5, bars, now });
  const read = (cs: Candle[]) => {
    const w = sel(cs);
    if (!w.ok) return w;
    return computeDmiReading(w.window, v6, w.prior);
  };
  /** Bitunix-style: every open is the previous close; high/low cover only the candle's own trades. */
  const bitunixLike = (from: number, to: number): Candle[] => {
    const out: Candle[] = [];
    let prevClose = 2650;
    for (let i = from; i <= to; i++) {
      const c = 2650 + i * 0.5 + Math.sin(i / 3);
      const jump = i % 37 === 0 ? 3 : 0; // occasional jump between candles: open (prev close) outside the candle's range
      const close = c + jump;
      const hi = Math.max(close, c + jump - 0.2) + 0.3;
      const lo = Math.min(close, c + jump - 0.2) - 0.3;
      out.push({ openTime: at(i), open: String(prevClose), high: String(hi), low: String(lo), close: String(close), closed: true, source: 'BITUNIX_PUBLIC' });
      prevClose = close;
    }
    return out;
  };

  it('the incident: real Bitunix XAGUSDT 5m candles through the 10:30 UTC signal candle are valid; three opens equal the previous close', () => {
    const f = JSON.parse(readFileSync(new URL('./fixtures/bitunix_xagusdt_5m_20261210.json', import.meta.url), 'utf8')) as { rows: { time: string; open: string; high: string; low: string; close: string }[] };
    const candles: Candle[] = f.rows.map((r) => ({ openTime: new Date(Number(r.time)), open: r.open, high: r.high, low: r.low, close: r.close, closed: true, source: 'BITUNIX_PUBLIC' }));
    // What the old rule rejected: 09 Dec 22:25 UTC, open 47.1 above high 47.09; open = the 22:20 close.
    const bad = candles.find((c) => c.openTime.toISOString() === '2026-12-09T22:25:00.000Z')!;
    const prev = candles.find((c) => c.openTime.toISOString() === '2026-12-09T22:20:00.000Z')!;
    expect([bad.open, bad.high, prev.close]).toEqual(['47.1', '47.09', '47.1']);
    expect(checkCandleOhlc(bad, null, 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE')).toEqual({ ok: false, rule: 'OPEN_OUTSIDE_RANGE' });
    expect(checkCandleOhlc(bad, prev.close, 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE')).toEqual({ ok: true, openIsPreviousClose: true });
    // The same candle under any other exchange's convention is rejected.
    expect(checkCandleOhlc(bad, prev.close)).toEqual({ ok: false, rule: 'OPEN_OUTSIDE_RANGE' });

    const signal = new Date('2026-12-10T10:30:00Z');
    const w = selectDmiWindow({ candles, signalBarOpen: signal, intervalMs: M5, bars, now: new Date('2026-12-10T10:35:05Z') });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect([w.window.length, w.window[0]!.openTime.toISOString(), w.window.at(-1)!.openTime.toISOString(), w.prior?.openTime.toISOString()]).toEqual([170, '2026-12-09T20:25:00.000Z', '2026-12-10T10:30:00.000Z', '2026-12-09T20:20:00.000Z']);
    const r = computeDmiReading(w.window, v6, w.prior);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reading.openIsPreviousClose).toEqual(['2026-12-09T22:25:00.000Z', '2026-12-10T03:25:00.000Z', '2026-12-10T03:40:00.000Z']);
    expect([r.reading.adx, r.reading.plusDi, r.reading.minusDi].every(Number.isFinite)).toBe(true);
    // The open is never an input: the reading equals the one with every open moved inside the range.
    const opensInside = w.window.map((c) => ({ ...c, open: c.close }));
    const r2 = computeDmiReading(opensInside, v6, w.prior);
    expect(r2.ok && [r2.reading.adx, r2.reading.plusDi, r2.reading.minusDi]).toEqual([r.reading.adx, r.reading.plusDi, r.reading.minusDi]);
  });

  it('an open outside the range that is NOT the previous close stays invalid, with the exact candle, rule and values', () => {
    const cs = mk(0, sig);
    cs[sig - 7] = { ...cs[sig - 7]!, open: String(Number(cs[sig - 7]!.high) + 5) };
    expect(read(cs)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_OHLC_INVALID', detail: { rule: 'OPEN_OUTSIDE_RANGE', failingCandleOpen: at(sig - 7).toISOString(), previousClose: cs[sig - 8]!.close } } });
  });

  it('Bitunix-style history (open = previous close after jumps) gives a valid reading', () => {
    const r = read(bitunixLike(0, sig));
    expect(r.ok).toBe(true);
    expect(r.ok && r.reading.openIsPreviousClose.length).toBeGreaterThan(0);
  });

  it("the window's first candle uses the candle before the window; without it an out-of-range open is not accepted", () => {
    const cs = bitunixLike(0, sig);
    const first = sig - bars + 1;
    // Make the first window candle open at its predecessor's close but outside its own range.
    cs[first] = { ...cs[first]!, open: String(Number(cs[first]!.high) + 2) };
    cs[first - 1] = { ...cs[first - 1]!, close: cs[first]!.open, high: String(Number(cs[first]!.open) + 0.5) };
    expect(read(cs).ok).toBe(true);
    expect(read(cs.slice(first))).toMatchObject({ ok: false, problem: { cause: 'CANDLE_OHLC_INVALID', detail: { rule: 'OPEN_OUTSIDE_RANGE', failingCandleOpen: at(first).toISOString(), previousClose: null } } });
  });

  it('malformed OHLC: non-finite, zero/negative, high below low, close outside the range', () => {
    const cases: [Partial<Candle>, string][] = [
      [{ high: 'NaN' }, 'NON_FINITE'],
      [{ close: 'Infinity' }, 'NON_FINITE'],
      [{ low: '0' }, 'NON_POSITIVE'],
      [{ low: '-1' }, 'NON_POSITIVE'],
      [{ high: '2000', low: '3000' }, 'HIGH_BELOW_LOW'],
      [{ close: '9999' }, 'CLOSE_OUTSIDE_RANGE']
    ];
    for (const [patch, rule] of cases) {
      const cs = mk(0, sig);
      cs[sig - 3] = { ...cs[sig - 3]!, ...patch };
      expect(read(cs)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_OHLC_INVALID', detail: { rule, failingCandleOpen: at(sig - 3).toISOString() } } });
    }
  });

  it('a valid flat candle inside valid history is kept and the reading is finite', () => {
    const cs = mk(0, sig);
    const c = cs[sig - 2]!.close;
    cs[sig - 2] = { ...cs[sig - 2]!, open: c, high: c, low: c, close: c };
    const r = read(cs);
    expect(r.ok).toBe(true);
    expect(r.ok && [r.reading.adx, r.reading.plusDi, r.reading.minusDi].every(Number.isFinite)).toBe(true);
  });

  it('all-flat history: zero true range → INDICATOR_ZERO_RANGE, never a trend; wilderAdx stays finite (DI 0, DX 0)', () => {
    const flat = mk(0, sig, { open: '45.47', high: '45.47', low: '45.47', close: '45.47' });
    expect(read(flat)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'INDICATOR_ZERO_RANGE' } });
    const series = wilderAdx(flat, 14, 14);
    expect(series.at(-1)).toMatchObject({ plusDi: 0, minusDi: 0, dx: 0, adx: 0, trRma: 0 });
    // Zero directional movement but a range (inside bars): DI 0/0 sum → DX 0, no qualifying trend.
    const inside = mk(0, sig, { open: '45.47', high: '45.5', low: '45.4', close: '45.47' });
    const r = read(inside);
    expect(r.ok && [r.reading.plusDi, r.reading.minusDi, r.reading.adx]).toEqual([0, 0, 0]);
    expect(r.ok && evaluateDmiRules(v6, 'LONG', r.reading)).toMatchObject({ pass: false, reason: 'ADX_BELOW_CONDITIONAL_LOWER' });
  });

  it('out-of-order input gives the same window; identical duplicates collapse; conflicting duplicates are invalid', () => {
    const cs = mk(0, sig);
    const shuffled = [...cs].reverse();
    shuffled.splice(10, 0, { ...cs[sig - 4]! }); // identical duplicate
    const a = read(cs), b = read(shuffled);
    expect(a.ok && b.ok && b.reading).toEqual(a.ok && a.reading);
    const conflict = [...cs, { ...cs[sig - 4]!, close: String(Number(cs[sig - 4]!.close) + 0.1) }];
    expect(sel(conflict)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_TIMESTAMP_INVALID', detail: { rule: 'CONFLICTING_DUPLICATE', failingCandleOpen: at(sig - 4).toISOString() } } });
  });

  it('timestamps in seconds (wrong units) are rejected, not read as 1970 candles', () => {
    const cs = mk(0, sig);
    cs.unshift({ ...cs[0]!, openTime: new Date(Math.floor(T0 / 1000 / 300) * 300) });
    expect(sel(cs)).toMatchObject({ ok: false, problem: { cause: 'CANDLE_TIMESTAMP_INVALID', detail: { rule: 'IMPLAUSIBLE_TIME_UNITS' } } });
  });

  it('missing history: gap and warm-up are reported with the failing candle; nothing is filled', () => {
    const gap = mk(0, sig).filter((c) => c.openTime.getTime() !== at(sig - 40).getTime());
    expect(sel(gap)).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'CANDLE_HISTORY_GAP', detail: { failingCandleOpen: at(sig - 40).toISOString(), available: 40, required: bars } } });
    expect(sel(mk(sig - 50, sig))).toMatchObject({ ok: false, problem: { cause: 'INDICATOR_WARMUP_INSUFFICIENT', detail: { available: 51, required: bars } } });
    expect(sel(mk(0, sig - 1))).toMatchObject({ ok: false, problem: { cause: 'SIGNAL_CANDLE_MISSING', detail: { failingCandleOpen: at(sig).toISOString() } } });
  });

  it('forming and future candles never influence the reading', () => {
    const base = read(mk(0, sig));
    const withFuture = [...mk(0, sig), ...mk(sig + 1, sig + 3, { high: '99999', low: '1', close: '50000', open: '50000' }), ...mk(sig + 4, sig + 4, { closed: false })];
    const r = selectDmiWindow({ candles: withFuture, signalBarOpen: at(sig), intervalMs: M5, bars, now: after(sig + 4) });
    expect(r.ok && computeDmiReading(r.window, v6, r.prior)).toEqual(base);
    // The signal candle itself still forming → unavailable, not evaluated.
    expect(sel(mk(0, sig), new Date(T0 + sig * M5 + 60_000))).toMatchObject({ ok: false, problem: { cause: 'SIGNAL_CANDLE_UNFINISHED' } });
  });

  it('readable text for a data failure names the cause, candle, rule and recovery, and is not an ADX threshold sentence', () => {
    const cs = mk(0, sig);
    cs[sig - 3] = { ...cs[sig - 3]!, close: '9999' };
    const r = read(cs);
    if (r.ok) throw new Error('expected failure');
    const txt = dmiReadable({ side: 'LONG', settings: v6, reading: null, evaluation: null, problem: r.problem, recovery: { outcome: 'CANDLE_RECOVERY_EXHAUSTED', waits: 3, fetches: 1, persistent: true, lastFetchError: null, signalAgeSeconds: 12 } });
    expect(txt).toContain('candle data invalid (not an ADX/DI threshold decision): CANDLE_OHLC_INVALID');
    expect(txt).toContain(at(sig - 3).toISOString());
    expect(txt).toContain('Close is outside the high–low range');
    expect(txt).toContain('Recovery exhausted (3 waits, 1 refetch; the exchange returned the same data)');
    expect(txt).not.toMatch(/ADX \d/);
  });

  it('old cause names map to the new codes', () => {
    expect(DMI_LEGACY_CAUSES.INVALID_CANDLE).toBe('CANDLE_OHLC_INVALID');
    expect(DMI_LEGACY_CAUSES.SIGNAL_CANDLE_NOT_AVAILABLE).toBe('SIGNAL_CANDLE_MISSING');
  });
});

describe('bounded recovery policy', () => {
  it('recoverable causes are the ones waiting or a refetch can fix', () => {
    for (const c of ['SIGNAL_CANDLE_MISSING', 'SIGNAL_CANDLE_UNFINISHED', 'CANDLE_HISTORY_GAP', 'INDICATOR_WARMUP_INSUFFICIENT', 'CANDLE_OHLC_INVALID', 'NO_CANDLES']) expect(dmiCauseRecoverable(c)).toBe(true);
    for (const c of ['CANDLE_TIMESTAMP_INVALID', 'CANDLE_SOURCE_CHANGED', 'INDICATOR_NON_FINITE', 'INDICATOR_ZERO_RANGE', 'SOURCE_UNRESOLVED']) expect(dmiCauseRecoverable(c)).toBe(false);
  });

  it('refetch backoff 3 s, 6 s, 12 s and at most 4 refetches', () => {
    const t = 1_000_000;
    expect(dmiRecoveryFetchDue(0, null, t)).toBe(true);
    expect([dmiRecoveryFetchDue(1, t, t + 2_999), dmiRecoveryFetchDue(1, t, t + 3_000)]).toEqual([false, true]);
    expect([dmiRecoveryFetchDue(2, t, t + 5_999), dmiRecoveryFetchDue(2, t, t + 6_000)]).toEqual([false, true]);
    expect([dmiRecoveryFetchDue(3, t, t + 11_999), dmiRecoveryFetchDue(3, t, t + 12_000)]).toEqual([false, true]);
    expect(dmiRecoveryFetchDue(DMI_RECOVERY_MAX_FETCHES, t, t + 600_000)).toBe(false);
  });

  it('final outcome: recovered, exhausted, signal expired (same max-age semantics as the wait), not recoverable', () => {
    const close = new Date('2026-12-10T10:35:00Z');
    const o = (p: Partial<Parameters<typeof dmiRecoveryOutcome>[0]>) => dmiRecoveryOutcome({ ok: false, cause: 'SIGNAL_CANDLE_MISSING', waits: 0, fetches: 0, persistent: false, barCloseAt: close, now: new Date(close.getTime() + 46_000), signalMaxAgeSeconds: 120, retryMs: 3_000, ...p });
    expect(o({ ok: true })).toBe('NOT_NEEDED');
    expect(o({ ok: true, waits: 2, fetches: 1 })).toBe('RECOVERED');
    expect(o({})).toBe('CANDLE_RECOVERY_EXHAUSTED');
    expect(o({ cause: 'CANDLE_OHLC_INVALID', persistent: true, now: new Date(close.getTime() + 5_000) })).toBe('CANDLE_RECOVERY_EXHAUSTED');
    expect(o({ signalMaxAgeSeconds: 30, now: new Date(close.getTime() + 27_000) })).toBe('SIGNAL_EXPIRED_DURING_RECOVERY');
    expect(o({ cause: 'INDICATOR_ZERO_RANGE' })).toBe('NOT_RECOVERABLE');
  });
});

describe('v6 conditional ADX/DI boundaries are unchanged (18 / 25, rising ×2, DI gap ≥ 7)', () => {
  const v6 = cond({ conditionalAdxLower: 18, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', minimumDiDifference: 7 });
  it('ADX below 18 skips, 18 to below 25 needs rising and the DI gap, 25 and above passes the ADX condition', () => {
    expect(evaluateDmiRules(v6, 'LONG', rd([17, 17.5, 17.99], 30, 10))).toMatchObject({ pass: false, reason: 'ADX_BELOW_CONDITIONAL_LOWER' });
    expect(evaluateDmiRules(v6, 'LONG', rd([16, 17, 18], 30, 23))).toMatchObject({ pass: true, range: 'CONDITIONAL_RANGE', diResult: 'PASSED' });
    expect(evaluateDmiRules(v6, 'LONG', rd([16, 17, 18], 30, 23.0001))).toMatchObject({ pass: false, reason: 'DI_DIFFERENCE_BELOW_MINIMUM' });
    expect(evaluateDmiRules(v6, 'LONG', rd([20, 19, 24.99], 30, 10))).toMatchObject({ pass: false, reason: 'ADX_NOT_RISING' });
    expect(evaluateDmiRules(v6, 'SHORT', rd([20, 21, 24.99], 30, 10))).toMatchObject({ pass: false, reason: 'DI_DIRECTION_MISMATCH' });
    expect(evaluateDmiRules(v6, 'SHORT', rd([30, 28, 25], 30, 10))).toMatchObject({ pass: true, range: 'AT_OR_ABOVE_UPPER', diRequired: false });
  });
});

/* ───────────────────────── review: convention scope, decimals, independent Wilder DMI ───────────────────────── */

const XAG = JSON.parse(readFileSync(new URL('./fixtures/bitunix_xagusdt_5m_20261210.json', import.meta.url), 'utf8')) as { rows: { time: string; open: string; high: string; low: string; close: string }[] };
const xagCandles = (source: string): Candle[] => XAG.rows.map((r) => ({ openTime: new Date(Number(r.time)), open: r.open, high: r.high, low: r.low, close: r.close, closed: true, source }));
const V6 = cond({ conditionalAdxLower: 18, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', minimumDiDifference: 7 });
const XAG_SIGNAL = new Date('2026-12-10T10:30:00Z');
const xagWindow = (source = 'BITUNIX_PUBLIC') => {
  const w = selectDmiWindow({ candles: xagCandles(source), signalBarOpen: XAG_SIGNAL, intervalMs: 300_000, bars: dmiWindowBars(V6), now: new Date('2026-12-10T10:35:05Z') });
  if (!w.ok) throw new Error(JSON.stringify(w.problem));
  return w;
};

describe('open-is-previous-close is a Bitunix convention only', () => {
  it('the convention follows the candle source: BITUNIX_PUBLIC only', () => {
    expect(candleOpenConventionFor('BITUNIX_PUBLIC')).toBe('BITUNIX_OPEN_IS_PREVIOUS_CLOSE');
    for (const s of ['MEXC_PUBLIC', 'LIGHTER_PUBLIC', 'FIXTURE', '', null, undefined]) expect(candleOpenConventionFor(s)).toBe('STRICT');
  });

  it('the incident window is valid as Bitunix candles and rejected at 22:25 as any other source', () => {
    const w = xagWindow();
    expect(computeDmiReading(w.window, V6, w.prior).ok).toBe(true);
    for (const source of ['MEXC_PUBLIC', 'LIGHTER_PUBLIC', 'FIXTURE']) {
      const o = xagWindow(source);
      expect(computeDmiReading(o.window, V6, o.prior)).toMatchObject({
        ok: false,
        problem: { reason: 'INDICATOR_DATA_INVALID', cause: 'CANDLE_OHLC_INVALID', detail: { rule: 'OPEN_OUTSIDE_RANGE', failingCandleOpen: '2026-12-09T22:25:00.000Z', open: '47.1', high: '47.09', previousClose: '47.1', openConvention: 'STRICT' } }
      });
    }
  });

  it('only the CONSECUTIVE previous close counts: a gap before the candle, or no prior candle, rejects it', () => {
    const w = xagWindow();
    const k = w.window.findIndex((c) => c.openTime.toISOString() === '2026-12-09T22:25:00.000Z');
    // The candle as the FIRST of a window with no prior candle: nothing to verify the open against.
    expect(computeDmiReading(w.window.slice(k), { ...V6, adxRiseCount: 0 }, null)).toMatchObject({ ok: false, problem: { detail: { rule: 'OPEN_OUTSIDE_RANGE', failingCandleOpen: '2026-12-09T22:25:00.000Z', previousClose: null } } });
    // selectDmiWindow never hands over a non-consecutive prior: with 22:20 missing, 22:15 is not used.
    const cs = xagCandles('BITUNIX_PUBLIC').filter((c) => c.openTime.toISOString() !== '2026-12-09T22:20:00.000Z');
    const sel = selectDmiWindow({ candles: cs, signalBarOpen: new Date('2026-12-09T22:25:00Z'), intervalMs: 300_000, bars: 1, now: new Date('2026-12-10T10:35:05Z') });
    expect(sel.ok && sel.prior).toBeNull();
    expect(sel.ok && computeDmiReading(sel.window, { ...V6, diLength: 1, adxSmoothing: 1, adxRiseCount: 0 }, sel.prior)).toMatchObject({ ok: false, problem: { detail: { rule: 'OPEN_OUTSIDE_RANGE', previousClose: null } } });
  });

  it('exact decimal comparison: equal values in different notation match; values a double cannot tell apart do not', () => {
    expect(sameDecimal('47.1', '47.100000000000')).toBe(true);
    expect(sameDecimal('047.10', '47.1')).toBe(true);
    // Both parse to the same IEEE double, but they are different prices.
    expect(Number('45.470000000000000001') === Number('45.47')).toBe(true);
    expect(sameDecimal('45.470000000000000001', '45.47')).toBe(false);
    for (const bad of ['', 'abc', 'NaN', 'Infinity']) expect(sameDecimal(bad, '1')).toBe(false);
    expect(sameDecimal(null, '1')).toBe(false);
    // In the candle check: an open that differs from the previous close in the 18th digit is rejected.
    const c = { open: '45.470000000000000001', high: '45.46', low: '45.40', close: '45.41' };
    expect(checkCandleOhlc(c, '45.47', 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE')).toEqual({ ok: false, rule: 'OPEN_OUTSIDE_RANGE' });
    expect(checkCandleOhlc({ ...c, open: '45.4700' }, '45.47', 'BITUNIX_OPEN_IS_PREVIOUS_CLOSE')).toEqual({ ok: true, openIsPreviousClose: true });
  });
});

/**
 * Independent Wilder DMI (J. Welles Wilder, New Concepts in Technical Trading Systems, 1978), written
 * separately from wilderAdx in the textbook SUM form: TR14 = Σ first 14 TR, then TR14 − TR14/14 + TR;
 * +DI = 100·(+DM14 / TR14); DX = 100·|+DI − −DI| / (+DI + −DI); ADX seed = mean of the first 14 DX,
 * then (ADX·13 + DX) / 14. Same initialization as wilderAdx (first TR uses the second candle and the
 * first candle's close), but a different arithmetic path, so agreement is not by construction.
 */
function textbookDmi(cs: { high: string; low: string; close: string }[], n: number, m: number) {
  const H = cs.map((c) => parseFloat(c.high)), L = cs.map((c) => parseFloat(c.low)), C = cs.map((c) => parseFloat(c.close));
  const tr: number[] = [], pdm: number[] = [], mdm: number[] = [];
  for (let t = 1; t < cs.length; t++) {
    tr.push(Math.max(H[t]! - L[t]!, Math.abs(H[t]! - C[t - 1]!), Math.abs(L[t]! - C[t - 1]!)));
    const up = H[t]! - H[t - 1]!, dn = L[t - 1]! - L[t]!;
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
  }
  let tr14 = tr.slice(0, n).reduce((a, b) => a + b, 0), p14 = pdm.slice(0, n).reduce((a, b) => a + b, 0), m14 = mdm.slice(0, n).reduce((a, b) => a + b, 0);
  const out: { candle: number; tr: number; plusDi: number; minusDi: number; dx: number; adx: number | null }[] = [];
  const dxs: number[] = [];
  let adx: number | null = null;
  for (let k = n - 1; k < tr.length; k++) {
    if (k > n - 1) {
      tr14 = tr14 - tr14 / n + tr[k]!;
      p14 = p14 - p14 / n + pdm[k]!;
      m14 = m14 - m14 / n + mdm[k]!;
    }
    const plusDi = (100 * p14) / tr14, minusDi = (100 * m14) / tr14;
    const dx = (100 * Math.abs(plusDi - minusDi)) / (plusDi + minusDi);
    dxs.push(dx);
    if (dxs.length === m) adx = dxs.reduce((a, b) => a + b, 0) / m;
    else if (dxs.length > m) adx = (adx! * (m - 1) + dx) / m;
    out.push({ candle: k + 1, tr: tr[k]!, plusDi, minusDi, dx, adx: dxs.length >= m ? adx : null });
  }
  return out;
}

describe('ADX/DI against an independent Wilder DMI on the exact incident window', () => {
  const w = xagWindow();
  const r = computeDmiReading(w.window, V6, w.prior);
  const ref = textbookDmi(w.window, 14, 14);

  it('same 170 candles, same initialization: ADX (signal, −1, −2), +DI and −DI agree to 1e-9', () => {
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const tail = ref.slice(-3);
    for (const [k, v] of r.reading.adxSeries.entries()) expect(Math.abs(v - tail[k]!.adx!)).toBeLessThan(1e-9);
    expect(Math.abs(r.reading.plusDi - tail[2]!.plusDi)).toBeLessThan(1e-9);
    expect(Math.abs(r.reading.minusDi - tail[2]!.minusDi)).toBeLessThan(1e-9);
    // And every point of the series, not only the tail.
    const ours = wilderAdx(w.window, 14, 14);
    for (const p of ref) {
      expect(Math.abs(ours[p.candle]!.plusDi! - p.plusDi)).toBeLessThan(1e-9);
      if (p.adx !== null) expect(Math.abs(ours[p.candle]!.adx! - p.adx)).toBeLessThan(1e-9);
    }
    // Recorded values (docs/ADX_ENTRY_FILTER.md): v6 Long passes on these candles.
    expect([r.reading.adx.toFixed(2), r.reading.plusDi.toFixed(2), r.reading.minusDi.toFixed(2)]).toEqual(['22.25', '27.63', '13.77']);
    expect(r.reading.adxSeries[0]! < r.reading.adxSeries[1]! && r.reading.adxSeries[1]! < r.reading.adxSeries[2]!).toBe(true);
    expect(evaluateDmiRules(V6, 'LONG', r.reading)).toMatchObject({ pass: true, range: 'CONDITIONAL_RANGE', risingPassed: true, diResult: 'PASSED' });
  });

  it('first values: DI on the 15th candle (index 14), ADX on the 28th (index 27); the oldest compared ADX has 140 smoothing steps', () => {
    const ours = wilderAdx(w.window, 14, 14);
    expect(ours.findIndex((p) => p.plusDi !== null)).toBe(14);
    expect(ours.findIndex((p) => p.adx !== null)).toBe(27);
    expect(ref[0]!.candle).toBe(14);
    expect(ref.find((p) => p.adx !== null)!.candle).toBe(27);
    // 170 = 14 (DI seed after the first candle) + 14 (ADX seed) + 10 × 14 (stability) + 2 (rises)
    expect(dmiWindowBars(V6)).toBe(170);
    expect(169 - V6.adxRiseCount - 27).toBe(10 * 14);
  });

  it('true range keeps the jump between candles: 09 Dec 22:25 (open = previous close 47.1 above high 47.09) has TR 0.07, not H − L 0.06', () => {
    const k = w.window.findIndex((c) => c.openTime.toISOString() === '2026-12-09T22:25:00.000Z');
    const c = w.window[k]!;
    expect([c.high, c.low, w.window[k - 1]!.close]).toEqual(['47.09', '47.03', '47.1']);
    const p = ref.find((x) => x.candle === k)!;
    expect(p.tr).toBeCloseTo(0.07, 12);
    expect(Number(c.high) - Number(c.low)).toBeCloseTo(0.06, 12);
    // wilderAdx uses the same TR: with a 1-candle DI length its smoothed TR is that candle's TR.
    expect(wilderAdx([w.window[k - 1]!, c], 1, 1)[1]!.trRma).toBeCloseTo(0.07, 12);
  });
});
