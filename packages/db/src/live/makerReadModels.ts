import { and, desc, eq, inArray } from 'drizzle-orm';
import { Decimal, ENTRY_INTERRUPTION_TEXT, ENTRY_PHASE_TEXT, executionOf, FALLBACK_SKIP_TEXT, TARGET_LIMIT_STATE_TEXT, takeProfitMarketFallback, type EntryPhase, type TargetLimitState } from '@trendpilot/domain';
import type { Executor } from '../client';
import { entryExecutions, fills, instruments, orderIntents, positions, positionTargets, venueOrders } from '../schema';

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

/**
 * Exchange state of a take-profit target, from TrendPilot's own order records (venue_orders), never
 * from the target's intent. PENDING means the exchange ACCEPTED the limit (it has an order ID);
 * SUBMITTING means it was sent (or is about to be) but acceptance is not confirmed yet.
 */
export type TargetExchangeState = 'NONE' | 'SUBMITTING' | 'PENDING' | 'PARTIALLY_FILLED' | 'CANCEL_PENDING' | 'FILLED' | 'REFUSED' | 'NOT_AT_VENUE' | 'CANCELED';

export interface TakeProfitTargetDto {
  levelId: string;
  ordinal: number;
  triggerPrice: string;
  plannedContracts: string;
  filledContracts: string;
  status: string;
  /** SOFTWARE (TrendPilot watches the price) or EXCHANGE_LIMIT (a resting limit owns the target). */
  execution: string;
  executionNote: string | null;
  /** Limit take profit state (migration 0048); null = not managed by limit take profit (or before 0048). */
  limitState: TargetLimitState | null;
  exchange: { state: TargetExchangeState; orderId: string | null; clientOrderId: string | null; price: string | null; contracts: string | null; filled: string | null; reason: string | null };
  /** True only when Bitunix accepted the current leg (it has an exchange order ID). */
  exchangeConfirmed: boolean;
  label: string;
}

export interface TakeProfitLegsDto {
  positionId: string;
  /** The position's saved take-profit execution (MAKER_LIMIT = resting limits requested). */
  requested: 'MARKET' | 'MAKER_LIMIT';
  /** Maker-only (false) or the investor's explicit market fallback for unplaceable targets (true, taker fees). */
  marketFallback: boolean;
  /** Limit TP availability recorded when the entry was submitted (null = not recorded / not requested). */
  availableAtEntry: boolean | null;
  unavailableReason: string | null;
  targets: TakeProfitTargetDto[];
  orders: VenueOrderDto[];
}

const ACTIVE_LEG = ['PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING'];

