// Maker-first execution rules (pure): settings validation, book validation, book-side selection and
// tick rounding, the reference price, depth-based fallback guard, take-profit leg allocation with
// rounding residue and minimums, already-executable targets, and maker / taker classification.
import { describe, expect, it } from 'vitest';
import {
  adverseDeviationPct,
  bookIssue,
  EMPTY_RISK,
  entryReferencePrice,
  executableEstimate,
  EXECUTION_MARKET,
  executionOf,
  executionSettingsSchema,
  fallbackDecision,
  liquidityOf,
  makerEntryPrice,
  normalizeBook,
  orderBlockSettingsSchema,
  planTargetLegs,
  shouldReprice,
  summarizeFills,
  targetExecutable,
  type OrderBook
} from '../src';

const NOW = 1_800_000_000_000;
const book = (bids: [string, string][], asks: [string, string][], at = NOW): OrderBook => ({ exchange: 'BITUNIX', symbol: 'BTCUSDT', bids: bids.map(([price, qty]) => ({ price, qty })), asks: asks.map(([price, qty]) => ({ price, qty })), exchangeTimeMs: null, receivedAtMs: at });
const B = book(
  [
    ['63999.9', '0.5'],
    ['63999.5', '1'],
    ['63998', '2']
  ],
  [
    ['64000.1', '0.4'],
    ['64000.5', '1'],
    ['64003', '2']
  ]
);
const maker = (o: Partial<typeof EXECUTION_MARKET.entry> = {}) => ({ ...EXECUTION_MARKET, entry: { mode: 'MAKER_FIRST' as const, makerWaitSeconds: 30, maxAdverseDeviationPct: '0.1', repricing: { enabled: false, intervalSeconds: null, maxAttempts: null }, ...o } });

