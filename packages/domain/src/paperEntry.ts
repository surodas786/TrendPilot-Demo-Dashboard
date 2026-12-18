import { Decimal } from './decimal';
import type { MarketSource } from './marketFeed';
import { applyEmaFilter, type EmaResult } from './market';
import { ADX_REASON_TEXT, type AdxGateResult } from './adx';
import { DMI_REASON_TEXT, type DmiBlockReason } from './dmiFilter';
import { SMT_REASON_TEXT, type SmtBlockReason, type SmtGateResult } from './smt';
import { PLATFORM_CEILINGS, type OrderBlockSettings } from './orderBlock';
import { previewOrder, type ContractSpec, type SidePreview } from './preview';

/**
 * STR-01/02 + STR-08 entry checks for a confirmed-flat paper scope, and EXE-01/02 sizing and
 * protection. Pure: callers load state under the account lock and persist the result.
 */

export const PAPER_POLICY = {
  /** Quote older than this at evaluation is stale (MKT-02 FEED_STALE). */
  maxQuoteAgeSeconds: 15,
  /** Clock skew tolerated for a quote stamped slightly in the future. */
  quoteClockToleranceSeconds: 2,
  /** Fixture maintenance margin rate for the isolated-margin liquidation estimate. */
  maintenanceMarginRate: '0.005',
  /** Minimum distance between stop and estimated liquidation, as % of entry. */
  liquidationBufferPct: '0.5',
  /** Starting paper balance for a new paper account (fixture). */
  startingBalanceUsdt: '10000'
} as const;

export type EntryReason =
  | 'TRAILING_CONVERSION_REQUIRED'
  | 'POSITION_NOT_FLAT'
  | 'ORDER_UNCERTAIN'
  | 'FEED_STALE'
  | 'SPREAD_TOO_WIDE'
  | 'PRICE_DEVIATION'
  | 'EMA_UNAVAILABLE'
  | 'EMA_FILTERED'
  | 'SIZE_BELOW_MINIMUM'
  | 'RISK_LIMIT'
  | 'PROTECTION_FAILED'
  | 'INSUFFICIENT_MARGIN'
  | 'LIVE_NOT_ELIGIBLE'
  | 'PAPER_EXCHANGE_UNSUPPORTED'
  | 'EXCHANGE_NOT_ENABLED'
  | 'CONTRACT_DISABLED'
  | 'ACCOUNT_CURRENCY_MISMATCH'
  | 'PRICE_COMPARISON_UNAVAILABLE'
  /** The signal passed its max age while the entry waited for candle data (checked again at approval). */
  | 'SIGNAL_STALE'
  /** Optional ADX entry filter (only when enabled on the strategy version). */
  | 'ADX_WARMING_UP'
  | 'ADX_DATA_UNAVAILABLE'
  | 'ADX_DATA_STALE'
  | 'ADX_BELOW_ACTIVATION'
  | 'ADX_CONFIRMATION_PENDING'
  | 'ADX_BELOW_BLOCKING_THRESHOLD'
  /** Trend strength and direction filter, FIXED / CONDITIONAL modes (signal candle; migration 0044). */
  | DmiBlockReason
  /** Optional SMT divergence check, enforcing modes only (migration 0050). */
  | SmtBlockReason;

