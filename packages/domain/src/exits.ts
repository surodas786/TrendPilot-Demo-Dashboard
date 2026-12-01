import { Decimal } from './decimal';
import { allocateContracts, type PriceBasis } from './orderBlock';
import type { SignalAction } from './signals';
import type { OppositePolicy } from './strategy';

/**
 * EXT-01…07 and STR-04/05/06 exit rules for paper positions. Pure functions.
 */

/**
 * TRAILING_TAKE_PROFIT is the current trailing exit. TRAILING_STOP is kept only for positions
 * opened before Trailing Take Profit existed: they keep the behaviour saved with them.
 */
export type ExitReason =
  | 'STOP_LOSS'
  | 'TAKE_PROFIT'
  | 'TRAILING_TAKE_PROFIT'
  | 'TRAILING_STOP'
  | 'SIGNAL_CLOSE'
  | 'OPPOSITE_SIGNAL_CLOSE'
  | 'REVERSAL_CLOSE'
  | 'MANUAL_CLOSE'
  | 'PROTECTION_FAILURE'
  /** Live: reduced at MEXC outside TrendPilot (manual close on the exchange), found by private sync. */
  | 'EXTERNAL_CLOSE'
  /** Live: closed by MEXC liquidation, found by private sync. */
  | 'LIQUIDATION';

export const EXIT_REASON_TEXT: Record<ExitReason, string> = {
  STOP_LOSS: 'The attached stop loss was triggered.',
  TAKE_PROFIT: 'A take-profit target was reached.',
  TRAILING_TAKE_PROFIT: 'After Trailing Take Profit activated, price pulled back by the trail distance from its best level.',
  TRAILING_STOP: 'Price came back to the trailing stop level (legacy trailing stop saved with this position).',
  SIGNAL_CLOSE: 'A matching close signal was received.',
  OPPOSITE_SIGNAL_CLOSE: 'An opposite signal closed the position (policy: close position only).',
  REVERSAL_CLOSE: 'An opposite signal closed the position to reverse it (policy: close and reverse).',
  MANUAL_CLOSE: 'You closed the position at market.',
  PROTECTION_FAILURE: 'The stop loss could not be confirmed at the venue, so the position was closed at market to remove unprotected exposure.',
  EXTERNAL_CLOSE: 'The position was reduced or closed directly on MEXC, outside TrendPilot; TrendPilot recorded the exchange fills.',
  LIQUIDATION: 'MEXC liquidated the position.'
};

type Side = 'LONG' | 'SHORT';
const D = (v: Decimal.Value) => new Decimal(v);

/** Price on the requested basis from a quote. */
export const basisPrice = (q: { mark: string; last: string }, basis: PriceBasis) => (basis === 'MARK' ? q.mark : q.last);

/**
 * Fixed TP target from the confirmed average entry. Rounded toward entry to the tick so the
 * target is never further than configured.
 */
export function takeProfitPrice(side: Side, avgEntry: string, movePct: string, tick: string): string {
  const raw = side === 'LONG' ? D(avgEntry).times(D(1).plus(D(movePct).div(100))) : D(avgEntry).times(D(1).minus(D(movePct).div(100)));
  return raw.div(tick).toDecimalPlaces(0, side === 'LONG' ? Decimal.ROUND_DOWN : Decimal.ROUND_UP).times(tick).toFixed();
}

/** EXT-07: Long TP at or above target; Short TP at or below. */
export const takeProfitReached = (side: Side, price: string, target: string) => (side === 'LONG' ? D(price).gte(target) : D(price).lte(target));

/** A Long's stop sells when price falls to it; a Short's stop buys when price rises to it. */
export const stopReached = (positionSide: Side, price: string, stop: string) => (positionSide === 'LONG' ? D(price).lte(stop) : D(price).gte(stop));

/** Gross realized P&L of closing `contracts` at `exitPrice`. Fees are booked separately. */
export function realizedPnl(side: Side, avgEntry: string, exitPrice: string, contracts: string, multiplier: string): string {
  const qty = D(contracts).times(multiplier);
  const diff = side === 'LONG' ? D(exitPrice).minus(avgEntry) : D(avgEntry).minus(exitPrice);
  return diff.times(qty).toDecimalPlaces(8).toFixed();
}

