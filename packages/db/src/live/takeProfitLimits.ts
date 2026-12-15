import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { bookIssue, Decimal, executionOf, LEG_SKIP_TEXT, MAKER_POLICY, planTargetLegs, summarizeFills, takeProfitMarketFallback, targetExecutable, type OrderBook, type TargetLimitState } from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { completeJob, scheduleEntityJob, type JobRow } from '../jobs';
import { orderIntents, positionExits, positions, positionTargets, instruments, venueOrders } from '../schema';
import { newClientOrderId } from '../paper/clientOrderId';
import { recordExitFill, requestExit } from '../paper/exits';
import type { ExecutionVenue, LimitOrderRequest, VenueTrade } from '../venue/types';
import { resolveAccountVenue } from './liveMode';
import { makerSupportForAccount } from './makerAvailability';

/**
 * Fixed / split take profit as resting Post Only CLOSING limits (job `tp.limit`, one pending run per
 * position). The target definitions are unchanged: each target's trigger price and planned share come
 * from the position's targets (move % from the confirmed average entry, share of the Take Profit
 * allocation). Only the execution changes: instead of the software trigger closing at market, a Post
 * Only limit at the target price rests at the exchange for the target's unfilled share.
 *
 *  - Legs: unfinished targets, nearest first, each its unfilled share rounded DOWN to the step, never
 *    together more than the position holds; a share below the exchange minimum is never inflated (it
 *    stays on the software path, reported). Each leg has its own client ID and a venue_orders row
 *    written before it is sent (one live leg per target: unique index). Placed in batches of the
 *    exchange limit (Bitunix 5); every child's success or failure is handled on its own.
 *  - A target with a live leg is EXCHANGE_LIMIT: the software trigger skips it (no double close). A
 *    leg that cannot rest (refused, below minimum, retries spent) returns the target to SOFTWARE,
 *    with the reason: never silently unmanaged.
 *  - Fills are the exchange's trade records only (a price touch is not a fill), booked per trade
 *    (`bitunix-trade:<tradeId>`) through recordExitFill: the target advances, the stop follows the
 *    remainder, P&L / fees / maker-taker as reported. The position sync books the same trades under
 *    the same keys, so whichever sees them first books them once.
 *  - Already executable target (the book is at or through it): a Post Only order would be rejected,
 *    and the target is not moved away to stay maker. Its outstanding share closes at market through
 *    the existing close path (reason recorded); if the price moves back, the leg is placed again.
 *  - Position changes (partial exit, external reduction): legs larger than their allocation or at a
 *    stale price are cancelled and re-placed; nothing is duplicated (one live leg per target).
 *  - Position closed: every leg this position owns is cancelled (by its client ID only, never
 *    cancel-all) and confirmed; failures are retried. Unrelated / manual orders are never touched.
 *  - Urgent exits (stop-loss protection failure, signal and manual closes, a trailing close of the
 *    whole remainder): `clearTakeProfitLegsForClose` cancels the legs and books any fill that raced
 *    the cancel before the market close is sent (the close is capped at the leg anyway, and a Hedge
 *    CLOSE cannot open the other side).
 */

export const TP_LIMIT_JOB = 'tp.limit';
const D = (v: Decimal.Value) => new Decimal(v);
export const TP_ACTIVE = ['PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING'] as const;
const TP_POLL_MS = 5_000;

type PositionRow = typeof positions.$inferSelect;
type OrderRow = typeof venueOrders.$inferSelect;
type TargetRow = typeof positionTargets.$inferSelect;

export async function scheduleTakeProfitSync(tx: Executor, positionId: string, now: Date, delayMs = 0): Promise<void> {
  await scheduleEntityJob(tx, TP_LIMIT_JOB, positionId, new Date(now.getTime() + delayMs), { positionId });
}

export async function activeTakeProfitOrders(db: Executor, positionId: string): Promise<OrderRow[]> {
  return db
    .select()
    .from(venueOrders)
    .where(and(eq(venueOrders.positionId, positionId), eq(venueOrders.purpose, 'TP_LIMIT'), inArray(venueOrders.status, [...TP_ACTIVE])));
}

/** The position's saved take-profit execution is the resting-limit mode. */
export const wantsLimitTakeProfit = (p: Pick<PositionRow, 'mode' | 'settingsSnapshot'>): boolean =>
  p.mode === 'LIVE' && executionOf((p.settingsSnapshot as { block?: { execution?: unknown } } | null)?.block?.execution).takeProfit.mode === 'MAKER_LIMIT';