/** Pure: exchange state and investor label of one target from its legs (oldest first). */
export function takeProfitTargetView(
  t: { status: string; execution: string; executionNote: string | null; triggerRule: string; armedAt: Date | null; filledContracts: string; plannedContracts: string; limitState?: string | null },
  legs: Pick<VenueOrderDto, 'status' | 'exchangeOrderId' | 'clientOrderId' | 'price' | 'requestedContracts' | 'filledContracts' | 'reason'>[]
): { exchange: TakeProfitTargetDto['exchange']; label: string } {
  const live = [...legs].reverse().find((l) => ACTIVE_LEG.includes(l.status));
  const last = live ?? legs.at(-1) ?? null;
  const state: TargetExchangeState = !last
    ? 'NONE'
    : last.status === 'OPEN'
      ? last.exchangeOrderId
        ? 'PENDING'
        : 'SUBMITTING'
      : last.status === 'PENDING_SUBMIT' || last.status === 'SUBMIT_UNCERTAIN'
        ? 'SUBMITTING'
        : last.status === 'REJECTED'
          ? 'REFUSED'
          : (last.status as TargetExchangeState);
  const exchange = { state, orderId: last?.exchangeOrderId ?? null, clientOrderId: last?.clientOrderId ?? null, price: last?.price ?? null, contracts: last?.requestedContracts ?? null, filled: last?.filledContracts ?? null, reason: last?.reason ?? null };
  const id = exchange.orderId ? ` · order ${exchange.orderId}` : '';
  const software = t.triggerRule === 'ARM_PULLBACK' ? (t.armedAt ? 'Software target · armed, closes at market on a pullback' : 'Software target · arms when reached, then closes at market') : 'Software target · closes at market when reached';
  let label: string;
  const ls = (t.limitState ?? null) as TargetLimitState | null;
  if (t.status === 'DONE') label = ls === 'MARKET_FALLBACK' ? 'Filled at market (fallback — taker fee)' : 'Filled';
  else if (ls && ls !== 'UNAVAILABLE' && !(live && ls === 'PLACEMENT_PENDING')) {
    // Persisted limit take profit state (exchange-confirmed for RESTING / PARTIALLY_FILLED).
    const base = TARGET_LIMIT_STATE_TEXT[ls];
    const why = ['CROSSED', 'BELOW_MINIMUM', 'REJECTED', 'RECOVERY_REQUIRED', 'AWAITING_POSITION_LINK', 'CANCELLED'].includes(ls) && t.executionNote ? ` — ${t.executionNote}` : '';
    label = ls === 'RESTING' || ls === 'PARTIALLY_FILLED' ? `${base}${ls === 'PARTIALLY_FILLED' && exchange.filled ? ` (${exchange.filled}/${exchange.contracts})` : ''}${id}` : `${base}${why}`;
  } else if (ls === 'UNAVAILABLE') label = `${software} (${TARGET_LIMIT_STATE_TEXT.UNAVAILABLE}${t.executionNote ? `: ${t.executionNote}` : ''})`;
  else if (live && state === 'PENDING') label = `Resting on Bitunix${id}`;
  else if (live && state === 'PARTIALLY_FILLED') label = `Limit close partly filled (${exchange.filled}/${exchange.contracts})${id}`;
  else if (live && state === 'CANCEL_PENDING') label = `Limit close cancellation pending${id}`;
  else if (live && state === 'SUBMITTING') label = 'Limit close submitted — waiting for the exchange to confirm';
  else if (t.status === 'REQUESTED') label = 'Closing at market';
  else if (state === 'REFUSED') label = `Limit close refused by the exchange (${(exchange.reason ?? 'no reason given').replace(/^(POST_ONLY_)?REJECTED: /, '')}) · ${software}`;
  else if (state === 'NOT_AT_VENUE') label = `Limit close not found at the exchange · ${software}`;
  else label = software;
  if (t.status !== 'DONE' && D(t.filledContracts).gt(0)) label = `${D(t.filledContracts).toFixed()}/${D(t.plannedContracts).toFixed()} filled · ${label}`;
  return { exchange, label };
}

/** Take-profit execution of one of the owner's positions (null when not the owner's). */
export async function takeProfitLegsFor(db: Executor, ownerId: string, positionId: string): Promise<TakeProfitLegsDto | null> {
  const [p] = await db.select({ id: positions.id, snap: positions.settingsSnapshot, openIntentId: positions.openIntentId }).from(positions).where(and(eq(positions.id, positionId), eq(positions.ownerId, ownerId)));
  if (!p) return null;
  const [it] = await db.select({ d: orderIntents.executionDecision }).from(orderIntents).where(eq(orderIntents.id, p.openIntentId));
  const decision = (it?.d ?? null) as { takeProfitAvailable?: boolean | null; takeProfitReason?: string | null } | null;
  const targets = await db.select().from(positionTargets).where(eq(positionTargets.positionId, positionId)).orderBy(positionTargets.ordinal);
  const orders = (await db.select().from(venueOrders).where(and(eq(venueOrders.positionId, positionId), eq(venueOrders.ownerId, ownerId), eq(venueOrders.purpose, 'TP_LIMIT'))).orderBy(venueOrders.createdAt)).map(venueOrderDto);
  const requested = (p.snap as { block?: { execution?: { takeProfit?: { mode?: string } } } } | null)?.block?.execution?.takeProfit?.mode === 'MAKER_LIMIT' ? 'MAKER_LIMIT' : 'MARKET';
  return {
    positionId,
    requested,
    marketFallback: requested === 'MAKER_LIMIT' && takeProfitMarketFallback(executionOf((p.snap as { block?: { execution?: unknown } } | null)?.block?.execution)),
    availableAtEntry: decision?.takeProfitAvailable ?? null,
    unavailableReason: decision?.takeProfitAvailable === false ? (decision.takeProfitReason ?? null) : null,
    targets: targets.map((t) => {
      const v = takeProfitTargetView(t, orders.filter((o) => o.targetLevelId === t.levelId));
      const live = orders.filter((o) => o.targetLevelId === t.levelId && ACTIVE_LEG.includes(o.status)).at(-1);
      return { levelId: t.levelId, ordinal: t.ordinal, triggerPrice: D(t.triggerPrice).toFixed(), plannedContracts: D(t.plannedContracts).toFixed(), filledContracts: D(t.filledContracts).toFixed(), status: t.status, execution: t.execution, executionNote: t.executionNote, limitState: (t.limitState ?? null) as TargetLimitState | null, exchangeConfirmed: !!live?.exchangeOrderId && ['OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING'].includes(live.status), ...v };
    }),
    orders
  };
}