describe('settings', () => {
  it('market is the default; stored null / garbage reads as market (existing blocks unchanged)', () => {
    expect(executionOf(null)).toEqual(EXECUTION_MARKET);
    expect(executionOf(undefined)).toEqual(EXECUTION_MARKET);
    expect(executionOf({ entry: { mode: 'BOGUS' } })).toEqual(EXECUTION_MARKET);
  });

  it('maker-first needs a bounded waiting period and deviation; repricing is off unless configured', () => {
    expect(executionSettingsSchema.safeParse(maker()).success).toBe(true);
    const issues = (v: unknown) => (executionSettingsSchema.safeParse(v).error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`);
    expect(issues(maker({ makerWaitSeconds: null }))).toEqual(['entry.makerWaitSeconds: Enter the maker waiting period (seconds).']);
    expect(issues(maker({ makerWaitSeconds: 2 }))[0]).toMatch(/5 to 300 seconds/);
    expect(issues(maker({ maxAdverseDeviationPct: '3' }))[0]).toMatch(/0.01% to 2%/);
    expect(issues(maker({ maxAdverseDeviationPct: null }))[0]).toMatch(/maximum adverse/);
    expect(issues(maker({ repricing: { enabled: true, intervalSeconds: 30, maxAttempts: 2 } }))[0]).toMatch(/shorter than the waiting period/);
    expect(issues(maker({ repricing: { enabled: true, intervalSeconds: 10, maxAttempts: 9 } }))[0]).toMatch(/1 to 5 attempts/);
    expect(issues(maker({ repricing: { enabled: false, intervalSeconds: 10, maxAttempts: null } }))[0]).toMatch(/Clear the repricing values/);
    expect(issues({ ...EXECUTION_MARKET, entry: { ...EXECUTION_MARKET.entry, makerWaitSeconds: 30 } })[0]).toMatch(/Clear the maker entry values/);
  });

  it('order block settings accept the field optionally (older clients omit it)', () => {
    const base = {
      strategyVersionId: '00000000-0000-4000-8000-000000000001',
      direction: 'BOTH',
      orderCostUsdt: '20',
      leverage: 10,
      marginMode: 'ISOLATED',
      stop: { type: 'PERCENT', value: '1.5', basis: 'MARK' },
      takeProfitLong: { mode: 'OFF', levels: [] },
      takeProfitShort: { mode: 'OFF', levels: [] },
      trailingLong: { enabled: false, activationPct: null, distancePct: null, closePct: null, targetClose: null, basis: 'MARK' },
      trailingShort: { enabled: false, activationPct: null, distancePct: null, closePct: null, targetClose: null, basis: 'MARK' },
      weekdays: ['MON'],
      allowAdds: false,
      maxAdds: null,
      risk: EMPTY_RISK
    };
    expect(orderBlockSettingsSchema.safeParse(base).success).toBe(true);
    expect(orderBlockSettingsSchema.safeParse({ ...base, execution: { ...maker(), takeProfit: { mode: 'MAKER_LIMIT' } } }).success).toBe(true);
    expect(orderBlockSettingsSchema.safeParse({ ...base, execution: maker({ makerWaitSeconds: 1 }) }).success).toBe(false);
  });
});

describe('order book', () => {
  it('rejects empty, crossed, invalid and stale books', () => {
    expect(bookIssue(B, NOW)).toBeNull();
    expect(bookIssue(book([], [['1', '1']]), NOW)).toBe('BOOK_EMPTY');
    expect(bookIssue(book([['64000.2', '1']], [['64000.1', '1']]), NOW)).toBe('BOOK_CROSSED');
    expect(bookIssue(book([['64000.1', '1']], [['64000.1', '1']]), NOW)).toBe('BOOK_CROSSED');
    expect(bookIssue(book([['0', '1']], [['1', '1']]), NOW)).toBe('BOOK_INVALID');
    expect(bookIssue(book([['1', '1'], ['2', '1']], [['3', '1']]), NOW)).toBe('BOOK_INVALID'); // unordered bids
    expect(bookIssue(B, NOW + 3_001)).toBe('BOOK_STALE');
    expect(bookIssue({ ...B, exchangeTimeMs: NOW - 10_000 }, NOW)).toBe('BOOK_STALE'); // exchange time wins
    expect(normalizeBook(book([['1', '1'], ['2', '0'], ['3', '1']], [['5', '1'], ['4', '1']])).bids.map((l) => l.price)).toEqual(['3', '1']);
  });

  it('Long joins the best bid, Short the best ask; rounding moves away from the spread and never crosses', () => {
    expect(makerEntryPrice('LONG', B, '0.1')).toBe('63999.9');
    expect(makerEntryPrice('SHORT', B, '0.1')).toBe('64000.1');
    const odd = book([['100.07', '1']], [['100.13', '1']]);
    expect(makerEntryPrice('LONG', odd, '0.05')).toBe('100.05'); // down
    expect(makerEntryPrice('SHORT', odd, '0.05')).toBe('100.15'); // up
    // A one-tick spread on a coarse tick: still passive (never at or through the other side).
    const tight = book([['100.04', '1']], [['100.06', '1']]);
    expect(makerEntryPrice('LONG', tight, '0.1')).toBe('100');
    expect(makerEntryPrice('SHORT', tight, '0.1')).toBe('100.1');
  });

  it('reference price: Long best ask, Short best bid', () => {
    expect(entryReferencePrice('LONG', B)).toBe('64000.1');
    expect(entryReferencePrice('SHORT', B)).toBe('63999.9');
  });

  it('executable estimate walks the depth for the whole remainder; insufficient depth is null', () => {
    expect(executableEstimate('LONG', B, '0.4')).toEqual({ avgPrice: '64000.1', worstPrice: '64000.1', levels: 1 });
    expect(executableEstimate('LONG', B, '1')).toMatchObject({ worstPrice: '64000.5', levels: 2 });
    expect(executableEstimate('SHORT', B, '1.5')).toMatchObject({ worstPrice: '63999.5' });
    expect(executableEstimate('LONG', B, '10')).toBeNull();
  });

  it('adverse deviation is signed consistently for both sides', () => {
    expect(adverseDeviationPct('LONG', '100', '100.1')).toBe('0.1');
    expect(adverseDeviationPct('LONG', '100', '99.9')).toBe('-0.1');
    expect(adverseDeviationPct('SHORT', '100', '99.9')).toBe('0.1');
    expect(adverseDeviationPct('SHORT', '100', '100.1')).toBe('-0.1');
  });

  it('repricing only when the touch moved', () => {
    expect(shouldReprice('LONG', '63999.9', B, '0.1')).toBeNull();
    expect(shouldReprice('LONG', '63990', B, '0.1')).toBe('63999.9');
  });
});

describe('market fallback guard', () => {
  const base = { side: 'LONG' as const, referencePrice: '64000.1', maxAdverseDeviationPct: '0.0001', requestedContracts: '1', qtyStep: '0.0001', minQty: '0.0001', book: B, nowMs: NOW };
  it('sends only the remainder (requested − filled, rounded down) when the worst level is within the limit', () => {
    expect(fallbackDecision({ ...base, filledContracts: '0.6' })).toMatchObject({ action: 'MARKET', contracts: '0.4', estimate: { worstPrice: '64000.1' }, deviationPct: '0' });
    expect(fallbackDecision({ ...base, filledContracts: '0.60005' })).toMatchObject({ action: 'MARKET', contracts: '0.3999' });
  });
  it('blocks a remainder whose depth reaches beyond the deviation limit (never bypassed)', () => {
    const d = fallbackDecision({ ...base, filledContracts: '0' });
    expect(d).toMatchObject({ action: 'SKIP', reason: 'PRICE_DEVIATION_EXCEEDED', contracts: '1' });
    expect(Number(d.deviationPct)).toBeGreaterThan(0.0001);
  });
  it('skips nothing-left, below-minimum, invalid books and insufficient depth', () => {
    expect(fallbackDecision({ ...base, filledContracts: '1' })).toMatchObject({ action: 'SKIP', reason: 'NOTHING_REMAINING' });
    expect(fallbackDecision({ ...base, minQty: '0.5', filledContracts: '0.6' })).toMatchObject({ action: 'SKIP', reason: 'REMAINDER_BELOW_MINIMUM', contracts: '0.4' });
    expect(fallbackDecision({ ...base, filledContracts: '0', book: { ...B, receivedAtMs: NOW - 60_000 } })).toMatchObject({ action: 'SKIP', reason: 'BOOK_STALE' });
    expect(fallbackDecision({ ...base, maxAdverseDeviationPct: '2', filledContracts: '0', requestedContracts: '50' })).toMatchObject({ action: 'SKIP', reason: 'INSUFFICIENT_DEPTH' });
  });
  it('a short measures adverse movement below the reference bid', () => {
    expect(fallbackDecision({ ...base, side: 'SHORT', referencePrice: '63999.9', maxAdverseDeviationPct: '0.001', filledContracts: '0.5', requestedContracts: '1' })).toMatchObject({ action: 'MARKET', contracts: '0.5' });
    expect(fallbackDecision({ ...base, side: 'SHORT', referencePrice: '64010', maxAdverseDeviationPct: '0.01', filledContracts: '0', requestedContracts: '0.5' })).toMatchObject({ action: 'SKIP', reason: 'PRICE_DEVIATION_EXCEEDED' });
  });
});

describe('take-profit legs', () => {
  const t = (levelId: string, ordinal: number, planned: string, filled = '0', status = 'PENDING') => ({ levelId, ordinal, triggerPrice: String(64000 + ordinal * 100), plannedContracts: planned, filledContracts: filled, status });
  it('one leg per unfinished target for its unfilled share; the rest (trailing pool, residue) stays unmanaged', () => {
    const r = planTargetLegs([t('a', 1, '0.3'), t('b', 2, '0.3'), t('c', 3, '0.2')], '1', { qtyStep: '0.0001', minQty: '0.0001' });
    expect(r.legs.map((l) => [l.levelId, l.contracts, l.skip])).toEqual([
      ['a', '0.3', null],
      ['b', '0.3', null],
      ['c', '0.2', null]
    ]);
    expect(r).toMatchObject({ legContracts: '0.8', unmanaged: '0.2' });
  });
  it('partial fills, completed targets, rounding down, and never more than the position', () => {
    const r = planTargetLegs([t('a', 1, '0.3', '0.3', 'DONE'), t('b', 2, '0.30005', '0.1', 'PARTIAL'), t('c', 3, '0.5')], '0.45', { qtyStep: '0.0001', minQty: '0.0001' });
    expect(r.legs.map((l) => [l.levelId, l.contracts, l.skip])).toEqual([
      ['a', '0', 'TARGET_COMPLETE'],
      ['b', '0.2', null],
      ['c', '0.25', null]
    ]);
    expect(r.legContracts).toBe('0.45');
    const exhausted = planTargetLegs([t('a', 1, '0.5'), t('b', 2, '0.5')], '0.5', { qtyStep: '0.0001', minQty: '0.0001' });
    expect(exhausted.legs[1]).toMatchObject({ skip: 'POSITION_EXHAUSTED', contracts: '0' });
  });
  it('a share below the exchange minimum is never inflated to it', () => {
    const r = planTargetLegs([t('a', 1, '0.004'), t('b', 2, '0.00004')], '1', { qtyStep: '0.0001', minQty: '0.005' });
    expect(r.legs.map((l) => [l.contracts, l.skip])).toEqual([
      ['0', 'LEG_BELOW_MINIMUM'],
      ['0', 'LEG_BELOW_STEP']
    ]);
    expect(r.legContracts).toBe('0');
  });
  it('already executable: the opposite side of the book is at or through the target', () => {
    expect(targetExecutable('LONG', '63999.9', B)).toBe(true);
    expect(targetExecutable('LONG', '64000', B)).toBe(false);
    expect(targetExecutable('SHORT', '64000.1', B)).toBe(true);
    expect(targetExecutable('SHORT', '64000', B)).toBe(false);
  });
});

describe('fees and liquidity', () => {
  it('maker / taker only from the exchange role; a missing role is UNKNOWN, never assumed maker', () => {
    expect(liquidityOf('MAKER')).toBe('MAKER');
    expect(liquidityOf('taker')).toBe('TAKER');
    expect(liquidityOf(null)).toBe('UNKNOWN');
    expect(liquidityOf('LIMIT')).toBe('UNKNOWN');
    const s = summarizeFills([
      { qty: '0.1', price: '100', fee: '0.002', roleType: 'MAKER' },
      { qty: '0.3', price: '101', fee: '0.0181', roleType: 'TAKER' },
      { qty: '0.1', price: '102', fee: null, roleType: null }
    ]);
    expect(s).toMatchObject({ contracts: '0.5', avgPrice: '101', fee: null, makerContracts: '0.1', takerContracts: '0.3', unknownContracts: '0.1', liquidity: 'MIXED' });
    expect(summarizeFills([{ qty: '1', price: '1', fee: '0.1', roleType: 'MAKER' }])).toMatchObject({ liquidity: 'MAKER', fee: '0.1' });
  });
});
