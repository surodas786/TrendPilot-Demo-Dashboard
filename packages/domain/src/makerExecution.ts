import { z } from 'zod';
import { Decimal, isDecimalString, normDecimal } from './decimal';

/**
 * Maker-first order execution (fee reduction), pure rules. Requirement: entries may rest as Post
 * Only limit orders on the EXECUTION exchange's own order book before a bounded market fallback;
 * fixed / split take-profit targets may rest as Post Only closing limits. Stop loss, Trailing Take
 * Profit, close-on-signal and every urgent exit stay at market.
 *
 * Nothing here decides fee rates: a limit order is not proof of a maker fill. Maker / taker is taken
 * from the exchange's fill records (`roleType`) when reported, otherwise it is UNKNOWN.
 *
 * Signal rules, EMA filters, schedules, sizing, leverage and the target definitions (move % from the
 * confirmed average entry, shares of the Take Profit allocation) are untouched: this module only
 * decides HOW an order already decided is executed.
 */

type Side = 'LONG' | 'SHORT';
const D = (v: Decimal.Value) => new Decimal(v);

/* ───────────────────────── Settings ───────────────────────── */

export const ENTRY_EXECUTION_MODES = ['MARKET', 'MAKER_FIRST'] as const;
export const TP_EXECUTION_MODES = ['MARKET', 'MAKER_LIMIT'] as const;
export type EntryExecutionMode = (typeof ENTRY_EXECUTION_MODES)[number];
export type TakeProfitExecutionMode = (typeof TP_EXECUTION_MODES)[number];

/**
 * Validation bounds. These are guard rails, not recommendations: no value here is claimed to be
 * optimal. A longer wait raises the chance of a maker fill and of the price moving away; a wider
 * deviation completes more entries at a worse price.
 */
export const MAKER_BOUNDS = {
  waitSeconds: { min: 5, max: 300 },
  deviationPct: { min: '0.01', max: '2' },
  repriceIntervalSeconds: { min: 5, max: 120 },
  repriceMaxAttempts: { min: 1, max: 5 }
} as const;

/**
 * Fixed operating limits (not investor settings).
 * - postOnlyRetries: Post Only rejections (book moved onto the price) retried with a fresh book,
 *   inside the original waiting period, never more than this.
 * - bookMaxAgeMs: a book older than this (exchange time, else receipt time) is stale.
 * - bookDepthLevels: levels requested from the exchange (Bitunix allows 1/5/15/50/max).
 * - cancelConfirmChecks: status checks after a cancel request before it is re-requested; a cancel
 *   is re-requested at most `cancelRequests` times, then the order stays pending reconciliation
 *   (never a market order while its outcome is unknown).
 * - bookUnavailableRetries: attempts to read the initial book before the entry is skipped.
 * - takeProfitPlaceRetries: Post Only placements per target before the target returns to the
 *   existing software path.
 */
export const MAKER_POLICY = {
  postOnlyRetries: 3,
  bookMaxAgeMs: 3_000,
  bookDepthLevels: 15,
  cancelConfirmChecks: 5,
  cancelRequests: 3,
  bookUnavailableRetries: 3,
  takeProfitPlaceRetries: 3,
  /** Order-status poll interval while a maker entry is working. */
  pollMs: 2_000,
  /** How long an unconfirmed fallback order may stay invisible before it counts as never accepted. */
  fallbackVisibilityMs: 30_000
} as const;

const optionalDecimal = z
  .string({ error: 'Enter the value as a decimal string.' })
  .trim()
  .refine(isDecimalString, 'Enter a number with up to 8 decimal places.')
  .transform(normDecimal);

const intOrNull = z.number().int('Enter a whole number of seconds.').nullable();