/**
 * Books a TP leg's exchange trades once each (`bitunix-trade:<tradeId>`) and refreshes the leg's
 * fill summary. Shared by the take-profit job, urgent-exit cleanup and the Bitunix position sync.
 */
export async function bookTakeProfitTrades(db: Db, positionId: string, row: OrderRow, trades: VenueTrade[], venue: ExecutionVenue, now: Date): Promise<{ booked: number; closed: boolean }> {
  let booked = 0;
  let closed = false;
  const known = new Set(
    (await db.select({ id: positionExits.exchangeFillId }).from(positionExits).where(and(eq(positionExits.positionId, positionId), inArray(positionExits.exchangeFillId, trades.map((t) => `bitunix-trade:${t.tradeId}`).concat(['-']))))).map((r) => r.id)
  );
  for (const t of [...trades].sort((a, b) => a.filledAt.getTime() - b.filledAt.getTime() || a.tradeId.localeCompare(b.tradeId))) {
    const fillId = `bitunix-trade:${t.tradeId}`;
    if (known.has(fillId)) continue;
    const res = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(positions).where(eq(positions.id, positionId)).for('update');
      if (!p || p.status !== 'OPEN' || D(p.contracts).lte(0)) return null;
      return recordExitFill(db, tx, { position: p, fill: { fillId, contracts: t.qty, price: t.price, fee: t.fee ?? '0', filledAt: t.filledAt, realizedPnl: t.realizedPnl }, reason: 'TAKE_PROFIT', intentId: null, targetLevelId: row.targetLevelId, now, venue });
    });
    if (res?.recorded) booked += 1;
    if (res?.closed) closed = true;
  }
  if (trades.length) {
    const s = summarizeFills(trades.map((t) => ({ qty: t.qty, price: t.price, fee: t.fee, roleType: t.roleType })));
    await db
      .update(venueOrders)
      .set({ filledContracts: Decimal.max(D(row.filledContracts), D(s.contracts)).toFixed(), avgFillPrice: s.avgPrice, fee: s.fee, makerContracts: s.makerContracts, takerContracts: s.takerContracts, unknownLiquidityContracts: s.unknownContracts, updatedAt: sql`now()` })
      .where(eq(venueOrders.id, row.id));
  }
  return { booked, closed };
}

/** Reads a leg's status and books its new fills. Returns the refreshed row. */
async function syncLeg(db: Db, venue: ExecutionVenue, p: PositionRow, row: OrderRow, now: Date): Promise<{ row: OrderRow; final: boolean; exchangeCancelled: boolean; closed: boolean }> {
  const maker = venue.maker!;
  const st = await maker.orderState(row.clientOrderId, p.instrumentId);
  if (!st) {
    const age = now.getTime() - (row.submittedAt ?? row.createdAt).getTime();
    if ((row.status === 'SUBMIT_UNCERTAIN' || row.status === 'PENDING_SUBMIT') && age > MAKER_POLICY.fallbackVisibilityMs) {
      const [r] = await db.update(venueOrders).set({ status: 'NOT_AT_VENUE', reason: 'not visible at the exchange after the visibility window', finalAt: now, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id)).returning();
      return { row: r!, final: true, exchangeCancelled: false, closed: false };
    }
    return { row, final: false, exchangeCancelled: false, closed: false };
  }
  let closed = false;
  if (D(st.filledContracts).gt(row.filledContracts) || (st.final && D(st.filledContracts).gt(0))) {
    const trades = await maker.orderTrades(st.orderId, p.instrumentId);
    closed = (await bookTakeProfitTrades(db, p.id, { ...row, exchangeOrderId: st.orderId }, trades, venue, now)).closed;
  }
  const filled = Decimal.max(D(row.filledContracts), D(st.filledContracts));
  const status = st.final ? (st.status === 'FILLED' || filled.gte(row.requestedContracts) ? 'FILLED' : 'CANCELED') : row.status === 'CANCEL_PENDING' ? 'CANCEL_PENDING' : filled.gt(0) ? 'PARTIALLY_FILLED' : 'OPEN';
  const [r] = await db
    .update(venueOrders)
    .set({ status, exchangeOrderId: row.exchangeOrderId ?? st.orderId, exchangeStatus: st.status, filledContracts: filled.toFixed(), statusChecks: row.statusChecks + 1, lastReconciledAt: now, ...(st.final ? { finalAt: now } : {}), updatedAt: sql`now()` })
    .where(eq(venueOrders.id, row.id))
    .returning();
  return { row: r!, final: st.final, exchangeCancelled: st.final && status === 'CANCELED' && filled.isZero() && row.cancelRequests === 0, closed };
}

