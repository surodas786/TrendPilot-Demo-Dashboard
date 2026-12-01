// EMA_UNAVAILABLE causes, the bounded signal-candle wait and the candle-sync cadence (pure).
import { describe, expect, it } from 'vitest';
import { candleSyncDue, classifyEmaUnavailable, EMA_CANDLE_WAIT_SECONDS, emaAtSignalBar, emaCandleWaitAllowed, fixtureCandles, type Candle } from '../src';

const M5 = 5 * 60_000;
const BAR = new Date('2026-12-01T06:00:00Z');
const hist = (end: Date, count: number) => fixtureCandles({ endBarOpen: end, intervalMs: M5, count, endClose: '40', trend: 'DOWN', step: '0.01', tick: '0.001' }).map((c) => ({ ...c, source: 'BITUNIX_PUBLIC' }));
const fail = (cs: Candle[]) => {
  const e = emaAtSignalBar(cs, BAR, M5);
  if (e.ok) throw new Error('expected EMA_UNAVAILABLE');
  return classifyEmaUnavailable({ ema: e, candles: cs, signalBarOpen: BAR, intervalMs: M5 });
};

describe('EMA_UNAVAILABLE causes (only candles at or before the cutoff count)', () => {
  it('distinguishes each cause', () => {
    expect(fail([])).toBe('NO_CANDLE_HISTORY');
    expect(fail(hist(new Date(BAR.getTime() - M5), 300))).toBe('SIGNAL_CANDLE_NOT_STORED');
    expect(fail(hist(new Date(BAR.getTime() - 12 * M5), 300))).toBe('STALE_HISTORY');
    expect(fail(hist(BAR, 150))).toBe('INSUFFICIENT_WARMUP');
    const gap = hist(BAR, 300).filter((c) => c.openTime.getTime() !== BAR.getTime() - 20 * M5);
    expect(fail(gap)).toBe('MISSING_REQUIRED_CANDLE');
    const forming = hist(BAR, 300).map((c) => (c.openTime.getTime() === BAR.getTime() ? { ...c, closed: false } : c));
    expect(fail(forming)).toBe('SIGNAL_CANDLE_FORMING');
    const shifted = hist(new Date(BAR.getTime() - M5), 300).map((c) => ({ ...c, openTime: new Date(c.openTime.getTime() + 1_000) }));
    expect(fail(shifted)).toBe('INVALID_TIMESTAMP_ALIGNMENT');
  });

  it('a later candle never fills a missing signal bar (no look-ahead)', () => {
    const cs = [...hist(new Date(BAR.getTime() - M5), 300), ...hist(new Date(BAR.getTime() + M5), 1)];
    const e = emaAtSignalBar(cs, BAR, M5);
    expect(e.ok).toBe(false);
  });

  it('a gap reports where the consecutive history broke', () => {
    const e = emaAtSignalBar(hist(BAR, 300).filter((c) => c.openTime.getTime() !== BAR.getTime() - 20 * M5), BAR, M5);
    expect(e).toMatchObject({ ok: false, detail: 'INSUFFICIENT_HISTORY', candlesAvailable: 20, brokeAt: new Date(BAR.getTime() - 20 * M5).toISOString() });
  });
});

describe('bounded wait for the signal bar candle', () => {
  const close = new Date(BAR.getTime() + M5);
  const at = (s: number) => new Date(close.getTime() + s * 1000);
  it('only shortly after the close and inside the signal max age', () => {
    expect(emaCandleWaitAllowed({ barCloseAt: close, now: at(3), signalMaxAgeSeconds: 120 })).toBe(true);
    expect(emaCandleWaitAllowed({ barCloseAt: close, now: at(EMA_CANDLE_WAIT_SECONDS), signalMaxAgeSeconds: 120 })).toBe(false);
    expect(emaCandleWaitAllowed({ barCloseAt: close, now: at(9), signalMaxAgeSeconds: 10 })).toBe(false); // next try would be stale
    expect(emaCandleWaitAllowed({ barCloseAt: close, now: at(-1), signalMaxAgeSeconds: 120 })).toBe(false);
  });
});

describe('closed-candle sync cadence', () => {
  it('every 2 s in the first minute after a 5 m boundary, otherwise every 15 s', () => {
    const b = BAR.getTime() + M5;
    expect(candleSyncDue(b + 4_000, b + 2_000)).toBe(true);
    expect(candleSyncDue(b + 3_000, b + 2_000)).toBe(false);
    expect(candleSyncDue(b + 120_000, b + 110_000)).toBe(false);
    expect(candleSyncDue(b + 120_000, b + 105_000)).toBe(true);
  });
});