export const entryExecutionSchema = z
  .object({
    mode: z.enum(ENTRY_EXECUTION_MODES),
    /** Seconds the Post Only limit may rest before the remainder goes to the market fallback. */
    makerWaitSeconds: intOrNull,
    /** Largest adverse move (%) from the reference price at which the market fallback may still be sent. */
    maxAdverseDeviationPct: optionalDecimal.nullable(),
    repricing: z
      .object({
        enabled: z.boolean(),
        intervalSeconds: intOrNull,
        maxAttempts: z.number().int().nullable()
      })
      .strict()
  })
  .strict();

/**
 * Take-profit execution. MAKER_LIMIT is maker-only by default: a target that cannot rest as a Post
 * Only limit (price already crossed, below the exchange minimum, refused) is recorded and shown, and
 * is NOT closed at market. `marketFallback: true` is a separate, explicit opt-in that restores the
 * earlier behaviour for those targets (market close, taker fees). Absent = false.
 */
export const takeProfitExecutionSchema = z.object({ mode: z.enum(TP_EXECUTION_MODES), marketFallback: z.boolean().optional() }).strict();

const executionStrict = z.object({ entry: entryExecutionSchema, takeProfit: takeProfitExecutionSchema }).strict();

export type ExecutionSettings = z.output<typeof executionStrict>;
export type EntryExecutionSettings = ExecutionSettings['entry'];

/** Existing behaviour: market entry, market (software-triggered) take profit. */
export const EXECUTION_MARKET: ExecutionSettings = {
  entry: { mode: 'MARKET', makerWaitSeconds: null, maxAdverseDeviationPct: null, repricing: { enabled: false, intervalSeconds: null, maxAttempts: null } },
  takeProfit: { mode: 'MARKET' }
};

/** Cross-field rules (also used on raw input while typing; never throws). */
export function refineExecution(s: ExecutionSettings, add: (path: (string | number)[], message: string) => void): void {
  const e = s.entry;
  const b = MAKER_BOUNDS;
  if (e.mode === 'MAKER_FIRST') {
    if (e.makerWaitSeconds === null) add(['entry', 'makerWaitSeconds'], 'Enter the maker waiting period (seconds).');
    else if (e.makerWaitSeconds < b.waitSeconds.min || e.makerWaitSeconds > b.waitSeconds.max) add(['entry', 'makerWaitSeconds'], `Enter ${b.waitSeconds.min} to ${b.waitSeconds.max} seconds.`);
    if (e.maxAdverseDeviationPct === null) add(['entry', 'maxAdverseDeviationPct'], 'Enter the maximum adverse price deviation (%).');
    else if (D(e.maxAdverseDeviationPct).lt(b.deviationPct.min) || D(e.maxAdverseDeviationPct).gt(b.deviationPct.max)) add(['entry', 'maxAdverseDeviationPct'], `Enter ${b.deviationPct.min}% to ${b.deviationPct.max}%.`);
    const r = e.repricing;
    if (r.enabled) {
      if (r.intervalSeconds === null) add(['entry', 'repricing', 'intervalSeconds'], 'Enter the repricing interval (seconds).');
      else if (r.intervalSeconds < b.repriceIntervalSeconds.min || r.intervalSeconds > b.repriceIntervalSeconds.max) add(['entry', 'repricing', 'intervalSeconds'], `Enter ${b.repriceIntervalSeconds.min} to ${b.repriceIntervalSeconds.max} seconds.`);
      else if (e.makerWaitSeconds !== null && r.intervalSeconds >= e.makerWaitSeconds) add(['entry', 'repricing', 'intervalSeconds'], 'The repricing interval must be shorter than the waiting period.');
      if (r.maxAttempts === null) add(['entry', 'repricing', 'maxAttempts'], 'Enter the maximum repricing attempts.');
      else if (r.maxAttempts < b.repriceMaxAttempts.min || r.maxAttempts > b.repriceMaxAttempts.max) add(['entry', 'repricing', 'maxAttempts'], `Enter ${b.repriceMaxAttempts.min} to ${b.repriceMaxAttempts.max} attempts.`);
    } else if (r.intervalSeconds !== null || r.maxAttempts !== null) add(['entry', 'repricing'], 'Clear the repricing values while repricing is off.');
  } else if (e.makerWaitSeconds !== null || e.maxAdverseDeviationPct !== null || e.repricing.enabled || e.repricing.intervalSeconds !== null || e.repricing.maxAttempts !== null) {
    add(['entry'], 'Clear the maker entry values while entry execution is Market.');
  }
  if (s.takeProfit.marketFallback && s.takeProfit.mode !== 'MAKER_LIMIT') add(['takeProfit', 'marketFallback'], 'The market fallback applies to limit take profit only.');
}