/**
 * Margin released by a close, proportional to the closed share. The final close releases the
 * exact remainder so rounding can never leave margin behind or release more than was posted.
 */
export function marginRelease(marginRemaining: string, contractsBefore: string, contractsClosed: string): string {
  if (D(contractsClosed).gte(contractsBefore)) return D(marginRemaining).toFixed();
  return D(marginRemaining).times(contractsClosed).div(contractsBefore).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed();
}

export type SignalExitDecision =
  | { kind: 'CLOSE'; reason: ExitReason }
  | { kind: 'HOLD'; reason: 'KEEP_OPEN' | 'SAME_DIRECTION' }
  | { kind: 'NONE'; reason: 'CLOSE_SIDE_MISMATCH' };

/**
 * STR-03/04/05 for an existing managed position, using the policy saved with the position.
 * Entry restrictions (pause, weekday, EMA) never apply here.
 */
export function decideSignalExit(action: SignalAction, positionSide: Side, savedPolicy: OppositePolicy): SignalExitDecision {
  if (action === 'CLOSE_LONG' || action === 'CLOSE_SHORT') {
    const matches = (action === 'CLOSE_LONG' && positionSide === 'LONG') || (action === 'CLOSE_SHORT' && positionSide === 'SHORT');
    return matches ? { kind: 'CLOSE', reason: 'SIGNAL_CLOSE' } : { kind: 'NONE', reason: 'CLOSE_SIDE_MISMATCH' };
  }
  const flipSide: Side = action === 'BULLISH_FLIP' ? 'LONG' : 'SHORT';
  if (flipSide === positionSide) return { kind: 'HOLD', reason: 'SAME_DIRECTION' };
  if (savedPolicy === 'KEEP_OPEN') return { kind: 'HOLD', reason: 'KEEP_OPEN' };
  return { kind: 'CLOSE', reason: savedPolicy === 'CLOSE_ONLY' ? 'OPPOSITE_SIGNAL_CLOSE' : 'REVERSAL_CLOSE' };
}

/* ───────────────────────── EXT-03 split take profit ───────────────────────── */

export interface PlannedTarget {
  levelId: string;
  ordinal: number;
  movePct: string;
  closePct: string;
  triggerPrice: string;
  plannedContracts: string;
}

/**
 * Targets from the saved plan and the confirmed fill. Each closes `closePct` of the base
 * (initially filled) quantity, rounded down to the contract step. A plan that allocates exactly
 * 100% gives the last target the exact remainder, so the targets add up to the whole position;
 * a smaller allocation leaves the remainder to the trailing stop (or the stop loss).
 */
export function planTargets(
  side: Side,
  avgEntry: string,
  baseContracts: string,
  tp: { mode: 'FIXED' | 'SPLIT' | 'OFF'; levels: { id: string; movePct: string; closePct: string }[] },
  spec: { priceTick: string; qtyStep: string }
): PlannedTarget[] {
  if (tp.mode === 'OFF' || tp.levels.length === 0) return [];
  // A fixed target closes its saved share: 100 %, or less when Trailing Take Profit manages the rest.
  const levels = tp.mode === 'FIXED' ? [tp.levels[0]!] : tp.levels;
  const full = levels.reduce((sum, l) => sum.plus(l.closePct), D(0)).eq(100);
  let allocated = D(0);
  return levels.map((l, i) => {
    const last = i === levels.length - 1;
    const share = full && last ? D(baseContracts).minus(allocated) : D(baseContracts).times(l.closePct).div(100).div(spec.qtyStep).floor().times(spec.qtyStep);
    allocated = allocated.plus(share);
    return { levelId: l.id, ordinal: i + 1, movePct: l.movePct, closePct: l.closePct, triggerPrice: takeProfitPrice(side, avgEntry, l.movePct, spec.priceTick), plannedContracts: share.toFixed() };
  });
}

export type TargetStatus = 'PENDING' | 'REQUESTED' | 'PARTIAL' | 'DONE' | 'CANCELLED';

/** Target status from confirmed fills only — a touched target is not a fill (EXT-06). */
export function targetStatusAfter(planned: string, filled: string, inFlight: boolean): TargetStatus {
  if (D(filled).gte(planned)) return 'DONE';
  if (inFlight) return 'REQUESTED';
  return D(filled).gt(0) ? 'PARTIAL' : 'PENDING';
}

