import { newClientOrderId } from './clientOrderId';
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  advanceTarget,
  advanceTrailing,
  partialCloseContracts,
  partialExitCheck,
  trailingTakeProfitContracts,
  basisPrice,
  Decimal,
  EXIT_REASON_TEXT,
  marginRelease,
  planTargets,
  realizedPnl,
  takeProfitReached,
  targetStatusAfter,
  type ExitReason,
  type PriceBasis,
  type TargetTriggerRule,
  type TrailingKind,
  type TrailingState
} from '@trendpilot/domain';
import type { QuoteChannel } from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { completeJob, deferJob, enqueueJob, type JobRow } from '../jobs';
import { ACK_RECHECK_MS, ACK_WAIT_MS, acceptanceEvidence } from '../live/orderEvidence';
import { fills, instruments, marketQuotes, orderIntents, positionExits, positions, positionTargets } from '../schema';
import { book } from './accounts';
import { latestQuote } from './market';
import { paperVenue } from '../venue/paper';
import { resolveAccountVenue } from '../live/liveMode';
import type { ExecutionVenue } from '../venue/types';
import { AUTO_CLOSE_RETRY, classifyCloseRejection } from '../venue/closeRejection';
import { listStopFills, triggerStops, type CloseResult, type VenueQuote } from './simulator';
import { activeTakeProfitOrders, clearTakeProfitLegsForClose, scheduleTakeProfitSync, wantsLimitTakeProfit } from '../live/takeProfitLimits';

/**
 * Paper exits (EXT-01 stop loss, EXT-02/03 fixed and split TP, EXT-04 trailing stop, EXT-05
 * signal/manual close, EXT-06 races, STR-06 the closing leg of a reversal).
 *
 * - Every exit except a venue-triggered stop is a persisted CLOSE intent with a stable client
 *   order ID, committed before anything is sent. The unique "one unresolved operation per
 *   scope" index serialises exits per position (ARC-02), which also caps the aggregate closing
 *   quantity: a second exit can only be requested after the first is reconciled.
 * - Closes are reduce-only at the venue, capped at the confirmed remaining quantity, so a close
 *   can never flip the position.
 * - Results are recorded once per venue fill (unique fill ID): realized P&L, fee and margin
 *   release are ledger rows that can only be booked once. Target progress moves only on
 *   confirmed fills — a touched target is not a fill.
 * - The stop is resized after every partial exit and cleared only after the venue confirms zero.
 * - Trailing Take Profit is a software trigger with persisted activation, watermark and level;
 *   the fixed venue stop stays in place as protection for the whole open quantity, before and
 *   after activation. It closes only its own allocation ("Position to close (%)" of the
 *   confirmed opening quantity), tracked by confirmed fills.
 * - Take-profit targets of current positions arm when reached (persisted) and close their
 *   allocation on a later pullback through the target; arming alone never closes anything.
 * - Partial Trailing Take Profit (positions opened from migration 0037): each trigger closes its
 *   share of the trailing pool (remaining quantity no unfinished target reserves). The quantity is
 *   fixed and persisted when the trigger fires, before any submission; retries and partial fills
 *   complete that quantity and never recalculate a new percentage. A completed cycle rearms only
 *   after a new best price beyond the cycle's extreme. The optional target close inside trailing
 *   is one-shot per position. The fixed stop keeps covering the remainder (resized after each fill).
 * - Live: a trigger that stays true re-evaluates on every price, so a rejected close must not
 *   become a new order per tick (13 Nov 2026: trailing TP resent with MEXC 2001). A deterministic
 *   rejection halts automatic exits for the position (`exitHaltedAt`); other rejections of the
 *   same trigger are spaced by AUTO_CLOSE_RETRY.backoffMs and halt after maxAttempts. A manual
 *   close is always accepted.
 */

export const PAPER_CLOSE_JOB = 'paper.close';
export const MARKET_TICK_JOB = 'market.tick';
/** STR-06: the opening leg of a reversal, evaluated only after the close is terminal. */
export const PAPER_REVERSE_JOB = 'paper.reverse';

type PositionRow = typeof positions.$inferSelect;
type IntentRow = typeof orderIntents.$inferSelect;
type TargetRow = typeof positionTargets.$inferSelect;
const UNRESOLVED = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'] as const;
const D = (v: Decimal.Value) => new Decimal(v);
/** Intent `targetLevelId` of the one-shot target close inside Trailing Take Profit (no position_targets row). */
export const TRAIL_TARGET_ID = 'TRAIL_TARGET';

export type ExitRequestResult =
  | { status: 'REQUESTED'; intentId: string }
  | { status: 'IN_PROGRESS'; intentId: string | null }
  | { status: 'NOT_OPEN' }
  /** Live: automatic exits are halted for this position (a deterministic rejection or the retry budget). */
  | { status: 'HALTED'; reason: string }
  /** Live: the same trigger was rejected moments ago; the next attempt waits for the backoff. */
  | { status: 'BACKOFF'; retryAt: Date };

/** Halts automatic exits for a position (first reason wins; caller's transaction). */
export async function haltPositionExits(tx: Executor, positionId: string, reason: string, intentId: string | null, now: Date): Promise<void> {
  await tx
    .update(positions)
    .set({ exitHaltedAt: now, exitHaltReason: reason.slice(0, 300), exitHaltIntentId: intentId, updatedAt: sql`now()` })
    .where(and(eq(positions.id, positionId), isNull(positions.exitHaltedAt)));
}

/**
 * Rejected automatic attempts of one trigger (reason + target) since the position's last booked
 * exit and since an operator last cleared a halt (either starts a fresh budget), newest first.
 */
async function rejectedAttempts(tx: Executor, p: PositionRow, reason: ExitReason, targetLevelId: string | null) {
  const [lastExit] = await tx.select({ at: positionExits.createdAt }).from(positionExits).where(eq(positionExits.positionId, p.id)).orderBy(desc(positionExits.createdAt)).limit(1);
  return tx
    .select({ id: orderIntents.id, resolvedAt: orderIntents.resolvedAt, stateReason: orderIntents.stateReason })
    .from(orderIntents)
    .where(
      and(
        eq(orderIntents.positionId, p.id),
        eq(orderIntents.kind, 'CLOSE'),
        eq(orderIntents.state, 'REJECTED'),
        eq(orderIntents.exitReason, reason),
        targetLevelId ? eq(orderIntents.targetLevelId, targetLevelId) : isNull(orderIntents.targetLevelId),
        ...(lastExit ? [gt(orderIntents.createdAt, lastExit.at)] : []),
        ...(p.exitRetryFrom ? [gt(orderIntents.createdAt, p.exitRetryFrom)] : [])
      )
    )
    .orderBy(desc(orderIntents.createdAt));
}

/**
 * Persists a CLOSE intent and its job (caller's transaction). One unresolved operation per
 * position scope. `contracts` defaults to the whole confirmed remaining quantity.
 */