export const executionSettingsSchema = executionStrict.superRefine((s, ctx) => refineExecution(s, (path, message) => ctx.addIssue({ code: 'custom', path, message })));

/** Stored value → settings (null / missing / unparsable = the existing market behaviour). */
export function executionOf(raw: unknown): ExecutionSettings {
  if (raw === null || raw === undefined) return EXECUTION_MARKET;
  const r = executionSettingsSchema.safeParse(raw);
  return r.success ? r.data : EXECUTION_MARKET;
}

export const isMakerExecution = (s: ExecutionSettings): boolean => s.entry.mode === 'MAKER_FIRST' || s.takeProfit.mode === 'MAKER_LIMIT';

/** The investor explicitly allowed unplaceable limit targets to close at market (taker). */
export const takeProfitMarketFallback = (s: ExecutionSettings): boolean => s.takeProfit.mode === 'MAKER_LIMIT' && s.takeProfit.marketFallback === true;

/* ───────────────────────── Order book ───────────────────────── */

export interface BookLevel {
  price: string;
  qty: string;
}

/** One order-book read of the EXECUTION exchange (never the TradingView source exchange). */
export interface OrderBook {
  exchange: string;
  symbol: string;
  /** Best first: bids highest first, asks lowest first. */
  bids: BookLevel[];
  asks: BookLevel[];
  /** Exchange timestamp of the book when the exchange reports one. */
  exchangeTimeMs: number | null;
  /** When TrendPilot received it. */
  receivedAtMs: number;
}

export type BookIssue = 'BOOK_EMPTY' | 'BOOK_CROSSED' | 'BOOK_STALE' | 'BOOK_INVALID';

export const BOOK_ISSUE_TEXT: Record<BookIssue, string> = {
  BOOK_EMPTY: 'The execution exchange order book has no bid or no ask.',
  BOOK_CROSSED: 'The execution exchange order book is crossed (best bid at or above best ask).',
  BOOK_STALE: 'The execution exchange order book is too old to price an order.',
  BOOK_INVALID: 'The execution exchange order book has a non-positive or unordered level.'
};

/** Sorts levels best-first and drops zero-quantity levels. */
export function normalizeBook(b: OrderBook): OrderBook {
  const clean = (ls: BookLevel[]) => ls.filter((l) => isDecimalString(String(l.price)) && isDecimalString(String(l.qty)) && D(l.qty).gt(0));
  return {
    ...b,
    bids: clean(b.bids).sort((x, y) => D(y.price).comparedTo(x.price)),
    asks: clean(b.asks).sort((x, y) => D(x.price).comparedTo(y.price))
  };
}

export function bookIssue(b: OrderBook, nowMs: number, maxAgeMs: number = MAKER_POLICY.bookMaxAgeMs): BookIssue | null {
  if (!b.bids.length || !b.asks.length) return 'BOOK_EMPTY';
  if ([...b.bids, ...b.asks].some((l) => !isDecimalString(String(l.price)) || D(l.price).lte(0) || !isDecimalString(String(l.qty)) || D(l.qty).lte(0))) return 'BOOK_INVALID';
  for (let i = 1; i < b.bids.length; i++) if (D(b.bids[i]!.price).gt(b.bids[i - 1]!.price)) return 'BOOK_INVALID';
  for (let i = 1; i < b.asks.length; i++) if (D(b.asks[i]!.price).lt(b.asks[i - 1]!.price)) return 'BOOK_INVALID';
  if (!D(b.bids[0]!.price).lt(b.asks[0]!.price)) return 'BOOK_CROSSED';
  const at = b.exchangeTimeMs ?? b.receivedAtMs;
  if (nowMs - at > maxAgeMs) return 'BOOK_STALE';
  return null;
}

