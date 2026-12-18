import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  bestAsk,
  bestBid,
  bookIssue,
  Decimal,
  ENTRY_INTERRUPTION_TEXT,
  entryGate,
  entryReferencePrice,
  fallbackDecision,
  FALLBACK_SKIP_TEXT,
  MAKER_POLICY,
  makerEntryPrice,
  roundDownToStep,
  shouldReprice,
  summarizeFills,
  type EntryExecutionSettings,
  type EntryInterruption,
  type OrderBook,
  scheduleDecisionText,
  scheduleOfSnapshot
} from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { completeJob, scheduleEntityJob, type JobRow } from '../jobs';
import { entryExecutions, instruments, jobs, orderBlocks, orderIntents, positions, positionTargets, signalEvents, venueOrders } from '../schema';
import { newClientOrderId } from '../paper/clientOrderId';
import { recordOpeningOutcome, releaseIntent, type SnapshotSchedule, type SubmitHooks } from '../paper/entry';
import { requestExit } from '../paper/exits';
import type { SimResult } from '../paper/simulator';
import type { ExecutionVenue, LimitPlacement, MakerVenueOps } from '../venue/types';
import { liveEntryEligibility, resolveAccountVenue } from './liveMode';
import { adxGateForIntent } from '../market/adx';
import { smtGateForIntent } from '../market/smt';
import { UncertainSubmissionError } from './mexcVenue';

/**
 * Maker-first ENTRY execution (job `entry.maker`), one persisted state machine per OPEN intent.
 *
 *   PREPARING ──book──▶ LIMIT_WORKING ──deadline / reprice / interruption──▶ CANCEL_PENDING
 *        │                   │ (filled)                                          │ (final, fills read)
 *        ▼                   ▼                                                   ▼
 *   (no book: skip)      FINALIZING ◀── FALLBACK_SUBMITTED ◀── FALLBACK_PENDING ◀┘
 *                            │
 *                            ▼  confirmed fills booked once (position, stop verified, ledger)
 *                         COMPLETE
 *
 * Rules (the requirement, in code):
 *  - The book is the EXECUTION exchange's own (venue.maker.orderBook), never the TradingView source.
 *    A stale, crossed, empty or invalid book is never priced. The initial book gets a bounded number
 *    of reads; without one the entry is skipped (no unpriced market order).
 *  - Long: Post Only BUY at the best bid; Short: Post Only SELL at the best ask, tick-rounded away
 *    from the spread. The reference price (Long best ask, Short best bid) is persisted once, at the
 *    first decision, and never reset by repricing.
 *  - Every child order has its own client ID and a venue_orders row written BEFORE it is sent; an
 *    uncertain outcome is looked up by that ID, never resent. Unique indexes allow one live entry
 *    limit and one fallback per intent, whichever worker runs.
 *  - Submission is not a fill: quantities come from the exchange's order status and trade history.
 *    A partial fill must be covered by the stop on the leg (checked, bounded); a leg that shrinks or
 *    disappears means the filled part was closed (stop / manual): the remainder is cancelled.
 *  - At the deadline the limit is cancelled and confirmed FINAL before anything else; fills that
 *    happen during cancellation count. Only the remainder (requested − all fills, rounded down) may
 *    go to market, and only if the worst level it would reach is within the adverse-deviation limit
 *    from the reference. The limit is never bypassed to complete an entry.
 *  - Before a replacement or the fallback, entry is re-checked: an opposite / closing signal, the
 *    block paused or removed, the trading window, the Live gates (the guard also re-checks them at
 *    send time). An interrupted entry keeps its filled part (protected) and sends nothing more.
 *  - Post Only rejections (book moved onto the price) are retried with a fresh book, bounded and
 *    inside the original deadline. Cancels are re-requested a bounded number of times; an order whose
 *    cancel cannot be confirmed stays pending reconciliation (never a market order beside it).
 *  - The intent stays SUBMITTING (one unresolved operation per account and contract) until the
 *    fills are booked: that serialises this entry against any other action on the same scope while
 *    other investors and contracts run independently.
 */

export const MAKER_ENTRY_JOB = 'entry.maker';
const D = (v: Decimal.Value) => new Decimal(v);
const ACTIVE = ['PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING'] as const;
const FINAL_ORDER = ['CANCELED', 'FILLED', 'REJECTED', 'NOT_AT_VENUE'] as const;

type IntentRow = typeof orderIntents.$inferSelect;
type ExecRow = typeof entryExecutions.$inferSelect;
type OrderRow = typeof venueOrders.$inferSelect;
type Phase = ExecRow['phase'];
type Monitor = { legMissing?: number; protectionMissing?: number; bookErrors?: number; finalizeWaits?: number; legSeen?: string };

export interface MakerEntryStep {
  intentId: string;
  phase: string;
  action: string;
  detail?: string;
}

/** Called in the submit transaction: the intent is SUBMITTING; the maker job takes it from here. */
export async function startMakerEntry(tx: Executor, intent: IntentRow, settings: EntryExecutionSettings, now: Date): Promise<void> {
  await tx
    .insert(entryExecutions)
    .values({ intentId: intent.id, ownerId: intent.ownerId, paperAccountId: intent.paperAccountId, instrumentId: intent.instrumentId, side: intent.side, phase: 'PREPARING', settings, requestedContracts: intent.contracts })
    .onConflictDoNothing();
  await scheduleEntityJob(tx, MAKER_ENTRY_JOB, intent.id, now, { intentId: intent.id });
}

/** Wakes the maker job for an intent now (private order push, opposite signal). */
export async function nudgeMakerEntry(tx: Executor, intentId: string, now: Date): Promise<void> {
  await scheduleEntityJob(tx, MAKER_ENTRY_JOB, intentId, now, { intentId });
}

/**
 * An opposite (or closing) signal for a block whose maker entry is still working: the remainder is
 * abandoned at the next step. Entries created by this same event, or after it, are not touched.
 */
export async function supersedeMakerEntries(tx: Executor, i: { orderBlockIds: string[]; action: string; eventReceivedAt: Date; eventId: string }, now: Date): Promise<number> {
  if (!i.orderBlockIds.length) return 0;
  // Compared on the signal clock: the event that created the entry must be older than this one (a
  // re-run of an older event never abandons a newer entry).
  const rows = await tx
    .select({ ex: entryExecutions, intent: { id: orderIntents.id, eventId: orderIntents.eventId }, origin: signalEvents.receivedAt })
    .from(entryExecutions)
    .innerJoin(orderIntents, eq(orderIntents.id, entryExecutions.intentId))
    .leftJoin(signalEvents, eq(signalEvents.id, orderIntents.eventId))
    .where(and(inArray(orderIntents.orderBlockId, i.orderBlockIds), sql`${entryExecutions.phase} NOT IN ('COMPLETE', 'FINALIZING')`));
  let n = 0;
  for (const { ex, intent, origin } of rows) {
    if (intent.eventId === i.eventId || !origin || origin.getTime() >= i.eventReceivedAt.getTime()) continue;
    const opposite = (i.action === 'BULLISH_FLIP' && ex.side === 'SHORT') || (i.action === 'BEARISH_FLIP' && ex.side === 'LONG') || (i.action === 'CLOSE_LONG' && ex.side === 'LONG') || (i.action === 'CLOSE_SHORT' && ex.side === 'SHORT');
    if (!opposite || ex.abandonReason) continue;
    await tx.update(entryExecutions).set({ abandonReason: 'SUPERSEDED_BY_SIGNAL', updatedAt: sql`now()` }).where(eq(entryExecutions.intentId, ex.intentId));
    await nudgeMakerEntry(tx, ex.intentId, now);
    n += 1;
  }
  return n;
}