export async function requestExit(
  tx: Executor,
  input: {
    position: PositionRow;
    reason: ExitReason;
    now: Date;
    contracts?: string;
    targetLevelId?: string | null;
    decisionId?: string | null;
    eventId?: string | null;
    idempotencyKey?: string | null;
    requestedBy?: string | null;
  }
): Promise<ExitRequestResult> {
  const p = input.position;
  if (p.status !== 'OPEN' || D(p.contracts).lte(0)) return { status: 'NOT_OPEN' };
  const contracts = Decimal.min(input.contracts ?? p.contracts, p.contracts);
  if (contracts.lte(0)) return { status: 'NOT_OPEN' };
  // Live automatic exits: never resubmit a trigger the exchange refused (manual closes always pass).
  if (p.mode === 'LIVE' && input.reason !== 'MANUAL_CLOSE') {
    if (p.exitHaltedAt) return { status: 'HALTED', reason: p.exitHaltReason ?? 'EXIT_HALTED' };
    const rejected = await rejectedAttempts(tx, p, input.reason, input.targetLevelId ?? null);
    if (rejected.length >= AUTO_CLOSE_RETRY.maxAttempts) {
      const reason = `EXIT_RETRY_LIMIT ${input.reason}: last ${rejected[0]!.stateReason ?? 'REJECTED'}`;
      await haltPositionExits(tx, p.id, reason, rejected[0]!.id, input.now);
      return { status: 'HALTED', reason };
    }
    const last = rejected[0]?.resolvedAt;
    if (last && input.now.getTime() - last.getTime() < AUTO_CLOSE_RETRY.backoffMs) return { status: 'BACKOFF', retryAt: new Date(last.getTime() + AUTO_CLOSE_RETRY.backoffMs) };
  }
  const [busy] = await tx
    .select({ id: orderIntents.id })
    .from(orderIntents)
    .where(and(eq(orderIntents.paperAccountId, p.paperAccountId), eq(orderIntents.instrumentId, p.instrumentId), eq(orderIntents.mode, p.mode), inArray(orderIntents.state, [...UNRESOLVED])));
  if (busy) return { status: 'IN_PROGRESS', intentId: busy.id };
  const [row] = await tx
    .insert(orderIntents)
    .values({
      ownerId: p.ownerId,
      paperAccountId: p.paperAccountId,
      orderBlockId: p.orderBlockId,
      decisionId: input.decisionId ?? null,
      eventId: input.eventId ?? null,
      instrumentId: p.instrumentId,
      mode: p.mode,
      kind: 'CLOSE',
      side: p.side,
      positionId: p.id,
      exitReason: input.reason,
      targetLevelId: input.targetLevelId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      requestedBy: input.requestedBy ?? null,
      clientOrderId: newClientOrderId(),
      contracts: contracts.toFixed(),
      quantity: D(p.quantity).times(contracts).div(p.contracts).toFixed(),
      expectedPrice: p.avgEntryPrice,
      stopPrice: p.stopPrice,
      stopBasis: p.stopBasis,
      leverage: p.leverage,
      marginMode: p.marginMode,
      reservedUsdt: '0',
      sizing: {},
      settingsSnapshot: p.settingsSnapshot
    })
    .onConflictDoNothing()
    .returning({ id: orderIntents.id });
  if (!row) return { status: 'IN_PROGRESS', intentId: null }; // a concurrent request won the scope
  await enqueueJob(tx, { kind: PAPER_CLOSE_JOB, dedupeKey: `${PAPER_CLOSE_JOB}:${row.id}`, payload: { intentId: row.id }, runAfter: input.now });
  return { status: 'REQUESTED', intentId: row.id };
}

/**
 * Records one confirmed exit fill against a locked position, exactly once. Afterwards the
 * target (if any) advances by the confirmed quantity, the venue protection is resized
 * (partial) or, once the venue confirms zero, cleared.
 */