export const bestBid = (b: OrderBook) => b.bids[0]!.price;
export const bestAsk = (b: OrderBook) => b.asks[0]!.price;

/**
 * The entry's reference price, fixed at the initial execution decision and never reset by
 * repricing: what a market entry would have paid at the top of the book (Long: best ask; Short:
 * best bid).
 */
export const entryReferencePrice = (side: Side, b: OrderBook): string => D(side === 'LONG' ? bestAsk(b) : bestBid(b)).toFixed();

/**
 * Post Only entry price: join the passive side of the book at the touch (Long: highest bid; Short:
 * lowest ask), rounded to the tick AWAY from the spread so it can never cross (Long down, Short up).
 * Null when no valid passive price exists.
 */
export function makerEntryPrice(side: Side, b: OrderBook, tick: string): string | null {
  const t = D(tick);
  if (side === 'LONG') {
    const p = D(bestBid(b)).div(t).floor().times(t);
    return p.gt(0) && p.lt(bestAsk(b)) ? p.toFixed() : null;
  }
  const p = D(bestAsk(b)).div(t).ceil().times(t);
  return p.gt(bestBid(b)) ? p.toFixed() : null;
}

/**
 * Executable price estimate for `qty` taken from the opposite side of the book (Long buys asks,
 * Short sells bids): volume-weighted average and the worst level reached. Null when the levels read
 * do not hold the whole quantity (the estimate would be unbounded).
 */
export function executableEstimate(side: Side, b: OrderBook, qty: string): { avgPrice: string; worstPrice: string; levels: number } | null {
  const levels = side === 'LONG' ? b.asks : b.bids;
  let left = D(qty);
  if (left.lte(0)) return null;
  let notional = D(0);
  let worst = D(0);
  let used = 0;
  for (const l of levels) {
    if (left.lte(0)) break;
    const take = Decimal.min(left, l.qty);
    notional = notional.plus(take.times(l.price));
    worst = D(l.price);
    left = left.minus(take);
    used += 1;
  }
  if (left.gt(0)) return null;
  return { avgPrice: notional.div(qty).toDecimalPlaces(12).toFixed(), worstPrice: worst.toFixed(), levels: used };
}

/**
 * Adverse deviation (%) of an executable price from the reference. Long: paying more than the
 * reference ask is adverse. Short: selling below the reference bid is adverse. Negative = favourable.
 */
export function adverseDeviationPct(side: Side, reference: string, executable: string): string {
  const diff = side === 'LONG' ? D(executable).minus(reference) : D(reference).minus(executable);
  return diff.div(reference).times(100).toDecimalPlaces(6).toFixed();
}

/** Base quantity rounded DOWN to the contract step. */
export const roundDownToStep = (qty: Decimal.Value, step: string): string => {
  const q = D(qty);
  return q.lte(0) ? '0' : q.div(step).floor().times(step).toFixed();
};

export type FallbackSkipReason = 'NOTHING_REMAINING' | 'REMAINDER_BELOW_MINIMUM' | BookIssue | 'INSUFFICIENT_DEPTH' | 'PRICE_DEVIATION_EXCEEDED';

