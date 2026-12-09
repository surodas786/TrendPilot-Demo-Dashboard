import { describe, expect, it } from 'vitest';
import {
  ADX_DEFAULTS,
  ADX_INITIAL_STATE,
  adxConfigHash,
  adxFirstValueIndex,
  adxFreshFloor,
  adxObservedOnTime,
  adxSettingsOf,
  adxSettingsSchema,
  adxWarmupBars,
  evaluateAdxGate,
  evaluatePaperEntry,
  stepAdxState,
  strategyVersionDraftSchema,
  wilderAdx,
  type AdxMachineState,
  type AdxSettings,
  type AdxStateView
} from '../src';

/* ───────────── independent reference: Wilder's original running-SUM smoothing ───────────── */

/**
 * Written separately from wilderAdx, the way Wilder's book does it: smoothed TR/DM are running sums
 * (first = sum of the first n values; then S = S − S/n + x), DI = 100·S(DM)/S(TR) (the sum/mean scale
 * cancels), DX per bar, first ADX = mean of the first m DX values, then ADX = (ADX·(m−1) + DX)/m.
 * Identical candles and initialisation; arithmetic is ordered differently.
 */
function referenceAdx(c: { high: number; low: number; close: number }[], n: number, m: number): (number | null)[] {
  const out: (number | null)[] = c.map(() => null);
  const tr: number[] = [], pdm: number[] = [], mdm: number[] = [];
  for (let t = 1; t < c.length; t++) {
    const up = c[t]!.high - c[t - 1]!.high;
    const dn = c[t - 1]!.low - c[t]!.low;
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(c[t]!.high - c[t]!.low, Math.abs(c[t]!.high - c[t - 1]!.close), Math.abs(c[t]!.low - c[t - 1]!.close)));
  }
  let sTr = 0, sP = 0, sM = 0;
  const dx: number[] = [];
  for (let k = 0; k < tr.length; k++) {
    if (k < n) {
      sTr += tr[k]!; sP += pdm[k]!; sM += mdm[k]!;
      if (k < n - 1) continue;
    } else {
      sTr = sTr - sTr / n + tr[k]!; sP = sP - sP / n + pdm[k]!; sM = sM - sM / n + mdm[k]!;
    }
    const pdi = sTr === 0 ? 0 : (100 * sP) / sTr;
    const mdi = sTr === 0 ? 0 : (100 * sM) / sTr;
    dx.push(pdi + mdi === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / (pdi + mdi));
  }
  let adx = 0;
  for (let j = 0; j < dx.length; j++) {
    const candleIndex = j + n; // dx[0] belongs to candle n
    if (j < m - 1) continue;
    adx = j === m - 1 ? dx.slice(0, m).reduce((a, b) => a + b, 0) / m : (adx * (m - 1) + dx[j]!) / m;
    out[candleIndex] = adx;
  }
  return out;
}

/** Deterministic pseudo-random OHLC walk (LCG; no Math.random). */
function walk(count: number, seed = 7): { high: string; low: string; close: string }[] {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  let close = 100;
  const out = [];
  for (let i = 0; i < count; i++) {
    const open = close;
    close = Math.max(1, open + (rnd() - 0.48) * 2);
    const high = Math.max(open, close) + rnd();
    const low = Math.min(open, close) - rnd();
    out.push({ high: high.toFixed(6), low: low.toFixed(6), close: close.toFixed(6) });
  }
  return out;
}

const num = (c: { high: string; low: string; close: string }[]) => c.map((k) => ({ high: Number(k.high), low: Number(k.low), close: Number(k.close) }));