export async function recordExitFill(
  db: Db,
  tx: Executor,
  input: {
    position: PositionRow;
    /** `realizedPnl`: the exchange's own figure for these fills (Live sync); computed from the price when absent. */
    fill: { fillId: string; contracts: string; price: string; fee: string; filledAt: Date; realizedPnl?: string | null };
    reason: ExitReason;
    intentId: string | null;
    targetLevelId?: string | null;
    now: Date;
    venue?: ExecutionVenue;
    /**
     * Live manual-close reconciliation: the caller has already confirmed that the venue holds none
     * of THIS position (matched by exchange position ID, so a newer position on the same symbol does
     * not count). The position closes even if a stop is still listed (the caller reports that stop).
     */
    venueConfirmedFlat?: boolean;
  }
): Promise<{ recorded: boolean; remaining: string; closed: boolean }> {
  const p = input.position;
  const venue = input.venue ?? paperVenue(db);
  const [inst] = await tx.select().from(instruments).where(eq(instruments.id, p.instrumentId));
  const before = D(p.contracts);
  const qty = Decimal.min(input.fill.contracts, before); // never more than the managed quantity
  const remaining = before.minus(qty);
  const pnl = input.fill.realizedPnl != null && qty.eq(input.fill.contracts) ? D(input.fill.realizedPnl).toFixed() : realizedPnl(p.side as 'LONG' | 'SHORT', p.avgEntryPrice, input.fill.price, qty.toFixed(), inst!.contractMultiplier);
  const release = marginRelease(p.marginUsdt, before.toFixed(), qty.toFixed());

  const [exit] = await tx
    .insert(positionExits)
    .values({
      ownerId: p.ownerId,
      paperAccountId: p.paperAccountId,
      positionId: p.id,
      intentId: input.intentId,
      reason: input.reason,
      exchangeFillId: input.fill.fillId,
      contracts: qty.toFixed(),
      price: input.fill.price,
      fee: input.fill.fee,
      realizedPnl: pnl,
      marginReleased: release,
      remainingContracts: remaining.toFixed(),
      filledAt: input.fill.filledAt
    })
    .onConflictDoNothing({ target: [positionExits.paperAccountId, positionExits.exchangeFillId] })
    .returning({ id: positionExits.id });
  if (!exit) return { recorded: false, remaining: D(p.contracts).toFixed(), closed: p.status === 'CLOSED' };

  const account = { id: p.paperAccountId, ownerId: p.ownerId };
  await book(tx, account, [
    { kind: 'REALIZED_PNL', bucket: 'WALLET', amount: pnl, refType: 'fill', refId: input.fill.fillId, memo: `Realized P&L (${input.reason})` },
    { kind: 'TRADING_FEE', bucket: 'WALLET', amount: D(input.fill.fee).neg().toFixed(), refType: 'fill', refId: input.fill.fillId, memo: 'Simulated taker fee (exit)' },
    { kind: 'POSITION_MARGIN_RELEASE', bucket: 'POSITION_MARGIN', amount: D(release).neg().toFixed(), refType: 'fill', refId: input.fill.fillId, memo: 'Margin released by exit' }
  ]);

  // EXT-03: the target advances by the confirmed fill only (capped at its planned share).
  if (input.targetLevelId) {
    const [t] = await tx.select().from(positionTargets).where(and(eq(positionTargets.positionId, p.id), eq(positionTargets.levelId, input.targetLevelId))).for('update');
    if (t) {
      const filled = Decimal.min(D(t.filledContracts).plus(qty), t.plannedContracts);
      const status = targetStatusAfter(t.plannedContracts, filled.toFixed(), false);
      await tx
        .update(positionTargets)
        .set({ filledContracts: filled.toFixed(), status, completedAt: status === 'DONE' ? input.fill.filledAt : null, updatedAt: sql`now()` })
        .where(eq(positionTargets.id, t.id));
    }
  }

  // Trailing Take Profit with an explicit allocation advances by the confirmed fill only, capped
  // at its allocation; once all of it is filled it is DONE.
  let trailingFill: Partial<typeof positions.$inferInsert> | null = null;
  if (input.reason === 'TRAILING_TAKE_PROFIT' && p.trailingClosePct !== null) {
    if (input.targetLevelId === TRAIL_TARGET_ID) {
      // One-shot target close: done once its fixed quantity is filled; a partial fill resumes the rest.
      const planned = p.trailingTargetContracts ?? qty.toFixed();
      const filled = Decimal.min(D(p.trailingTargetFilled).plus(qty), planned);
      trailingFill = { trailingTargetFilled: filled.toFixed(), trailingTargetStatus: filled.gte(planned) ? 'DONE' : 'PENDING' };
    } else if (p.trailingCycleContracts !== null) {
      // The current cycle's fixed quantity advances by confirmed fills only; once complete the cycle
      // is recorded and trailing waits for a new best price (or is DONE at 100%).
      const filled = Decimal.min(D(p.trailingCycleFilled).plus(qty), p.trailingCycleContracts);
      trailingFill = filled.gte(p.trailingCycleContracts)
        ? {
            trailingCycle: p.trailingCycle + 1,
            trailingCycleContracts: null,
            trailingCycleFilled: '0',
            trailingCycleExtreme: p.trailingWatermark,
            trailingStatus: D(p.trailingClosePct).gte(100) ? 'DONE' : 'REARM',
            trailingUpdatedAt: input.now
          }
        : { trailingCycleFilled: filled.toFixed() };
    }
  } else if (input.reason === 'TRAILING_TAKE_PROFIT' && p.trailingPlannedContracts !== null) {
    const filled = Decimal.min(D(p.trailingFilledContracts).plus(qty), p.trailingPlannedContracts);
    trailingFill = { trailingFilledContracts: filled.toFixed(), ...(filled.gte(p.trailingPlannedContracts) ? { trailingStatus: 'DONE' } : {}) };
  }

  let protection: { status: 'PROTECTED' | 'UNPROTECTED' | 'PENDING'; stopContracts: string | null } = { status: p.protectionStatus, stopContracts: p.stopContracts };
  let stopNotice: string | null = null;
  let closed = false;
  const stopId = p.stopOrderRef ? await venue.stopOrderIdFor(p.stopOrderRef, tx) : null;
  let newStopRef: string | null = null;
  if (remaining.isZero()) {
    // Confirm zero at the venue before clearing the stop and closing the position: THIS position's
    // leg (by exchange position ID when known), less what other open TrendPilot positions hold on it.
    const held = input.venueConfirmedFlat ? { contracts: '0' } : await venue.position(p.paperAccountId, p.instrumentId, tx, p.side as 'LONG' | 'SHORT', p.exchangePositionRef);
    const [others] = D(held.contracts).isZero()
      ? [{ sum: '0' }]
      : await tx
          .select({ sum: sql<string>`coalesce(sum(${positions.contracts}), 0)::text` })
          .from(positions)
          .where(
            and(
              eq(positions.paperAccountId, p.paperAccountId),
              eq(positions.instrumentId, p.instrumentId),
              eq(positions.side, p.side),
              eq(positions.status, 'OPEN'),
              ne(positions.id, p.id),
              ...(p.exchangePositionRef ? [eq(positions.exchangePositionRef, p.exchangePositionRef)] : [])
            )
          );
    const residual = D(held.contracts).minus(others?.sum ?? '0');
    if (residual.gt(0)) {
      // 7 Dec 2026: this position's whole quantity was closed by confirmed fills, but the leg still
      // held 4.366 opened by duplicated entry orders that no TrendPilot position manages. Waiting for
      // the leg to reach zero left the position OPEN with 0 contracts forever. The confirmed fills
      // decide this position; the rest of the leg is reported (and detected as a quantity mismatch
      // by the reconciliation monitor), never adopted, closed or estimated here.
      closed = true;
      protection = { status: 'PENDING', stopContracts: '0' };
      stopNotice = `Closed by confirmed fills. The exchange still listed ${residual.toFixed()} on this ${p.side} leg${p.exchangePositionRef ? ` (position ${p.exchangePositionRef})` : ''} that no TrendPilot position manages; it is not TrendPilot's to close. Check the exchange account.`;
    } else {
      // Best effort: a stop the venue already executed (or removed) may refuse a cancel. The
      // inspection below decides; a cancel error must not undo the recorded exit.
      if (stopId) await venue.cancelOrder(stopId, p.instrumentId).catch(() => undefined);
      const s = stopId ? await venue.inspectProtection(stopId, p.instrumentId) : null;
      closed = !s || s.status !== 'ACTIVE' || input.venueConfirmedFlat === true;
      protection = { status: 'PENDING', stopContracts: '0' };
    }
  } else if (stopId) {
    // Partial: keep stop coverage for exactly the remainder, then verify (EXT-03). A live venue may
    // replace the stop order; the position then follows the new reference.
    let current = stopId;
    try {
      current = await venue.resizeProtection(stopId, remaining.toFixed(), p.instrumentId);
    } catch {
      current = stopId; // verified below: a stop that was not resized leaves the position UNPROTECTED
    }
    if (current !== stopId) newStopRef = current;
    const s = await venue.inspectProtection(current, p.instrumentId);
    // Coverage is verified against the actual remaining quantity at the SAME stop price. A
    // reduce-only stop that was not shrunk (resize refused or unconfirmed) still covers the
    // remainder: it can only close what is open. It is reported, never cancelled first.
    const sameTrigger = !!s && (s.triggerPrice === null || D(s.triggerPrice).eq(p.stopPrice));
    const exact = !!s && s.status === 'ACTIVE' && sameTrigger && D(s.contracts).eq(remaining);
    const covers = !!s && s.status === 'ACTIVE' && sameTrigger && s.reduceOnly && D(s.contracts).gte(remaining);
    protection = { status: exact || covers ? 'PROTECTED' : 'UNPROTECTED', stopContracts: s?.contracts ?? null };
    if (!exact) {
      stopNotice = covers
        ? `Stop kept at ${p.stopPrice} for ${s!.contracts} (reduce-only, covers the ${remaining.toFixed()} left); the exchange did not confirm a resize to the remainder.`
        : `The stop could not be confirmed for the ${remaining.toFixed()} left (${s ? `${s.status}, ${s.contracts} at ${s.triggerPrice ?? '?'}` : 'not found'}).`;
    }
  }

  await tx
    .update(positions)
    .set({
      contracts: remaining.toFixed(),
      quantity: remaining.times(inst!.contractMultiplier).toFixed(),
      marginUsdt: D(p.marginUsdt).minus(release).toFixed(),
      realizedPnlUsdt: D(p.realizedPnlUsdt).plus(pnl).toFixed(),
      feesUsdt: D(p.feesUsdt).plus(input.fill.fee).toFixed(),
      stopContracts: protection.stopContracts,
      protectionStatus: protection.status,
      ...(newStopRef ? { stopOrderRef: newStopRef } : {}),
      ...(trailingFill ?? {}),
      ...(stopNotice ? { exitNotice: stopNotice.slice(0, 500), exitNoticeAt: input.now } : {}),
      protectionVerifiedAt: input.now,
      ...(closed ? { status: 'CLOSED' as const, closeReason: input.reason, closedAt: input.fill.filledAt } : {}),
      updatedAt: sql`now()`
    })
    .where(eq(positions.id, p.id));
  // Targets not reached before the position closed are cancelled (their quantity is gone).
  if (closed) {
    await tx
      .update(positionTargets)
      .set({ status: 'CANCELLED', updatedAt: sql`now()` })
      .where(and(eq(positionTargets.positionId, p.id), ne(positionTargets.status, 'DONE')));
    await tx
      .update(positions)
      .set({ trailingTargetStatus: 'CANCELLED' })
      .where(and(eq(positions.id, p.id), inArray(positions.trailingTargetStatus, ['PENDING', 'REQUESTED'])));
  }
  // Maker take profit: resize / re-place the resting legs for the new quantity, or clean them up on close.
  if (p.mode === 'LIVE' && wantsLimitTakeProfit(p)) await scheduleTakeProfitSync(tx, p.id, input.now);
  return { recorded: true, remaining: remaining.toFixed(), closed };
}