export const FALLBACK_SKIP_TEXT: Record<FallbackSkipReason, string> = {
  NOTHING_REMAINING: 'The limit order filled the whole entry; no market order was needed.',
  REMAINDER_BELOW_MINIMUM: 'The unfilled remainder is below the exchange minimum order quantity, so it was not sent.',
  BOOK_EMPTY: `${BOOK_ISSUE_TEXT.BOOK_EMPTY} The price guard could not be evaluated, so the remainder was not sent.`,
  BOOK_CROSSED: `${BOOK_ISSUE_TEXT.BOOK_CROSSED} The price guard could not be evaluated, so the remainder was not sent.`,
  BOOK_STALE: `${BOOK_ISSUE_TEXT.BOOK_STALE} The price guard could not be evaluated, so the remainder was not sent.`,
  BOOK_INVALID: `${BOOK_ISSUE_TEXT.BOOK_INVALID} The price guard could not be evaluated, so the remainder was not sent.`,
  INSUFFICIENT_DEPTH: 'The order book read does not hold the remaining quantity, so the market price could not be estimated and the remainder was not sent.',
  PRICE_DEVIATION_EXCEEDED: 'The market moved against the entry beyond the configured maximum adverse deviation, so the remainder was not sent.'
};

export type FallbackDecision =
  | { action: 'MARKET'; contracts: string; estimate: { avgPrice: string; worstPrice: string }; deviationPct: string }
  | { action: 'SKIP'; reason: FallbackSkipReason; contracts: string; deviationPct?: string; estimate?: { avgPrice: string; worstPrice: string } };

/**
 * Whether the unfilled remainder may go to market. Checked against the reference price persisted at
 * the initial decision, using the WORST level the remainder would reach (not just the top of book).
 * A pre-submission check cannot guarantee the final fill price: the book can move between this read
 * and execution. The limit is never bypassed to complete an entry.
 */
export function fallbackDecision(i: {
  side: Side;
  referencePrice: string;
  maxAdverseDeviationPct: string;
  requestedContracts: string;
  filledContracts: string;
  qtyStep: string;
  minQty: string;
  book: OrderBook;
  nowMs: number;
}): FallbackDecision {
  const remaining = roundDownToStep(D(i.requestedContracts).minus(i.filledContracts), i.qtyStep);
  if (D(remaining).lte(0)) return { action: 'SKIP', reason: 'NOTHING_REMAINING', contracts: '0' };
  if (D(remaining).lt(i.minQty)) return { action: 'SKIP', reason: 'REMAINDER_BELOW_MINIMUM', contracts: remaining };
  const issue = bookIssue(i.book, i.nowMs);
  if (issue) return { action: 'SKIP', reason: issue, contracts: remaining };
  const est = executableEstimate(i.side, i.book, remaining);
  if (!est) return { action: 'SKIP', reason: 'INSUFFICIENT_DEPTH', contracts: remaining };
  const deviationPct = adverseDeviationPct(i.side, i.referencePrice, est.worstPrice);
  const estimate = { avgPrice: est.avgPrice, worstPrice: est.worstPrice };
  if (D(deviationPct).gt(i.maxAdverseDeviationPct)) return { action: 'SKIP', reason: 'PRICE_DEVIATION_EXCEEDED', contracts: remaining, deviationPct, estimate };
  return { action: 'MARKET', contracts: remaining, estimate, deviationPct };
}

/** Repricing: the passive price the order would join now differs from the resting price. */
export function shouldReprice(side: Side, restingPrice: string, b: OrderBook, tick: string): string | null {
  const p = makerEntryPrice(side, b, tick);
  if (!p) return null;
  return D(p).eq(restingPrice) ? null : p;
}

/* ───────────────────────── Take profit legs ───────────────────────── */

/**
 * A fixed target is already executable when the opposite side of the book is at or beyond it: a
 * Long's closing SELL at the target would take the best bid; a Short's closing BUY would take the
 * best ask. A Post Only order there would be rejected.
 */
export function targetExecutable(positionSide: Side, targetPrice: string, b: OrderBook): boolean {
  return positionSide === 'LONG' ? D(bestBid(b)).gte(targetPrice) : D(bestAsk(b)).lte(targetPrice);
}

export interface TargetLegInput {
  levelId: string;
  ordinal: number;
  triggerPrice: string;
  plannedContracts: string;
  filledContracts: string;
  status: string;
}

