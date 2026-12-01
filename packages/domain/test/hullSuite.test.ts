// Hull Suite by InSilico: version settings, alert payload fields and strategy-aware streams (pure functions).
import { describe, expect, it } from 'vitest';
import {
  hullEffectiveLength,
  hullVersionDraftSchema,
  packageCreateSchema,
  PAPER_TEMPLATE,
  parseWith,
  strategyStreamKey,
  strategyVersionDraftSchema,
  streamKey,
  tradingViewPayloadSchema,
  versionDraftSchemaFor
} from '../src';

const PAIR = '5a9f3b2c-0000-4000-8000-000000000001';
const PKG = '7c1e0d4a-0000-4000-8000-0000000000aa';
const { atrLength: _l, atrFactor: _f, ...COMMON } = PAPER_TEMPLATE;
const hull = (o: Record<string, unknown> = {}) => ({ ...COMMON, hullVariation: 'HMA', hullSource: 'close', hullLength: 55, hullLengthMultiplier: '1', instrumentIds: [PAIR], ...o });

describe('Hull Suite version settings', () => {
  it('accepts every variation and TradingView price source; records higher timeframe as off', () => {
    for (const hullVariation of ['HMA', 'THMA', 'EHMA'])
      for (const hullSource of ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4']) {
        const r = parseWith(hullVersionDraftSchema, hull({ hullVariation, hullSource }));
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.value.hullUseHigherTimeframe).toBe(false);
      }
  });

  it('refuses higher-timeframe Hull, unknown variations, ATR inputs and too-short effective lengths', () => {
    expect(parseWith(hullVersionDraftSchema, hull({ hullUseHigherTimeframe: true })).ok).toBe(false);
    expect(parseWith(hullVersionDraftSchema, hull({ hullVariation: 'Hma' })).ok).toBe(false);
    expect(parseWith(hullVersionDraftSchema, hull({ atrLength: 10 })).ok).toBe(false);
    expect(parseWith(hullVersionDraftSchema, hull({ hullLength: 3, hullLengthMultiplier: '0.5' })).ok).toBe(false); // int(1.5) = 1
    expect(parseWith(strategyVersionDraftSchema, hull()).ok).toBe(false); // a Supertrend version has no Hull inputs
  });

  it('effective length is int(length × multiplier), as the indicator computes it', () => {
    expect(hullEffectiveLength(55, '1')).toBe(55);
    expect(hullEffectiveLength(55, '1.5')).toBe(82);
    expect(hullEffectiveLength(9, '0.5')).toBe(4);
  });

  it('a package defaults to Supertrend; the draft schema follows the generator', () => {
    const p = parseWith(packageCreateSchema, { name: 'Legacy' });
    expect(p.ok && p.value.signalGenerator).toBe('SUPERTREND');
    expect(parseWith(versionDraftSchemaFor('SUPERTREND'), { ...PAPER_TEMPLATE, instrumentIds: [PAIR] }).ok).toBe(true);
    expect(parseWith(versionDraftSchemaFor('HULL_SUITE'), hull()).ok).toBe(true);
    expect(parseWith(versionDraftSchemaFor('HULL_SUITE'), { ...PAPER_TEMPLATE, instrumentIds: [PAIR] }).ok).toBe(false);
  });
});

describe('alert payload and streams', () => {
  const base = { action: 'BULLISH_FLIP', source_exchange: 'MEXC', source_symbol: 'BTCUSDT.P', interval: '15', bar_open_utc: '2026-11-08T09:15:00Z', alert_fired_utc: '2026-11-08T09:30:01Z', reference_price: '65000.5' };

  it('the original seven-field message stays valid; strategy_id and signal_generator are optional and checked', () => {
    expect(tradingViewPayloadSchema.safeParse(base).success).toBe(true);
    expect(tradingViewPayloadSchema.safeParse({ ...base, strategy_id: PKG, signal_generator: 'HULL_SUITE' }).success).toBe(true);
    expect(tradingViewPayloadSchema.safeParse({ ...base, strategy_id: 'not-a-uuid' }).success).toBe(false);
    expect(tradingViewPayloadSchema.safeParse({ ...base, signal_generator: 'HULL' }).success).toBe(false);
    expect(tradingViewPayloadSchema.safeParse({ ...base, hull_length: '55' }).success).toBe(false); // still strict
  });

  it('Supertrend keeps the original stream; each Hull strategy has its own', () => {
    expect(strategyStreamKey('MEXC', 'BTCUSDT.P', '15', 'SUPERTREND', PKG)).toBe(streamKey('MEXC', 'BTCUSDT.P', '15'));
    expect(strategyStreamKey('MEXC', 'BTCUSDT.P', '15', 'HULL_SUITE', PKG)).toBe(`MEXC|BTCUSDT.P|15|HULL_SUITE|${PKG}`);
  });
});
