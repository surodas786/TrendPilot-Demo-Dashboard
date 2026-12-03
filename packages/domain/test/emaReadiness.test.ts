// EMA_UNAVAILABLE diagnostic categories, candle-sync failure and the operations readiness rule (pure).
import { describe, expect, it } from 'vitest';
import {
  candleSyncFailing,
  classifyEmaUnavailable,
  EMA_CATEGORY_LABELS,
  EMA_CAUSE_CATEGORY,
  emaAtSignalBar,
  emaReadiness,
  fixtureCandles,
  tradingViewAlertTemplate,
  tradingViewPayloadSchema,
  type Candle,
  type EmaUnavailableCause
} from '../src';

const M5 = 5 * 60_000;
const BAR = new Date('2026-12-01T06:00:00Z');
const hist = (end: Date, count: number) => fixtureCandles({ endBarOpen: end, intervalMs: M5, count, endClose: '40', trend: 'DOWN', step: '0.01', tick: '0.001' }).map((c) => ({ ...c, source: 'BITUNIX_PUBLIC' }));
const classify = (cs: Candle[], syncFailing?: boolean) => {
  const e = emaAtSignalBar(cs, BAR, M5);
  if (e.ok) throw new Error('expected EMA_UNAVAILABLE');
  return classifyEmaUnavailable({ ema: e, candles: cs, signalBarOpen: BAR, intervalMs: M5, syncFailing });
};

describe('EMA_UNAVAILABLE categories', () => {
  it('every specific cause maps to one of the six categories, each with a label', () => {
    const causes: EmaUnavailableCause[] = ['NO_CANDLE_HISTORY', 'SIGNAL_CANDLE_NOT_STORED', 'STALE_HISTORY', 'SIGNAL_CANDLE_FORMING', 'MISSING_REQUIRED_CANDLE', 'INSUFFICIENT_WARMUP', 'INVALID_TIMESTAMP_ALIGNMENT', 'CANDLE_SYNC_FAILURE'];
    expect(new Set(causes.map((c) => EMA_CAUSE_CATEGORY[c]))).toEqual(new Set(['NO_HISTORY', 'INSUFFICIENT_HISTORY', 'MISSING_ELIGIBLE_CANDLE', 'STALE_HISTORY', 'ALIGNMENT_ERROR', 'SYNC_FAILURE']));
    expect(Object.values(EMA_CATEGORY_LABELS)).toEqual(['No history', 'Insufficient history', 'Missing eligible candle', 'Stale history', 'Alignment error', 'Sync failure']);
  });

  it('a failing sync explains missing, stale or absent candles, but not a deep gap, a forming candle or misalignment', () => {
    expect(classify([], true)).toBe('CANDLE_SYNC_FAILURE');
    expect(classify(hist(new Date(BAR.getTime() - M5), 300), true)).toBe('CANDLE_SYNC_FAILURE');
    expect(classify(hist(new Date(BAR.getTime() - 12 * M5), 300), true)).toBe('CANDLE_SYNC_FAILURE');
    expect(classify(hist(BAR, 150), true)).toBe('INSUFFICIENT_WARMUP');
    expect(classify(hist(BAR, 300).filter((c) => c.openTime.getTime() !== BAR.getTime() - 20 * M5), true)).toBe('MISSING_REQUIRED_CANDLE');
    // Without evidence of a failing sync nothing changes.
    expect(classify(hist(new Date(BAR.getTime() - M5), 300), false)).toBe('SIGNAL_CANDLE_NOT_STORED');
  });

  it('the sync counts as failing only when its last recorded error is newer than its last success, as of the evaluation', () => {
    const at = new Date('2026-12-01T06:05:03Z');
    expect(candleSyncFailing(null, at)).toBe(false);
    expect(candleSyncFailing({ lastSuccessAt: '2026-12-01T06:00:00Z' }, at)).toBe(false);
    expect(candleSyncFailing({ lastSuccessAt: '2026-12-01T06:00:00Z', lastError: 'HTTP 503', lastErrorAt: '2026-12-01T06:04:00Z' }, at)).toBe(true);
    expect(candleSyncFailing({ lastError: 'HTTP 503', lastErrorAt: '2026-12-01T06:04:00Z' }, at)).toBe(true);
    expect(candleSyncFailing({ lastSuccessAt: '2026-12-01T06:04:30Z', lastError: 'HTTP 503', lastErrorAt: '2026-12-01T06:04:00Z' }, at)).toBe(false);
    // An error recorded after the evaluation is not evidence about it (no look-ahead).
    expect(candleSyncFailing({ lastSuccessAt: '2026-12-01T06:00:00Z', lastError: 'HTTP 503', lastErrorAt: '2026-12-01T06:06:00Z' }, at)).toBe(false);
  });
});