export type LegSkipReason = 'TARGET_COMPLETE' | 'LEG_BELOW_STEP' | 'LEG_BELOW_MINIMUM' | 'POSITION_EXHAUSTED';

export const LEG_SKIP_TEXT: Record<LegSkipReason, string> = {
  TARGET_COMPLETE: 'The target is already filled.',
  LEG_BELOW_STEP: 'The target’s unfilled share rounds down to less than one quantity step.',
  LEG_BELOW_MINIMUM: 'The target’s unfilled share is below the exchange minimum order quantity; it is never enlarged to the minimum, so it stays with the software take-profit path.',
  POSITION_EXHAUSTED: 'Earlier targets already account for the whole remaining position.'
};

/**
 * Per-target state of limit take profit (position_targets.limit_state, migration 0048). Only an
 * exchange-confirmed order is RESTING: a saved setting or a request in flight never is.
 *  - PLACEMENT_PENDING: the leg is about to be (or is being) sent.
 *  - AWAITING_POSITION_LINK: the entry is booked but its Bitunix positionId is not linked yet; a CLOSE
 *    needs it, so nothing is sent until the position sync links it.
 *  - SUBMIT_UNCONFIRMED: sent, the answer was lost (timeout); looked up by client ID, never resent blind.
 *  - RESTING / PARTIALLY_FILLED / FILLED: from the exchange's order status and trade records.
 *  - CROSSED: the book is already at or through the target, so a Post Only order would take
 *    liquidity. Maker-only: not placed, not closed at market; re-checked and placed if the price
 *    moves back.
 *  - BELOW_MINIMUM: the target's share is below the exchange minimum (never enlarged).
 *  - REJECTED: the exchange (or a pre-send check) refused the leg; the reason is shown.
 *  - CANCELLED: cancelled (urgent exit, resize, position closed) or cancelled by the exchange.
 *  - RECOVERY_REQUIRED: the exchange state of a leg could not be confirmed within the bounds.
 *  - MARKET_FALLBACK: closed at market because the investor enabled the fallback (taker fees).
 *  - UNAVAILABLE: limit take profit is not available (platform flag / capability / mode); the
 *    target uses the existing software trigger and market close, with the reason shown.
 */
export const TARGET_LIMIT_STATES = [
  'PLACEMENT_PENDING',
  'AWAITING_POSITION_LINK',
  'SUBMIT_UNCONFIRMED',
  'RESTING',
  'PARTIALLY_FILLED',
  'FILLED',
  'CROSSED',
  'BELOW_MINIMUM',
  'REJECTED',
  'CANCELLED',
  'RECOVERY_REQUIRED',
  'MARKET_FALLBACK',
  'UNAVAILABLE'
] as const;
export type TargetLimitState = (typeof TARGET_LIMIT_STATES)[number];

export const TARGET_LIMIT_STATE_TEXT: Record<TargetLimitState, string> = {
  PLACEMENT_PENDING: 'Placement pending',
  AWAITING_POSITION_LINK: 'Waiting for the Bitunix position to be confirmed',
  SUBMIT_UNCONFIRMED: 'Submitted — waiting for Bitunix to confirm',
  RESTING: 'Resting on Bitunix',
  PARTIALLY_FILLED: 'Partially filled',
  FILLED: 'Filled',
  CROSSED: 'Not placed: the price is already at or through the target (maker-only, no market close)',
  BELOW_MINIMUM: 'Not placed: below the exchange minimum order quantity',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  RECOVERY_REQUIRED: 'Recovery required: exchange state not confirmed',
  MARKET_FALLBACK: 'Closed at market (fallback enabled — taker fee)',
  UNAVAILABLE: 'Limit take profit unavailable — market close when triggered'
};

export interface TargetLeg {
  levelId: string;
  ordinal: number;
  price: string;
  /** Quantity the resting closing limit should hold now (0 when skipped). */
  contracts: string;
  skip: LegSkipReason | null;
}