/* ───────────────────────── exit allocation (Take Profit / Trailing Take Profit) ───────────────────────── */

export interface ExitPlan {
  /** Take-profit targets with their share of the Take Profit allocation (zero-size targets omitted). */
  targets: PlannedTarget[];
  /** Contracts assigned to Trailing Take Profit (0 when it is off). */
  trailingContracts: string;
  takeProfitContracts: string;
}

/**
 * Splits the confirmed opening quantity between Take Profit (its overall allocation, when on) and
 * the trailing pool (the rest, when Trailing Take Profit is on), then divides the Take Profit
 * share between its targets. Each split target closes its share of the Take Profit allocation; the
 * last one gets the exact remainder so the targets add up to it.
 */
export function planExits(
  side: Side,
  avgEntry: string,
  baseContracts: string,
  s: { takeProfit: { mode: 'FIXED' | 'SPLIT' | 'OFF'; levels: { id: string; movePct: string; closePct: string }[]; allocationPct?: string | null }; trailing: { enabled: boolean } },
  spec: { priceTick: string; qtyStep: string }
): ExitPlan {
  const a = allocateContracts(baseContracts, s, spec.qtyStep);
  const targets = D(a.takeProfitContracts).gt(0) ? planTargets(side, avgEntry, a.takeProfitContracts, s.takeProfit, spec).filter((t) => D(t.plannedContracts).gt(0)) : [];
  return { targets, trailingContracts: a.trailingContracts, takeProfitContracts: a.takeProfitContracts };
}

/* ───────────────────────── partial exits (1-100 %) ───────────────────────── */

/**
 * Contracts one trailing trigger or target close closes: `closePct` of `pool`, rounded DOWN to the
 * contract step. 100% is the whole pool exactly (no rounding), so a full close never leaves dust.
 */
export function partialCloseContracts(pool: string, closePct: string, qtyStep: string): string {
  const base = D(pool);
  if (base.lte(0)) return '0';
  if (D(closePct).gte(100)) return base.toFixed();
  return Decimal.min(base, base.times(closePct).div(100).div(qtyStep).floor().times(qtyStep)).toFixed();
}

export type PartialExitIssueCode = 'EXIT_BELOW_STEP' | 'EXIT_BELOW_MINIMUM' | 'RESIDUAL_BELOW_MINIMUM' | 'NOT_STEP_MULTIPLE';

export const PARTIAL_EXIT_ISSUE_TEXT: Record<PartialExitIssueCode, string> = {
  EXIT_BELOW_STEP: 'The share rounds down to less than one contract step, so nothing can be closed.',
  EXIT_BELOW_MINIMUM: 'The partial close is below the exchange minimum order quantity.',
  RESIDUAL_BELOW_MINIMUM: 'The quantity left open would be below the exchange minimum order quantity.',
  NOT_STEP_MULTIPLE: 'The quantity is not a whole number of contract steps.'
};

/**
 * Whether closing `contracts` of `remaining` is a valid order at the exchange. A partial close is
 * never widened into a full close: an invalid one is reported and not sent. Closing everything
 * (`contracts` = `remaining`) is always valid (the exchange's close path accepts the whole leg).
 */
export function partialExitCheck(contracts: string, remaining: string, spec: { qtyStep: string; minQty: string }): { ok: true } | { ok: false; code: PartialExitIssueCode; message: string } {
  const q = D(contracts);
  const rem = D(remaining);
  const fail = (code: PartialExitIssueCode) => ({ ok: false as const, code, message: PARTIAL_EXIT_ISSUE_TEXT[code] });
  if (q.lte(0)) return fail('EXIT_BELOW_STEP');
  if (q.gte(rem)) return { ok: true };
  if (!q.div(spec.qtyStep).isInteger()) return fail('NOT_STEP_MULTIPLE');
  if (q.lt(spec.minQty)) return fail('EXIT_BELOW_MINIMUM');
  const left = rem.minus(q);
  if (left.gt(0) && left.lt(spec.minQty)) return fail('RESIDUAL_BELOW_MINIMUM');
  return { ok: true };
}

/** Price at which a trailing target close fires (rounded toward entry: never further than configured). */
export const targetClosePrice = (side: Side, avgEntry: string, movePct: string, tick: string): string => takeProfitPrice(side, avgEntry, movePct, tick);