/* ───────────────────────── Entry outcome (trade detail) ───────────────────────── */

export interface EntryOutcomeDto {
  /** The saved order-block setting; null = the position predates execution settings. */
  requested: 'MARKET' | 'MAKER_FIRST' | null;
  /**
   * MAKER_LIMIT_FILL: filled by the Post Only limit · MARKET_FALLBACK: limit unfilled, remainder at market ·
   * MIXED: part limit, part fallback · MARKET: a market order · SIMULATED: Paper · UNKNOWN: no evidence recorded.
   */
  outcome: 'MAKER_LIMIT_FILL' | 'MARKET_FALLBACK' | 'MIXED' | 'MARKET' | 'SIMULATED' | 'UNKNOWN';
  text: string;
  /** Why maker-first was not used, when it was requested. */
  reason: string | null;
  fee: { amount: string; source: 'EXCHANGE_TRADES' | 'EXCHANGE_ORDER_SUMMARY' | 'SIMULATED' | 'UNKNOWN'; text: string };
  /** Maker/taker as the exchange labelled the fills; null = not reported. A LIMIT is never assumed maker. */
  liquidity: { maker: string; taker: string; unknown: string; classification: 'MAKER' | 'TAKER' | 'MIXED' | 'UNKNOWN' } | null;
}

const FEE_TEXT = {
  EXCHANGE_TRADES: 'from the exchange’s trade records',
  EXCHANGE_ORDER_SUMMARY: 'from the exchange’s order summary (trade records were not listed yet)',
  SIMULATED: 'simulated (Paper)',
  UNKNOWN: 'source not recorded (booked before fee sources were stored)'
} as const;