export const ENTRY_REASON_TEXT: Record<EntryReason, string> = {
  PRICE_COMPARISON_UNAVAILABLE: "The TradingView reference price and this exchange's price are in different currencies and no approved comparison exists for this mode, so the price-deviation check cannot run. The entry was not opened.",
  EXCHANGE_NOT_ENABLED: 'This order block is on an exchange that is not enabled for this mode and account (see the reason). No order was placed.',
  ACCOUNT_CURRENCY_MISMATCH: 'This contract settles in a different currency than the account this order block uses. A balance in another currency is never used in its place. No order was placed.',
  CONTRACT_DISABLED: 'The contract this order block trades has been disabled by the administrator. New entries are refused; open positions keep their stops and exits. No order was placed.',
  PAPER_EXCHANGE_UNSUPPORTED: 'Paper trading simulates MEXC contracts only. This order block is on a Bitunix contract: switch it to Live (Bitunix) or use the MEXC pair for Paper.',
  TRAILING_CONVERSION_REQUIRED:
    'This order block still uses the old Trailing Stop. New entries are held until you open Trade Settings, enter Activate after profit (%) for Trailing Take Profit (or turn it off) and save.',
  POSITION_NOT_FLAT: 'A position is already open on this pair; adds and reversals are not enabled yet.',
  ORDER_UNCERTAIN: 'An earlier order on this pair is still unresolved.',
  FEED_STALE: 'No fresh price was available when the signal was evaluated.',
  SIGNAL_STALE: 'The signal passed its maximum age before the entry could be approved (it was waiting for candle data). New entry skipped; exits are unaffected.',
  SPREAD_TOO_WIDE: 'The bid/ask spread was wider than allowed.',
  PRICE_DEVIATION: 'The exchange price moved too far from the TradingView reference price.',
  EMA_UNAVAILABLE: 'EMA 200 could not be calculated from aligned closed candles.',
  EMA_FILTERED: 'The EMA 200 filter did not allow this direction.',
  SIZE_BELOW_MINIMUM: 'Order cost and leverage are below the contract minimum. Size is never increased automatically.',
  RISK_LIMIT: 'One of your risk limits would be exceeded.',
  PROTECTION_FAILED: 'A valid stop loss could not be attached to the opening order.',
  INSUFFICIENT_MARGIN: 'Your available balance (Paper, or the synced MEXC balance in Live) cannot cover the margin and fees.',
  LIVE_NOT_ELIGIBLE: 'This Live entry is not allowed right now (see the Live reason). Paper is unaffected.',
  ADX_WARMING_UP: ADX_REASON_TEXT.ADX_WARMING_UP,
  ADX_DATA_UNAVAILABLE: ADX_REASON_TEXT.ADX_DATA_UNAVAILABLE,
  ADX_DATA_STALE: ADX_REASON_TEXT.ADX_DATA_STALE,
  ADX_BELOW_ACTIVATION: ADX_REASON_TEXT.ADX_BELOW_ACTIVATION,
  ADX_CONFIRMATION_PENDING: ADX_REASON_TEXT.ADX_CONFIRMATION_PENDING,
  ADX_BELOW_BLOCKING_THRESHOLD: ADX_REASON_TEXT.ADX_BELOW_BLOCKING_THRESHOLD,
  ADX_BELOW_FIXED_MINIMUM: DMI_REASON_TEXT.ADX_BELOW_FIXED_MINIMUM,
  ADX_BELOW_CONDITIONAL_LOWER: DMI_REASON_TEXT.ADX_BELOW_CONDITIONAL_LOWER,
  ADX_NOT_RISING: DMI_REASON_TEXT.ADX_NOT_RISING,
  DI_DIRECTION_MISMATCH: DMI_REASON_TEXT.DI_DIRECTION_MISMATCH,
  DI_EQUAL: DMI_REASON_TEXT.DI_EQUAL,
  DI_DIFFERENCE_BELOW_MINIMUM: DMI_REASON_TEXT.DI_DIFFERENCE_BELOW_MINIMUM,
  INDICATOR_DATA_UNAVAILABLE: DMI_REASON_TEXT.INDICATOR_DATA_UNAVAILABLE,
  INDICATOR_DATA_INVALID: DMI_REASON_TEXT.INDICATOR_DATA_INVALID,
  SMT_OPPOSING_DIVERGENCE: SMT_REASON_TEXT.SMT_OPPOSING_DIVERGENCE,
  SMT_NO_SUPPORTING_DIVERGENCE: SMT_REASON_TEXT.SMT_NO_SUPPORTING_DIVERGENCE,
  SMT_NOT_READY: SMT_REASON_TEXT.SMT_NOT_READY,
  SMT_DATA_UNAVAILABLE: SMT_REASON_TEXT.SMT_DATA_UNAVAILABLE,
  SMT_CORRELATION_INSUFFICIENT: SMT_REASON_TEXT.SMT_CORRELATION_INSUFFICIENT
};