describe('Wilder ADX calculation', () => {
  it('matches an independent Wilder (running-sum) implementation within 1e-9 for several period pairs', () => {
    const candles = walk(400);
    for (const [n, m] of [[14, 14], [10, 20], [20, 7], [2, 2], [30, 30]] as const) {
      const a = wilderAdx(candles, n, m);
      const b = referenceAdx(num(candles), n, m);
      for (let i = 0; i < candles.length; i++) {
        if (b[i] === null) expect(a[i]!.adx).toBeNull();
        else expect(Math.abs(a[i]!.adx! - b[i]!)).toBeLessThan(1e-9);
      }
    }
  });

  it('starts exactly at index diLength + adxSmoothing − 1 (first candle has no TR/DM); never a zero placeholder before', () => {
    const candles = walk(60);
    const s = wilderAdx(candles, 14, 14);
    const first = s.findIndex((p) => p.adx !== null);
    expect(first).toBe(adxFirstValueIndex(14, 14));
    expect(first).toBe(27);
    expect(s.slice(0, 14).every((p) => p.plusDi === null)).toBe(true);
    expect(s[14]!.plusDi).not.toBeNull();
    // Fewer candles than the boundary: no value at all (not 0).
    expect(wilderAdx(candles.slice(0, 27), 14, 14).every((p) => p.adx === null)).toBe(true);
  });

  it('a fully flat window gives finite zero strength (no NaN, no infinity, no pass)', () => {
    const flat = Array.from({ length: 120 }, () => ({ high: '50', low: '50', close: '50' }));
    const s = wilderAdx(flat, 14, 14);
    const vals = s.filter((p) => p.adx !== null).map((p) => p.adx!);
    expect(vals.length).toBe(120 - 27);
    expect(vals.every((v) => v === 0)).toBe(true);
    expect(s.every((p) => [p.plusDi, p.minusDi, p.dx, p.adx].every((v) => v === null || Number.isFinite(v)))).toBe(true);
  });

  it('equal directional moves count for neither side; results stay finite and deterministic', () => {
    // Every bar expands equally up and down (inside → outside bars): upMove == downMove → both DM 0.
    const c = Array.from({ length: 80 }, (_, i) => ({ high: String(100 + (i % 2)), low: String(100 - (i % 2)), close: '100' }));
    const a = wilderAdx(c, 14, 14);
    const b = wilderAdx(c, 14, 14);
    expect(a).toEqual(b);
    expect(a.every((p) => p.adx === null || (Number.isFinite(p.adx) && p.adx >= 0 && p.adx <= 100))).toBe(true);
  });

  it('a steady trend gives high ADX and +DI above −DI (strength only; direction is not used by the gate)', () => {
    const up = Array.from({ length: 150 }, (_, i) => ({ high: String(1001 + 10 * i), low: String(989 + 10 * i), close: String(1000 + 10 * i) }));
    const p = wilderAdx(up, 14, 14).at(-1)!;
    expect(p.adx!).toBeGreaterThan(90);
    expect(p.plusDi!).toBeGreaterThan(p.minusDi!);
  });

  it('warm-up covers both smoothing stages plus stability history (ADX(14,14) needs 112, not 14)', () => {
    expect(adxWarmupBars(14, 14)).toBe(112);
    expect(adxWarmupBars(30, 30)).toBe(240); // inside the feed's 300-bar backfill
    expect(adxWarmupBars(14, 14)).toBeGreaterThan(adxFirstValueIndex(14, 14));
  });
});

/* ───────────────────────── state machine ───────────────────────── */

const cfg = { activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2 };
const run = (values: number[], s: AdxMachineState = ADX_INITIAL_STATE) => {
  const out: AdxMachineState[] = [];
  for (const v of values) out.push((s = stepAdxState(s, v, cfg)));
  return out;
};