/* ───────────────────────── helpers ───────────────────────── */

const topOf = (b: OrderBook, n = 5) => ({ bids: b.bids.slice(0, n), asks: b.asks.slice(0, n), exchangeTimeMs: b.exchangeTimeMs, receivedAtMs: b.receivedAtMs });

async function ordersOf(db: Executor, intentId: string): Promise<OrderRow[]> {
  return db.select().from(venueOrders).where(eq(venueOrders.intentId, intentId)).orderBy(desc(venueOrders.createdAt));
}

const sumFilled = (rows: OrderRow[], purpose: string) => rows.filter((r) => r.purpose === purpose).reduce((s, r) => s.plus(r.filledContracts), D(0));

/** What stops this entry from adding exposure now (null = still allowed). The guard re-checks the Live gates at send time too. */
async function interruption(db: Executor, intent: IntentRow, ex: ExecRow, now: Date): Promise<EntryInterruption | null> {
  if (ex.abandonReason) return ex.abandonReason as EntryInterruption;
  const [block] = await db.select({ status: orderBlocks.status, archivedAt: orderBlocks.archivedAt }).from(orderBlocks).where(eq(orderBlocks.id, intent.orderBlockId));
  if (!block || block.status !== 'ACTIVE' || block.archivedAt) return 'TRADING_DISABLED';
  // CFG-04: the same evaluator as evaluation and submission. Once the schedule closes, no new
  // exposure comes from this order: no reprice, no market fallback; the remainder is cancelled.
  const snap = intent.settingsSnapshot as { block: SnapshotSchedule };
  const gate = entryGate(snap.block.weekdays, scheduleOfSnapshot(snap.block), now, snap.block.timezone);
  if (!gate.ok) {
    const note = `OUTSIDE_TRADING_WINDOW: ${gate.reason} (${scheduleDecisionText(gate.decision, snap.block.revision)}); unfilled remainder cancelled, no market fallback`;
    if (!ex.note?.startsWith('OUTSIDE_TRADING_WINDOW')) await db.update(entryExecutions).set({ note, updatedAt: sql`now()` }).where(eq(entryExecutions.intentId, ex.intentId));
    return 'OUTSIDE_TRADING_WINDOW';
  }
  const live = await liveEntryEligibility(db, { ownerId: intent.ownerId, instrumentId: intent.instrumentId, contracts: intent.contracts, price: ex.referencePrice ?? intent.expectedPrice, leverage: intent.leverage, openContracts: '0' });
  if (!live.verdict.ok) return 'LIVE_GATE_CLOSED';
  // ADX (pinned version only): a resting entry stops adding exposure once ADX blocks or its data is
  // unavailable; the remainder is cancelled (fills during the cancel are reconciled and protected).
  const adx = await adxGateForIntent(db, intent, now);
  if (adx && !adx.pass) return 'ADX_ENTRY_BLOCKED';
  const smt = await smtGateForIntent(db, intent, now);
  if (smt && !smt.pass) return 'SMT_ENTRY_BLOCKED';
  return null;
}

/* ───────────────────────── the job ───────────────────────── */

export async function processMakerEntry(db: Db, job: JobRow, now: Date, hooks: SubmitHooks = {}): Promise<MakerEntryStep> {
  const intentId = (job.payload as { intentId?: string; entityId?: string }).intentId ?? (job.payload as { entityId: string }).entityId;
  const [intent] = await db.select().from(orderIntents).where(eq(orderIntents.id, intentId));
  const [ex] = await db.select().from(entryExecutions).where(eq(entryExecutions.intentId, intentId));
  const done = async (action: string, detail?: string): Promise<MakerEntryStep> => {
    await db.transaction((tx) => completeJob(tx, job));
    return { intentId, phase: ex?.phase ?? 'NONE', action, ...(detail ? { detail } : {}) };
  };
  if (!intent || !ex || ex.phase === 'COMPLETE' || !['SUBMITTING', 'INTENT'].includes(intent.state)) return done('NOTHING_TO_DO');

  let venue: ExecutionVenue;
  try {
    venue = await resolveAccountVenue(db, { mode: intent.mode, paperAccountId: intent.paperAccountId, ownerId: intent.ownerId }, hooks.venue);
  } catch (e) {
    const orders = await ordersOf(db, intentId);
    // Nothing was ever sent: the entry is refused cleanly. Otherwise orders may rest at the exchange:
    // retry later (the job's backoff), never forget them.
    if (!orders.length) return finalizeEmpty(db, job, intent, ex, 'REJECTED', `VENUE_UNAVAILABLE: ${(e as Error).message}`.slice(0, 200), now);
    throw e;
  }
  if (!venue.maker) {
    const orders = await ordersOf(db, intentId);
    if (!orders.length) return finalizeEmpty(db, job, intent, ex, 'REJECTED', 'MAKER_UNAVAILABLE: the venue has no maker operations', now);
    throw new Error(`Maker entry ${intentId}: the venue lost its maker operations while orders exist`);
  }
  const [inst] = await db.select().from(instruments).where(eq(instruments.id, intent.instrumentId));
  const ctx: Ctx = { db, job, intent, ex, venue, maker: venue.maker, now, spec: { qtyStep: inst!.qtyStep, minQty: inst!.minQty, tick: inst!.priceTick }, monitor: (ex.monitor ?? {}) as Monitor };
  switch (ex.phase as Phase) {
    case 'PREPARING':
      return prepare(ctx);
    case 'LIMIT_WORKING':
      return working(ctx);
    case 'CANCEL_PENDING':
      return cancelPending(ctx);
    case 'FALLBACK_PENDING':
      return fallbackPending(ctx);
    case 'FALLBACK_SUBMITTED':
      return fallbackSubmitted(ctx);
    case 'FINALIZING':
      return finalize(ctx);
    default:
      return done('UNKNOWN_PHASE', ex.phase);
  }
}

interface Ctx {
  db: Db;
  job: JobRow;
  intent: IntentRow;
  ex: ExecRow;
  venue: ExecutionVenue;
  maker: MakerVenueOps;
  now: Date;
  spec: { qtyStep: string; minQty: string; tick: string };
  monitor: Monitor;
}

/**
 * Commits a transition (compare-and-set on step_seq: a step another worker already advanced is
 * discarded) and schedules the next check.
 */