export interface PaperQuote {
  bid: string;
  ask: string;
  mark: string;
  asOf: Date;
  /** FIXTURE or MEXC_PUBLIC; recorded with every entry decision. Defaults to FIXTURE. */
  source?: string;
}

export interface EntryInput {
  side: 'LONG' | 'SHORT';
  settings: Pick<OrderBlockSettings, 'orderCostUsdt' | 'leverage' | 'stop' | 'takeProfitLong' | 'takeProfitShort' | 'trailingLong' | 'trailingShort' | 'risk' | 'marginMode'>;
  version: { emaFilter: 'OFF' | 'EMA200'; maxPriceDeviationPct: string };
  referencePrice: string;
  quote: PaperQuote | null;
  ema: EmaResult | null;
  /**
   * ADX entry gate, evaluated by the caller from the persisted per-context state. Null/absent = the
   * filter is off (no ADX dependency). Independent of EMA: each enabled filter must pass on its own.
   */
  adx?: AdxGateResult | null;
  /** SMT divergence check; null/absent = off. OBSERVE always passes. It can only refuse an entry, never allow one. */
  smt?: SmtGateResult | null;
  spec: ContractSpec;
  account: { availableUsdt: string };
  exposure: { openPositionInScope: boolean; unresolvedIntentInScope: boolean; openPositionsForOwner: number };
  /** The block still holds unconverted legacy trailing-stop settings: entries are held. */
  trailingConversionRequired?: boolean;
  /**
   * Currencies of the TradingView reference price and of the venue quote. Equal (or absent: the
   * historical USDT/USDT case) → the deviation check compares them directly. A USDT reference against
   * a USDC venue in PAPER → compared 1:1 under the approved, labelled Paper-only parity assumption
   * (Lighter plan Step 3 decision, 2026-11-17). Anything else → the entry is refused.
   */
  priceComparison?: { referenceCurrency: string | null; venueCurrency: string; mode: 'PAPER' | 'LIVE' };
  now: Date;
}

/** Approved Paper-only convention for a USDT TradingView reference against a USDC venue price. */
export const PAPER_USDT_USDC_PARITY = 'ASSUMED_USDT_USDC_PARITY_PAPER_ONLY' as const;

export interface ApprovedEntry {
  ok: true;
  sizing: SidePreview;
  liquidationPrice: string;
  requiredUsdt: string;
  checks: Record<string, unknown>;
}
export type EntryEvaluation = ApprovedEntry | { ok: false; reason: EntryReason; detail: Record<string, unknown> };

const D = (v: Decimal.Value) => new Decimal(v);
const min = (a: string | null, ceiling: string) => (a === null ? D(ceiling) : Decimal.min(a, ceiling));

/** Isolated-margin liquidation estimate (labelled estimate; cross margin depends on the account). */
export function estimateLiquidation(side: 'LONG' | 'SHORT', entry: string, leverage: number, mmr: string = PAPER_POLICY.maintenanceMarginRate): string {
  const inv = D(1).div(leverage);
  const p = side === 'LONG' ? D(entry).times(D(1).minus(inv).plus(mmr)) : D(entry).times(D(1).plus(inv).minus(mmr));
  return p.toDecimalPlaces(8).toFixed();
}