/**
 * How a take-profit target fires.
 * - ARM_PULLBACK (current): reaching the target only arms it; a later price back through the
 *   target (below it for a Long, above it for a Short) closes the target's quantity at market.
 * - TOUCH: positions opened before this rule close as soon as the target is reached; they keep
 *   the behaviour saved with them.
 */
export type TargetTriggerRule = 'ARM_PULLBACK' | 'TOUCH';

/**
 * One price for one target. The first price at or beyond the target arms it and never closes
 * on the same price; the trigger needs a later price strictly back through the target.
 */
export function advanceTarget(side: Side, rule: TargetTriggerRule, armed: boolean, price: string, target: string): { arm: boolean; trigger: boolean } {
  const reached = takeProfitReached(side, price, target);
  if (rule === 'TOUCH') return { arm: false, trigger: reached };
  if (!armed) return { arm: reached, trigger: false };
  const back = side === 'LONG' ? D(price).lt(target) : D(price).gt(target);
  return { arm: false, trigger: back };
}

/* ───────────────────────── EXT-04 trailing take profit ───────────────────────── */

/**
 * TAKE_PROFIT: Trailing Take Profit. It arms only after the activation move, then closes, at
 * market, the quantity no take-profit target reserves.
 * STOP: the legacy trailing stop of positions opened before. It may be active from entry and
 * closes the whole remaining position. It is never created for new entries.
 */
export type TrailingKind = 'TAKE_PROFIT' | 'STOP';

/**
 * Contracts Trailing Take Profit may close: what is open minus what unfinished targets still
 * reserve (their planned share less confirmed fills). A trailing close and a target can
 * therefore never close the same contracts.
 */
export function trailingTakeProfitContracts(openContracts: string, targets: { status: string; plannedContracts: string; filledContracts: string }[]): string {
  const reserved = targets
    .filter((t) => t.status !== 'DONE' && t.status !== 'CANCELLED')
    .reduce((sum, t) => sum.plus(Decimal.max(0, D(t.plannedContracts).minus(t.filledContracts))), D(0));
  return Decimal.max(0, D(openContracts).minus(reserved)).toFixed();
}

const toTick = (v: Decimal, tick: string, mode: Decimal.Rounding) => v.div(tick).toDecimalPlaces(0, mode).times(tick);

/** Price at which trailing activates: a favourable move from entry. Null = active from entry. */
export function trailingActivationPrice(side: Side, avgEntry: string, activationPct: string | null, tick: string): string | null {
  if (activationPct === null) return null;
  const raw = side === 'LONG' ? D(avgEntry).times(D(1).plus(D(activationPct).div(100))) : D(avgEntry).times(D(1).minus(D(activationPct).div(100)));
  return toTick(raw, tick, side === 'LONG' ? Decimal.ROUND_UP : Decimal.ROUND_DOWN).toFixed();
}

/** Long: high less distance (rounded down). Short: low plus distance (rounded up). Never closer than configured. */
export function trailingLevelFrom(side: Side, watermark: string, distancePct: string, tick: string): string {
  const raw = side === 'LONG' ? D(watermark).times(D(1).minus(D(distancePct).div(100))) : D(watermark).times(D(1).plus(D(distancePct).div(100)));
  return toTick(raw, tick, side === 'LONG' ? Decimal.ROUND_DOWN : Decimal.ROUND_UP).toFixed();
}

/**
 * WAITING: not yet activated. ACTIVE: tracking the best price; a pullback to `level` triggers.
 * REARM (partial trailing): the current cycle's close is complete; nothing triggers until price
 * makes a new best beyond `cycleExtreme` (the best price of the completed cycle), which starts a
 * fresh retracement cycle from that new extreme.
 */
export interface TrailingState {
  status: 'WAITING' | 'ACTIVE' | 'REARM';
  activationPrice: string | null;
  watermark: string | null;
  level: string | null;
  cycleExtreme?: string | null;
}

export interface TrailingStep {
  state: TrailingState;
  activated: boolean;
  /** The level moved (only ever tighter). */
  tightened: boolean;
  triggered: boolean;
  /** REARM → ACTIVE: a new best price beyond the completed cycle's extreme started a new cycle. */
  rearmed?: boolean;
}