/** Pure: the entry outcome from the intent's evidence. */
export function entryOutcomeOf(i: {
  mode: string;
  requested: 'MARKET' | 'MAKER_FIRST' | null;
  decision: { used?: string; reason?: string | null } | null;
  legacyNote: string | null;
  maker: { limitFilled: string; fallbackFilled: string } | null;
  fills: { fee: string; feeSource: string | null; maker: string | null; taker: string | null; unknown: string | null; contracts: string }[];
}): EntryOutcomeDto {
  const fee = i.fills.reduce((s, f) => s.plus(f.fee), D(0)).toFixed();
  const sources = new Set(i.fills.map((f) => f.feeSource ?? 'UNKNOWN'));
  const source = (sources.size === 1 ? [...sources][0] : sources.has('UNKNOWN') || !sources.size ? 'UNKNOWN' : 'EXCHANGE_ORDER_SUMMARY') as EntryOutcomeDto['fee']['source'];
  const reported = i.fills.every((f) => f.maker !== null || f.taker !== null || f.unknown !== null) && i.fills.length > 0;
  const sum = (k: 'maker' | 'taker' | 'unknown') => i.fills.reduce((s, f) => s.plus(f[k] ?? 0), D(0));
  const m = sum('maker');
  const t = sum('taker');
  const u = sum('unknown');
  const kinds = [m.gt(0) && 'MAKER', t.gt(0) && 'TAKER', u.gt(0) && 'UNKNOWN'].filter(Boolean) as ('MAKER' | 'TAKER' | 'UNKNOWN')[];
  const liquidity = reported && i.mode !== 'PAPER' ? { maker: m.toFixed(), taker: t.toFixed(), unknown: u.toFixed(), classification: kinds.length === 1 ? kinds[0]! : kinds.length ? ('MIXED' as const) : ('UNKNOWN' as const) } : null;
  const feeDto = { amount: fee, source, text: FEE_TEXT[source] };
  const base = { requested: i.requested, fee: feeDto, liquidity };
  if (i.mode === 'PAPER') return { ...base, outcome: 'SIMULATED', text: 'Paper simulator market fill', reason: null };
  if (i.maker) {
    const lf = D(i.maker.limitFilled);
    const ff = D(i.maker.fallbackFilled);
    if (lf.gt(0) && ff.gt(0)) return { ...base, outcome: 'MIXED', text: `Post Only limit filled ${lf.toFixed()}, market fallback filled ${ff.toFixed()}`, reason: null };
    if (lf.gt(0)) return { ...base, outcome: 'MAKER_LIMIT_FILL', text: `Filled by the Post Only limit (${lf.toFixed()})`, reason: null };
    if (ff.gt(0)) return { ...base, outcome: 'MARKET_FALLBACK', text: `Post Only limit did not fill; market fallback filled ${ff.toFixed()}`, reason: null };
    return { ...base, outcome: 'UNKNOWN', text: 'Maker-first entry recorded without fills', reason: null };
  }
  const legacy = i.legacyNote?.match(/maker-first requested, market used \(([^)]*)\)/)?.[1] ?? null;
  const reason = i.decision?.reason ?? legacy;
  if (i.requested === 'MAKER_FIRST') {
    if (reason) return { ...base, outcome: 'MARKET', text: 'Maker-first was requested but not available; filled with a market order', reason };
    return { ...base, outcome: 'UNKNOWN', text: 'Maker-first was requested; no maker entry or market-fallback evidence is recorded for this order', reason: null };
  }
  if (i.requested === 'MARKET' || i.decision) return { ...base, outcome: 'MARKET', text: 'Market order (the saved setting)', reason: null };
  return { ...base, outcome: 'MARKET', text: 'Market order (opened before execution settings existed)', reason: null };
}

/** The owner's entry outcome for an opening intent (null when not the owner's). */
export async function entryOutcomeFor(db: Executor, ownerId: string, intentId: string): Promise<EntryOutcomeDto | null> {
  const [it] = await db.select().from(orderIntents).where(and(eq(orderIntents.id, intentId), eq(orderIntents.ownerId, ownerId)));
  if (!it) return null;
  const snapExec = (it.settingsSnapshot as { block?: { execution?: { entry?: { mode?: string } } | null } } | null)?.block;
  const requested = snapExec === undefined ? null : snapExec?.execution?.entry?.mode === 'MAKER_FIRST' ? 'MAKER_FIRST' : 'MARKET';
  const [ex] = await db.select().from(entryExecutions).where(eq(entryExecutions.intentId, intentId));
  const fr = await db.select().from(fills).where(and(eq(fills.intentId, intentId), eq(fills.ownerId, ownerId)));
  return entryOutcomeOf({
    mode: it.mode,
    requested,
    decision: it.executionDecision as { used?: string; reason?: string | null } | null,
    legacyNote: it.lastReconcileNote,
    maker: ex ? { limitFilled: ex.limitFilledContracts, fallbackFilled: ex.fallbackFilledContracts } : null,
    fills: fr.map((f) => ({ fee: f.fee, feeSource: f.feeSource, maker: f.makerContracts, taker: f.takerContracts, unknown: f.unknownLiquidityContracts, contracts: f.contracts }))
  });
}