export function evaluatePaperEntry(i: EntryInput): EntryEvaluation {
  const checks: Record<string, unknown> = {};

  // A legacy trailing stop is never opened again; the investor converts it explicitly first.
  if (i.trailingConversionRequired) return { ok: false, reason: 'TRAILING_CONVERSION_REQUIRED', detail: {} };

  // STR-07 / ARC-02: only a confirmed flat scope with no unresolved order may open.
  if (i.exposure.unresolvedIntentInScope) return { ok: false, reason: 'ORDER_UNCERTAIN', detail: {} };
  if (i.exposure.openPositionInScope) return { ok: false, reason: 'POSITION_NOT_FLAT', detail: {} };

  // MKT-02 freshness.
  if (!i.quote) return { ok: false, reason: 'FEED_STALE', detail: { cause: 'NO_QUOTE' } };
  const ageMs = i.now.getTime() - i.quote.asOf.getTime();
  if (ageMs > PAPER_POLICY.maxQuoteAgeSeconds * 1000 || ageMs < -PAPER_POLICY.quoteClockToleranceSeconds * 1000) {
    return { ok: false, reason: 'FEED_STALE', detail: { quoteAsOf: i.quote.asOf.toISOString(), ageSeconds: Math.round(ageMs / 1000) } };
  }
  // Keep the exchange the price came from (MEXC_PUBLIC, BITUNIX_PUBLIC or LIGHTER_PUBLIC); anything else is a fixture.
  const source: MarketSource = i.quote.source === 'MEXC_PUBLIC' || i.quote.source === 'BITUNIX_PUBLIC' || i.quote.source === 'LIGHTER_PUBLIC' ? i.quote.source : 'FIXTURE';
  const venueCurrency = i.priceComparison?.venueCurrency ?? i.spec.quoteCurrency ?? 'USDT';
  checks.quote = { bid: i.quote.bid, ask: i.quote.ask, mark: i.quote.mark, asOf: i.quote.asOf.toISOString(), source, currency: venueCurrency, priceTypes: 'bid/ask (executable side) · mid for spread and deviation · mark' };

  // The TradingView reference and the venue price must be comparable before the deviation check.
  const refCcy = i.priceComparison ? i.priceComparison.referenceCurrency : 'USDT';
  let comparison: string;
  if (refCcy !== null && refCcy === venueCurrency) comparison = 'SAME_CURRENCY';
  else if (refCcy === 'USDT' && venueCurrency === 'USDC' && i.priceComparison?.mode === 'PAPER') comparison = PAPER_USDT_USDC_PARITY;
  else return { ok: false, reason: 'PRICE_COMPARISON_UNAVAILABLE', detail: { referenceCurrency: refCcy, venueCurrency, mode: i.priceComparison?.mode ?? null } };
  checks.reference = { price: i.referencePrice, currency: refCcy };
  checks.comparison = comparison === PAPER_USDT_USDC_PARITY ? { policy: comparison, note: 'USDT reference compared 1:1 with the USDC price: an assumption approved for Paper only, not for Live.' } : { policy: comparison };

  // Spread and price deviation (investor caps never exceed platform ceilings).
  const mid = D(i.quote.bid).plus(i.quote.ask).div(2);
  const spreadPct = D(i.quote.ask).minus(i.quote.bid).div(mid).times(100);
  const maxSpread = min(i.settings.risk.maxSpreadPct, PLATFORM_CEILINGS.maxSpreadPct);
  if (spreadPct.gt(maxSpread)) return { ok: false, reason: 'SPREAD_TOO_WIDE', detail: { spreadPct: spreadPct.toFixed(4), maxSpreadPct: maxSpread.toFixed() } };
  const devPct = mid.minus(i.referencePrice).abs().div(i.referencePrice).times(100);
  const maxDev = Decimal.min(i.version.maxPriceDeviationPct, min(i.settings.risk.maxPriceDeviationPct, PLATFORM_CEILINGS.maxPriceDeviationPct));
  if (devPct.gt(maxDev)) return { ok: false, reason: 'PRICE_DEVIATION', detail: { deviationPct: devPct.toFixed(4), maxDeviationPct: maxDev.toFixed(), referencePrice: i.referencePrice, mid: mid.toFixed() } };
  checks.spreadPct = spreadPct.toFixed(4);
  checks.deviationPct = devPct.toFixed(4);

  // STR-09 EMA filter (Off bypasses) and the optional ADX strength filter. Both are recorded; an
  // enabled filter must pass independently (one filter never overrides the other's failure).
  const ema = applyEmaFilter(i.version.emaFilter, i.side, i.ema);
  checks.ema = ema.detail;
  const adx = i.adx ?? null;
  if (adx) checks.adx = adx.detail;
  const smt = i.smt ?? null;
  if (smt) checks.smt = smt.detail;
  if (!ema.pass) return { ok: false, reason: ema.reason, detail: { ...ema.detail, ...(adx ? { adx: adx.detail } : {}) } };
  if (adx && !adx.pass) return { ok: false, reason: adx.reason, detail: { adx: adx.detail, emaCheck: ema.detail } };
  if (smt && !smt.pass) return { ok: false, reason: smt.reason, detail: { smt: smt.detail, emaCheck: ema.detail, ...(adx ? { adx: adx.detail } : {}) } };

  // EXE-01 sizing from the executable side of the fresh quote.
  const quote = { bid: i.quote.bid, ask: i.quote.ask, mark: i.quote.mark, asOf: i.quote.asOf.toISOString(), source };
  const preview = previewOrder({ ...i.settings, direction: i.side === 'LONG' ? 'LONG_ONLY' : 'SHORT_ONLY' }, i.spec, quote);
  const s = preview.sides[0]!;
  const codes = s.reasons.map((r) => r.code);
  if (codes.includes('SIZE_BELOW_MINIMUM') || codes.includes('SIZE_ABOVE_MAXIMUM')) return { ok: false, reason: 'SIZE_BELOW_MINIMUM', detail: { contracts: s.contracts, minQty: i.spec.minQty, reasons: s.reasons } };
  if (codes.includes('STOP_WRONG_SIDE')) return { ok: false, reason: 'PROTECTION_FAILED', detail: { cause: 'STOP_WRONG_SIDE', stopPrice: s.stopPrice, entryPrice: s.entryPrice } };
  if (codes.includes('RISK_LIMIT')) return { ok: false, reason: 'RISK_LIMIT', detail: { reasons: s.reasons } };
  const maxPositions = i.settings.risk.maxOpenPositions ?? PLATFORM_CEILINGS.maxOpenPositions;
  if (i.exposure.openPositionsForOwner >= maxPositions) return { ok: false, reason: 'RISK_LIMIT', detail: { cause: 'MAX_OPEN_POSITIONS', open: i.exposure.openPositionsForOwner, max: maxPositions } };

  // EXE-02: the stop must sit before the estimated liquidation with a buffer.
  const liq = estimateLiquidation(i.side, s.entryPrice, i.settings.leverage);
  const buffer = D(s.entryPrice).times(PAPER_POLICY.liquidationBufferPct).div(100);
  const safe = i.side === 'LONG' ? D(s.stopPrice).minus(liq).gte(buffer) : D(liq).minus(s.stopPrice).gte(buffer);
  if (!safe) return { ok: false, reason: 'PROTECTION_FAILED', detail: { cause: 'STOP_BEYOND_LIQUIDATION_BUFFER', stopPrice: s.stopPrice, liquidationEstimate: liq } };

  // Funds: margin plus estimated entry fee must fit the available paper balance.
  const required = D(s.estimatedMarginUsdt).plus(s.estimatedEntryFeeUsdt);
  if (required.gt(i.account.availableUsdt)) return { ok: false, reason: 'INSUFFICIENT_MARGIN', detail: { requiredUsdt: required.toFixed(), availableUsdt: i.account.availableUsdt } };

  checks.dailyLoss = 'not applicable until exits exist';
  checks.cooldown = 'not applicable until exits exist';
  return { ok: true, sizing: s, liquidationPrice: liq, requiredUsdt: required.toFixed(), checks };
}