/**
 * Resting closing-limit quantities for unfinished targets: each target's unfilled share (planned −
 * confirmed fills), rounded DOWN to the step, nearest target first, capped so that all legs together
 * never exceed the position's current quantity. A share below the exchange minimum is never inflated
 * to it (that would close more than the target's allocation). `unmanaged` is what no leg holds (the
 * trailing pool, unallocated quantity and rounding residue): it stays with Trailing Take Profit, the
 * stop loss and signal / manual closes.
 */
export function planTargetLegs(targets: TargetLegInput[], positionContracts: string, spec: { qtyStep: string; minQty: string }): { legs: TargetLeg[]; legContracts: string; unmanaged: string } {
  let left = D(positionContracts);
  const legs: TargetLeg[] = [];
  for (const t of [...targets].sort((a, b) => a.ordinal - b.ordinal)) {
    const base = { levelId: t.levelId, ordinal: t.ordinal, price: t.triggerPrice };
    if (t.status === 'DONE' || t.status === 'CANCELLED' || D(t.filledContracts).gte(t.plannedContracts)) {
      legs.push({ ...base, contracts: '0', skip: 'TARGET_COMPLETE' });
      continue;
    }
    if (left.lte(0)) {
      legs.push({ ...base, contracts: '0', skip: 'POSITION_EXHAUSTED' });
      continue;
    }
    const want = Decimal.min(D(t.plannedContracts).minus(t.filledContracts), left);
    const qty = D(roundDownToStep(want, spec.qtyStep));
    if (qty.lte(0)) {
      legs.push({ ...base, contracts: '0', skip: 'LEG_BELOW_STEP' });
      continue;
    }
    if (qty.lt(spec.minQty)) {
      legs.push({ ...base, contracts: '0', skip: 'LEG_BELOW_MINIMUM' });
      continue;
    }
    left = left.minus(qty);
    legs.push({ ...base, contracts: qty.toFixed(), skip: null });
  }
  const legContracts = legs.reduce((s, l) => s.plus(l.contracts), D(0));
  return { legs, legContracts: legContracts.toFixed(), unmanaged: D(positionContracts).minus(legContracts).toFixed() };
}

/* ───────────────────────── Fills, fees, liquidity ───────────────────────── */

export type Liquidity = 'MAKER' | 'TAKER' | 'UNKNOWN';

/**
 * Maker / taker of one exchange fill, from the exchange's own field only. A LIMIT order is NOT
 * evidence of a maker fill (it can cross or be matched on entry).
 */
export function liquidityOf(roleType: string | null | undefined): Liquidity {
  const r = String(roleType ?? '').trim().toUpperCase();
  return r === 'MAKER' ? 'MAKER' : r === 'TAKER' ? 'TAKER' : 'UNKNOWN';
}

export interface FillSummary {
  contracts: string;
  avgPrice: string | null;
  /** Exchange-reported fee total; null when any fill's fee is unknown. */
  fee: string | null;
  makerContracts: string;
  takerContracts: string;
  unknownContracts: string;
  /** MAKER / TAKER when every fill agrees, MIXED, or UNKNOWN when any fill is unclassified and none classified. */
  liquidity: Liquidity | 'MIXED' | 'NONE';
}

export function summarizeFills(fills: { qty: string; price: string; fee: string | null; roleType: string | null }[]): FillSummary {
  let qty = D(0);
  let notional = D(0);
  let fee: Decimal | null = D(0);
  const by: Record<Liquidity, Decimal> = { MAKER: D(0), TAKER: D(0), UNKNOWN: D(0) };
  for (const f of fills) {
    qty = qty.plus(f.qty);
    notional = notional.plus(D(f.qty).times(f.price));
    fee = fee === null || f.fee === null ? null : fee.plus(f.fee);
    const l = liquidityOf(f.roleType);
    by[l] = by[l].plus(f.qty);
  }
  const kinds = (Object.keys(by) as Liquidity[]).filter((k) => by[k].gt(0));
  return {
    contracts: qty.toFixed(),
    avgPrice: qty.gt(0) ? notional.div(qty).toDecimalPlaces(12).toFixed() : null,
    fee: fee === null ? null : fee.toDecimalPlaces(8).toFixed(),
    makerContracts: by.MAKER.toFixed(),
    takerContracts: by.TAKER.toFixed(),
    unknownContracts: by.UNKNOWN.toFixed(),
    liquidity: kinds.length === 0 ? 'NONE' : kinds.length === 1 ? kinds[0]! : 'MIXED'
  };
}