describe('entry-permission state machine', () => {
  it('follows the documented default example (18, 26, 27, 23, 20, 19, 26, 24)', () => {
    const r = run([18, 26, 27, 23, 20, 19, 26, 24]);
    expect(r.map((s) => s.permission)).toEqual(['BLOCKED', 'BLOCKED', 'ALLOWED', 'ALLOWED', 'ALLOWED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
    expect(r.map((s) => s.confirmations)).toEqual([0, 1, 0, 0, 0, 0, 1, 0]);
    expect(r[1]!.reason).toBe('ADX_CONFIRMATION_PENDING');
    expect(r[3]!.reason).toBe('ADX_ENTRY_ALLOWED'); // 23 while allowed is not "below activation"
    expect(r[5]!.reason).toBe('ADX_BELOW_BLOCKING_THRESHOLD');
    expect(r[7]!.reason).toBe('ADX_BELOW_ACTIVATION'); // sequence reset
  });

  it('activation includes equality; blocking excludes it; between thresholds never activates', () => {
    expect(run([25, 25]).at(-1)!.permission).toBe('ALLOWED');
    expect(run([24.99, 25]).at(-1)!.confirmations).toBe(1);
    const allowed = run([30, 30]).at(-1)!;
    expect(stepAdxState(allowed, 20, cfg).permission).toBe('ALLOWED');
    expect(stepAdxState(allowed, 19.99, cfg).permission).toBe('BLOCKED');
    expect(run([22, 23, 24, 22]).every((s) => s.permission === 'BLOCKED' && s.confirmations === 0)).toBe(true);
  });

  it('a drop below activation before completion resets the counter', () => {
    const c3 = { ...cfg, confirmationBars: 3 };
    let s = ADX_INITIAL_STATE;
    for (const v of [26, 27]) s = stepAdxState(s, v, c3);
    expect(s.confirmations).toBe(2);
    s = stepAdxState(s, 24, c3);
    expect(s).toMatchObject({ permission: 'BLOCKED', confirmations: 0 });
    for (const v of [26, 26]) s = stepAdxState(s, v, c3);
    expect(s.permission).toBe('BLOCKED');
    expect(stepAdxState(s, 26, c3).permission).toBe('ALLOWED');
  });

  it('confirmation count 1 allows on the first qualifying candle', () => {
    expect(stepAdxState(ADX_INITIAL_STATE, 25, { ...cfg, confirmationBars: 1 }).permission).toBe('ALLOWED');
  });
});

/* ───────────────────────── timing ───────────────────────── */

describe('freshness by timeframe', () => {
  const M5 = 300_000;
  const M15 = 900_000;
  it('the newest closed bar may trail by one only within the publication grace; scales with the timeframe', () => {
    const at = (iso: string) => new Date(iso);
    // 10:15:30 (5m): newest closed bar opened 10:10; within the 120 s grace the 10:05 bar is still acceptable.
    expect(adxFreshFloor(at('2030-01-01T10:15:30Z'), M5)).toBe(Date.parse('2030-01-01T10:05:00Z'));
    expect(adxFreshFloor(at('2030-01-01T10:17:30Z'), M5)).toBe(Date.parse('2030-01-01T10:10:00Z'));
    // 15m: at 10:16 the newest closed bar is 10:00 (closed 10:15) — an hour strategy's bar is naturally older.
    expect(adxFreshFloor(at('2030-01-01T10:16:00Z'), M15)).toBe(Date.parse('2030-01-01T09:45:00Z'));
    expect(adxFreshFloor(at('2030-01-01T10:20:00Z'), M15)).toBe(Date.parse('2030-01-01T10:00:00Z'));
  });
  it('a candle processed more than the grace (120 s) after its close is not observed on time', () => {
    const open = Date.parse('2030-01-01T10:00:00Z');
    expect(adxObservedOnTime(open, M5, new Date(open + M5 + 3_000))).toBe(true);
    expect(adxObservedOnTime(open, M5, new Date(open + M5 + 120_000))).toBe(true);
    expect(adxObservedOnTime(open, M5, new Date(open + M5 + 121_000))).toBe(false);
    expect(adxObservedOnTime(open, M15, new Date(open + M15 + M15))).toBe(false);
  });
});

/* ───────────────────────── settings ───────────────────────── */

/** What an older (pre-0044) client sends: enabled only, no mode → LEGACY_HYSTERESIS. */
const validInput = { enabled: true, diLength: 14, adxSmoothing: 14, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2, timeframeMode: 'STRATEGY' } as const;
const valid: AdxSettings = adxSettingsSchema.parse(validInput);

describe('ADX settings validation', () => {
  it('defaults are off with 14/14/25/20/2 and the strategy timeframe', () => {
    expect(ADX_DEFAULTS).toMatchObject({ enabled: false, diLength: 14, adxSmoothing: 14, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2, timeframeMode: 'STRATEGY' });
  });

  it('a draft without adxFilter (older clients) is ADX off; EMA is untouched and independent', () => {
    const d = strategyVersionDraftSchema.parse({ timeframe: '15m', permittedDirections: 'BOTH', emaFilter: 'EMA200', oppositePolicy: 'KEEP_OPEN', signalMaxAgeSeconds: 120, maxPriceDeviationPct: '0.5', instrumentIds: ['00000000-0000-4000-8000-000000000001'], atrLength: 10, atrFactor: '3' });
    expect(d.adxFilter.enabled).toBe(false);
    expect(d.emaFilter).toBe('EMA200');
  });

  it('rejects contradictory thresholds, non-finite numbers, wrong types and out-of-range values', () => {
    const bad = (patch: Record<string, unknown>) => adxSettingsSchema.safeParse({ ...validInput, ...patch }).success;
    expect(bad({})).toBe(true);
    expect(bad({ blockingThreshold: 25 })).toBe(false); // must be strictly below
    expect(bad({ blockingThreshold: 30 })).toBe(false);
    expect(bad({ activationThreshold: Number.NaN })).toBe(false);
    expect(bad({ activationThreshold: Number.POSITIVE_INFINITY })).toBe(false);
    expect(bad({ activationThreshold: '25' })).toBe(false);
    expect(bad({ activationThreshold: 101 })).toBe(false);
    expect(bad({ blockingThreshold: -1 })).toBe(false);
    expect(bad({ diLength: 1 })).toBe(false);
    expect(bad({ diLength: 31 })).toBe(false);
    expect(bad({ diLength: 14.5 })).toBe(false);
    expect(bad({ confirmationBars: 0 })).toBe(false);
    expect(bad({ enabled: 'yes' })).toBe(false);
    expect(bad({ timeframeMode: '1h' })).toBe(false);
    expect(bad({ extra: 1 })).toBe(false);
  });

  it('invalid values are rejected also while disabled (never silently replaced by defaults)', () => {
    expect(adxSettingsSchema.safeParse({ ...validInput, enabled: false, blockingThreshold: 40 }).success).toBe(false);
    expect(adxSettingsSchema.safeParse({ ...validInput, enabled: false, activationThreshold: 30, blockingThreshold: 18 }).success).toBe(true);
  });

  it('unreadable stored configuration behaves as disabled', () => {
    expect(adxSettingsOf(undefined).enabled).toBe(false);
    expect(adxSettingsOf({ enabled: true }).enabled).toBe(false);
  });
});

/* ───────────────────────── gate ───────────────────────── */

describe('ADX entry gate', () => {
  const M15 = 900_000;
  const now = new Date('2030-01-07T09:30:04Z');
  const bar = new Date('2030-01-07T09:15:00Z');
  const hash = 'h1';
  const state = (patch: Partial<AdxStateView> = {}): AdxStateView => ({ configHash: hash, permission: 'ALLOWED', confirmations: 0, readiness: 'READY', reason: 'ADX_ENTRY_ALLOWED', readinessCause: null, lastCandleOpen: bar, lastAdx: '23.000000', lastPlusDi: '30', lastMinusDi: '10', source: 'FIXTURE', updatedAt: now, ...patch });
  const gate = (st: AdxStateView | null, s: AdxSettings = valid, requiredOpen: Date | null = bar, at = now) => evaluateAdxGate({ settings: s, state: st, configHash: hash, now: at, intervalMs: M15, requiredOpen, context: {} });

  it('disabled: passes without any state (no data dependency)', () => {
    expect(gate(null, { ...valid, enabled: false })).toMatchObject({ pass: true, reason: 'ADX_DISABLED' });
  });
  it('ALLOWED with ADX 23 (between thresholds) is allowed, not "below activation"', () => {
    expect(gate(state())).toMatchObject({ pass: true, reason: 'ADX_ENTRY_ALLOWED' });
  });
  it('blocked reasons: pending 1/2, below activation, below blocking', () => {
    const p = gate(state({ permission: 'BLOCKED', confirmations: 1, reason: 'ADX_CONFIRMATION_PENDING', lastAdx: '26' }));
    expect(p).toMatchObject({ pass: false, reason: 'ADX_CONFIRMATION_PENDING' });
    expect(p.detail.confirmation).toBe('1/2');
    expect(gate(state({ permission: 'BLOCKED', reason: 'ADX_BELOW_ACTIVATION', lastAdx: '18' })).reason).toBe('ADX_BELOW_ACTIVATION');
    expect(gate(state({ permission: 'BLOCKED', reason: 'ADX_BELOW_BLOCKING_THRESHOLD', lastAdx: '19' })).reason).toBe('ADX_BELOW_BLOCKING_THRESHOLD');
  });
  it('missing, foreign-revision, warming, stale and unprocessed-signal-bar state all block with a data reason', () => {
    expect(gate(null).reason).toBe('ADX_DATA_UNAVAILABLE');
    expect(gate(state({ configHash: 'other' })).reason).toBe('ADX_DATA_UNAVAILABLE');
    expect(gate(state({ readiness: 'WARMING_UP', readinessCause: 'INSUFFICIENT_HISTORY' })).reason).toBe('ADX_WARMING_UP');
    expect(gate(state({ readiness: 'UNAVAILABLE', readinessCause: 'STALE' })).reason).toBe('ADX_DATA_STALE');
    expect(gate(state({ readiness: 'UNAVAILABLE', readinessCause: 'GAP' })).reason).toBe('ADX_DATA_UNAVAILABLE');
    const before = gate(state({ lastCandleOpen: new Date(bar.getTime() - M15) }));
    expect(before).toMatchObject({ pass: false, reason: 'ADX_DATA_UNAVAILABLE' });
    expect(before.detail.cause).toBe('SIGNAL_CANDLE_NOT_PROCESSED');
    // A recheck an hour later on the same state: not current any more.
    expect(gate(state(), valid, null, new Date(now.getTime() + 3_600_000)).reason).toBe('ADX_DATA_STALE');
  });

  it('the paper entry evaluation requires each enabled filter independently and records both', () => {
    const base = {
      side: 'LONG' as const,
      settings: { orderCostUsdt: '100', leverage: 10, marginMode: 'ISOLATED' as const, stop: { type: 'PERCENT', value: '1.5', basis: 'MARK' } as never, takeProfitLong: { mode: 'OFF', levels: [] } as never, takeProfitShort: { mode: 'OFF', levels: [] } as never, trailingLong: { enabled: false } as never, trailingShort: { enabled: false } as never, risk: { maxSpreadPct: null, maxPriceDeviationPct: null } as never },
      version: { emaFilter: 'OFF' as const, maxPriceDeviationPct: '0.5' },
      referencePrice: '100',
      quote: { bid: '99.95', ask: '100.05', mark: '100', asOf: now },
      ema: null,
      spec: { contractMultiplier: '0.001', qtyStep: '1', minQty: '1', maxQty: '1000000', priceTick: '0.01', takerFeeRate: '0.0006' } as never,
      account: { availableUsdt: '10000' },
      exposure: { openPositionInScope: false, unresolvedIntentInScope: false, openPositionsForOwner: 0 },
      now
    };
    const blocked = evaluatePaperEntry({ ...base, adx: gate(state({ permission: 'BLOCKED', reason: 'ADX_BELOW_ACTIVATION', lastAdx: '10' })) });
    expect(blocked).toMatchObject({ ok: false, reason: 'ADX_BELOW_ACTIVATION' });
    // EMA on and failing: EMA reason wins its own check, ADX result still recorded; ADX allowed never overrides EMA.
    const emaFail = evaluatePaperEntry({ ...base, version: { emaFilter: 'EMA200', maxPriceDeviationPct: '0.5' }, adx: gate(state()) });
    expect(emaFail).toMatchObject({ ok: false, reason: 'EMA_UNAVAILABLE' });
    expect((emaFail as { detail: Record<string, unknown> }).detail.adx).toBeTruthy();
  });

  it('the context hash changes with version, contract, source, timeframe, any parameter or the revision time', () => {
    const b = { strategyVersionId: 'v', instrumentId: 'i', source: 'BITUNIX_PUBLIC', interval: '5', settings: valid, effectiveFrom: new Date(0) };
    const h = adxConfigHash(b);
    expect(adxConfigHash({ ...b, interval: '15' })).not.toBe(h);
    expect(adxConfigHash({ ...b, source: 'MEXC_PUBLIC' })).not.toBe(h);
    expect(adxConfigHash({ ...b, instrumentId: 'j' })).not.toBe(h);
    expect(adxConfigHash({ ...b, strategyVersionId: 'w' })).not.toBe(h);
    expect(adxConfigHash({ ...b, settings: { ...valid, confirmationBars: 3 } })).not.toBe(h);
    expect(adxConfigHash({ ...b, effectiveFrom: new Date(1) })).not.toBe(h);
    expect(adxConfigHash({ ...b })).toBe(h);
  });
});