async function advance(c: Ctx, set: Partial<typeof entryExecutions.$inferInsert>, nextInMs: number | null, action: string, detail?: string): Promise<MakerEntryStep> {
  await c.db.transaction(async (tx) => {
    const rows = await tx
      .update(entryExecutions)
      .set({ ...set, monitor: (set.monitor as Monitor | undefined) ?? c.monitor, stepSeq: c.ex.stepSeq + 1, updatedAt: sql`now()` })
      .where(and(eq(entryExecutions.intentId, c.ex.intentId), eq(entryExecutions.stepSeq, c.ex.stepSeq)))
      .returning({ id: entryExecutions.intentId });
    if (rows.length && nextInMs !== null) await scheduleEntityJob(tx, MAKER_ENTRY_JOB, c.ex.intentId, new Date(c.now.getTime() + nextInMs), { intentId: c.ex.intentId });
    await completeJob(tx, c.job);
  });
  return { intentId: c.ex.intentId, phase: (set.phase as string | undefined) ?? c.ex.phase, action, ...(detail ? { detail } : {}) };
}

async function finalizeEmpty(db: Db, job: JobRow, intent: IntentRow, ex: ExecRow, state: 'CANCELLED' | 'EXPIRED' | 'REJECTED', reason: string, now: Date): Promise<MakerEntryStep> {
  await db.transaction(async (tx) => {
    const [cur] = await tx.select().from(orderIntents).where(eq(orderIntents.id, intent.id)).for('update');
    if (cur && ['SUBMITTING', 'INTENT'].includes(cur.state)) await releaseIntent(tx, cur, state, reason, now);
    await tx.update(entryExecutions).set({ phase: 'COMPLETE', skipReason: ex.skipReason ?? reason.slice(0, 300), skippedContracts: ex.requestedContracts, completedAt: now, stepSeq: ex.stepSeq + 1, updatedAt: sql`now()` }).where(eq(entryExecutions.intentId, ex.intentId));
    await completeJob(tx, job);
  });
  return { intentId: intent.id, phase: 'COMPLETE', action: state, detail: reason };
}

/** Reads the book; null + reason when unavailable or invalid. */
async function readBook(c: Ctx): Promise<{ book: OrderBook } | { issue: string }> {
  try {
    const book = await c.maker.orderBook(c.intent.instrumentId);
    const issue = bookIssue(book, c.now.getTime());
    return issue ? { issue } : { book };
  } catch (e) {
    return { issue: `BOOK_READ_FAILED: ${(e as Error).message}`.slice(0, 200) };
  }
}