/**
 * One price on the trailing stop's saved basis. The trigger is checked against the level held
 * before this price, then the watermark (highest for a Long, lowest for a Short) and the level
 * move — tighten-only.
 */
export function advanceTrailing(side: Side, s: TrailingState, price: string, cfg: { distancePct: string; tick: string }): TrailingStep {
  const long = side === 'LONG';
  if (s.status === 'REARM') {
    const beyond = s.cycleExtreme == null || (long ? D(price).gt(s.cycleExtreme) : D(price).lt(s.cycleExtreme));
    if (!beyond) return { state: s, activated: false, tightened: false, triggered: false };
    const level = trailingLevelFrom(side, price, cfg.distancePct, cfg.tick);
    return { state: { ...s, status: 'ACTIVE', watermark: D(price).toFixed(), level }, activated: false, tightened: true, triggered: false, rearmed: true };
  }
  if (s.status === 'WAITING') {
    const reached = s.activationPrice === null || (long ? D(price).gte(s.activationPrice) : D(price).lte(s.activationPrice));
    if (!reached) return { state: s, activated: false, tightened: false, triggered: false };
    const level = trailingLevelFrom(side, price, cfg.distancePct, cfg.tick);
    return { state: { ...s, status: 'ACTIVE', watermark: D(price).toFixed(), level }, activated: true, tightened: true, triggered: false };
  }
  const level = s.level!;
  if (long ? D(price).lte(level) : D(price).gte(level)) return { state: s, activated: false, tightened: false, triggered: true };
  const better = long ? D(price).gt(s.watermark!) : D(price).lt(s.watermark!);
  if (!better) return { state: s, activated: false, tightened: false, triggered: false };
  const candidate = trailingLevelFrom(side, price, cfg.distancePct, cfg.tick);
  const tighter = long ? D(candidate).gt(level) : D(candidate).lt(level);
  return { state: { ...s, watermark: D(price).toFixed(), level: tighter ? candidate : level }, activated: false, tightened: tighter, triggered: false };
}

/* ───────────────────────── STR-06 close and reverse ───────────────────────── */

export type ReversalWithheldReason =
  | 'REVERSAL_CLOSE_INCOMPLETE'
  | 'REVERSAL_NOT_FLAT'
  | 'REVERSAL_PROTECTION_UNRECONCILED'
  | 'REVERSAL_ORDERS_UNRESOLVED'
  | 'REVERSAL_CLOSED_ON_EXCHANGE'
  | 'REVERSAL_BALANCE_UNAVAILABLE'
  | 'REVERSAL_OPPOSITE_LEG_EXISTS'
  | 'REVERSAL_STRATEGY_CHANGED';

export const REVERSAL_REASON_TEXT: Record<ReversalWithheldReason, string> = {
  REVERSAL_CLOSE_INCOMPLETE: 'The closing order did not confirm a flat position, so the opposite entry was withheld. The remainder stays protected by its stop.',
  REVERSAL_NOT_FLAT: 'The venue still reports exposure, so the opposite entry was withheld.',
  REVERSAL_PROTECTION_UNRECONCILED: 'The old stop is still active at the venue, so the opposite entry was withheld.',
  REVERSAL_ORDERS_UNRESOLVED: 'Another order is still unresolved for this contract, so the opposite entry was withheld.',
  REVERSAL_CLOSED_ON_EXCHANGE: 'The position was closed directly on the exchange, not by the closing order, so the opposite entry was withheld.',
  REVERSAL_BALANCE_UNAVAILABLE: 'The current MEXC balance could not be read, so the margin check could not run and the opposite entry was withheld.',
  REVERSAL_OPPOSITE_LEG_EXISTS: 'MEXC (Hedge mode) already holds a position on the opposite side and this order block does not allow adding to a position, so the opposite entry was withheld.',
  REVERSAL_STRATEGY_CHANGED:
    'The order block now uses a different strategy than the one that opened and closed this position, so the opposite entry was withheld. New entries follow the strategy the block uses now.'
};

/** A reversal whose opening leg was withheld because the original close was not confirmed. */
export const isReversalWithheld = (reason: string | null | undefined): boolean => !!reason && reason in REVERSAL_REASON_TEXT;
