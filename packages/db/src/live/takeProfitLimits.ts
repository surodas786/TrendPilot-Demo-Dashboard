import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { bookIssue, Decimal, executionOf, LEG_SKIP_TEXT, MAKER_POLICY, planTargetLegs, summarizeFills, targetExecutable, type OrderBook } from '@trendpilot/domain';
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
    .set({ status, exchangeOrderId: row.exchangeOrderId ?? st.orderId, exchangeStatus: st.status, filledContracts: filled.toFixed(), statusChecks: row.statusChecks + 1, ...(st.final ? { finalAt: now } : {}), updatedAt: sql`now()` })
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

async function setTarget(db: Executor, t: Pick<TargetRow, 'id'>, execution: 'SOFTWARE' | 'EXCHANGE_LIMIT', note: string | null) {
  await db.update(positionTargets).set({ execution, executionNote: note?.slice(0, 300) ?? null, updatedAt: sql`now()` }).where(eq(positionTargets.id, t.id));
}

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
  for (const t of targets.filter((x) => x.execution === 'EXCHANGE_LIMIT')) await setTarget(db, t, 'SOFTWARE', 'Resting leg cancelled for an urgent market close');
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
    for (const t of (await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId))).filter((x) => x.execution === 'EXCHANGE_LIMIT')) await setTarget(db, t, 'SOFTWARE', 'Limit take profit unavailable on this venue');
    return finish('venue has no maker operations');
  }

  // 1. Status and fills of every live leg (fills are booked through the existing exit recording).
  const postOnlyRejected = new Set<string>();
  for (const r of active) {
    const s = await syncLeg(db, venue, p0, r, now);
    if (s.final) {
      if (s.exchangeCancelled) {
        postOnlyRejected.add(r.targetLevelId!);
        await db.update(venueOrders).set({ reason: 'POST_ONLY_CANCELED by the exchange' }).where(eq(venueOrders.id, r.id));
      }
      const [t] = await db.select().from(positionTargets).where(and(eq(positionTargets.positionId, positionId), eq(positionTargets.levelId, r.targetLevelId!)));
      if (t && t.execution === 'EXCHANGE_LIMIT' && t.status !== 'DONE') await setTarget(db, t, 'SOFTWARE', s.row.status === 'FILLED' ? 'Leg filled' : `Leg ${s.row.status.toLowerCase()}${s.row.reason ? `: ${s.row.reason}` : ''}`);
    }
  }
  const [p] = await db.select().from(positions).where(eq(positions.id, positionId));
  active = await activeTakeProfitOrders(db, positionId);

  // 2. Position closed (or flat): cancel every leg it owns and confirm.
  if (!p || p.status !== 'OPEN' || D(p.contracts).lte(0)) {
    const toCancel = active.filter((r) => r.status !== 'CANCEL_PENDING' || r.cancelRequests < MAKER_POLICY.cancelRequests);
    await requestLegCancel(db, venue, p0, toCancel, now, 'POSITION_CLOSED: cleanup');
    out.cancelled = toCancel.length;
    if (active.length) next = 1_000;
    return finish(active.length ? 'cleanup pending confirmation' : 'position closed; no legs');
  }

  // 3. Is limit take profit (still) wanted and available for this position?
  const support = await makerSupportForAccount(db, p.paperAccountId);
  const targets = await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId)).orderBy(asc(positionTargets.ordinal));
  if (!wantsLimitTakeProfit(p) || !support.takeProfit.available || p.exitHaltedAt) {
    const why = !wantsLimitTakeProfit(p) ? 'limit take profit not configured' : p.exitHaltedAt ? 'automatic exits halted for this position' : `limit take profit unavailable (${support.takeProfit.reason})`;
    if (!p.exitHaltedAt) {
      await requestLegCancel(db, venue, p, active.filter((r) => r.status !== 'CANCEL_PENDING'), now, why);
      for (const t of targets.filter((x) => x.execution === 'EXCHANGE_LIMIT')) await setTarget(db, t, 'SOFTWARE', why);
      // Every unfinished target says why it is on the software path (shown to the investor), not
      // only those that once had a leg: a position whose limits were never placed must not look pending.
      if (wantsLimitTakeProfit(p)) for (const t of targets.filter((x) => x.status !== 'DONE' && x.execution === 'SOFTWARE' && x.executionNote !== why)) await setTarget(db, t, 'SOFTWARE', why);
    }
    if (active.length) next = 2_000;
    return finish(why);
  }
  // A market close of this position in flight: wait for it (quantities are changing).
  const [busy] = await db.select({ id: orderIntents.id }).from(orderIntents).where(and(eq(orderIntents.positionId, positionId), inArray(orderIntents.state, ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'])));
  if (busy) {
    next = 2_000;
    return finish('a close of this position is in flight');
  }

  // 4. Desired legs from the targets and the position's CURRENT quantity.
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
      if (leg.skip !== 'TARGET_COMPLETE' && t.execution !== 'SOFTWARE') await setTarget(db, t, 'SOFTWARE', LEG_SKIP_TEXT[leg.skip]);
      else if (leg.skip !== 'TARGET_COMPLETE' && t.executionNote !== LEG_SKIP_TEXT[leg.skip]) await setTarget(db, t, 'SOFTWARE', LEG_SKIP_TEXT[leg.skip]);
      if (leg.skip === 'LEG_BELOW_MINIMUM' || leg.skip === 'LEG_BELOW_STEP') out.software += 1;
      continue;
    }
    if (live) {
      if (live.status === 'CANCEL_PENDING') continue;
      const resting = D(live.requestedContracts).minus(live.filledContracts);
      // Price moved (average entry changed) or the leg holds more than its allocation now: replace.
      if ((live.price && !D(live.price).eq(leg.price)) || resting.gt(leg.contracts)) stale.push(live);
      continue;
    }
    // Earlier unsuccessful placements of this target's leg. Every kind is bounded: before, only Post
    // Only rejections were counted, so a leg the exchange refused for another reason (e.g. quantity
    // reserved by the position stop, a parameter error) was re-sent on every run, indefinitely.
    const failures = await db
      .select({ status: venueOrders.status, reason: venueOrders.reason })
      .from(venueOrders)
      .where(and(eq(venueOrders.positionId, positionId), eq(venueOrders.targetLevelId, leg.levelId), sql`(${venueOrders.reason} LIKE 'POST_ONLY%' OR ${venueOrders.status} IN ('REJECTED', 'NOT_AT_VENUE'))`));
    const refusal = failures.find((f) => f.status === 'REJECTED' && !f.reason?.startsWith('POST_ONLY'));
    if (refusal) {
      // Not a Post Only race: re-sending the same leg would be refused again. Not resent; reported.
      const note = `LIMIT_REFUSED: ${refusal.reason ?? 'refused by the exchange'}; not resent, the target stays on the software take-profit path`;
      if (t.execution !== 'SOFTWARE' || t.executionNote !== note.slice(0, 300)) await setTarget(db, t, 'SOFTWARE', note);
      out.software += 1;
      continue;
    }
    if (failures.length >= MAKER_POLICY.takeProfitPlaceRetries) {
      const note = `PLACEMENT_RETRIES_EXHAUSTED: ${failures.length} placements were rejected or never reached the exchange; the target stays on the software take-profit path`;
      if (t.execution !== 'SOFTWARE' || t.executionNote !== note) await setTarget(db, t, 'SOFTWARE', note);
      out.software += 1;
      continue;
    }
    toPlace.push({ leg, target: t });
  }
  if (stale.length) {
    await requestLegCancel(db, venue, p, stale, now, 'RESIZE_OR_REPRICE: replaced to match the target allocation');
    out.cancelled += stale.length;
  }

  // 5. Place what is missing: book check (already executable → market close of that share), then batches.
  if (toPlace.length) {
    let book: OrderBook | null = null;
    try {
      book = await venue.maker.orderBook(p.instrumentId);
      if (bookIssue(book, now.getTime())) book = null;
    } catch {
      book = null;
    }
    if (!book) {
      next = 2_000;
      return finish('order book unavailable; legs not placed this run');
    }
    const batch: { leg: (typeof plan.legs)[number]; target: TargetRow; row: OrderRow }[] = [];
    for (const x of toPlace) {
      if (targetExecutable(p.side as 'LONG' | 'SHORT', x.leg.price, book)) {
        // Already executable: close only this target's outstanding share at market (existing path).
        const r = await db.transaction(async (tx) => {
          const [locked] = await tx.select().from(positions).where(eq(positions.id, positionId)).for('update');
          if (!locked || locked.status !== 'OPEN') return null;
          const req = await requestExit(tx, { position: locked, reason: 'TAKE_PROFIT', now, contracts: x.leg.contracts, targetLevelId: x.leg.levelId });
          if (req.status === 'REQUESTED') {
            await tx.update(positionTargets).set({ status: 'REQUESTED', requestedContracts: D(x.target.requestedContracts).plus(x.leg.contracts).toFixed(), execution: 'SOFTWARE', executionNote: 'ALREADY_EXECUTABLE_TARGET: the book was at or through the target, so its share was closed at market', updatedAt: sql`now()` }).where(eq(positionTargets.id, x.target.id));
            await tx.update(orderIntents).set({ lastReconcileNote: `${now.toISOString()} ALREADY_EXECUTABLE_TARGET ${x.leg.levelId} at ${x.leg.price} (best bid ${book!.bids[0]!.price}, best ask ${book!.asks[0]!.price})` }).where(eq(orderIntents.id, req.intentId));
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
        .values({ ownerId: p.ownerId, paperAccountId: p.paperAccountId, instrumentId: p.instrumentId, positionId, targetLevelId: x.leg.levelId, purpose: 'TP_LIMIT', side: p.side, action: 'CLOSE', orderType: 'LIMIT', postOnly: true, clientOrderId, price: x.leg.price, requestedContracts: x.leg.contracts, reference: { bestBid: book.bids[0]!.price, bestAsk: book.asks[0]!.price, at: now.toISOString(), targetPrice: x.leg.price }, status: 'PENDING_SUBMIT' })
        .onConflictDoNothing()
        .returning();
      if (!row) continue; // a live leg for this target already exists (concurrent run)
      await setTarget(db, x.target, 'EXCHANGE_LIMIT', `Resting Post Only close ${x.leg.contracts} @ ${x.leg.price}`);
      batch.push({ ...x, row });
    }
    for (let i = 0; i < batch.length; i += venue.maker.batchLimit) {
      const chunk = batch.slice(i, i + venue.maker.batchLimit);
      const reqs: LimitOrderRequest[] = chunk.map((b) => ({ clientOrderId: b.row.clientOrderId, instrumentId: p.instrumentId, action: 'CLOSE', positionSide: p.side as 'LONG' | 'SHORT', contracts: b.leg.contracts, price: b.leg.price, positionRef: p.exchangePositionRef }));
      const results = await venue.maker.placeLimitBatch(p.instrumentId, reqs);
      for (const b of chunk) {
        const r = results.find((x) => x.clientOrderId === b.row.clientOrderId)?.result ?? { status: 'UNCERTAIN' as const, reason: 'no result for this child' };
        const evidence = { request: r.diagnostics?.request ?? null, response: r.diagnostics?.response ?? null };
        if (r.status === 'ACCEPTED') {
          await db.update(venueOrders).set({ status: 'OPEN', exchangeOrderId: r.orderId, submittedAt: now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, b.row.id));
          out.placed += 1;
        } else if (r.status === 'UNCERTAIN') {
          await db.update(venueOrders).set({ status: 'SUBMIT_UNCERTAIN', submittedAt: now, reason: r.reason, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, b.row.id));
        } else {
          out.rejected += 1;
          await db.update(venueOrders).set({ status: 'REJECTED', reason: `${r.postOnly ? 'POST_ONLY_REJECTED' : 'REJECTED'}: ${r.reason}`.slice(0, 300), finalAt: now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, b.row.id));
          // Post Only: retried next run (bounded; an executable target then closes at market).
          // Any other refusal: the target goes back to the software path, reported.
          await setTarget(db, b.target, 'SOFTWARE', r.postOnly ? `Post Only rejected (${r.reason}); retried` : `LIMIT_REFUSED: ${r.reason}; not resent, the target stays on the software take-profit path`);
        }
      }
    }
  }
  void postOnlyRejected;
  const still = await activeTakeProfitOrders(db, positionId);
  if (still.length || toPlace.length || stale.length) next = next ?? (still.some((r) => r.status === 'CANCEL_PENDING' || r.status === 'SUBMIT_UNCERTAIN') ? 1_000 : TP_POLL_MS);
  return finish();
}