/** A target whose close ended without a fill returns to PENDING/PARTIAL so it can resume. */
async function releaseTarget(tx: Executor, intent: IntentRow) {
  if (!intent.targetLevelId || !intent.positionId) return;
  if (intent.targetLevelId === TRAIL_TARGET_ID) {
    // Its fixed quantity stays persisted: the next evaluation resumes it (never recalculated).
    await tx.update(positions).set({ trailingTargetStatus: 'PENDING', updatedAt: sql`now()` }).where(and(eq(positions.id, intent.positionId), eq(positions.trailingTargetStatus, 'REQUESTED')));
    return;
  }
  await tx
    .update(positionTargets)
    .set({ status: sql`CASE WHEN ${positionTargets.filledContracts} > 0 THEN 'PARTIAL' ELSE 'PENDING' END`, updatedAt: sql`now()` })
    .where(and(eq(positionTargets.positionId, intent.positionId), eq(positionTargets.levelId, intent.targetLevelId), eq(positionTargets.status, 'REQUESTED')));
}

/** STR-06: once the closing leg of a reversal is terminal, evaluate the opening leg. */
async function scheduleReversal(tx: Executor, intent: IntentRow, now: Date): Promise<boolean> {
  if (intent.exitReason !== 'REVERSAL_CLOSE' || !intent.eventId) return false;
  await enqueueJob(tx, { kind: PAPER_REVERSE_JOB, dedupeKey: `${PAPER_REVERSE_JOB}:${intent.id}`, payload: { closeIntentId: intent.id }, runAfter: now });
  return true;
}

/* ─────────────────────────── paper.close ─────────────────────────── */

export interface CloseHooks {
  afterSimulatorFill?: () => void | Promise<void>;
  /** Test seam: execute through this venue (e.g. the MEXC adapter over a mocked exchange). Refused in production. */
  venue?: ExecutionVenue;
}

export interface CloseSummary {
  intentId: string;
  positionId: string;
  state: string;
  reason?: string;
  exitReason?: string;
  targetLevelId?: string | null;
  filled?: string;
  remaining?: string;
  closed?: boolean;
  reconciled: boolean;
  /** Next exit requested right after a full fill (e.g. the next split target). */
  next?: string;
  reversalQueued?: boolean;
  /** Live: this rejection halted automatic exits for the position. */
  exitsHalted?: boolean;
}

/**
 * Live: a deterministic rejection (e.g. MEXC 2001) halts automatic exits for the position at
 * once; the same request would be refused again. Returns whether the position is now halted.
 */
async function noteCloseRejection(tx: Executor, intent: IntentRow, reason: string, now: Date): Promise<boolean> {
  if (intent.mode !== 'LIVE' || !intent.positionId) return false;
  if (classifyCloseRejection(reason) !== 'DETERMINISTIC') return false;
  await haltPositionExits(tx, intent.positionId, `${reason} on ${intent.exitReason ?? 'CLOSE'} ${intent.clientOrderId}`, intent.id, now);
  return true;
}

export async function quoteFor(db: Db | Executor, instrumentId: string, now: Date): Promise<VenueQuote | null> {
  const q = await latestQuote(db, instrumentId, now);
  if (!q) return null;
  const [row] = await db
    .select({ last: marketQuotes.last, liquidity: marketQuotes.liquidityContracts })
    .from(marketQuotes)
    .where(and(eq(marketQuotes.instrumentId, instrumentId), eq(marketQuotes.asOf, q.asOf)));
  return { bid: q.bid, ask: q.ask, mark: q.mark, last: row?.last ?? q.mark, liquidityContracts: row?.liquidity ?? null };
}

