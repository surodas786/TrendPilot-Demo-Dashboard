import { and, desc, eq, inArray } from 'drizzle-orm';
import { Decimal, ENTRY_INTERRUPTION_TEXT, ENTRY_PHASE_TEXT, FALLBACK_SKIP_TEXT, type EntryPhase } from '@trendpilot/domain';
import type { Executor } from '../client';
import { entryExecutions, instruments, positions, positionTargets, venueOrders } from '../schema';

/**
 * Investor / admin read model of maker execution: entry progress and take-profit legs. Always scoped
 * to the owner (another investor's IDs behave as missing). Contains no credential, signature or
 * signed request: venue evidence is the sanitized body and the exchange's code and message.
 */

const D = (v: Decimal.Value) => new Decimal(v);

export interface VenueOrderDto {
  id: string;
  purpose: string;
  targetLevelId: string | null;
  side: string;
  action: string;
  orderType: string;
  postOnly: boolean;
  clientOrderId: string;
  exchangeOrderId: string | null;
  price: string | null;
  requestedContracts: string;
  filledContracts: string;
  avgFillPrice: string | null;
  /** Exchange-reported; null = not reported. */
  fee: string | null;
  /** From the exchange's fill records only; a LIMIT order is not assumed to be maker. */
  liquidity: { maker: string; taker: string; unknown: string; classification: 'MAKER' | 'TAKER' | 'MIXED' | 'UNKNOWN' | 'NONE' };
  status: string;
  exchangeStatus: string | null;
  reason: string | null;
  submittedAt: string | null;
  finalAt: string | null;
  createdAt: string;
}

export interface EntryExecutionDto {
  intentId: string;
  instrumentId: string;
  symbol: string;
  side: string;
  phase: string;
  phaseText: string;
  /** Progress labels for the UI, newest state first. */
  labels: string[];
  waitSeconds: number | null;
  maxAdverseDeviationPct: string | null;
  referencePrice: string | null;
  referenceAt: string | null;
  deadlineAt: string | null;
  requestedContracts: string;
  limitFilledContracts: string;
  fallbackContracts: string;
  fallbackFilledContracts: string;
  skippedContracts: string;
  skipReason: string | null;
  skipText: string | null;
  postOnlyRejections: number;
  repriceAttempts: number;
  fallbackCheck: unknown;
  note: string | null;
  orders: VenueOrderDto[];
  createdAt: string;
  completedAt: string | null;
}

const norm = (v: string | null) => (v === null ? null : D(v).toFixed());

export function venueOrderDto(r: typeof venueOrders.$inferSelect): VenueOrderDto {
  const m = D(r.makerContracts);
  const t = D(r.takerContracts);
  const u = D(r.unknownLiquidityContracts);
  const kinds = [m.gt(0) && 'MAKER', t.gt(0) && 'TAKER', u.gt(0) && 'UNKNOWN'].filter(Boolean) as ('MAKER' | 'TAKER' | 'UNKNOWN')[];
  return {
    id: r.id,
    purpose: r.purpose,
    targetLevelId: r.targetLevelId,
    side: r.side,
    action: r.action,
    orderType: r.orderType,
    postOnly: r.postOnly,
    clientOrderId: r.clientOrderId,
    exchangeOrderId: r.exchangeOrderId,
    price: norm(r.price),
    requestedContracts: D(r.requestedContracts).toFixed(),
    filledContracts: D(r.filledContracts).toFixed(),
    avgFillPrice: norm(r.avgFillPrice),
    fee: norm(r.fee),
    liquidity: { maker: m.toFixed(), taker: t.toFixed(), unknown: u.toFixed(), classification: kinds.length === 0 ? (D(r.filledContracts).gt(0) ? 'UNKNOWN' : 'NONE') : kinds.length === 1 ? kinds[0]! : 'MIXED' },
    status: r.status,
    exchangeStatus: r.exchangeStatus,
    reason: r.reason,
    submittedAt: r.submittedAt?.toISOString() ?? null,
    finalAt: r.finalAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString()
  };
}

const skipTextOf = (reason: string | null): string | null => {
  if (!reason) return null;
  const key = reason.split(':')[0]!;
  return (FALLBACK_SKIP_TEXT as Record<string, string>)[key] ?? (ENTRY_INTERRUPTION_TEXT as Record<string, string>)[key] ?? reason;
};

/** UI progress labels from the persisted state (the requirement's list). */
export function entryLabels(ex: typeof entryExecutions.$inferSelect, orders: VenueOrderDto[]): string[] {
  const out: string[] = [];
  const limitFilled = D(ex.limitFilledContracts);
  const live = orders.find((o) => o.purpose === 'ENTRY_LIMIT' && ['OPEN', 'PARTIALLY_FILLED', 'SUBMIT_UNCERTAIN', 'PENDING_SUBMIT'].includes(o.status));
  const fb = orders.find((o) => o.purpose === 'ENTRY_MARKET_FALLBACK');
  if (ex.phase === 'LIMIT_WORKING' && live) out.push('Entry waiting as limit');
  if (limitFilled.gt(0) && limitFilled.lt(ex.requestedContracts)) out.push('Partial entry fill');
  if (ex.phase === 'CANCEL_PENDING') out.push('Entry cancellation pending');
  if (fb) out.push(fb.status === 'FILLED' ? 'Market fallback filled' : fb.status === 'REJECTED' || fb.status === 'NOT_AT_VENUE' ? 'Market fallback not filled' : 'Market fallback submitted');
  if (ex.skipReason && D(ex.skippedContracts).gt(0)) out.push(`Remainder skipped: ${ex.skipReason}`);
  if (ex.postOnlyRejections > 0) out.push(`Post Only rejected ${ex.postOnlyRejections}×`);
  if (ex.phase === 'COMPLETE') out.push('Entry execution complete');
  return out;
}