describe('EMA 200 readiness (Admin → Market Data Feed)', () => {
  const expectedOpen = BAR;
  it('ready with 200+ consecutive closed candles through the expected bar, or one bar behind while it is published', () => {
    expect(emaReadiness({ candles: hist(BAR, 300), expectedOpen, intervalMs: M5 })).toMatchObject({ state: 'READY', consecutive: 300, behindBars: 0, gapAt: null });
    expect(emaReadiness({ candles: hist(new Date(BAR.getTime() - M5), 300), expectedOpen, intervalMs: M5 })).toMatchObject({ state: 'READY', behindBars: 1 });
  });

  it('no, insufficient, stale and failing history are told apart; a forming or future candle never counts', () => {
    expect(emaReadiness({ candles: [], expectedOpen, intervalMs: M5 }).state).toBe('NO_HISTORY');
    expect(emaReadiness({ candles: [], expectedOpen, intervalMs: M5, syncFailing: true }).state).toBe('SYNC_FAILURE');
    expect(emaReadiness({ candles: hist(BAR, 150), expectedOpen, intervalMs: M5 })).toMatchObject({ state: 'INSUFFICIENT_HISTORY', consecutive: 150 });
    const gap = hist(BAR, 300).filter((c) => c.openTime.getTime() !== BAR.getTime() - 20 * M5);
    expect(emaReadiness({ candles: gap, expectedOpen, intervalMs: M5 })).toMatchObject({ state: 'INSUFFICIENT_HISTORY', consecutive: 20, gapAt: new Date(BAR.getTime() - 20 * M5).toISOString() });
    expect(emaReadiness({ candles: hist(new Date(BAR.getTime() - 12 * M5), 300), expectedOpen, intervalMs: M5 })).toMatchObject({ state: 'STALE_HISTORY', behindBars: 12 });
    expect(emaReadiness({ candles: hist(new Date(BAR.getTime() - 12 * M5), 300), expectedOpen, intervalMs: M5, syncFailing: true }).state).toBe('SYNC_FAILURE');
    const forming = hist(BAR, 300).map((c) => (c.openTime.getTime() === BAR.getTime() ? { ...c, closed: false } : c));
    expect(emaReadiness({ candles: forming, expectedOpen, intervalMs: M5 })).toMatchObject({ latestOpen: new Date(BAR.getTime() - M5).toISOString(), behindBars: 1 });
    const future = [...hist(new Date(BAR.getTime() - 12 * M5), 300), ...hist(new Date(BAR.getTime() + M5), 1)];
    expect(emaReadiness({ candles: future, expectedOpen, intervalMs: M5 }).state).toBe('STALE_HISTORY');
  });
});

describe('Admin alert templates pass the real webhook validator', () => {
  const fill = (tpl: string) =>
    JSON.parse(
      tpl
        .replace('{{exchange}}', 'BITUNIX')
        .replace('{{ticker}}', 'XAUUSDT.P')
        .replace('{{interval}}', '5')
        .replace('{{time}}', '2026-12-01T06:00:00Z')
        .replace('{{timenow}}', '2026-12-01T06:05:02Z')
        .replace('{{close}}', '2650.5')
    );
  it('Supertrend and Hull bullish/bearish messages parse; a Hull message without a real strategy ID is refused', () => {
    for (const a of ['BULLISH_FLIP', 'BEARISH_FLIP'] as const) {
      const st = tradingViewPayloadSchema.safeParse(fill(tradingViewAlertTemplate(a)));
      expect(st.success).toBe(true);
      expect(st.data).not.toHaveProperty('strategy_id');
      const hull = tradingViewPayloadSchema.safeParse(fill(tradingViewAlertTemplate(a, { id: '7b0d3c5e-2f4a-4e8b-9c1d-0a2b3c4d5e6f', signalGenerator: 'HULL_SUITE' })));
      expect(hull.success).toBe(true);
      expect(hull.data).toMatchObject({ action: a, strategy_id: '7b0d3c5e-2f4a-4e8b-9c1d-0a2b3c4d5e6f', signal_generator: 'HULL_SUITE' });
      // The placeholder shown before any Hull package exists is not copyable for this reason.
      expect(tradingViewPayloadSchema.safeParse(fill(tradingViewAlertTemplate(a, { id: '<strategy_id of your Hull package>', signalGenerator: 'HULL_SUITE' }))).success).toBe(false);
    }
  });
});