/** Inserts the child order row first (one live entry limit per intent), then sends it. */
async function placeEntryLimit(c: Ctx, price: string, contracts: string, book: OrderBook, why: string): Promise<{ row: OrderRow; result: LimitPlacement } | null> {
  const clientOrderId = newClientOrderId();
  const [row] = await c.db
    .insert(venueOrders)
    .values({
      ownerId: c.intent.ownerId,
      paperAccountId: c.intent.paperAccountId,
      instrumentId: c.intent.instrumentId,
      intentId: c.intent.id,
      purpose: 'ENTRY_LIMIT',
      side: c.intent.side,
      action: 'OPEN',
      orderType: 'LIMIT',
      postOnly: true,
      clientOrderId,
      price,
      requestedContracts: contracts,
      reference: { why, book: topOf(book), referencePrice: c.ex.referencePrice },
      status: 'PENDING_SUBMIT'
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return null; // another live entry limit exists (a concurrent step): nothing sent
  const result = await c.maker.placeLimit({
    clientOrderId,
    instrumentId: c.intent.instrumentId,
    action: 'OPEN',
    positionSide: c.intent.side as 'LONG' | 'SHORT',
    contracts,
    price,
    stop: { price: c.intent.stopPrice, basis: c.intent.stopBasis },
    leverage: c.intent.leverage,
    marginMode: c.intent.marginMode as 'ISOLATED' | 'CROSS'
  });
  const evidence = { request: result.diagnostics?.request ?? null, response: result.diagnostics?.response ?? null };
  if (result.status === 'ACCEPTED') await c.db.update(venueOrders).set({ status: 'OPEN', exchangeOrderId: result.orderId, submittedAt: c.now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
  else if (result.status === 'UNCERTAIN') await c.db.update(venueOrders).set({ status: 'SUBMIT_UNCERTAIN', submittedAt: c.now, reason: result.reason, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
  else await c.db.update(venueOrders).set({ status: 'REJECTED', reason: `${result.postOnly ? 'POST_ONLY_REJECTED' : 'REJECTED'}: ${result.reason}`.slice(0, 300), finalAt: c.now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
  return { row, result };
}

/** Places (or re-places after a Post Only rejection) the limit for what is still unfilled, from a fresh book. */
async function placeFromBook(c: Ctx, why: 'INITIAL' | 'POST_ONLY_RETRY' | 'REPRICE', filled: Decimal): Promise<MakerEntryStep> {
  const remaining = roundDownToStep(D(c.ex.requestedContracts).minus(filled), c.spec.qtyStep);
  if (D(remaining).lte(0)) return advance(c, { phase: 'FINALIZING' }, 0, 'FILLED');
  if (D(remaining).lt(c.spec.minQty)) return advance(c, { phase: 'FINALIZING', skippedContracts: remaining, skipReason: 'REMAINDER_BELOW_MINIMUM' }, 0, 'REMAINDER_BELOW_MINIMUM');
  const read = await readBook(c);
  if ('issue' in read) {
    const bookErrors = (c.monitor.bookErrors ?? 0) + 1;
    // Initial book: bounded reads, then the entry is skipped (no unpriced order of any kind).
    if (why === 'INITIAL' && bookErrors >= MAKER_POLICY.bookUnavailableRetries) {
      await c.db.update(entryExecutions).set({ note: read.issue, bookAttempts: bookErrors }).where(eq(entryExecutions.intentId, c.ex.intentId));
      return finalizeEmpty(c.db, c.job, c.intent, { ...c.ex, skipReason: 'BOOK_UNAVAILABLE' }, 'EXPIRED', `BOOK_UNAVAILABLE: ${read.issue}`, c.now);
    }
    // Later: past the deadline the fallback decides (it needs its own fresh, valid book).
    if (why !== 'INITIAL' && c.ex.deadlineAt && c.now >= c.ex.deadlineAt) return advance(c, { phase: 'FALLBACK_PENDING', note: read.issue, monitor: { ...c.monitor, bookErrors } }, 0, 'BOOK_UNAVAILABLE_TO_FALLBACK');
    return advance(c, { bookAttempts: c.ex.bookAttempts + 1, note: read.issue, monitor: { ...c.monitor, bookErrors } }, 1_000, 'BOOK_RETRY', read.issue);
  }
  const book = read.book;
  const price = makerEntryPrice(c.intent.side as 'LONG' | 'SHORT', book, c.spec.tick);
  if (!price) return advance(c, { note: 'no passive price in the book', monitor: { ...c.monitor, bookErrors: (c.monitor.bookErrors ?? 0) + 1 } }, 1_000, 'BOOK_RETRY');
  // The reference and the deadline are fixed at the FIRST decision only.
  const first = c.ex.referencePrice === null;
  const fixed = first
    ? { referencePrice: entryReferencePrice(c.intent.side as 'LONG' | 'SHORT', book), referenceBook: topOf(book), referenceAt: c.now, deadlineAt: new Date(c.now.getTime() + (c.ex.settings as EntryExecutionSettings).makerWaitSeconds! * 1000) }
    : {};
  if (first) {
    await c.db.update(entryExecutions).set(fixed).where(and(eq(entryExecutions.intentId, c.ex.intentId), sql`${entryExecutions.referencePrice} IS NULL`));
    c.ex = { ...c.ex, ...fixed } as ExecRow;
  }
  const placed = await placeEntryLimit(c, price, remaining, book, why);
  if (!placed) return advance(c, { phase: 'LIMIT_WORKING' }, MAKER_POLICY.pollMs, 'CONCURRENT_LIMIT_EXISTS');
  const r = placed.result;
  const monitor = { ...c.monitor, bookErrors: 0 };
  const repriced = why === 'REPRICE' ? { repriceAttempts: c.ex.repriceAttempts + 1 } : {};
  if (r.status === 'ACCEPTED' || r.status === 'UNCERTAIN') return advance(c, { phase: 'LIMIT_WORKING', cancelPurpose: null, monitor, ...repriced }, Math.min(MAKER_POLICY.pollMs, Math.max(0, c.ex.deadlineAt!.getTime() - c.now.getTime())), r.status === 'ACCEPTED' ? 'LIMIT_PLACED' : 'LIMIT_UNCERTAIN', `${remaining} @ ${price}`);
  if (r.postOnly) {
    const rejections = c.ex.postOnlyRejections + 1;
    const inTime = c.ex.deadlineAt !== null && c.now < c.ex.deadlineAt;
    if (rejections < MAKER_POLICY.postOnlyRetries && inTime) return advance(c, { phase: 'LIMIT_WORKING', postOnlyRejections: rejections, monitor, ...repriced }, 250, 'POST_ONLY_REJECTED_RETRY', r.reason);
    return advance(c, { phase: 'FALLBACK_PENDING', postOnlyRejections: rejections, note: ENTRY_INTERRUPTION_TEXT.POST_ONLY_RETRIES_EXHAUSTED, monitor, ...repriced }, 0, 'POST_ONLY_RETRIES_EXHAUSTED', r.reason);
  }
  // Any other refusal (gates, margin, settings, mode): nothing more is sent for this entry.
  if (filled.gt(0)) return advance(c, { phase: 'FINALIZING', skipReason: `ORDER_REJECTED: ${r.reason}`.slice(0, 300), skippedContracts: remaining }, 0, 'ORDER_REJECTED', r.reason);
  return finalizeEmpty(c.db, c.job, c.intent, { ...c.ex, skipReason: 'ORDER_REJECTED' }, 'REJECTED', r.reason, c.now);
}

async function prepare(c: Ctx): Promise<MakerEntryStep> {
  const stop = await interruption(c.db, c.intent, c.ex, c.now);
  if (stop) return finalizeEmpty(c.db, c.job, c.intent, { ...c.ex, skipReason: stop }, 'CANCELLED', stop, c.now);
  // A restart after the row was written: the working step reconciles it by client ID.
  const live = (await ordersOf(c.db, c.intent.id)).find((r) => r.purpose === 'ENTRY_LIMIT' && (ACTIVE as readonly string[]).includes(r.status));
  if (live) return advance(c, { phase: 'LIMIT_WORKING' }, 0, 'RESUME');
  return placeFromBook(c, 'INITIAL', D(0));
}

/**
 * Reads the limit's status and records its filled quantity. Returns the refreshed row and whether
 * the order is final. An order the exchange does not know: still invisible (keep waiting) until the
 * visibility window passes, then NOT_AT_VENUE (never accepted).
 */
async function syncLimit(c: Ctx, row: OrderRow): Promise<{ row: OrderRow; final: boolean; exchangeCancelled: boolean }> {
  const st = await c.maker.orderState(row.clientOrderId, c.intent.instrumentId);
  if (!st) {
    const age = c.now.getTime() - (row.submittedAt ?? row.createdAt).getTime();
    if ((row.status === 'SUBMIT_UNCERTAIN' || row.status === 'PENDING_SUBMIT') && age > MAKER_POLICY.fallbackVisibilityMs) {
      const [r] = await c.db.update(venueOrders).set({ status: 'NOT_AT_VENUE', reason: 'not visible at the exchange after the visibility window', finalAt: c.now, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id)).returning();
      return { row: r!, final: true, exchangeCancelled: false };
    }
    await c.db.update(venueOrders).set({ statusChecks: row.statusChecks + 1, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
    return { row, final: false, exchangeCancelled: false };
  }
  const filled = Decimal.max(D(row.filledContracts), D(st.filledContracts));
  const status = st.final ? (D(filled).gte(row.requestedContracts) || st.status === 'FILLED' ? 'FILLED' : 'CANCELED') : row.status === 'CANCEL_PENDING' ? 'CANCEL_PENDING' : D(filled).gt(0) ? 'PARTIALLY_FILLED' : 'OPEN';
  const [r] = await c.db
    .update(venueOrders)
    .set({ status, exchangeOrderId: row.exchangeOrderId ?? st.orderId, exchangeStatus: st.status, filledContracts: filled.toFixed(), statusChecks: row.statusChecks + 1, ...(st.final ? { finalAt: c.now } : {}), updatedAt: sql`now()` })
    .where(eq(venueOrders.id, row.id))
    .returning();
  // Cancelled by the exchange, nothing filled, never asked to cancel: a Post Only rejection.
  return { row: r!, final: st.final, exchangeCancelled: st.final && status === 'CANCELED' && D(filled).isZero() && row.cancelRequests === 0 };
}

/** Partial-fill safety: the leg must exist with at least the filled quantity and be covered by the stop. */
async function legCheck(c: Ctx, filled: Decimal): Promise<{ ok: true; monitor: Monitor } | { ok: false; reason: EntryInterruption; monitor: Monitor }> {
  if (filled.lte(0)) return { ok: true, monitor: c.monitor };
  const leg = await c.maker.legProtection(c.intent.instrumentId, c.intent.side as 'LONG' | 'SHORT');
  const m: Monitor = { ...c.monitor };
  if (!leg || D(leg.legContracts).lt(filled)) {
    // The position list can lag a fill by seconds: a leg once seen with the filled size that is now
    // smaller or gone was closed; a leg never seen yet gets a few checks.
    const shrank = !!m.legSeen && (!leg || D(leg.legContracts).lt(m.legSeen));
    m.legMissing = (m.legMissing ?? 0) + 1;
    if (shrank || m.legMissing >= 4) return { ok: false, reason: 'POSITION_CLOSED_DURING_ENTRY', monitor: m };
    return { ok: true, monitor: m };
  }
  m.legMissing = 0;
  m.legSeen = Decimal.max(D(m.legSeen ?? 0), filled).toFixed();
  if (D(leg.stopContracts).lt(leg.legContracts)) {
    m.protectionMissing = (m.protectionMissing ?? 0) + 1;
    if (m.protectionMissing >= 4) return { ok: false, reason: 'PROTECTION_UNVERIFIED', monitor: m };
  } else m.protectionMissing = 0;
  return { ok: true, monitor: m };
}

async function requestCancel(c: Ctx, row: OrderRow, purpose: 'REPRICE' | 'FALLBACK' | 'ABANDON', set: Partial<typeof entryExecutions.$inferInsert> = {}, detail?: string): Promise<MakerEntryStep> {
  const [res] = await c.maker.cancelOrders(c.intent.instrumentId, [row.clientOrderId]);
  await c.db
    .update(venueOrders)
    .set({ status: 'CANCEL_PENDING', cancelRequests: row.cancelRequests + 1, cancelRequestedAt: c.now, statusChecks: 0, reason: res?.accepted ? row.reason : (res?.reason ?? row.reason), updatedAt: sql`now()` })
    .where(eq(venueOrders.id, row.id));
  return advance(c, { phase: 'CANCEL_PENDING', cancelPurpose: purpose, ...set }, 300, `CANCEL_REQUESTED_${purpose}`, detail);
}

async function working(c: Ctx): Promise<MakerEntryStep> {
  const orders = await ordersOf(c.db, c.intent.id);
  const live = orders.find((r) => r.purpose === 'ENTRY_LIMIT' && (ACTIVE as readonly string[]).includes(r.status));
  const deadlinePassed = !!c.ex.deadlineAt && c.now >= c.ex.deadlineAt;
  if (!live) {
    // Between Post Only attempts (or after an exchange cancel): re-check, then re-place or fall back.
    const filled = sumFilled(orders, 'ENTRY_LIMIT');
    const stop = await interruption(c.db, c.intent, c.ex, c.now);
    if (stop) return filled.gt(0) ? advance(c, { phase: 'FINALIZING', skipReason: stop }, 0, 'INTERRUPTED', stop) : finalizeEmpty(c.db, c.job, c.intent, { ...c.ex, skipReason: stop }, 'CANCELLED', stop, c.now);
    if (deadlinePassed) return advance(c, { phase: 'FALLBACK_PENDING', limitFilledContracts: filled.toFixed() }, 0, 'DEADLINE');
    return placeFromBook(c, 'POST_ONLY_RETRY', filled);
  }
  const s = await syncLimit(c, live);
  const all = await ordersOf(c.db, c.intent.id);
  const filled = sumFilled(all, 'ENTRY_LIMIT');
  const base = { limitFilledContracts: filled.toFixed() };
  if (s.final) {
    if (filled.gte(c.ex.requestedContracts)) return advance(c, { ...base, phase: 'FINALIZING' }, 0, 'LIMIT_FILLED');
    if (s.exchangeCancelled) {
      const rejections = c.ex.postOnlyRejections + 1;
      await c.db.update(venueOrders).set({ reason: 'POST_ONLY_CANCELED by the exchange' }).where(eq(venueOrders.id, live.id));
      if (rejections < MAKER_POLICY.postOnlyRetries && !deadlinePassed) return advance(c, { ...base, postOnlyRejections: rejections }, 250, 'POST_ONLY_CANCELED_RETRY');
      return advance(c, { ...base, phase: 'FALLBACK_PENDING', postOnlyRejections: rejections, note: ENTRY_INTERRUPTION_TEXT.POST_ONLY_RETRIES_EXHAUSTED }, 0, 'POST_ONLY_RETRIES_EXHAUSTED');
    }
    // Final otherwise (cancelled outside TrendPilot with a partial fill, or never accepted).
    return advance(c, { ...base }, 0, 'LIMIT_FINAL', s.row.status);
  }
  const leg = await legCheck(c, filled);
  if (!leg.ok) return requestCancel(c, s.row, 'ABANDON', { ...base, abandonReason: leg.reason, monitor: leg.monitor }, leg.reason);
  c.monitor = leg.monitor;
  const stop = await interruption(c.db, c.intent, c.ex, c.now);
  if (stop) return requestCancel(c, s.row, 'ABANDON', { ...base, abandonReason: c.ex.abandonReason ?? stop }, stop);
  if (deadlinePassed) return requestCancel(c, s.row, 'FALLBACK', base);
  // Optional bounded repricing (cancel / confirm / replace; the reference price never moves).
  const settings = c.ex.settings as EntryExecutionSettings;
  const r = settings.repricing;
  if (r.enabled && r.intervalSeconds && r.maxAttempts && c.ex.repriceAttempts < r.maxAttempts && s.row.price && c.now.getTime() - (s.row.submittedAt ?? s.row.createdAt).getTime() >= r.intervalSeconds * 1000) {
    const read = await readBook(c);
    if ('book' in read && shouldReprice(c.intent.side as 'LONG' | 'SHORT', s.row.price, read.book, c.spec.tick)) return requestCancel(c, s.row, 'REPRICE', base);
  }
  return advance(c, base, Math.min(MAKER_POLICY.pollMs, Math.max(0, c.ex.deadlineAt!.getTime() - c.now.getTime())), D(filled).gt(0) ? 'PARTIAL_FILL_WAITING' : 'WAITING');
}

async function cancelPending(c: Ctx): Promise<MakerEntryStep> {
  const orders = await ordersOf(c.db, c.intent.id);
  const live = orders.find((r) => r.purpose === 'ENTRY_LIMIT' && (ACTIVE as readonly string[]).includes(r.status));
  if (live) {
    const s = await syncLimit(c, live);
    if (!s.final) {
      // Not confirmed yet: re-request within the bound; past it, keep waiting for the exchange
      // (the order may still fill) and never send anything beside it.
      if (s.row.statusChecks >= MAKER_POLICY.cancelConfirmChecks && s.row.cancelRequests < MAKER_POLICY.cancelRequests) {
        await c.maker.cancelOrders(c.intent.instrumentId, [s.row.clientOrderId]);
        await c.db.update(venueOrders).set({ cancelRequests: s.row.cancelRequests + 1, cancelRequestedAt: c.now, statusChecks: 0, updatedAt: sql`now()` }).where(eq(venueOrders.id, s.row.id));
        return advance(c, {}, 500, 'CANCEL_REREQUESTED');
      }
      const stuck = s.row.cancelRequests >= MAKER_POLICY.cancelRequests;
      return advance(c, stuck ? { note: 'CANCEL_UNCONFIRMED: the exchange has not confirmed the cancel; waiting for the final status before anything else is sent' } : {}, stuck ? 5_000 : 500, stuck ? 'CANCEL_UNCONFIRMED' : 'CANCEL_WAITING');
    }
  }
  // Final: fills during the cancellation are included.
  const all = await ordersOf(c.db, c.intent.id);
  const filled = sumFilled(all, 'ENTRY_LIMIT');
  // A resting order can still fill between the schedule boundary and the exchange's cancel: those
  // fills are real exposure, kept and protected like any other fill, and recorded here.
  const raced = filled.minus(c.ex.limitFilledContracts ?? 0);
  const boundaryRace =
    c.ex.cancelPurpose === 'ABANDON' && c.ex.abandonReason === 'OUTSIDE_TRADING_WINDOW' && raced.gt(0)
      ? { note: `BOUNDARY_FILL_RACE: ${raced.toFixed()} contract(s) filled while the cancel at the trading-window boundary was pending (${c.now.toISOString()}); kept and protected with the position. ${c.ex.note ?? ''}`.trim().slice(0, 1000) }
      : {};
  const base = { limitFilledContracts: filled.toFixed(), cancelPurpose: null, ...boundaryRace };
  if (filled.gte(c.ex.requestedContracts)) return advance(c, { ...base, phase: 'FINALIZING' }, 0, 'FILLED_DURING_CANCEL');
  if (c.ex.cancelPurpose === 'ABANDON') return advance(c, { ...base, phase: 'FINALIZING', skipReason: c.ex.abandonReason ?? 'ABANDONED' }, 0, 'ABANDONED', c.ex.abandonReason ?? undefined);
  if (c.ex.cancelPurpose === 'REPRICE') {
    const stop = await interruption(c.db, c.intent, c.ex, c.now);
    if (stop) return advance(c, { ...base, phase: 'FINALIZING', skipReason: stop }, 0, 'INTERRUPTED', stop);
    if (c.ex.deadlineAt && c.now < c.ex.deadlineAt) {
      c.ex = { ...c.ex, ...base } as ExecRow;
      return placeFromBook(c, 'REPRICE', filled);
    }
  }
  return advance(c, { ...base, phase: 'FALLBACK_PENDING' }, 0, 'LIMIT_CANCELLED');
}

async function fallbackPending(c: Ctx): Promise<MakerEntryStep> {
  const orders = await ordersOf(c.db, c.intent.id);
  const filled = sumFilled(orders, 'ENTRY_LIMIT');
  const settings = c.ex.settings as EntryExecutionSettings;
  const stop = await interruption(c.db, c.intent, c.ex, c.now);
  if (stop) return advance(c, { phase: 'FINALIZING', skipReason: stop, skippedContracts: roundDownToStep(D(c.ex.requestedContracts).minus(filled), c.spec.qtyStep) }, 0, 'INTERRUPTED', stop);
  // The filled part must still be open: a stop-out or manual close must not be "completed" at market.
  const leg = await legCheck(c, filled);
  if (!leg.ok) return advance(c, { phase: 'FINALIZING', skipReason: leg.reason, monitor: leg.monitor }, 0, leg.reason);
  if (filled.gt(0) && (leg.monitor.legMissing ?? 0) > 0) return advance(c, { monitor: leg.monitor }, 1_000, 'WAITING_FOR_LEG');
  if (!c.ex.referencePrice) return advance(c, { phase: 'FINALIZING', skipReason: 'BOOK_UNAVAILABLE' }, 0, 'NO_REFERENCE');
  const read = await readBook(c);
  if ('issue' in read) {
    const bookErrors = (c.monitor.bookErrors ?? 0) + 1;
    if (bookErrors < 2) return advance(c, { monitor: { ...leg.monitor, bookErrors } }, 1_000, 'BOOK_RETRY', read.issue);
    // The price guard cannot be evaluated: the remainder is not sent.
    return advance(c, { phase: 'FINALIZING', skipReason: 'BOOK_UNAVAILABLE', skippedContracts: roundDownToStep(D(c.ex.requestedContracts).minus(filled), c.spec.qtyStep), fallbackCheck: { at: c.now.toISOString(), issue: read.issue } }, 0, 'BOOK_UNAVAILABLE', read.issue);
  }
  const d = fallbackDecision({
    side: c.intent.side as 'LONG' | 'SHORT',
    referencePrice: c.ex.referencePrice,
    maxAdverseDeviationPct: settings.maxAdverseDeviationPct!,
    requestedContracts: c.ex.requestedContracts,
    filledContracts: filled.toFixed(),
    qtyStep: c.spec.qtyStep,
    minQty: c.spec.minQty,
    book: read.book,
    nowMs: c.now.getTime()
  });
  const check = { at: c.now.toISOString(), book: topOf(read.book), referencePrice: c.ex.referencePrice, limitPct: settings.maxAdverseDeviationPct, decision: d, note: 'Pre-submission estimate from the book read; the final market fill price can differ.' };
  if (d.action === 'SKIP') return advance(c, { phase: 'FINALIZING', skipReason: d.reason, skippedContracts: d.contracts, fallbackCheck: check }, 0, `FALLBACK_SKIPPED_${d.reason}`, FALLBACK_SKIP_TEXT[d.reason]);
  // One fallback per intent, ever (unique index): written before it is sent.
  const clientOrderId = newClientOrderId();
  const [row] = await c.db
    .insert(venueOrders)
    .values({ ownerId: c.intent.ownerId, paperAccountId: c.intent.paperAccountId, instrumentId: c.intent.instrumentId, intentId: c.intent.id, purpose: 'ENTRY_MARKET_FALLBACK', side: c.intent.side, action: 'OPEN', orderType: 'MARKET', postOnly: false, clientOrderId, requestedContracts: d.contracts, reference: check, status: 'PENDING_SUBMIT' })
    .onConflictDoNothing()
    .returning();
  if (!row) return advance(c, { phase: 'FALLBACK_SUBMITTED' }, 0, 'FALLBACK_EXISTS');
  await c.db.update(entryExecutions).set({ phase: 'FALLBACK_SUBMITTED', fallbackContracts: d.contracts, fallbackCheck: check, limitFilledContracts: filled.toFixed(), stepSeq: c.ex.stepSeq + 1, updatedAt: sql`now()` }).where(and(eq(entryExecutions.intentId, c.ex.intentId), eq(entryExecutions.stepSeq, c.ex.stepSeq)));
  c.ex = { ...c.ex, phase: 'FALLBACK_SUBMITTED', stepSeq: c.ex.stepSeq + 1, fallbackContracts: d.contracts } as ExecRow;
  return sendFallback(c, row, read.book);
}

/** The market fallback goes through the guarded venue's market entry path (Live gates, settings, margin, stop attached). */
async function sendFallback(c: Ctx, row: OrderRow, book: OrderBook): Promise<MakerEntryStep> {
  const [inst] = await c.db.select().from(instruments).where(eq(instruments.id, c.intent.instrumentId));
  let sim: SimResult;
  try {
    sim = await c.venue.placeOpeningOrderWithStop({
      paperAccountId: c.intent.paperAccountId,
      clientOrderId: row.clientOrderId,
      instrumentId: c.intent.instrumentId,
      side: c.intent.side as 'LONG' | 'SHORT',
      contracts: row.requestedContracts,
      contract: { multiplier: inst!.contractMultiplier, qtyStep: inst!.qtyStep, minQty: inst!.minQty, takerFeeRate: inst!.takerFeeRate },
      quote: { bid: bestBid(book), ask: bestAsk(book) },
      stop: { price: c.intent.stopPrice, basis: c.intent.stopBasis },
      now: c.now,
      leverage: c.intent.leverage,
      marginMode: c.intent.marginMode as 'ISOLATED' | 'CROSS'
    });
  } catch (e) {
    if (e instanceof UncertainSubmissionError) {
      await c.db.update(venueOrders).set({ status: 'SUBMIT_UNCERTAIN', submittedAt: c.now, reason: e.message.slice(0, 300), ...(e.diagnostics ? { request: e.diagnostics.request ?? null, response: e.diagnostics.response ?? null } : {}), updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
      return advance(c, {}, 1_000, 'FALLBACK_UNCERTAIN', e.message);
    }
    throw e;
  }
  return applyFallback(c, row, sim);
}

async function applyFallback(c: Ctx, row: OrderRow, sim: SimResult): Promise<MakerEntryStep> {
  const evidence = sim.diagnostics ? { request: sim.diagnostics.request ?? null, response: sim.diagnostics.response ?? null } : {};
  if (sim.status === 'REJECTED') {
    await c.db.update(venueOrders).set({ status: 'REJECTED', reason: sim.reason.slice(0, 300), finalAt: c.now, submittedAt: row.submittedAt ?? c.now, ...evidence, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
    return advance(c, { phase: 'FINALIZING', skipReason: `FALLBACK_REJECTED: ${sim.reason}`.slice(0, 300), skippedContracts: row.requestedContracts }, 0, 'FALLBACK_REJECTED', sim.reason);
  }
  const filled = D(sim.fill.contracts);
  await c.db
    .update(venueOrders)
    .set({ status: 'FILLED', exchangeOrderId: sim.orderId, filledContracts: filled.toFixed(), avgFillPrice: sim.fill.price, submittedAt: row.submittedAt ?? c.now, finalAt: c.now, ...evidence, updatedAt: sql`now()` })
    .where(eq(venueOrders.id, row.id));
  const short = D(row.requestedContracts).minus(filled);
  return advance(c, { phase: 'FINALIZING', fallbackFilledContracts: filled.toFixed(), ...(short.gt(0) ? { skippedContracts: short.toFixed(), skipReason: 'FALLBACK_PARTIAL_FILL' } : {}) }, 0, 'FALLBACK_FILLED', filled.toFixed());
}

async function fallbackSubmitted(c: Ctx): Promise<MakerEntryStep> {
  const [row] = (await ordersOf(c.db, c.intent.id)).filter((r) => r.purpose === 'ENTRY_MARKET_FALLBACK');
  if (!row) return advance(c, { phase: 'FINALIZING' }, 0, 'NO_FALLBACK');
  if ((FINAL_ORDER as readonly string[]).includes(row.status)) return advance(c, { phase: 'FINALIZING', fallbackFilledContracts: row.filledContracts }, 0, 'FALLBACK_FINAL');
  if (row.status === 'PENDING_SUBMIT' && !row.submittedAt) {
    // Written but the send never happened (crash between insert and send) or its outcome is unknown:
    // look it up by its client ID first; only a confirmed absence after the window counts as not sent.
    const found = await c.venue.lookupOrder(row.clientOrderId, c.intent.instrumentId).catch((e) => (e instanceof UncertainSubmissionError ? 'PENDING' : Promise.reject(e)));
    if (found === 'PENDING') return advance(c, {}, 1_000, 'FALLBACK_PENDING_AT_VENUE');
    if (found) return applyFallback(c, row, found);
    const age = c.now.getTime() - row.createdAt.getTime();
    if (age < MAKER_POLICY.fallbackVisibilityMs) return advance(c, {}, 1_000, 'FALLBACK_LOOKUP');
    // Never seen at the exchange: re-check the guard with a fresh book and send under the SAME client ID.
    const read = await readBook(c);
    if ('issue' in read) {
      await c.db.update(venueOrders).set({ status: 'NOT_AT_VENUE', reason: 'not sent; the price guard could not be re-evaluated', finalAt: c.now }).where(eq(venueOrders.id, row.id));
      return advance(c, { phase: 'FINALIZING', skipReason: 'BOOK_UNAVAILABLE', skippedContracts: row.requestedContracts }, 0, 'BOOK_UNAVAILABLE');
    }
    return sendFallback(c, row, read.book);
  }
  let sim: SimResult | null;
  try {
    sim = await c.venue.lookupOrder(row.clientOrderId, c.intent.instrumentId);
  } catch (e) {
    if (e instanceof UncertainSubmissionError) return advance(c, {}, 1_000, 'FALLBACK_NOT_FINAL', e.message);
    throw e;
  }
  if (sim) return applyFallback(c, row, sim);
  const age = c.now.getTime() - (row.submittedAt ?? row.createdAt).getTime();
  if (age < MAKER_POLICY.fallbackVisibilityMs) return advance(c, {}, 1_000, 'FALLBACK_NOT_VISIBLE');
  await c.db.update(venueOrders).set({ status: 'NOT_AT_VENUE', reason: 'not visible at the exchange after the visibility window', finalAt: c.now, updatedAt: sql`now()` }).where(eq(venueOrders.id, row.id));
  return advance(c, { phase: 'FINALIZING', skipReason: 'FALLBACK_NOT_AT_VENUE', skippedContracts: row.requestedContracts }, 0, 'FALLBACK_NOT_AT_VENUE');
}

/**
 * Books the confirmed fills once: one fill row per exchange order (`bitunix:<orderId>`), the position
 * at the volume-weighted average of every fill, the stop verified on the leg (record → existing
 * protection-failure policy if not covered), fees and maker / taker as the exchange reports them.
 */
async function finalize(c: Ctx): Promise<MakerEntryStep> {
  const orders = (await ordersOf(c.db, c.intent.id)).filter((r) => D(r.filledContracts).gt(0));
  if (!orders.length) {
    const skip = c.ex.skipReason ?? 'NO_FILL';
    const state = ['SUPERSEDED_BY_SIGNAL', 'TRADING_DISABLED', 'OUTSIDE_TRADING_WINDOW', 'LIVE_GATE_CLOSED', 'ADX_ENTRY_BLOCKED', 'SMT_ENTRY_BLOCKED'].includes(skip) ? 'CANCELLED' : skip.startsWith('ORDER_REJECTED') || skip.startsWith('FALLBACK_REJECTED') ? 'REJECTED' : 'EXPIRED';
    return finalizeEmpty(c.db, c.job, c.intent, c.ex, state, `MAKER_ENTRY_NO_FILL: ${skip}`, c.now);
  }
  // Fills from the exchange's trade history per order (authoritative); wait while they are not listed.
  const rows: { order: OrderRow; summary: ReturnType<typeof summarizeFills>; at: Date }[] = [];
  for (const o of orders) {
    const orderId = o.exchangeOrderId ?? (await c.maker.orderState(o.clientOrderId, c.intent.instrumentId))?.orderId ?? null;
    const trades = orderId ? await c.maker.orderTrades(orderId, c.intent.instrumentId) : [];
    const summary = summarizeFills(trades.map((t) => ({ qty: t.qty, price: t.price, fee: t.fee, roleType: t.roleType })));
    if (!orderId || D(summary.contracts).lt(o.filledContracts)) {
      const waits = (c.monitor.finalizeWaits ?? 0) + 1;
      if (waits < 20) return advance(c, { monitor: { ...c.monitor, finalizeWaits: waits } }, 1_000, 'FILLS_NOT_LISTED', o.clientOrderId);
      throw new UncertainSubmissionError(o.clientOrderId, `fills for ${o.filledContracts} not listed after ${waits} checks`);
    }
    await c.db
      .update(venueOrders)
      .set({ exchangeOrderId: orderId, filledContracts: summary.contracts, avgFillPrice: summary.avgPrice, fee: summary.fee, makerContracts: summary.makerContracts, takerContracts: summary.takerContracts, unknownLiquidityContracts: summary.unknownContracts, updatedAt: sql`now()` })
      .where(eq(venueOrders.id, o.id));
    rows.push({ order: { ...o, exchangeOrderId: orderId }, summary, at: new Date(Math.max(...trades.map((t) => t.filledAt.getTime()))) });
  }
  const total = rows.reduce((s, r) => s.plus(r.summary.contracts), D(0));
  const notional = rows.reduce((s, r) => s.plus(D(r.summary.contracts).times(r.summary.avgPrice!)), D(0));
  const fee = rows.reduce((s, r) => s.plus(r.summary.fee ?? 0), D(0));
  const leg = await c.maker.legProtection(c.intent.instrumentId, c.intent.side as 'LONG' | 'SHORT');
  const stopRef = leg?.stopRef ?? 'bitunix-tpsl:missing';
  const sim: SimResult = {
    status: 'FILLED',
    orderId: rows[0]!.order.exchangeOrderId!,
    clientOrderId: c.intent.clientOrderId,
    fill: { fillId: `maker:${c.intent.id}`, contracts: total.toFixed(), price: notional.div(total).toDecimalPlaces(12).toFixed(), fee: fee.toDecimalPlaces(8).toFixed(), filledAt: new Date(Math.max(...rows.map((r) => r.at.getTime()))) },
    positionRef: leg?.positionRef ?? null,
    stop: { orderId: stopRef, clientOrderId: stopRef, triggerPrice: leg?.triggerPrice ?? c.intent.stopPrice, basis: leg?.basis ?? c.intent.stopBasis, contracts: leg?.stopContracts ?? '0', reduceOnly: true }
  };
  const limitFilled = rows.filter((r) => r.order.purpose === 'ENTRY_LIMIT').reduce((s, r) => s.plus(r.summary.contracts), D(0));
  const fallbackFilled = rows.filter((r) => r.order.purpose === 'ENTRY_MARKET_FALLBACK').reduce((s, r) => s.plus(r.summary.contracts), D(0));
  const ex = c.ex;
  const summary = await recordOpeningOutcome(c.db, c.job, c.intent, sim, c.now, false, c.venue, {
    fillRows: rows.map((r) => ({
      fillId: `bitunix:${r.order.exchangeOrderId}`,
      contracts: r.summary.contracts,
      price: r.summary.avgPrice!,
      fee: r.summary.fee ?? '0',
      // The child orders' fills are the exchange's trade records; a fee Bitunix did not report stays unknown.
      ...(r.summary.fee !== null ? { feeSource: 'EXCHANGE_TRADES' as const } : {}),
      liquidity: { maker: r.summary.makerContracts, taker: r.summary.takerContracts, unknown: r.summary.unknownContracts },
      filledAt: r.at
    })),
    inTx: async (tx, positionId) => {
      await tx
        .update(entryExecutions)
        .set({
          phase: 'COMPLETE',
          limitFilledContracts: limitFilled.toFixed(),
          fallbackFilledContracts: fallbackFilled.toFixed(),
          skippedContracts: D(ex.requestedContracts).minus(total).gt(0) ? roundDownToStep(D(ex.requestedContracts).minus(total), c.spec.qtyStep) : '0',
          completedAt: c.now,
          stepSeq: ex.stepSeq + 1,
          updatedAt: sql`now()`
        })
        .where(eq(entryExecutions.intentId, ex.intentId));
      if (D(ex.requestedContracts).gt(total))
        await tx.update(orderIntents).set({ stateReason: `MAKER_PARTIAL: ${total.toFixed()} of ${D(ex.requestedContracts).toFixed()} filled (${ex.skipReason ?? 'remainder not filled'})`.slice(0, 300) }).where(and(eq(orderIntents.id, ex.intentId), sql`${orderIntents.stateReason} IS NULL`));
      // An opposite / closing signal arrived while the entry worked: the filled part follows the
      // saved opposite-signal policy (close only; a reversal entry is not opened from here).
      if (positionId && ex.abandonReason === 'SUPERSEDED_BY_SIGNAL') {
        const policy = (c.intent.settingsSnapshot as { strategyVersion?: { oppositePolicy?: string } }).strategyVersion?.oppositePolicy ?? 'KEEP_OPEN';
        if (policy !== 'KEEP_OPEN') {
          const [p] = await tx.select().from(positions).where(eq(positions.id, positionId));
          if (p) await requestExit(tx, { position: p, reason: 'OPPOSITE_SIGNAL_CLOSE', now: c.now });
        }
      }
    }
  });
  return { intentId: c.intent.id, phase: 'COMPLETE', action: `BOOKED_${summary.state}`, detail: `${total.toFixed()} of ${D(ex.requestedContracts).toFixed()} (limit ${limitFilled.toFixed()}, market ${fallbackFilled.toFixed()})${summary.reason ? ` ${summary.reason}` : ''}` };
}

/**
 * Recovery for the polling jobs (run by every Bitunix account sync): a maker entry not COMPLETE, or a
 * position with live take-profit legs, that has no pending or running job (e.g. its job went DEAD
 * after repeated failures, or a crash lost it) gets one queued again. The job itself re-reads every
 * order by its client ID before doing anything, so reviving is always safe.
 */
export async function reviveMakerJobs(db: Executor, ownerId: string, now: Date): Promise<{ entries: number; takeProfits: number }> {
  const live = async (kind: string, entityId: string) =>
    (
      await db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.kind, kind), inArray(jobs.status, ['PENDING', 'RUNNING']), sql`${jobs.payload}->>'entityId' = ${entityId}`))
        .limit(1)
    ).length > 0;
  let entries = 0;
  let takeProfits = 0;
  for (const e of await db.select({ id: entryExecutions.intentId }).from(entryExecutions).where(and(eq(entryExecutions.ownerId, ownerId), sql`${entryExecutions.phase} <> 'COMPLETE'`))) {
    if (await live(MAKER_ENTRY_JOB, e.id)) continue;
    await scheduleEntityJob(db, MAKER_ENTRY_JOB, e.id, now, { intentId: e.id });
    entries += 1;
  }
  const legs = await db
    .selectDistinct({ positionId: venueOrders.positionId })
    .from(venueOrders)
    .where(and(eq(venueOrders.ownerId, ownerId), eq(venueOrders.purpose, 'TP_LIMIT'), inArray(venueOrders.status, [...ACTIVE])));
  // Open Live positions whose targets are owned by limit take profit but have no live leg yet
  // (placement pending, crossed, awaiting the positionId, or a crash between booking and the first
  // run): their job is revived too, so restart / reconnect never leaves a target unmanaged.
  const owned = await db
    .selectDistinct({ positionId: positionTargets.positionId })
    .from(positionTargets)
    .innerJoin(positions, eq(positions.id, positionTargets.positionId))
    .where(and(eq(positions.ownerId, ownerId), eq(positions.mode, 'LIVE'), eq(positions.status, 'OPEN'), eq(positionTargets.execution, 'EXCHANGE_LIMIT'), ne(positionTargets.status, 'DONE')));
  const ids = new Set([...legs.map((l) => l.positionId), ...owned.map((o) => o.positionId)]);
  for (const id of ids) {
    if (!id || (await live('tp.limit', id))) continue;
    await scheduleEntityJob(db, 'tp.limit', id, now, { positionId: id });
    takeProfits += 1;
  }
  return { entries, takeProfits };
}