async function requestLegCancel(db: Db, venue: ExecutionVenue, p: PositionRow, rows: OrderRow[], now: Date, why: string): Promise<void> {
  if (!rows.length) return;
  const res = await venue.maker!.cancelOrders(p.instrumentId, rows.map((r) => r.clientOrderId));
  for (const r of rows) {
    const a = res.find((x) => x.clientOrderId === r.clientOrderId);
    await db
      .update(venueOrders)
      .set({ status: 'CANCEL_PENDING', cancelRequests: r.cancelRequests + 1, cancelRequestedAt: now, reason: `${why}${a && !a.accepted && a.reason ? ` (${a.reason})` : ''}`.slice(0, 300), updatedAt: sql`now()` })
      .where(eq(venueOrders.id, r.id));
  }
}

type LimitState = TargetLimitState | null;

async function setTarget(db: Executor, t: Pick<TargetRow, 'id'>, execution: 'SOFTWARE' | 'EXCHANGE_LIMIT', note: string | null, limitState?: LimitState) {
  await db
    .update(positionTargets)
    .set({ execution, executionNote: note?.slice(0, 300) ?? null, ...(limitState !== undefined ? { limitState, limitStateAt: new Date() } : {}), updatedAt: sql`now()` })
    .where(eq(positionTargets.id, t.id));
}

/** Updates a target only when something visible changes (avoids a write on every 5 s run). */
async function markTarget(db: Executor, t: TargetRow, execution: 'SOFTWARE' | 'EXCHANGE_LIMIT', note: string | null, limitState: LimitState): Promise<void> {
  const n = note?.slice(0, 300) ?? null;
  if (t.execution === execution && t.executionNote === n && t.limitState === limitState) return;
  await setTarget(db, t, execution, n, limitState);
  Object.assign(t, { execution, executionNote: n, limitState });
}

/** Target state that follows a leg's exchange status. */
const legState = (status: string, filled: Decimal.Value): TargetLimitState =>
  status === 'FILLED' ? 'FILLED' : status === 'PARTIALLY_FILLED' ? 'PARTIALLY_FILLED' : status === 'OPEN' ? 'RESTING' : status === 'SUBMIT_UNCERTAIN' ? 'SUBMIT_UNCONFIRMED' : status === 'PENDING_SUBMIT' ? 'PLACEMENT_PENDING' : status === 'CANCEL_PENDING' ? (D(filled).gt(0) ? 'PARTIALLY_FILLED' : 'RESTING') : status === 'REJECTED' ? 'REJECTED' : 'CANCELLED';

/**
 * Pre-send refusals that describe a state that can change within seconds (the Bitunix position list
 * lags the fill; a stale position read). Nothing was sent, so retrying is safe; bounded by
 * NOT_SENT_RETRIES. Every other pre-send refusal (precision, maximum, mode, capability) is permanent
 * until the configuration changes and is surfaced as REJECTED.
 */
const TRANSIENT_NOT_SENT = ['REDUCE_ONLY_NO_POSITION', 'CLOSE_POSITION_MISMATCH'];
const NOT_SENT_RETRIES = 10;
/** A booked position whose Bitunix positionId is still unlinked after this is shown as RECOVERY_REQUIRED (still waiting). */
const LINK_RECOVERY_MS = 10 * 60_000;

/**
 * Before an urgent market close of the whole remainder: cancel this position's resting legs, confirm
 * them final (bounded), and book any fill that raced the cancel, so the close neither collides with a
 * reserved quantity nor double-closes. Returns what is still unconfirmed (the close then proceeds; it
 * is capped at the leg and a Hedge CLOSE cannot open the other side).
 */