export async function processPaperClose(db: Db, job: JobRow, now: Date, hooks: CloseHooks = {}): Promise<CloseSummary> {
  const { intentId } = job.payload as { intentId: string };

  // Paper: the simulator. Live: the MEXC adapter (closes are never gated by the Live entry rules).
  const [peek] = await db.select().from(orderIntents).where(eq(orderIntents.id, intentId));
  let venue: ExecutionVenue | null = null;
  let venueError: string | null = null;
  if (peek && ['INTENT', 'SUBMITTING'].includes(peek.state)) {
    try {
      venue = await resolveAccountVenue(db, { mode: peek.mode, paperAccountId: peek.paperAccountId, ownerId: peek.ownerId }, hooks.venue);
    } catch (e) {
      venueError = (e as Error).message.slice(0, 200);
    }
  }

  const step = await db.transaction(async (tx) => {
    const [intent] = await tx.select().from(orderIntents).where(eq(orderIntents.id, intentId)).for('update');
    if (!intent || intent.kind !== 'CLOSE') throw new Error(`Close intent ${intentId} not found.`);
    if (!['INTENT', 'SUBMITTING'].includes(intent.state)) {
      await scheduleReversal(tx, intent, now);
      await completeJob(tx, job);
      return { kind: 'done' as const, intent };
    }
    const [pos] = await tx.select().from(positions).where(eq(positions.id, intent.positionId!)).for('update');
    const finish = async (state: 'CANCELLED' | 'REJECTED', reason: string) => {
      await tx.update(orderIntents).set({ state, stateReason: reason, resolvedAt: now, updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
      if (state === 'REJECTED' && pos) await noteCloseRejection(tx, intent, reason, now);
      await releaseTarget(tx, intent);
      const reversalQueued = await scheduleReversal(tx, intent, now);
      await completeJob(tx, job);
      return { kind: 'stopped' as const, intent, reason, state, reversalQueued };
    };
    // IAM-02 in the worker too: the request's owner must own the position.
    if (!pos || pos.ownerId !== intent.ownerId) return finish('REJECTED', 'OWNERSHIP_MISMATCH');
    if (intent.state === 'SUBMITTING') {
      if (venueError) throw new Error(`Cannot reconcile close ${intent.clientOrderId}: ${venueError}`);
      return { kind: 'reconcile' as const, intent, pos };
    }
    if (pos.status !== 'OPEN' || D(pos.contracts).lte(0)) return finish('CANCELLED', 'POSITION_ALREADY_FLAT');
    // Nothing was sent: the trigger (or the investor) can request the close again once the venue is back.
    if (venueError) return finish('REJECTED', `VENUE_UNAVAILABLE: ${venueError}`);
    // EXT-06: recheck the confirmed remaining quantity right before submission.
    const contracts = Decimal.min(intent.contracts, pos.contracts).toFixed();
    await tx.update(orderIntents).set({ state: 'SUBMITTING', contracts, submittedAt: now, updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
    return { kind: 'submit' as const, intent: { ...intent, contracts }, pos };
  });

  const base = { intentId, exitReason: step.intent.exitReason ?? undefined, targetLevelId: step.intent.targetLevelId };
  if (step.kind === 'done') return { ...base, positionId: step.intent.positionId!, state: step.intent.state, reconciled: false };
  if (step.kind === 'stopped') return { ...base, positionId: step.intent.positionId!, state: step.state, reason: step.reason, reconciled: false, reversalQueued: step.reversalQueued };

  const { intent, pos } = step;
  if (!venue) throw new Error(`No venue for close ${intent.clientOrderId}.`);
  const liveVenue: ExecutionVenue = venue;
  let result: CloseResult | null = null;
  let reconciled = false;
  if (step.kind === 'reconcile') {
    const [fresh] = await db.select().from(orderIntents).where(eq(orderIntents.id, intent.id));
    const cur = fresh ?? intent;
    result = await venue.lookupCloseOrder(intent.clientOrderId, pos.instrumentId, { exchangeOrderId: cur.exchangeOrderId });
    reconciled = result !== null;
    const grace = (venue as { reconcileGraceMs?: number }).reconcileGraceMs ?? 0;
    const waited = now.getTime() - (intent.submittedAt?.getTime() ?? 0);
    if (!result) {
      // A close the exchange already acknowledged is never sent again: wait (bounded, no attempt
      // spent) for it to become readable; its fills are booked by this job or the exchange sync.
      const evidence = await acceptanceEvidence(db, cur);
      if (evidence) {
        const note = `${now.toISOString()} AWAITING_EXCHANGE: close ${intent.clientOrderId} not readable yet after ${Math.round(waited / 1000)} s; never resent (${evidence})`;
        if (waited < ACK_WAIT_MS) {
          await db.transaction(async (tx) => {
            await tx.update(orderIntents).set({ lastReconcileAt: now, lastReconcileNote: note.slice(0, 500), updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
            await deferJob(tx, job, new Date(now.getTime() + ACK_RECHECK_MS), note);
          });
          return { intentId, exitReason: intent.exitReason ?? undefined, targetLevelId: intent.targetLevelId, positionId: pos.id, state: 'SUBMITTING', reason: 'AWAITING_EXCHANGE', reconciled: false };
        }
        throw new Error(`Close ${intent.clientOrderId} acknowledged by the exchange but still not readable after ${Math.round(waited / 1000)} s; never resent (${evidence}).`);
      }
      if (grace > 0 && waited < grace) throw new Error(`Close ${intent.clientOrderId} not visible at the venue yet (${Math.round(waited / 1000)} s); reconciling before any resubmission.`);
    }
  }
  const restingLegs = !result && pos.mode === 'LIVE' && venue.maker ? await activeTakeProfitOrders(db, pos.id) : [];
  const restingQty = restingLegs.reduce((sum, r) => sum.plus(Decimal.max(0, D(r.requestedContracts).minus(r.filledContracts))), D(0));
  if (restingLegs.length && D(intent.contracts).gt(D(pos.contracts).minus(restingQty))) {
    // Limit take profit: a close that needs quantity the resting legs hold (every full close: stop
    // protection failure, signal, opposite, manual, a trailing close of the remainder) first cancels
    // the position's resting legs (confirmed, bounded) and books any fill that raced the cancel; the
    // close then sends only what is still open (the venue caps it at the leg; a Hedge CLOSE cannot
    // open the other side). The legs are re-planned by tp.limit from the confirmed remainder.
    // A cancellation error never blocks the close: it proceeds against exchange-confirmed state and
    // the take-profit job keeps reconciling the legs.
    try {
      await clearTakeProfitLegsForClose(db, venue, pos.id, now);
    } catch (e) {
      await db.update(orderIntents).set({ lastReconcileNote: `${now.toISOString()} TP_LEG_CANCEL_FAILED before close: ${(e as Error).message}`.slice(0, 500), updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
      await db.transaction((tx) => scheduleTakeProfitSync(tx, pos.id, now, 1_000));
    }
    const [after] = await db.select().from(positions).where(eq(positions.id, pos.id));
    if (!after || after.status !== 'OPEN' || D(after.contracts).lte(0)) {
      return db.transaction(async (tx) => {
        const [cur] = await tx.select().from(orderIntents).where(eq(orderIntents.id, intent.id)).for('update');
        if (cur?.state === 'SUBMITTING') {
          await tx.update(orderIntents).set({ state: 'CANCELLED', stateReason: 'POSITION_ALREADY_FLAT: closed by take-profit fills before the market close', resolvedAt: now, updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
          await releaseTarget(tx, cur);
          await scheduleReversal(tx, cur, now);
        }
        await completeJob(tx, job);
        return { ...base, positionId: pos.id, state: 'CANCELLED', reason: 'POSITION_ALREADY_FLAT', reconciled };
      });
    }
    if (D(after.contracts).lt(intent.contracts)) {
      intent.contracts = after.contracts;
      await db.update(orderIntents).set({ contracts: after.contracts, updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
    }
  }
  if (!result) {
    const q = await quoteFor(db, pos.instrumentId, now);
    if (!q) throw new Error('No venue quote available for the close.');
    const [inst] = await db.select().from(instruments).where(eq(instruments.id, pos.instrumentId));
    result = await venue.placeReduceOnlyClose({
      paperAccountId: pos.paperAccountId,
      clientOrderId: intent.clientOrderId,
      instrumentId: pos.instrumentId,
      positionSide: pos.side as 'LONG' | 'SHORT',
      contracts: intent.contracts,
      contract: { multiplier: inst!.contractMultiplier, qtyStep: inst!.qtyStep, takerFeeRate: inst!.takerFeeRate },
      quote: q,
      now,
      marginMode: pos.marginMode as 'ISOLATED' | 'CROSS',
      // Live: close exactly the MEXC position this one was matched to (never a newer one).
      positionRef: pos.mode === 'LIVE' ? pos.exchangePositionRef : null
    });
    if (result.status !== 'REJECTED') await hooks.afterSimulatorFill?.();
  }

  return db.transaction(async (tx) => {
    const [cur] = await tx.select().from(orderIntents).where(eq(orderIntents.id, intent.id)).for('update');
    const [p] = await tx.select().from(positions).where(eq(positions.id, pos.id)).for('update');
    // Evidence of what was sent and answered (sanitized: body, code, message; never credentials).
    if (result!.diagnostics) {
      await tx
        .update(orderIntents)
        .set({ venueRequest: result!.diagnostics.request ?? null, venueResponse: result!.diagnostics.response ?? null, updatedAt: sql`now()` })
        .where(eq(orderIntents.id, intent.id));
    }
    if (cur!.state !== 'SUBMITTING') {
      await completeJob(tx, job);
      return { ...base, positionId: pos.id, state: cur!.state, reconciled };
    }
    if (result!.status === 'REJECTED') {
      // e.g. the venue stop already flattened the position: reduce-only refuses to open the other side.
      await tx.update(orderIntents).set({ state: 'REJECTED', stateReason: result!.reason, resolvedAt: now, updatedAt: sql`now()` }).where(eq(orderIntents.id, intent.id));
      const halted = await noteCloseRejection(tx, cur!, result!.reason, now);
      await releaseTarget(tx, cur!);
      const reversalQueued = await scheduleReversal(tx, cur!, now);
      await completeJob(tx, job);
      return { ...base, positionId: pos.id, state: 'REJECTED', reason: result!.reason, reconciled, reversalQueued, ...(halted ? { exitsHalted: true } : {}) };
    }
    const f = result!.fill;
    await tx
      .insert(fills)
      .values({ ownerId: cur!.ownerId, paperAccountId: cur!.paperAccountId, intentId: cur!.id, exchangeFillId: f.fillId, side: cur!.side === 'LONG' ? 'SHORT' : 'LONG', contracts: f.contracts, price: f.price, fee: f.fee, filledAt: f.filledAt })
      .onConflictDoNothing();
    const rec = await recordExitFill(db, tx, { position: p!, fill: f, reason: cur!.exitReason as ExitReason, intentId: cur!.id, targetLevelId: cur!.targetLevelId, now, venue: liveVenue });
    const full = result!.status === 'FILLED';
    await tx
      .update(orderIntents)
      .set({ state: full ? 'FILLED' : 'EXPIRED', stateReason: full ? null : 'PARTIAL_FILL_REMAINDER_EXPIRED', filledContracts: f.contracts, resolvedAt: now, ...(result!.orderId && !cur!.exchangeOrderId ? { exchangeOrderId: result!.orderId } : {}), updatedAt: sql`now()` })
      .where(eq(orderIntents.id, cur!.id));
    const reversalQueued = await scheduleReversal(tx, cur!, now);
    // After a full fill the scope is free again: act on the latest price right away (e.g. the
    // next split target or a trailing trigger reached by the same move). After a partial fill
    // the next price is awaited instead — the expired remainder had no liquidity.
    let next: string | undefined;
    if (full && !rec.closed && cur!.exitReason !== 'REVERSAL_CLOSE') {
      const [after] = await tx.select().from(positions).where(eq(positions.id, pos.id)).for('update');
      const q = await quoteFor(tx, pos.instrumentId, now);
      if (after && q) next = (await evaluatePositionExits(tx, after, q, now)).requested ?? undefined;
    }
    await completeJob(tx, job);
    return {
      ...base,
      positionId: pos.id,
      state: full ? 'FILLED' : 'EXPIRED',
      filled: D(f.contracts).toFixed(),
      remaining: rec.remaining,
      closed: rec.closed,
      reconciled,
      ...(full ? {} : { reason: 'PARTIAL_FILL' }),
      ...(next ? { next } : {}),
      ...(reversalQueued ? { reversalQueued } : {})
    };
  });
}

/* ─────────────────────────── targets and trailing ─────────────────────────── */

/** Targets for a position (created at entry; derived from the saved plan for older rows). */
async function targetsFor(tx: Executor, p: PositionRow): Promise<TargetRow[]> {
  const rows = await tx.select().from(positionTargets).where(eq(positionTargets.positionId, p.id)).orderBy(asc(positionTargets.ordinal)).for('update');
  if (rows.length) return rows;
  const snap = p.settingsSnapshot as { exitRules?: string; block?: { takeProfit?: { mode: 'FIXED' | 'SPLIT' | 'OFF'; levels: { id: string; movePct: string; closePct: string }[] } } };
  // Current positions get their targets at entry; none means none (e.g. Take Profit got 0%).
  if (snap.exitRules) return [];
  const tp = snap.block?.takeProfit;
  if (!tp || tp.mode === 'OFF') return [];
  const [inst] = await tx.select().from(instruments).where(eq(instruments.id, p.instrumentId));
  const planned = planTargets(p.side as 'LONG' | 'SHORT', p.avgEntryPrice, p.initialContracts, tp, { priceTick: inst!.priceTick, qtyStep: inst!.qtyStep });
  if (!planned.length) return [];
  await tx
    .insert(positionTargets)
    .values(planned.map((t) => ({ ownerId: p.ownerId, positionId: p.id, ...t, triggerBasis: p.takeProfitBasis ?? p.stopBasis })))
    .onConflictDoNothing();
  return tx.select().from(positionTargets).where(eq(positionTargets.positionId, p.id)).orderBy(asc(positionTargets.ordinal)).for('update');
}

export interface PositionExitStep {
  requested: ExitReason | null;
  inProgress: boolean;
  trailingActivated: boolean;
  trailingTightened: boolean;
  trailingTriggered: boolean;
  /** Take-profit targets armed by this price (ARM_PULLBACK: reached, not closed yet). */
  targetsArmed: number;
  /** Live: a trigger fired but automatic exits are halted or backing off (nothing was sent). */
  held?: 'HALTED' | 'BACKOFF';
  /** Partial trailing: a new best price beyond the completed cycle's extreme started a new cycle. */
  trailingRearmed?: boolean;
}

/**
 * Contracts the trailing exit of a position may close now. Allocated (current positions): its
 * unfilled allocation, capped at the open quantity. Legacy Trailing Take Profit: what no
 * unfinished target reserves. Legacy trailing stop: the whole remaining position.
 */
export function trailingContractsFor(
  p: Pick<PositionRow, 'contracts' | 'trailingKind' | 'trailingPlannedContracts' | 'trailingFilledContracts'> & { trailingClosePct?: string | null },
  targets: { status: string; plannedContracts: string; filledContracts: string }[]
): string {
  if ((p.trailingKind as TrailingKind) !== 'TAKE_PROFIT') return D(p.contracts).toFixed();
  if (p.trailingClosePct !== null && p.trailingClosePct !== undefined) return trailingTakeProfitContracts(p.contracts, targets);
  if (p.trailingPlannedContracts !== null) return Decimal.max(0, Decimal.min(D(p.trailingPlannedContracts).minus(p.trailingFilledContracts), p.contracts)).toFixed();
  return trailingTakeProfitContracts(p.contracts, targets);
}

/** Records a runtime exit report on the position (shown on the position; latest wins). */
async function noteExit(tx: Executor, positionId: string, text: string, now: Date) {
  await tx.update(positions).set({ exitNotice: text.slice(0, 500), exitNoticeAt: now, updatedAt: sql`now()` }).where(eq(positions.id, positionId));
}

/** Completes a cycle without a close (its quantity is not a valid order): recorded once, then rearm. */
async function skipCycle(tx: Executor, p: PositionRow, why: string, now: Date) {
  await tx
    .update(positions)
    .set({
      trailingCycle: p.trailingCycle + 1,
      trailingCycleContracts: null,
      trailingCycleFilled: '0',
      trailingCycleExtreme: p.trailingWatermark,
      trailingStatus: 'REARM',
      trailingUpdatedAt: now,
      exitNotice: `Trailing take profit cycle ${p.trailingCycle + 1} closed nothing: ${why}`.slice(0, 500),
      exitNoticeAt: now,
      updatedAt: sql`now()`
    })
    .where(eq(positions.id, p.id));
}

/**
 * Partial Trailing Take Profit for one locked position at one price. Returns true when it requested
 * (or tried to request) a close, so the caller stops (one close per evaluation).
 *
 * 1. Target close (one-shot): when price first reaches the target, its quantity (share of the pool)
 *    is fixed and persisted; it then completes whatever price does next, and never fires again.
 * 2. A trigger whose fixed quantity is not filled yet (partial fill, rejection, busy scope) is
 *    completed first, without recalculating.
 * 3. Otherwise the trailing state advances (WAITING → ACTIVE, tighten, REARM → ACTIVE on a new best
 *    beyond the completed cycle's extreme). A trigger fixes and persists `closePct` of the pool,
 *    rounded down to the contract step, then requests it. A quantity the exchange limits refuse is
 *    reported and the cycle completes without a close (it is never widened into a full close).
 */
async function evaluatePartialTrailing(tx: Executor, p: PositionRow, quote: VenueQuote, targets: TargetRow[], now: Date, out: PositionExitStep): Promise<boolean> {
  const side = p.side as 'LONG' | 'SHORT';
  const [inst] = await tx.select({ tick: instruments.priceTick, qtyStep: instruments.qtyStep, minQty: instruments.minQty }).from(instruments).where(eq(instruments.id, p.instrumentId));
  const limits = { qtyStep: inst!.qtyStep, minQty: inst!.minQty };
  const pool = trailingContractsFor(p, targets);
  const basis = (p.trailingBasis ?? p.stopBasis) as PriceBasis;
  const price = basisPrice(quote, basis);
  const request = async (contracts: string, targetLevelId: string | null) => {
    const r = await requestExit(tx, { position: p, reason: 'TRAILING_TAKE_PROFIT', now, contracts, targetLevelId });
    if (r.status === 'REQUESTED') out.requested = 'TRAILING_TAKE_PROFIT';
    else if (r.status === 'HALTED' || r.status === 'BACKOFF') out.held = r.status;
    else out.inProgress = r.status === 'IN_PROGRESS';
    return r;
  };

  // 1. Target close inside trailing.
  if (p.trailingTargetStatus === 'REQUESTED') {
    out.inProgress = true;
    return true;
  }
  if (p.trailingTargetStatus === 'PENDING' && p.trailingTargetPrice) {
    const fired = p.trailingTargetContracts !== null;
    if (fired || takeProfitReached(side, price, p.trailingTargetPrice)) {
      out.trailingTriggered = true;
      let planned = p.trailingTargetContracts;
      if (planned === null) {
        planned = partialCloseContracts(pool, p.trailingTargetClosePct ?? '100', limits.qtyStep);
        await tx.update(positions).set({ trailingTargetContracts: planned, updatedAt: sql`now()` }).where(eq(positions.id, p.id));
      }
      const want = Decimal.min(D(planned).minus(p.trailingTargetFilled), p.contracts);
      const check = partialExitCheck(want.toFixed(), p.contracts, limits);
      if (!check.ok) {
        await tx.update(positions).set({ trailingTargetStatus: 'SKIPPED', updatedAt: sql`now()` }).where(eq(positions.id, p.id));
        await noteExit(tx, p.id, `Trailing target close at ${p.trailingTargetPrice} was not sent (${want.toFixed()} of ${D(p.contracts).toFixed()}): ${check.message}`, now);
        return false;
      }
      const r = await request(want.toFixed(), TRAIL_TARGET_ID);
      if (r.status === 'REQUESTED') await tx.update(positions).set({ trailingTargetStatus: 'REQUESTED', updatedAt: sql`now()` }).where(eq(positions.id, p.id));
      return true;
    }
  }

  if (!['WAITING', 'ACTIVE', 'REARM'].includes(p.trailingStatus) || !p.trailingDistancePct) return false;

  // 2. A fixed cycle quantity not filled yet: complete it (no recalculation).
  if (p.trailingCycleContracts !== null && D(p.trailingCycleFilled).lt(p.trailingCycleContracts)) {
    out.trailingTriggered = true;
    const want = Decimal.min(D(p.trailingCycleContracts).minus(p.trailingCycleFilled), p.contracts);
    const check = partialExitCheck(want.toFixed(), p.contracts, limits);
    if (want.lte(0) || !check.ok) {
      await skipCycle(tx, p, check.ok ? 'nothing left to close' : `the unfilled ${want.toFixed()} cannot be sent: ${check.message}`, now);
      return false;
    }
    await request(want.toFixed(), null);
    return true;
  }

  // 3. Advance the trailing state.
  if (D(pool).lte(0) && !targets.some((t) => t.status !== 'DONE' && t.status !== 'CANCELLED')) {
    await tx.update(positions).set({ trailingStatus: 'DONE', trailingUpdatedAt: now, updatedAt: sql`now()` }).where(eq(positions.id, p.id));
    return false;
  }
  const state: TrailingState = { status: p.trailingStatus as TrailingState['status'], activationPrice: p.trailingActivationPrice, watermark: p.trailingWatermark, level: p.trailingStopPrice, cycleExtreme: p.trailingCycleExtreme };
  const step = advanceTrailing(side, state, price, { distancePct: p.trailingDistancePct, tick: inst!.tick });
  if (step.state !== state) {
    await tx
      .update(positions)
      .set({
        trailingStatus: step.state.status,
        trailingWatermark: step.state.watermark,
        trailingStopPrice: step.state.level,
        ...(step.activated ? { trailingActivatedAt: now } : {}),
        trailingUpdatedAt: now,
        updatedAt: sql`now()`
      })
      .where(eq(positions.id, p.id));
  }
  out.trailingActivated = step.activated;
  out.trailingTightened = step.tightened && !step.activated && !step.rearmed;
  if (step.rearmed) out.trailingRearmed = true;
  if (!step.triggered) return false;

  out.trailingTriggered = true;
  const qty = partialCloseContracts(pool, p.trailingClosePct!, limits.qtyStep);
  const check = partialExitCheck(qty, p.contracts, limits);
  if (!check.ok) {
    await skipCycle(tx, p, `${D(p.trailingClosePct!).toFixed()}% of ${pool} is ${qty}: ${check.message}`, now);
    return false;
  }
  // Persist the trigger's quantity BEFORE anything is submitted.
  await tx.update(positions).set({ trailingCycleContracts: qty, trailingCycleFilled: '0', updatedAt: sql`now()` }).where(eq(positions.id, p.id));
  await request(qty, null);
  return true;
}

/**
 * Software exit triggers for one locked, open position at one price (caller's transaction).
 *
 * 1. Take-profit targets on the ARM_PULLBACK rule are armed by this price where reached (the
 *    arming is persisted, so it survives worker restarts). Arming never closes anything.
 * 2. The trailing exit: Trailing Take Profit closes its unfilled allocation (legacy: what no
 *    target reserves); the legacy trailing stop closes the whole remaining position.
 * 3. Targets: an ARM_PULLBACK target armed by an earlier price closes its unfilled allocation
 *    when price comes back through it (Long: below, Short: above). TOUCH targets (positions
 *    opened before) close when reached.
 *
 * At most one close is requested per call: exits are serialised per position. Every close is
 * capped at the exit's unfilled allocation and at the remaining position.
 */
export async function evaluatePositionExits(tx: Executor, p: PositionRow, quote: VenueQuote, now: Date): Promise<PositionExitStep> {
  const out: PositionExitStep = { requested: null, inProgress: false, trailingActivated: false, trailingTightened: false, trailingTriggered: false, targetsArmed: 0 };
  if (p.status !== 'OPEN' || D(p.contracts).lte(0)) return out;
  const side = p.side as 'LONG' | 'SHORT';
  const targets = await targetsFor(tx, p);

  // 1. Arm targets. `pulledBack` holds targets armed by an earlier price that this price crosses back.
  const pulledBack: TargetRow[] = [];
  const touch: TargetRow[] = [];
  for (const t of targets) {
    if (t.status === 'DONE' || t.status === 'CANCELLED' || D(t.plannedContracts).lte(0)) continue;
    // A resting Post Only closing limit at the exchange holds this target (maker take profit): the
    // software trigger must not close the same share again.
    if (t.execution === 'EXCHANGE_LIMIT') continue;
    const rule = t.triggerRule as TargetTriggerRule;
    if (rule === 'TOUCH') {
      touch.push(t);
      continue;
    }
    const price = basisPrice(quote, t.triggerBasis as PriceBasis);
    const step = advanceTarget(side, rule, t.armedAt !== null, price, t.triggerPrice);
    if (step.arm) {
      await tx.update(positionTargets).set({ armedAt: now, armedPrice: price, updatedAt: sql`now()` }).where(eq(positionTargets.id, t.id));
      out.targetsArmed += 1;
    } else if (step.trigger) pulledBack.push(t);
  }

  // 2. Trailing exit. Partial Trailing Take Profit (current positions) has its own cycle rules.
  if (p.trailingClosePct !== null) {
    const done = await evaluatePartialTrailing(tx, p, quote, targets, now, out);
    if (done) return out;
  } else if ((p.trailingStatus === 'WAITING' || p.trailingStatus === 'ACTIVE') && p.trailingDistancePct && p.trailingBasis) {
    const takeProfit = (p.trailingKind as TrailingKind) === 'TAKE_PROFIT';
    const manages = trailingContractsFor(p, targets);
    if (takeProfit && D(manages).lte(0)) {
      // Its own quantity is closed (or everything still open is reserved by targets).
      await tx.update(positions).set({ trailingStatus: 'DONE', trailingUpdatedAt: now, updatedAt: sql`now()` }).where(eq(positions.id, p.id));
    } else {
      const [inst] = await tx.select({ tick: instruments.priceTick }).from(instruments).where(eq(instruments.id, p.instrumentId));
      const state: TrailingState = { status: p.trailingStatus as 'WAITING' | 'ACTIVE', activationPrice: p.trailingActivationPrice, watermark: p.trailingWatermark, level: p.trailingStopPrice };
      const step = advanceTrailing(side, state, basisPrice(quote, p.trailingBasis as PriceBasis), { distancePct: p.trailingDistancePct, tick: inst!.tick });
      if (step.state !== state) {
        await tx
          .update(positions)
          .set({
            trailingStatus: step.state.status,
            trailingWatermark: step.state.watermark,
            trailingStopPrice: step.state.level,
            ...(step.activated ? { trailingActivatedAt: now } : {}),
            trailingUpdatedAt: now,
            updatedAt: sql`now()`
          })
          .where(eq(positions.id, p.id));
      }
      out.trailingActivated = step.activated;
      out.trailingTightened = step.tightened && !step.activated;
      if (step.triggered) {
        out.trailingTriggered = true;
        const reason: ExitReason = takeProfit ? 'TRAILING_TAKE_PROFIT' : 'TRAILING_STOP';
        const r = await requestExit(tx, { position: p, reason, now, contracts: manages });
        if (r.status === 'REQUESTED') out.requested = reason;
        else if (r.status === 'HALTED' || r.status === 'BACKOFF') out.held = r.status;
        else out.inProgress = r.status === 'IN_PROGRESS';
        return out;
      }
    }
  }

  // 3. Targets. TOUCH (legacy): unfinished targets reached by this price, nearest first (later ones are further).
  const reached: TargetRow[] = [];
  for (const t of touch) {
    if (!takeProfitReached(side, basisPrice(quote, t.triggerBasis as PriceBasis), t.triggerPrice)) break;
    reached.push(t);
  }
  for (const t of [...reached, ...pulledBack]) {
    if (t.status === 'REQUESTED') {
      out.inProgress = true; // its order is not reconciled yet
      break;
    }
    // EXT-07: an unfilled target resumes only for its remaining quantity.
    const want = Decimal.min(D(t.plannedContracts).minus(t.filledContracts), p.contracts);
    if (want.lte(0)) continue;
    const r = await requestExit(tx, { position: p, reason: 'TAKE_PROFIT', now, contracts: want.toFixed(), targetLevelId: t.levelId });
    if (r.status === 'REQUESTED') {
      await tx
        .update(positionTargets)
        .set({ status: 'REQUESTED', requestedContracts: D(t.requestedContracts).plus(want).toFixed(), updatedAt: sql`now()` })
        .where(eq(positionTargets.id, t.id));
      out.requested = 'TAKE_PROFIT';
    } else if (r.status === 'HALTED' || r.status === 'BACKOFF') out.held = r.status;
    else out.inProgress = r.status === 'IN_PROGRESS';
    break;
  }
  return out;
}

/* ─────────────────────────── market.tick ─────────────────────────── */

export interface TickSummary {
  instrumentId: string;
  stopsTriggered: number;
  stopExitsRecorded: number;
  takeProfitsRequested: number;
  trailingActivated: number;
  trailingTightened: number;
  /** Trailing Take Profit closes requested. */
  trailingTakeProfitsRequested: number;
  /** Legacy trailing stop closes requested (positions opened before Trailing Take Profit). */
  trailingStopsRequested: number;
  /** A trigger fired but an exit for that position was still in flight (serialised). */
  exitsWaiting: number;
  /** Take-profit targets armed (reached; they close on a later pullback through the target). */
  targetsArmed: number;
  /** Live: triggers that fired while automatic exits were halted or backing off (nothing sent). */
  exitsHeld?: number;
}

/** Postgres NOTIFY channel carrying every stored quote (payload: QuoteNotification JSON). */
export const QUOTE_NOTIFY_CHANNEL = 'market_quote';

export interface QuoteNotification {
  instrumentId: string;
  asOf: string;
  bid: string;
  ask: string;
  mark: string;
  last: string;
  source: string;
  channel: string | null;
  /** Feed-process receipt time. */
  receivedAt: string;
}

/**
 * Stores one quote and queues the `market.tick` job that runs stops, targets and trailing on it.
 * Fixture ticks (CLI, tests) default to source FIXTURE; the public feed passes MEXC_PUBLIC.
 */
export async function recordMarketTick(
  db: Db,
  t: {
    instrumentId: string;
    asOf: Date;
    bid: string;
    ask: string;
    mark: string;
    last: string;
    liquidityContracts?: string | null;
    source?: 'FIXTURE' | 'MEXC_PUBLIC' | 'BITUNIX_PUBLIC';
    /** Public-feed transport (WS, REST_FALLBACK, REST_POLL). */
    channel?: QuoteChannel | null;
    /** When the feed process received it (for end-to-end latency); defaults to now. */
    receivedAt?: Date;
  }
): Promise<void> {
  const source = t.source ?? 'FIXTURE';
  const channel = t.channel ?? null;
  await db.transaction(async (tx) => {
    await tx
      .insert(marketQuotes)
      .values({ instrumentId: t.instrumentId, asOf: t.asOf, bid: t.bid, ask: t.ask, mark: t.mark, last: t.last, liquidityContracts: t.liquidityContracts ?? null, source, channel })
      .onConflictDoUpdate({ target: [marketQuotes.instrumentId, marketQuotes.asOf], set: { bid: t.bid, ask: t.ask, mark: t.mark, last: t.last, liquidityContracts: t.liquidityContracts ?? null, source, channel } });
    // Delivered to LISTENers (the web app's live quote stream) when this transaction commits.
    const note: QuoteNotification = { instrumentId: t.instrumentId, asOf: t.asOf.toISOString(), bid: t.bid, ask: t.ask, mark: t.mark, last: t.last, source, channel, receivedAt: (t.receivedAt ?? new Date()).toISOString() };
    await tx.execute(sql`select pg_notify(${QUOTE_NOTIFY_CHANNEL}, ${JSON.stringify(note)})`);
    await enqueueJob(tx, {
      kind: MARKET_TICK_JOB,
      dedupeKey: `${MARKET_TICK_JOB}:${t.instrumentId}:${t.asOf.toISOString()}:${t.mark}:${t.last}:${t.bid}:${t.ask}`,
      payload: { instrumentId: t.instrumentId, asOf: t.asOf.toISOString(), source, quote: { bid: t.bid, ask: t.ask, mark: t.mark, last: t.last, liquidityContracts: t.liquidityContracts ?? null } },
      runAfter: t.asOf
    });
  });
}

export async function processMarketTick(db: Db, job: JobRow, now: Date): Promise<TickSummary> {
  const { instrumentId, quote } = job.payload as { instrumentId: string; quote: VenueQuote };
  const summary: TickSummary = { instrumentId, stopsTriggered: 0, stopExitsRecorded: 0, takeProfitsRequested: 0, trailingActivated: 0, trailingTightened: 0, trailingTakeProfitsRequested: 0, trailingStopsRequested: 0, exitsWaiting: 0, targetsArmed: 0 };

  // 1. The venue triggers resting stops on their own basis (exchange-native, may fire any time).
  summary.stopsTriggered = (await triggerStops(db, instrumentId, quote, now)).length;

  // 2. Reconcile every venue stop fill not yet recorded (also catches fills from a crashed run).
  for (const f of await listStopFills(db, instrumentId)) {
    const recorded = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(positions).where(and(eq(positions.paperAccountId, f.paperAccountId), eq(positions.stopOrderRef, f.stopClientOrderId))).for('update');
      if (!p) return false;
      return (await recordExitFill(db, tx, { position: p, fill: f, reason: 'STOP_LOSS', intentId: null, now })).recorded;
    });
    if (recorded) summary.stopExitsRecorded += 1;
  }

  // 3. Software triggers (Trailing Take Profit or a legacy trailing stop, TP targets) on each position's saved basis.
  const open = await db.select({ id: positions.id }).from(positions).where(and(eq(positions.instrumentId, instrumentId), eq(positions.status, 'OPEN')));
  for (const { id } of open) {
    const r = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(positions).where(eq(positions.id, id)).for('update');
      return p ? evaluatePositionExits(tx, p, quote, now) : null;
    });
    if (!r) continue;
    if (r.requested === 'TAKE_PROFIT') summary.takeProfitsRequested += 1;
    if (r.requested === 'TRAILING_TAKE_PROFIT') summary.trailingTakeProfitsRequested += 1;
    if (r.requested === 'TRAILING_STOP') summary.trailingStopsRequested += 1;
    if (r.trailingActivated) summary.trailingActivated += 1;
    if (r.trailingTightened) summary.trailingTightened += 1;
    if (r.inProgress) summary.exitsWaiting += 1;
    if (r.held) summary.exitsHeld = (summary.exitsHeld ?? 0) + 1;
    summary.targetsArmed += r.targetsArmed;
  }

  await db.transaction(async (tx) => completeJob(tx, job));
  return summary;
}

export { EXIT_REASON_TEXT };