export async function listMakerEntries(db: Executor, ownerId: string, o: { limit?: number; intentIds?: string[] } = {}): Promise<EntryExecutionDto[]> {
  const rows = await db
    .select({ ex: entryExecutions, symbol: instruments.exchangeSymbol })
    .from(entryExecutions)
    .innerJoin(instruments, eq(instruments.id, entryExecutions.instrumentId))
    .where(and(eq(entryExecutions.ownerId, ownerId), ...(o.intentIds?.length ? [inArray(entryExecutions.intentId, o.intentIds)] : [])))
    .orderBy(desc(entryExecutions.createdAt))
    .limit(Math.min(o.limit ?? 20, 100));
  if (!rows.length) return [];
  const orders = await db
    .select()
    .from(venueOrders)
    .where(and(eq(venueOrders.ownerId, ownerId), inArray(venueOrders.intentId, rows.map((r) => r.ex.intentId))))
    .orderBy(venueOrders.createdAt);
  return rows.map(({ ex, symbol }) => {
    const mine = orders.filter((x) => x.intentId === ex.intentId).map(venueOrderDto);
    const s = ex.settings as { makerWaitSeconds?: number | null; maxAdverseDeviationPct?: string | null };
    return {
      intentId: ex.intentId,
      instrumentId: ex.instrumentId,
      symbol,
      side: ex.side,
      phase: ex.phase,
      phaseText: ENTRY_PHASE_TEXT[ex.phase as EntryPhase] ?? ex.phase,
      labels: entryLabels(ex, mine),
      waitSeconds: s.makerWaitSeconds ?? null,
      maxAdverseDeviationPct: s.maxAdverseDeviationPct ?? null,
      referencePrice: norm(ex.referencePrice),
      referenceAt: ex.referenceAt?.toISOString() ?? null,
      deadlineAt: ex.deadlineAt?.toISOString() ?? null,
      requestedContracts: D(ex.requestedContracts).toFixed(),
      limitFilledContracts: D(ex.limitFilledContracts).toFixed(),
      fallbackContracts: D(ex.fallbackContracts).toFixed(),
      fallbackFilledContracts: D(ex.fallbackFilledContracts).toFixed(),
      skippedContracts: D(ex.skippedContracts).toFixed(),
      skipReason: ex.skipReason,
      skipText: skipTextOf(ex.skipReason),
      postOnlyRejections: ex.postOnlyRejections,
      repriceAttempts: ex.repriceAttempts,
      fallbackCheck: ex.fallbackCheck,
      note: ex.note,
      orders: mine,
      createdAt: ex.createdAt.toISOString(),
      completedAt: ex.completedAt?.toISOString() ?? null
    };
  });
}

export interface TakeProfitLegsDto {
  positionId: string;
  targets: { levelId: string; ordinal: number; triggerPrice: string; plannedContracts: string; filledContracts: string; status: string; execution: string; executionNote: string | null; label: string }[];
  orders: VenueOrderDto[];
}

/** Take-profit execution of one of the owner's positions (null when not the owner's). */
export async function takeProfitLegsFor(db: Executor, ownerId: string, positionId: string): Promise<TakeProfitLegsDto | null> {
  const [p] = await db.select({ id: positions.id }).from(positions).where(and(eq(positions.id, positionId), eq(positions.ownerId, ownerId)));
  if (!p) return null;
  const targets = await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId)).orderBy(positionTargets.ordinal);
  const orders = (await db.select().from(venueOrders).where(and(eq(venueOrders.positionId, positionId), eq(venueOrders.ownerId, ownerId))).orderBy(venueOrders.createdAt)).map(venueOrderDto);
  return {
    positionId,
    targets: targets.map((t) => {
      const filled = D(t.filledContracts);
      const label = t.status === 'DONE' ? 'Fixed TP filled' : filled.gt(0) ? 'Fixed TP partial' : t.execution === 'EXCHANGE_LIMIT' ? 'Fixed TP pending (resting limit)' : t.status === 'REQUESTED' ? 'Fixed TP closing at market' : 'Fixed TP pending (software trigger)';
      return { levelId: t.levelId, ordinal: t.ordinal, triggerPrice: D(t.triggerPrice).toFixed(), plannedContracts: D(t.plannedContracts).toFixed(), filledContracts: filled.toFixed(), status: t.status, execution: t.execution, executionNote: t.executionNote, label };
    }),
    orders
  };
}