export async function clearTakeProfitLegsForClose(db: Db, venue: ExecutionVenue, positionId: string, now: Date, o: { checks?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<{ cancelled: number; unconfirmed: number }> {
  if (!venue.maker) return { cancelled: 0, unconfirmed: 0 };
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const [p] = await db.select().from(positions).where(eq(positions.id, positionId));
  let rows = p ? await activeTakeProfitOrders(db, positionId) : [];
  if (!p || !rows.length) return { cancelled: 0, unconfirmed: 0 };
  await requestLegCancel(db, venue, p, rows, now, 'URGENT_EXIT: cancelled before a market close');
  let cancelled = 0;
  for (let i = 0; i < (o.checks ?? MAKER_POLICY.cancelConfirmChecks) && rows.length; i++) {
    const left: OrderRow[] = [];
    for (const r of await activeTakeProfitOrders(db, positionId)) {
      const s = await syncLeg(db, venue, p, r, now);
      if (s.final) cancelled += 1;
      else left.push(s.row);
    }
    rows = left;
    if (rows.length) await sleep(300);
  }
  const targets = await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId));
  // The targets stay owned by limit take profit (no software market close of a maker-only target);
  // if the urgent close does not complete, the next tp.limit run re-plans them from the position.
  for (const t of targets.filter((x) => x.execution === 'EXCHANGE_LIMIT' && x.status !== 'DONE')) await setTarget(db, t, 'EXCHANGE_LIMIT', 'Resting leg cancelled before an urgent market close', rows.length ? 'RECOVERY_REQUIRED' : 'CANCELLED');
  if (rows.length) await db.transaction((tx) => scheduleTakeProfitSync(tx, positionId, now, 1_000));
  return { cancelled, unconfirmed: rows.length };
}

export interface TakeProfitSyncSummary {
  positionId: string;
  placed: number;
  rejected: number;
  cancelled: number;
  booked: number;
  marketFallbacks: number;
  software: number;
  note?: string;
}

export interface TakeProfitHooks {
  venue?: ExecutionVenue;
}