/* ───────────────────────── Progress labels (UI / audit) ───────────────────────── */

export const ENTRY_PHASES = ['PREPARING', 'LIMIT_WORKING', 'CANCEL_PENDING', 'FALLBACK_PENDING', 'FALLBACK_SUBMITTED', 'FINALIZING', 'COMPLETE'] as const;
export type EntryPhase = (typeof ENTRY_PHASES)[number];

export const ENTRY_PHASE_TEXT: Record<EntryPhase, string> = {
  PREPARING: 'Reading the execution exchange order book',
  LIMIT_WORKING: 'Entry waiting as a Post Only limit',
  CANCEL_PENDING: 'Entry limit cancellation pending',
  FALLBACK_PENDING: 'Checking the market fallback price guard',
  FALLBACK_SUBMITTED: 'Market fallback submitted',
  FINALIZING: 'Recording the confirmed fills',
  COMPLETE: 'Entry execution complete'
};

export type EntryInterruption =
  | 'SUPERSEDED_BY_SIGNAL'
  | 'TRADING_DISABLED'
  | 'OUTSIDE_TRADING_WINDOW'
  | 'LIVE_GATE_CLOSED'
  | 'POSITION_CLOSED_DURING_ENTRY'
  | 'PROTECTION_UNVERIFIED'
  | 'BOOK_UNAVAILABLE'
  | 'ORDER_REJECTED'
  | 'POST_ONLY_RETRIES_EXHAUSTED'
  /** The strategy version's ADX filter no longer allows new entries (or its data became unavailable). */
  | 'ADX_ENTRY_BLOCKED'
  | 'SMT_ENTRY_BLOCKED';

export const ENTRY_INTERRUPTION_TEXT: Record<EntryInterruption, string> = {
  SUPERSEDED_BY_SIGNAL: 'An opposite signal arrived while the entry was working: the unfilled remainder was cancelled and not sent to market.',
  TRADING_DISABLED: 'Trading was paused or removed for this order block while the entry was working: the remainder was cancelled.',
  OUTSIDE_TRADING_WINDOW: 'The trading window or weekday closed while the entry was working: the remainder was cancelled.',
  LIVE_GATE_CLOSED: 'A Live gate (platform switch, connection, approval, halt or limits) closed while the entry was working: the remainder was cancelled.',
  POSITION_CLOSED_DURING_ENTRY: 'The filled part of the entry was closed on the exchange (stop loss or manual) while the remainder was pending: the remainder was cancelled so it cannot reopen the position.',
  PROTECTION_UNVERIFIED: 'A partial fill was not confirmed as covered by the stop loss: the remainder was cancelled and the filled part follows the existing protection-failure policy.',
  BOOK_UNAVAILABLE: 'The execution exchange order book could not be read (or was invalid) within the bounded retries: no order was sent.',
  ORDER_REJECTED: 'The exchange rejected the Post Only entry order.',
  POST_ONLY_RETRIES_EXHAUSTED: 'Every Post Only attempt was rejected because the book moved onto the price; the remainder went to the market fallback check.',
  SMT_ENTRY_BLOCKED: 'The SMT divergence check blocked new entries (or its candle data became unavailable) while the entry was working: the unfilled remainder was cancelled and not sent to market. Any filled part is kept and protected.',
  ADX_ENTRY_BLOCKED: 'The ADX entry filter blocked new entries (or its candle data became unavailable) while the entry was working: the unfilled remainder was cancelled and not sent to market. Any filled part keeps its stop loss and exits.'
};