export async function processTakeProfitLimits(db: Db, job: JobRow, now: Date, hooks: TakeProfitHooks = {}): Promise<TakeProfitSyncSummary> {
  const positionId = (job.payload as { positionId?: string; entityId?: string }).positionId ?? (job.payload as { entityId: string }).entityId;
  const out: TakeProfitSyncSummary = { positionId, placed: 0, rejected: 0, cancelled: 0, booked: 0, marketFallbacks: 0, software: 0 };
  let next: number | null = null;
  const finish = async (note?: string) => {
    await db.transaction(async (tx) => {
      if (next !== null) await scheduleTakeProfitSync(tx, positionId, now, next);
      await completeJob(tx, job);
    });
    return note ? { ...out, note } : out;
  };
  const [p0] = await db.select().from(positions).where(eq(positions.id, positionId));
  if (!p0 || p0.mode !== 'LIVE') return finish('not a Live position');
  let active = await activeTakeProfitOrders(db, positionId);
  const venue = await resolveAccountVenue(db, { mode: p0.mode, paperAccountId: p0.paperAccountId, ownerId: p0.ownerId }, hooks.venue);
  if (!venue.maker) {
    if (active.length) throw new Error(`Position ${positionId}: resting take-profit legs exist but the venue has no maker operations`);
    for (const t of (await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId))).filter((x) => x.execution === 'EXCHANGE_LIMIT')) await setTarget(db, t, 'SOFTWARE', 'Limit take profit unavailable on this venue', 'UNAVAILABLE');
    return finish('venue has no maker operations');
  }

  // 1. Status and fills of every live leg first (recover what exists before creating anything).
  for (const r of active) {
    const s = await syncLeg(db, venue, p0, r, now);
    if (s.final && s.exchangeCancelled) await db.update(venueOrders).set({ reason: 'POST_ONLY_CANCELED by the exchange' }).where(eq(venueOrders.id, r.id));
  }
  const [p] = await db.select().from(positions).where(eq(positions.id, positionId));
  active = await activeTakeProfitOrders(db, positionId);
  const targets = await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId)).orderBy(asc(positionTargets.ordinal));

  // 2. Position closed (or flat), by TrendPilot or outside it: cancel every leg it owns and confirm.
  //    No replacement exit is ever created for a closed position.
  if (!p || p.status !== 'OPEN' || D(p.contracts).lte(0)) {
    const toCancel = active.filter((r) => r.status !== 'CANCEL_PENDING' || r.cancelRequests < MAKER_POLICY.cancelRequests);
    const stuck = active.filter((r) => !toCancel.includes(r));
    await requestLegCancel(db, venue, p0, toCancel, now, 'POSITION_CLOSED: cleanup');
    out.cancelled = toCancel.length;
    for (const t of targets.filter((x) => x.limitState && !['FILLED', 'CANCELLED', 'MARKET_FALLBACK', 'UNAVAILABLE'].includes(x.limitState)))
      await markTarget(db, t, t.execution as 'SOFTWARE' | 'EXCHANGE_LIMIT', stuck.some((r) => r.targetLevelId === t.levelId) ? 'Cancel of the resting leg not confirmed by Bitunix after the bounded retries' : 'Position closed; resting leg cancelled', stuck.some((r) => r.targetLevelId === t.levelId) ? 'RECOVERY_REQUIRED' : 'CANCELLED');
    if (active.length) next = stuck.length === active.length ? 30_000 : 1_000;
    return finish(active.length ? 'cleanup pending confirmation' : 'position closed; no legs');
  }

  // 3. Is limit take profit (still) wanted and available for this position?
  const support = await makerSupportForAccount(db, p.paperAccountId);
  const wanted = wantsLimitTakeProfit(p);
  if (!wanted || !support.takeProfit.available || p.exitHaltedAt) {
    const why = !wanted ? 'limit take profit not configured' : p.exitHaltedAt ? 'automatic exits halted for this position' : `limit take profit unavailable (${support.takeProfit.reason})`;
    if (!p.exitHaltedAt) {
      await requestLegCancel(db, venue, p, active.filter((r) => r.status !== 'CANCEL_PENDING'), now, why);
      // The feature is not running for this position: its targets use the existing software trigger
      // and market close, and every unfinished target says so (UNAVAILABLE): never "pending".
      for (const t of targets.filter((x) => x.status !== 'DONE' && (x.execution === 'EXCHANGE_LIMIT' || wanted))) await markTarget(db, t, 'SOFTWARE', why, wanted ? 'UNAVAILABLE' : null);
    }
    if (active.length) next = 2_000;
    return finish(why);
  }
  const fallback = takeProfitMarketFallback(executionOf((p.settingsSnapshot as { block?: { execution?: unknown } } | null)?.block?.execution));
  const configRevision = (p.settingsSnapshot as { block?: { revision?: number } } | null)?.block?.revision ?? null;
  // A target that cannot rest: maker-only keeps it with limit take profit (shown, never closed at
  // market); with the investor's explicit fallback it returns to the software trigger (taker).
  const unplaceable = async (t: TargetRow, state: TargetLimitState, why: string) => {
    if (fallback) await markTarget(db, t, 'SOFTWARE', `${why}. Market fallback enabled: closes at market when triggered (taker fee).`, state);
    else await markTarget(db, t, 'EXCHANGE_LIMIT', `${why}. Maker-only: not closed at market.`, state);
    out.software += 1;
  };

  // A market close of this position in flight: wait for it (quantities are changing).
  const [busy] = await db.select({ id: orderIntents.id }).from(orderIntents).where(and(eq(orderIntents.positionId, positionId), inArray(orderIntents.state, ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'])));
  if (busy) {
    next = 2_000;
    return finish('a close of this position is in flight');
  }

  // 4. Desired legs from the targets and the position's CURRENT confirmed quantity.
  const [inst] = await db.select().from(instruments).where(eq(instruments.id, p.instrumentId));
  const requested = targets.filter((t) => t.status === 'REQUESTED');
  const inFlight = requested.reduce((s, t) => s.plus(Decimal.max(0, D(t.plannedContracts).minus(t.filledContracts))), D(0));
  const plan = planTargetLegs(
    targets.filter((t) => t.status !== 'REQUESTED').map((t) => ({ levelId: t.levelId, ordinal: t.ordinal, triggerPrice: t.triggerPrice, plannedContracts: t.plannedContracts, filledContracts: t.filledContracts, status: t.status })),
    Decimal.max(0, D(p.contracts).minus(inFlight)).toFixed(),
    { qtyStep: inst!.qtyStep, minQty: inst!.minQty }
  );
  const byLevel = new Map(active.map((r) => [r.targetLevelId!, r]));
  const stale: OrderRow[] = [];
  const toPlace: { leg: (typeof plan.legs)[number]; target: TargetRow }[] = [];
  for (const leg of plan.legs) {
    const t = targets.find((x) => x.levelId === leg.levelId)!;
    const live = byLevel.get(leg.levelId);
    if (leg.skip) {
      if (live && live.status !== 'CANCEL_PENDING') stale.push(live);
      if (leg.skip === 'TARGET_COMPLETE') {
        if (t.limitState !== 'MARKET_FALLBACK') await markTarget(db, t, t.execution as 'SOFTWARE' | 'EXCHANGE_LIMIT', 'Target filled', 'FILLED');
      } else if (leg.skip === 'POSITION_EXHAUSTED') await markTarget(db, t, 'EXCHANGE_LIMIT', LEG_SKIP_TEXT[leg.skip], 'CANCELLED');
      else await unplaceable(t, 'BELOW_MINIMUM', `${LEG_SKIP_TEXT[leg.skip]} (minimum ${inst!.minQty}, step ${inst!.qtyStep})`);
      continue;
    }
    if (live) {
      if (live.status === 'CANCEL_PENDING') {
        if (live.cancelRequests >= MAKER_POLICY.cancelRequests) await markTarget(db, t, 'EXCHANGE_LIMIT', 'Cancel of the previous leg not confirmed by Bitunix; nothing new is placed until it is final', 'RECOVERY_REQUIRED');
        continue;
      }
      const resting = D(live.requestedContracts).minus(live.filledContracts);
      // Price changed (average entry changed) or the leg holds more than its allocation now: replace.
      // A correctly sized, correctly priced resting leg is kept.
      if ((live.price && !D(live.price).eq(leg.price)) || resting.gt(leg.contracts)) stale.push(live);
      else await markTarget(db, t, 'EXCHANGE_LIMIT', `Post Only close ${D(live.requestedContracts).toFixed()} @ ${live.price}${live.exchangeOrderId ? ` · order ${live.exchangeOrderId}` : ''}`, legState(live.status, live.filledContracts));
      continue;
    }
    // Earlier placements of this target's leg. A leg that was "not visible" may still have reached
    // Bitunix late: it is looked up by its client ID before anything new is sent (no duplicate close).
    const earlier = await db.select().from(venueOrders).where(and(eq(venueOrders.positionId, positionId), eq(venueOrders.targetLevelId, leg.levelId), eq(venueOrders.purpose, 'TP_LIMIT')));
    let revived = false;
    for (const e of earlier.filter((x) => x.status === 'NOT_AT_VENUE')) {
      // syncLeg returns the row unchanged (and writes nothing) when Bitunix still does not know the
      // client ID; when it does, the real status and any fills are recorded on the old row.
      const s = await syncLeg(db, venue, p, { ...e, status: 'SUBMIT_UNCERTAIN', submittedAt: now }, now);
      if (s.row.status !== 'SUBMIT_UNCERTAIN') revived = true; // found (resting, filled or cancelled): re-plan next run
    }
    if (revived) {
      next = 1_000;
      continue;
    }
    const failures = earlier.filter((f) => f.reason?.startsWith('POST_ONLY') || f.status === 'REJECTED' || f.status === 'NOT_AT_VENUE');
    const notSent = failures.filter((f) => f.reason?.startsWith('NOT_SENT_RETRY:'));
    const refusal = failures.find((f) => f.status === 'REJECTED' && !f.reason?.startsWith('POST_ONLY') && !f.reason?.startsWith('NOT_SENT_RETRY:'));
    if (refusal) {
      // A deterministic refusal (parameter, precision, minimum, permission): re-sending the same leg
      // would be refused again. Not resent; the reason is shown.
      await unplaceable(t, 'REJECTED', `LIMIT_REFUSED: ${(refusal.reason ?? 'refused by the exchange').replace(/^REJECTED: /, '')}; not resent`);
      continue;
    }
    if (notSent.length >= NOT_SENT_RETRIES) {
      await unplaceable(t, 'RECOVERY_REQUIRED', `NOT_SENT: ${notSent.length} checks found the Bitunix position not ready (${notSent.at(-1)?.reason ?? ''})`);
      continue;
    }
    if (failures.length - notSent.length >= MAKER_POLICY.takeProfitPlaceRetries) {
      await unplaceable(t, 'REJECTED', `PLACEMENT_RETRIES_EXHAUSTED: ${failures.length - notSent.length} placements were rejected or never reached the exchange`);
      continue;
    }
    toPlace.push({ leg, target: t });
  }
  if (stale.length) {
    await requestLegCancel(db, venue, p, stale, now, 'RESIZE_OR_REPRICE: replaced to match the target allocation');
    out.cancelled += stale.length;
  }

  // 5. A CLOSE needs the Bitunix positionId of this position's leg. Until the position sync links it
  //    (the position list can lag the fill), nothing is sent and the targets say so. Never guessed.
  if (toPlace.length && !p.exchangePositionRef) {
    const late = now.getTime() - p.openedAt.getTime() > LINK_RECOVERY_MS;
    for (const x of toPlace) await markTarget(db, x.target, 'EXCHANGE_LIMIT', late ? 'The Bitunix positionId of this position is still not linked; the position sync must link it before a closing limit can be placed' : 'Waiting for Bitunix to list the position (positionId) before placing the closing limit', late ? 'RECOVERY_REQUIRED' : 'AWAITING_POSITION_LINK');
    next = late ? 30_000 : 3_000;
    return finish('positionId not linked yet');
  }

  // 6. Place what is missing: book check (already crossed → maker-only: recorded; fallback: market close of that share), then batches.
  if (toPlace.length) {
    let book: OrderBook | null = null;
    try {
      book = await venue.maker.orderBook(p.instrumentId);
      if (bookIssue(book, now.getTime())) book = null;
    } catch {
      book = null;
    }
    if (!book) {
      for (const x of toPlace) await markTarget(db, x.target, 'EXCHANGE_LIMIT', 'Order book unavailable; placement retried', 'PLACEMENT_PENDING');
      next = 2_000;
      return finish('order book unavailable; legs not placed this run');
    }
    const batch: { leg: (typeof plan.legs)[number]; target: TargetRow; row: OrderRow }[] = [];
    for (const x of toPlace) {
      if (targetExecutable(p.side as 'LONG' | 'SHORT', x.leg.price, book)) {
        const quote = `best bid ${book.bids[0]!.price}, best ask ${book.asks[0]!.price}`;
        if (!fallback) {
          // Maker-only: a Post Only order here would take liquidity (Bitunix cancels it). It is not
          // moved, not sent as GTC, and not closed at market. Re-checked every run: placed if the price
          // moves back. The stop loss keeps protecting the position meanwhile.
          await markTarget(db, x.target, 'EXCHANGE_LIMIT', `CROSSED: target ${x.leg.price} already reached (${quote}); not placed and not closed at market (maker-only)`, 'CROSSED');
          next = next ?? TP_POLL_MS;
          continue;
        }
        // Investor-enabled fallback: close only this target's outstanding share at market (taker).
        const r = await db.transaction(async (tx) => {
          const [locked] = await tx.select().from(positions).where(eq(positions.id, positionId)).for('update');
          if (!locked || locked.status !== 'OPEN') return null;
          const req = await requestExit(tx, { position: locked, reason: 'TAKE_PROFIT', now, contracts: x.leg.contracts, targetLevelId: x.leg.levelId });
          if (req.status === 'REQUESTED') {
            await tx
              .update(positionTargets)
              .set({ status: 'REQUESTED', requestedContracts: D(x.target.requestedContracts).plus(x.leg.contracts).toFixed(), execution: 'SOFTWARE', executionNote: `MARKET_FALLBACK: target ${x.leg.price} already reached (${quote}); its share was closed at market because the investor enabled the market fallback (taker fee)`, limitState: 'MARKET_FALLBACK', limitStateAt: now, updatedAt: sql`now()` })
              .where(eq(positionTargets.id, x.target.id));
            await tx.update(orderIntents).set({ lastReconcileNote: `${now.toISOString()} TP_MARKET_FALLBACK ${x.leg.levelId} at ${x.leg.price} (${quote})` }).where(eq(orderIntents.id, req.intentId));
          }
          return req;
        });
        if (r?.status === 'REQUESTED') out.marketFallbacks += 1;
        // One close per position at a time; the next run resumes the rest.
        next = 2_000;
        break;
      }
      const clientOrderId = newClientOrderId();
      const [row] = await db
        .insert(venueOrders)
        .values({ ownerId: p.ownerId, paperAccountId: p.paperAccountId, instrumentId: p.instrumentId, positionId, targetLevelId: x.leg.levelId, purpose: 'TP_LIMIT', side: p.side, action: 'CLOSE', orderType: 'LIMIT', postOnly: true, clientOrderId, price: x.leg.price, requestedContracts: x.leg.contracts, configRevision, reference: { bestBid: book.bids[0]!.price, bestAsk: book.asks[0]!.price, at: now.toISOString(), targetPrice: x.leg.price, positionRef: p.exchangePositionRef }, status: 'PENDING_SUBMIT' })
        .onConflictDoNothing()
        .returning();
      if (!row) continue; // a live leg for this target already exists (concurrent run)
      await markTarget(db, x.target, 'EXCHANGE_LIMIT', `Placing Post Only close ${x.leg.contracts} @ ${x.leg.price}`, 'PLACEMENT_PENDING');
      batch.push({ ...x, row });
    }
    for (let i = 0; i < batch.length; i += venue.maker.batchLimit) {
      const chunk = batch.slice(i, i + venue.maker.batchLimit);
      const reqs: LimitOrderRequest[] = chunk.map((b) => ({ clientOrderId: b.row.clientOrderId, instrumentId: p.instrumentId, action: 'CLOSE', positionSide: p.side as 'LONG' | 'SHORT', contracts: b.leg.contracts, price: b.leg.price, positionRef: p.exchangePositionRef }));
      const results = await venue.maker.placeLimitBatch(p.instrumentId, reqs);
      // Every child is handled on its own: an accepted batch does not mean every leg was accepted.
      for (const b of chunk) {
        const r = results.find((x) => x.clientOrderId === b.row.clientOrderId)?.result ?? { status: 'UNCERTAIN' as const, reason: 'no result for this child' };
        const evidence = { request: r.diagnostics?.request ?? null, response: r.diagnostics?.response ?? null, lastReconciledAt: now };
        if (r.status === 'ACCEPTED') {
          await db.update(venueOrders).set({ status: 'OPEN', exchangeOrderId: r.orderId, submittedAt: now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, b.row.id));
          await markTarget(db, b.target, 'EXCHANGE_LIMIT', `Post Only close ${b.leg.contracts} @ ${b.leg.price}${r.orderId ? ` · order ${r.orderId}` : ''}`, 'RESTING');
          out.placed += 1;
        } else if (r.status === 'UNCERTAIN') {
          // Timeout / lost answer: Bitunix may have accepted it. Looked up by client ID, never resent blind.
          await db.update(venueOrders).set({ status: 'SUBMIT_UNCERTAIN', submittedAt: now, reason: r.reason, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, b.row.id));
          await markTarget(db, b.target, 'EXCHANGE_LIMIT', `Submitted; Bitunix's answer was not received (${r.reason}); confirming by client ID`, 'SUBMIT_UNCONFIRMED');
        } else {
          out.rejected += 1;
          const notSentRetry = r.diagnostics?.response?.code === 'NOT_SENT' && TRANSIENT_NOT_SENT.some((k) => r.reason.startsWith(k));
          const reason = `${r.postOnly ? 'POST_ONLY_REJECTED' : notSentRetry ? 'NOT_SENT_RETRY' : 'REJECTED'}: ${r.reason}`.slice(0, 300);
          await db.update(venueOrders).set({ status: 'REJECTED', reason, finalAt: now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, b.row.id));
          if (r.postOnly || notSentRetry) {
            // Post Only (the book moved onto the price between the check and the order) or a position
            // read that lagged: retried (bounded) at the SAME price; a crossed target is then recorded.
            await markTarget(db, b.target, 'EXCHANGE_LIMIT', r.postOnly ? `Post Only rejected by Bitunix (${r.reason}); re-checked against the book and retried at the same price` : `Not sent: ${r.reason}; retried`, r.postOnly ? 'REJECTED' : 'AWAITING_POSITION_LINK');
            next = Math.min(next ?? 3_000, 3_000);
          } else await unplaceable(b.target, 'REJECTED', `LIMIT_REFUSED: ${r.reason}; not resent`);
        }
      }
    }
  }
  const still = await activeTakeProfitOrders(db, positionId);
  if (still.length || toPlace.length || stale.length) next = next ?? (still.some((r) => r.status === 'CANCEL_PENDING' || r.status === 'SUBMIT_UNCERTAIN') ? 1_000 : TP_POLL_MS);
  return finish();
}
