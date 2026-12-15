import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { exitHaltText } from '../venue/closeRejection';
import { Decimal, exitPlanSourceLabel, marketSourceLabel, trailingTakeProfitContracts, type MarketSource, type SignalGenerator, type TrailingKind } from '@trendpilot/domain';
import type { Executor } from '../client';
import { availableOf } from './accounts';
import { entryOutcomeFor, takeProfitLegsFor, type EntryOutcomeDto, type TakeProfitLegsDto } from '../live/makerReadModels';
import { fills, instruments, jobs, ledgerEntries, orderIntents, paperAccounts, paperFunding, positionExits, positions, positionTargets, signalDecisions, signalEvents, strategyPackages, strategyVersions } from '../schema';

/**
 * Investor read models for paper trading (UI-02 Holdings, UI-04 My Trades, §10.1 /me routes).
 * Every query is constrained to the session owner: an unowned ID behaves like a missing one.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const n = (v: string | null) => (v === null ? null : new Decimal(v).toFixed());

export interface PaperAccountDto {
  mode: 'PAPER' | 'LIVE';
  currency: string;
  walletBalanceUsdt: string;
  positionMarginUsdt: string;
  orderReserveUsdt: string;
  availableUsdt: string;
  label: string;
  /** LIVE: the last synced MEXC figures (null for Paper or before the first sync). */
  exchange: { equityUsdt: string | null; availableUsdt: string | null; syncedAt: string | null } | null;
}

/** The investor's account for one mode. Paper and Live balances are always separate. */
export async function getMyPaperAccount(db: Executor, ownerId: string, mode: 'PAPER' | 'LIVE' = 'PAPER', exchange: 'MEXC' | 'BITUNIX' | 'LIGHTER' = 'MEXC'): Promise<PaperAccountDto | null> {
  // 'LIGHTER' reads a legacy account's history only (Lighter support was removed; migration 0049).
  const [a] = await db.select().from(paperAccounts).where(and(eq(paperAccounts.ownerId, ownerId), eq(paperAccounts.mode, mode), eq(paperAccounts.exchange, exchange)));
  if (!a) return null;
  return {
    mode,
    currency: a.currency,
    walletBalanceUsdt: n(a.walletBalance)!,
    positionMarginUsdt: n(a.positionMargin)!,
    orderReserveUsdt: n(a.orderReserve)!,
    availableUsdt: availableOf(a),
    label: mode === 'LIVE' ? 'Live — MEXC Futures account (synced)' : 'Paper — simulated balance',
    exchange: mode === 'LIVE' ? { equityUsdt: n(a.exchangeEquity), availableUsdt: n(a.exchangeAvailable), syncedAt: a.exchangeSyncedAt?.toISOString() ?? null } : null
  };
}

export interface PositionDto {
  id: string;
  symbol: string;
  /** The exact contract: exchange and its perpetual symbol (e.g. MEXC · BTC_USDT). */
  instrumentId: string;
  exchange: string;
  exchangeSymbol: string;
  pair: string;
  contractMultiplier: string;
  mode: string;
  side: string;
  status: string;
  contracts: string;
  quantity: string;
  avgEntryPrice: string;
  leverage: number;
  marginMode: string;
  marginUsdt: string;
  liquidationEstimate: string;
  stop: { price: string; basis: string; orderRef: string | null; contracts: string | null; protection: string; verifiedAt: string | null };
  takeProfit: { price: string; basis: string } | null;
  initialContracts: string;
  realizedPnlUsdt: string;
  feesUsdt: string;
  /** Realized P&L after all fees (entry and exits). */
  netRealizedUsdt: string;
  closeReason: string | null;
  closedAt: string | null;
  openedAt: string;
  orderId: string;
  signal: { eventId: string; action: string; barOpenAt: string; barCloseAt: string } | null;
  /**
   * The strategy version the position was opened under, and its TradingView indicator. A position
   * keeps it for life: switching the order block to another strategy later changes only new entries.
   */
  strategy: { packageId: string; name: string; version: number; signalGenerator: SignalGenerator } | null;
  /** EXT-03 target progress: planned share, requested and confirmed filled quantity per target. */
  targets: TargetDto[];
  /** EXT-04 persisted trailing exit state (null = no trailing exit). */
  trailing: TrailingDto | null;
  /**
   * The Take Profit plan saved at entry: the configuration of the position's own side (Long and
   * Short are set independently). `side` is null for positions opened before per-side Take Profit
   * (they used the then-shared configuration).
   */
  takeProfitPlan: { side: 'LONG' | 'SHORT' | null; mode: string } | null;
  /** LIVE: what MEXC reports for the position at the last private sync (null for Paper). */
  venueSync: {
    positionRef: string | null;
    liquidationPrice: string | null;
    fundingUsdt: string | null;
    syncedAt: string | null;
    /** Contracts MEXC reported for this position at the last sync (null before the first). */
    contracts: string | null;
    /** FILLS_PENDING: MEXC holds less than TrendPilot (closed when 0), closing fills not listed yet. */
    closeState: string | null;
    /** When MEXC was first seen holding none of it. */
    flatAt: string | null;
    /** Contracts closed on MEXC whose fills (price, fee, P&L) are not booked yet. */
    pendingContracts: string | null;
    /** Why the fills are still pending (null when not pending or not checked yet). */
    pendingReason: string | null;
    /**
     * Open Live positions: can the shown state be relied on? VERIFIED (the exchange confirmed it within
     * POSITION_VERIFY_STALE_MS), STALE (no confirmation since: shown as unverified, never as closed),
     * UNLINKED (TrendPilot cannot match it to an exchange position: closes on the exchange are not
     * seen; support recovers it), NOTHING_MANAGED (0 contracts left: support finalizes it).
     */
    verification: 'VERIFIED' | 'STALE' | 'UNLINKED' | 'NOTHING_MANAGED' | null;
    /**
     * Exposure, from the exchange: OPEN (it holds this position), FLAT_CONFIRMED (the exchange's own
     * records confirm it holds none: no exposure, never counted as open, whatever TrendPilot's
     * accounting status), UNCONFIRMED (open locally but not currently confirmed by the exchange:
     * shown as unverified, never as closed), CLOSED (closed position, no exposure).
     */
    exposure: 'OPEN' | 'FLAT_CONFIRMED' | 'UNCONFIRMED' | 'CLOSED';
    /** Accounting: COMPLETE, or PENDING while exit price, fee or realized P&L are not booked from exchange fills yet. */
    accounting: 'COMPLETE' | 'PENDING';
  } | null;
  /** Live: automatic exits are paused for this position after the exchange rejected a close. */
  exitHalt: { at: string; reason: string; text: string } | null;
  /** The exit plan the position actually uses: its block's own, or an admin Common Exit Definition version (and when it was applied to this open position). */
  exitPlan: {
    source: 'CUSTOM' | 'ADMIN';
    /** ADMIN: GLOBAL (global Common Exit Definition) or PAIR (this position's exchange + pair override). Pre-0046 ADMIN rows read GLOBAL. */
    adminScope: 'GLOBAL' | 'PAIR' | null;
    adminVersion: number | null;
    pairVersion: number | null;
    pair: { exchange: string; symbol: string } | null;
    appliedAt: string | null;
    /** e.g. "admin Common Exit Definition for BITUNIX XAUUSDT (pair version 2)". */
    label: string;
  };
  /** Latest runtime exit report (e.g. a partial close the exchange limits refused, or an unconfirmed stop resize). */
  exitNotice: { text: string; at: string } | null;
}

export interface TargetDto {
  levelId: string;
  ordinal: number;
  movePct: string;
  closePct: string;
  triggerPrice: string;
  basis: string;
  plannedContracts: string;
  requestedContracts: string;
  filledContracts: string;
  status: string;
  completedAt: string | null;
  /** ARM_PULLBACK: arms when reached, closes on a later pullback through the target. TOUCH: legacy, closes when reached. */
  triggerRule: string;
  armedAt: string | null;
  armedPrice: string | null;
}

export interface TrailingDto {
  /** TAKE_PROFIT = Trailing Take Profit; STOP = legacy trailing stop saved with an older position. */
  kind: TrailingKind;
  /** WAITING (for activation), ACTIVE, or DONE (Trailing Take Profit closed its quantity). */
  status: string;
  /**
   * Contracts it would close now: Trailing Take Profit manages what no unfinished target
   * reserves; a legacy trailing stop closes the whole remaining position. Null once closed.
   */
  contracts: string | null;
  basis: string;
  distancePct: string;
  activationPrice: string | null;
  activatedAt: string | null;
  watermark: string | null;
  level: string | null;
  updatedAt: string | null;
  /** Allocated contracts ("Position to close (%)" of the opening quantity) and confirmed fills. Null planned = legacy. */
  plannedContracts: string | null;
  filledContracts: string;
  /**
   * Partial Trailing Take Profit (positions opened from this release; null for older ones): share
   * of the pool each trigger closes, completed cycles, the best price of the last completed cycle
   * (a new cycle needs a new best beyond it), and the fixed quantity of a trigger still completing.
   */
  partial: {
    closePct: string;
    cycles: number;
    cycleExtreme: string | null;
    pendingContracts: string | null;
    pendingFilled: string;
    targetClose: { price: string; closePct: string; status: string; contracts: string | null; filled: string } | null;
  } | null;
}

const toTarget = (t: typeof positionTargets.$inferSelect): TargetDto => ({
  levelId: t.levelId,
  ordinal: t.ordinal,
  movePct: n(t.movePct)!,
  closePct: n(t.closePct)!,
  triggerPrice: n(t.triggerPrice)!,
  basis: t.triggerBasis,
  plannedContracts: n(t.plannedContracts)!,
  requestedContracts: n(t.requestedContracts)!,
  filledContracts: n(t.filledContracts)!,
  status: t.status,
  completedAt: t.completedAt?.toISOString() ?? null,
  triggerRule: t.triggerRule,
  armedAt: t.armedAt?.toISOString() ?? null,
  armedPrice: n(t.armedPrice)
});

async function targetsByPosition(db: Executor, ownerId: string, positionIds: string[]): Promise<Map<string, TargetDto[]>> {
  const m = new Map<string, TargetDto[]>();
  if (!positionIds.length) return m;
  const rows = await db
    .select()
    .from(positionTargets)
    .where(and(eq(positionTargets.ownerId, ownerId), inArray(positionTargets.positionId, positionIds)))
    .orderBy(asc(positionTargets.ordinal));
  for (const t of rows) m.set(t.positionId, [...(m.get(t.positionId) ?? []), toTarget(t)]);
  return m;
}

/** Attaches targets and the quantity the trailing exit manages for an open position. */
function withTargets(pos: PositionDto, targets: TargetDto[]): PositionDto {
  if (!pos.trailing || pos.status !== 'OPEN' || pos.trailing.status === 'DONE') return { ...pos, targets };
  const t = pos.trailing;
  const contracts =
    t.kind !== 'TAKE_PROFIT'
      ? pos.contracts
      : t.partial
        ? trailingTakeProfitContracts(pos.contracts, targets)
        : t.plannedContracts !== null
          ? Decimal.max(0, Decimal.min(new Decimal(t.plannedContracts).minus(t.filledContracts), pos.contracts)).toFixed()
          : trailingTakeProfitContracts(pos.contracts, targets);
  return { ...pos, targets, trailing: { ...pos.trailing, contracts } };
}

const positionSelect = (db: Executor) =>
  db
    .select({
      p: positions,
      symbol: instruments.symbol,
      inst: { exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol, base: instruments.base, quote: instruments.quote, multiplier: instruments.contractMultiplier },
      ev: signalEvents,
      strat: { packageId: strategyVersions.packageId, version: strategyVersions.version, signalGenerator: strategyVersions.signalGenerator, name: strategyPackages.name }
    })
    .from(positions)
    .innerJoin(instruments, eq(instruments.id, positions.instrumentId))
    .innerJoin(orderIntents, eq(orderIntents.id, positions.openIntentId))
    .leftJoin(signalEvents, eq(signalEvents.id, orderIntents.eventId))
    .leftJoin(strategyVersions, eq(strategyVersions.id, positions.strategyVersionId))
    .leftJoin(strategyPackages, eq(strategyPackages.id, strategyVersions.packageId));

type InstRef = { exchange: string; exchangeSymbol: string; base: string; quote: string; multiplier: string };

type StratRef = { packageId: string | null; version: number | null; signalGenerator: SignalGenerator | null; name: string | null } | null;

/** An open Live position not confirmed by an exchange sync for this long is shown as unverified. */
export const POSITION_VERIFY_STALE_MS = 180_000;

function positionVerification(p: typeof positions.$inferSelect, exchange: string, now: Date = new Date()): 'VERIFIED' | 'STALE' | 'UNLINKED' | 'NOTHING_MANAGED' | null {
  if (p.status !== 'OPEN') return null;
  if (new Decimal(p.contracts).isZero()) return 'NOTHING_MANAGED';
  if (exchange === 'BITUNIX' && !p.exchangePositionRef && now.getTime() - p.openedAt.getTime() > 300_000) return 'UNLINKED';
  if (!p.exchangeSyncedAt || now.getTime() - p.exchangeSyncedAt.getTime() > POSITION_VERIFY_STALE_MS) return 'STALE';
  return 'VERIFIED';
}

/**
 * The exchange confirms the position holds nothing: the close-state FILLS_PENDING with 0 held (set
 * from exchange records by every Live sync), or exchangeFlatAt with 0 held (set by the Bitunix sync
 * only when Bitunix's position history confirms the leg closed). A local zero alone is not enough.
 */
export function exchangeConfirmsFlat(p: Pick<typeof positions.$inferSelect, 'exchangeContracts' | 'exchangeFlatAt' | 'exchangeCloseState'>): boolean {
  if (p.exchangeContracts === null || !new Decimal(p.exchangeContracts).isZero()) return false;
  return p.exchangeCloseState === 'FILLS_PENDING' || p.exchangeFlatAt !== null;
}

function positionExposure(p: typeof positions.$inferSelect, exchange: string): 'OPEN' | 'FLAT_CONFIRMED' | 'UNCONFIRMED' | 'CLOSED' {
  if (p.status !== 'OPEN') return 'CLOSED';
  if (exchangeConfirmsFlat(p)) return 'FLAT_CONFIRMED';
  const v = positionVerification(p, exchange);
  return v === 'VERIFIED' ? 'OPEN' : 'UNCONFIRMED';
}

function positionAccounting(p: typeof positions.$inferSelect, exchange: string): 'COMPLETE' | 'PENDING' {
  if (p.exchangeCloseState === 'FILLS_PENDING') return 'PENDING';
  // Flat at the exchange but the position is not finalized yet: its close is still being booked.
  return p.status === 'OPEN' && positionExposure(p, exchange) === 'FLAT_CONFIRMED' ? 'PENDING' : 'COMPLETE';
}

/** The recorded origin of a position's exit plan (never re-resolved: the position keeps what it was opened or explicitly updated with). */
function exitPlanOfPosition(p: typeof positions.$inferSelect, pair: { exchange: string; symbol: string }): PositionDto['exitPlan'] {
  const source = p.exitPlanSource as 'CUSTOM' | 'ADMIN';
  const adminScope = source === 'ADMIN' ? (p.exitPlanAdminScope ?? 'GLOBAL') : null;
  const e = { source, adminScope, adminVersion: adminScope === 'GLOBAL' ? p.exitPlanAdminVersion : null, pairVersion: adminScope === 'PAIR' ? p.exitPlanPairVersion : null, pair: adminScope === 'PAIR' ? pair : null };
  return { ...e, appliedAt: p.exitPlanAppliedAt?.toISOString() ?? null, label: exitPlanSourceLabel(e) };
}

function toPosition({ p, symbol, inst, ev, strat }: { p: typeof positions.$inferSelect; symbol: string; inst: InstRef; ev: typeof signalEvents.$inferSelect | null; strat?: StratRef }): PositionDto {
  return {
    id: p.id,
    symbol,
    instrumentId: p.instrumentId,
    exchange: inst.exchange,
    exchangeSymbol: inst.exchangeSymbol || symbol,
    pair: `${inst.base}/${inst.quote}`,
    contractMultiplier: n(inst.multiplier)!,
    mode: p.mode,
    side: p.side,
    status: p.status,
    contracts: n(p.contracts)!,
    quantity: n(p.quantity)!,
    avgEntryPrice: n(p.avgEntryPrice)!,
    leverage: p.leverage,
    marginMode: p.marginMode,
    marginUsdt: n(p.marginUsdt)!,
    liquidationEstimate: n(p.liquidationEstimate)!,
    stop: { price: n(p.stopPrice)!, basis: p.stopBasis, orderRef: p.stopOrderRef, contracts: n(p.stopContracts), protection: p.protectionStatus, verifiedAt: p.protectionVerifiedAt?.toISOString() ?? null },
    takeProfit: p.takeProfitPrice ? { price: n(p.takeProfitPrice)!, basis: p.takeProfitBasis ?? p.stopBasis } : null,
    initialContracts: n(p.initialContracts)!,
    realizedPnlUsdt: n(p.realizedPnlUsdt)!,
    feesUsdt: n(p.feesUsdt)!,
    netRealizedUsdt: new Decimal(p.realizedPnlUsdt).minus(p.feesUsdt).toFixed(),
    closeReason: p.closeReason,
    closedAt: p.closedAt?.toISOString() ?? null,
    openedAt: p.openedAt.toISOString(),
    orderId: p.openIntentId,
    signal: ev ? { eventId: ev.id, action: ev.action, barOpenAt: ev.barOpenAt.toISOString(), barCloseAt: ev.barCloseAt.toISOString() } : null,
    strategy: strat?.packageId && strat.version !== null && strat.signalGenerator && strat.name ? { packageId: strat.packageId, name: strat.name, version: strat.version, signalGenerator: strat.signalGenerator } : null,
    takeProfitPlan: (() => {
      const snap = p.settingsSnapshot as { takeProfitSide?: 'LONG' | 'SHORT'; block?: { takeProfit?: { mode?: string } } } | null;
      const mode = snap?.block?.takeProfit?.mode;
      return mode ? { side: snap?.takeProfitSide ?? null, mode } : null;
    })(),
    venueSync:
      p.mode === 'LIVE'
        ? {
            positionRef: p.exchangePositionRef,
            liquidationPrice: n(p.exchangeLiquidationPrice),
            fundingUsdt: n(p.exchangeFundingUsdt),
            syncedAt: p.exchangeSyncedAt?.toISOString() ?? null,
            contracts: n(p.exchangeContracts),
            closeState: p.exchangeCloseState,
            flatAt: p.exchangeFlatAt?.toISOString() ?? null,
            pendingContracts: n(p.exchangePendingContracts),
            pendingReason: p.exchangePendingReason,
            verification: positionVerification(p, inst.exchange),
            exposure: positionExposure(p, inst.exchange),
            accounting: positionAccounting(p, inst.exchange)
          }
        : null,
    exitHalt: p.exitHaltedAt ? { at: p.exitHaltedAt.toISOString(), reason: p.exitHaltReason ?? 'EXIT_HALTED', text: exitHaltText(p.exitHaltReason ?? 'EXIT_HALTED') } : null,
    targets: [],
    trailing:
      p.trailingStatus === 'OFF'
        ? null
        : {
            kind: p.trailingKind as TrailingKind,
            status: p.trailingStatus,
            contracts: null,
            basis: p.trailingBasis ?? p.stopBasis,
            distancePct: n(p.trailingDistancePct)!,
            activationPrice: n(p.trailingActivationPrice),
            activatedAt: p.trailingActivatedAt?.toISOString() ?? null,
            watermark: n(p.trailingWatermark),
            level: n(p.trailingStopPrice),
            updatedAt: p.trailingUpdatedAt?.toISOString() ?? null,
            plannedContracts: n(p.trailingPlannedContracts),
            filledContracts: n(p.trailingFilledContracts)!,
            partial:
              p.trailingClosePct === null
                ? null
                : {
                    closePct: n(p.trailingClosePct)!,
                    cycles: p.trailingCycle,
                    cycleExtreme: n(p.trailingCycleExtreme),
                    pendingContracts: n(p.trailingCycleContracts),
                    pendingFilled: n(p.trailingCycleFilled)!,
                    targetClose:
                      p.trailingTargetStatus && p.trailingTargetPrice
                        ? { price: n(p.trailingTargetPrice)!, closePct: n(p.trailingTargetClosePct)!, status: p.trailingTargetStatus, contracts: n(p.trailingTargetContracts), filled: n(p.trailingTargetFilled)! }
                        : null
                  }
          },
    exitPlan: exitPlanOfPosition(p, { exchange: inst.exchange, symbol }),
    exitNotice: p.exitNotice && p.exitNoticeAt ? { text: p.exitNotice, at: p.exitNoticeAt.toISOString() } : null
  };
}

export async function listMyPositions(db: Executor, ownerId: string): Promise<PositionDto[]> {
  const rows = await positionSelect(db).where(eq(positions.ownerId, ownerId)).orderBy(desc(positions.openedAt));
  const targets = await targetsByPosition(db, ownerId, rows.map((r) => r.p.id));
  return rows.map((r) => withTargets(toPosition(r), targets.get(r.p.id) ?? []));
}

export interface FillDto {
  id: string;
  exchangeFillId: string;
  side: string;
  contracts: string;
  price: string;
  feeUsdt: string;
  filledAt: string;
}

const toFill = (f: typeof fills.$inferSelect): FillDto => ({ id: f.id, exchangeFillId: f.exchangeFillId, side: f.side, contracts: n(f.contracts)!, price: n(f.price)!, feeUsdt: n(f.fee)!, filledAt: f.filledAt.toISOString() });

export interface OrderDto {
  id: string;
  clientOrderId: string;
  symbol: string;
  /** Exchange of the order's contract (MEXC or BITUNIX). */
  exchange: string;
  mode: string;
  kind: string;
  side: string;
  state: string;
  stateReason: string | null;
  contracts: string;
  quantity: string;
  expectedPrice: string;
  stopPrice: string;
  stopBasis: string;
  leverage: number;
  marginMode: string;
  reservedUsdt: string;
  createdAt: string;
  submittedAt: string | null;
  resolvedAt: string | null;
  fills: FillDto[];
  positionId: string | null;
  signalEventId: string | null;
  exitReason: string | null;
  filledContracts: string;
  /** Base asset the quantity is counted in (Bitunix quantities are base-asset units, e.g. XAU). */
  base: string;
  /** The exchange's own order ID, once the exchange reported it. */
  exchangeOrderId: string | null;
  /** Unresolved orders: the last reconciliation attempt (job, sync or private push) and what it found. */
  reconcileAttempts: number;
  lastReconcileAt: string | null;
  lastReconcileNote: string | null;
  /** Submit/close job of an unresolved order: DEAD means it will not run again; reconciliation settles it. */
  job: { status: string; attempts: number; maxAttempts: number; lastError: string | null } | null;
}

const UNRESOLVED_ORDER = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'];

async function hydrateOrders(db: Executor, rows: { i: typeof orderIntents.$inferSelect; symbol: string; exchange: string; base: string }[]): Promise<OrderDto[]> {
  const out: OrderDto[] = [];
  for (const { i, symbol, exchange, base } of rows) {
    const fs = await db.select().from(fills).where(eq(fills.intentId, i.id));
    const [pos] = await db.select({ id: positions.id }).from(positions).where(eq(positions.openIntentId, i.id));
    const [job] = UNRESOLVED_ORDER.includes(i.state)
      ? await db
          .select({ status: jobs.status, attempts: jobs.attempts, maxAttempts: jobs.maxAttempts, lastError: jobs.lastError })
          .from(jobs)
          .where(sql`${jobs.payload}->>'intentId' = ${i.id}`)
          .orderBy(desc(jobs.createdAt))
          .limit(1)
      : [];
    out.push({
      id: i.id,
      clientOrderId: i.clientOrderId,
      symbol,
      exchange,
      mode: i.mode,
      kind: i.kind,
      side: i.side,
      state: i.state,
      stateReason: i.stateReason,
      contracts: n(i.contracts)!,
      quantity: n(i.quantity)!,
      expectedPrice: n(i.expectedPrice)!,
      stopPrice: n(i.stopPrice)!,
      stopBasis: i.stopBasis,
      leverage: i.leverage,
      marginMode: i.marginMode,
      reservedUsdt: n(i.reservedUsdt)!,
      createdAt: i.createdAt.toISOString(),
      submittedAt: i.submittedAt?.toISOString() ?? null,
      resolvedAt: i.resolvedAt?.toISOString() ?? null,
      fills: fs.map(toFill),
      positionId: i.kind === 'CLOSE' ? i.positionId : (pos?.id ?? null),
      signalEventId: i.eventId,
      exitReason: i.exitReason,
      filledContracts: n(i.filledContracts)!,
      base,
      exchangeOrderId: i.exchangeOrderId,
      reconcileAttempts: i.reconcileAttempts,
      lastReconcileAt: i.lastReconcileAt?.toISOString() ?? null,
      lastReconcileNote: i.lastReconcileNote,
      job: job ? { status: job.status, attempts: job.attempts, maxAttempts: job.maxAttempts, lastError: job.lastError?.slice(0, 300) ?? null } : null
    });
  }
  return out;
}

const orderSelect = (db: Executor) => db.select({ i: orderIntents, symbol: instruments.symbol, exchange: instruments.exchange, base: instruments.base }).from(orderIntents).innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId));

export async function listMyOrders(db: Executor, ownerId: string, limit = 100): Promise<OrderDto[]> {
  return hydrateOrders(db, await orderSelect(db).where(eq(orderIntents.ownerId, ownerId)).orderBy(desc(orderIntents.createdAt)).limit(limit));
}

export async function getMyOrder(db: Executor, ownerId: string, id: string): Promise<OrderDto | undefined> {
  if (!UUID.test(id)) return undefined;
  const [o] = await hydrateOrders(db, await orderSelect(db).where(and(eq(orderIntents.id, id), eq(orderIntents.ownerId, ownerId))));
  return o;
}

export interface LedgerDto {
  id: string;
  kind: string;
  bucket: string;
  amountUsdt: string;
  refType: string;
  refId: string;
  memo: string | null;
  at: string;
}

export async function listMyLedger(db: Executor, ownerId: string, limit = 200): Promise<LedgerDto[]> {
  const rows = await db.select().from(ledgerEntries).where(eq(ledgerEntries.ownerId, ownerId)).orderBy(desc(ledgerEntries.createdAt)).limit(limit);
  return rows.map((l) => ({ id: l.id, kind: l.kind, bucket: l.bucket, amountUsdt: n(l.amount)!, refType: l.refType, refId: l.refId, memo: l.memo, at: l.createdAt.toISOString() }));
}

export interface ExitDto {
  id: string;
  reason: string;
  contracts: string;
  price: string;
  feeUsdt: string;
  realizedPnlUsdt: string;
  marginReleasedUsdt: string;
  remainingContracts: string;
  orderId: string | null;
  exchangeFillId: string;
  filledAt: string;
  /** Signal that caused this exit (signal or reversal close), if any. */
  signalEventId: string | null;
}

/** A TradingView signal linked to this position (its opening signal, or a closing one). */
export interface LinkedSignalDto {
  eventId: string;
  role: 'OPEN' | 'CLOSE';
  action: string;
  /** The TradingView indicator of the strategy this signal was routed to. */
  signalGenerator: SignalGenerator;
  interval: string;
  source: string;
  referencePrice: string;
  barCloseAt: string;
  receivedAt: string;
}

export interface ReversalDto {
  /** ENTRY_APPROVED (opposite position opened), SKIPPED (an entry rule blocked it) or PENDING. */
  status: 'ENTRY_APPROVED' | 'SKIPPED' | 'PENDING';
  reason: string | null;
  reasonText: string | null;
  side: string;
  positionId: string | null;
  orderState: string | null;
}

export interface TradeDetailDto extends PositionDto {
  order: OrderDto;
  exits: ExitDto[];
  closeOrders: OrderDto[];
  ledger: LedgerDto[];
  /** STR-06, on a position closed to reverse: what happened to the opening leg. */
  reversal: ReversalDto | null;
  /** On a position opened by a reversal: the position it replaced. */
  reversedFromPositionId: string | null;
  /** Price data the entry was evaluated on. Fills are always simulated (Paper). */
  /** Price data the entry was evaluated on; `execution` says where it filled (Paper simulator or the Live exchange). */
  marketData: { source: MarketSource; label: string; quoteAsOf: string | null; emaSource: string | null; execution: 'PAPER_SIMULATOR' | 'LIVE_EXCHANGE' };
  /**
   * How the entry and the take-profit targets actually execute, from TrendPilot's order records:
   * the entry outcome (maker limit, market fallback, mixed, market) with the fee source, and per
   * target the exchange state of its closing limit (pending only once the exchange accepted it).
   */
  execution: { entry: EntryOutcomeDto | null; takeProfit: TakeProfitLegsDto | null };
  /** REP-02 simulated funding booked to this position, one row per settlement. */
  funding: FundingDto[];
  fundingUsdt: string;
  /** REP-03: gross realized − all fees + booked funding. */
  netRealizedWithFundingUsdt: string;
  /** Signals that opened or closed (part of) this position. */
  signals: LinkedSignalDto[];
}

export interface FundingDto {
  settledAt: string;
  rate: string;
  contracts: string;
  markPrice: string;
  notionalUsdt: string;
  amountUsdt: string;
  source: string;
}

async function reversalOf(db: Executor, ownerId: string, pos: PositionDto): Promise<ReversalDto | null> {
  if (pos.closeReason !== 'REVERSAL_CLOSE') return null;
  const [d] = await db
    .select({ d: signalDecisions, intentState: orderIntents.state, positionId: positions.id })
    .from(signalDecisions)
    .leftJoin(orderIntents, eq(orderIntents.decisionId, signalDecisions.id))
    .leftJoin(positions, eq(positions.openIntentId, orderIntents.id))
    .where(and(eq(signalDecisions.ownerId, ownerId), eq(signalDecisions.step, 'ENTRY_V1'), sql`${signalDecisions.detail}->>'fromPositionId' = ${pos.id}`));
  const side = pos.side === 'LONG' ? 'SHORT' : 'LONG';
  if (!d) return { status: 'PENDING', reason: null, reasonText: 'The opening leg is evaluated after the close is confirmed.', side, positionId: null, orderState: null };
  const detail = d.d.detail as { reasonText?: string | null };
  return { status: d.d.status as 'ENTRY_APPROVED' | 'SKIPPED', reason: d.d.reason, reasonText: detail.reasonText ?? null, side, positionId: d.positionId, orderState: d.intentState };
}

/** UI-04 trade detail: position, its opening order and fills, and the ledger rows it caused. */
export async function getMyTrade(db: Executor, ownerId: string, positionId: string): Promise<TradeDetailDto | undefined> {
  if (!UUID.test(positionId)) return undefined;
  const [row] = await positionSelect(db).where(and(eq(positions.id, positionId), eq(positions.ownerId, ownerId)));
  if (!row) return undefined;
  const pos = toPosition(row);
  const order = (await getMyOrder(db, ownerId, pos.orderId))!;
  const exitRows = await db.select().from(positionExits).where(and(eq(positionExits.positionId, pos.id), eq(positionExits.ownerId, ownerId))).orderBy(positionExits.filledAt);
  const exits = exitRows.map((x) => ({
    id: x.id,
    reason: x.reason,
    contracts: n(x.contracts)!,
    price: n(x.price)!,
    feeUsdt: n(x.fee)!,
    realizedPnlUsdt: n(x.realizedPnl)!,
    marginReleasedUsdt: n(x.marginReleased)!,
    remainingContracts: n(x.remainingContracts)!,
    orderId: x.intentId,
    exchangeFillId: x.exchangeFillId,
    filledAt: x.filledAt.toISOString(),
    signalEventId: null as string | null
  }));
  const closeOrders = await hydrateOrders(db, await orderSelect(db).where(and(eq(orderIntents.positionId, pos.id), eq(orderIntents.ownerId, ownerId))).orderBy(orderIntents.createdAt));
  for (const x of exits) x.signalEventId = closeOrders.find((o) => o.id === x.orderId)?.signalEventId ?? null;
  // Event IDs come from this owner's own orders only, so no other investor's data is reachable.
  const linked = [
    ...(order.signalEventId ? [{ id: order.signalEventId, role: 'OPEN' as const }] : []),
    ...closeOrders.filter((o) => o.signalEventId).map((o) => ({ id: o.signalEventId!, role: 'CLOSE' as const }))
  ];
  const eventRows = linked.length ? await db.select().from(signalEvents).where(inArray(signalEvents.id, [...new Set(linked.map((l) => l.id))])) : [];
  const signals: LinkedSignalDto[] = linked.flatMap((l) => {
    const e = eventRows.find((r) => r.id === l.id);
    return e
      ? [{ eventId: e.id, role: l.role, action: e.action, signalGenerator: e.signalGenerator, interval: e.interval, source: `${e.sourceExchange}:${e.sourceSymbol}`, referencePrice: n(e.referencePrice)!, barCloseAt: e.barCloseAt.toISOString(), receivedAt: e.receivedAt.toISOString() }]
      : [];
  });
  const refs = new Set([order.id, ...order.fills.map((f) => f.exchangeFillId), ...exits.map((x) => x.exchangeFillId)]);
  const ledger = (await listMyLedger(db, ownerId)).filter((l) => refs.has(l.refId) || l.refId.startsWith(`funding:${pos.id}:`));
  const targets = (await targetsByPosition(db, ownerId, [pos.id])).get(pos.id) ?? [];
  const [openDecision] = await db
    .select({ detail: signalDecisions.detail })
    .from(orderIntents)
    .innerJoin(signalDecisions, eq(signalDecisions.id, orderIntents.decisionId))
    .where(and(eq(orderIntents.id, pos.orderId), eq(orderIntents.ownerId, ownerId)));
  const openDetail = openDecision?.detail as { fromPositionId?: string; checks?: { quote?: { source?: string; asOf?: string }; ema?: { source?: string | null } } } | undefined;
  const reversedFromPositionId = openDetail?.fromPositionId ?? null;
  // Decisions made before Step 8 carry no source: those were always fixtures.
  const recorded = openDetail?.checks?.quote?.source;
  const source: MarketSource = recorded === 'MEXC_PUBLIC' || recorded === 'BITUNIX_PUBLIC' ? recorded : 'FIXTURE';
  const marketData = { source, label: marketSourceLabel(source), quoteAsOf: openDetail?.checks?.quote?.asOf ?? null, emaSource: openDetail?.checks?.ema?.source ?? null, execution: pos.mode === 'LIVE' ? ('LIVE_EXCHANGE' as const) : ('PAPER_SIMULATOR' as const) };
  const execution = { entry: await entryOutcomeFor(db, ownerId, pos.orderId), takeProfit: await takeProfitLegsFor(db, ownerId, pos.id) };
  const fundingRows = await db.select().from(paperFunding).where(and(eq(paperFunding.positionId, pos.id), eq(paperFunding.ownerId, ownerId))).orderBy(asc(paperFunding.settledAt));
  const funding = fundingRows.map((f) => ({ settledAt: f.settledAt.toISOString(), rate: n(f.rate)!, contracts: n(f.contracts)!, markPrice: n(f.markPrice)!, notionalUsdt: n(f.notional)!, amountUsdt: n(f.amount)!, source: f.source }));
  const fundingUsdt = fundingRows.reduce((t, f) => t.plus(f.amount), new Decimal(0)).toFixed();
  const netRealizedWithFundingUsdt = new Decimal(pos.netRealizedUsdt).plus(fundingUsdt).toFixed();
  return { ...withTargets(pos, targets), order, exits, closeOrders, ledger, reversal: await reversalOf(db, ownerId, pos), reversedFromPositionId, marketData, execution, funding, fundingUsdt, netRealizedWithFundingUsdt, signals };
}

/** GET /v1/me/commands/{id}: status of a close command the investor submitted (owner-scoped). */
/**
 * What happened to a close request, in the investor's terms. Derived only from recorded evidence:
 * QUEUED (nothing sent yet), SENT (sent, awaiting the exchange), PARTIAL, UNCERTAIN (no answer we can
 * rely on yet: never treated as flat, never resent blindly), REJECTED (nothing executed), FILLED (this
 * order executed; the position still holds the rest) and CONFIRMED_FLAT (closed by confirmed fills).
 */
export type CloseOutcomePhase = 'QUEUED' | 'SENT' | 'PARTIAL' | 'UNCERTAIN' | 'REJECTED' | 'FILLED' | 'CONFIRMED_FLAT';

/** Seconds after sending before an unconfirmed close is shown as uncertain. */
export const CLOSE_UNCERTAIN_AFTER_MS = 120_000;

/** Rejections decided by TrendPilot's own pre-send checks: no order reached the exchange. */
const REFUSED_BEFORE_SEND = /^(CLOSE_POSITION_MISMATCH|REDUCE_ONLY_NO_POSITION|POSITION_MODE_MISMATCH|CAPABILITY_UNVERIFIED|CLOSE_QTY_RESERVED|CLIENT_ORDER_ID_TOO_LONG|LIVE_|NOT_SENT)/;

export function closeOutcome(
  o: Pick<OrderDto, 'state' | 'stateReason' | 'contracts' | 'filledContracts' | 'submittedAt' | 'exchangeOrderId' | 'clientOrderId' | 'job'>,
  position: { status: string; exchangeCloseState: string | null } | null,
  now: Date = new Date()
): { phase: CloseOutcomePhase; message: string; sentToExchange: boolean | null; retryAllowed: boolean } {
  const filled = Number(o.filledContracts || '0');
  const sentAgo = o.submittedAt ? now.getTime() - new Date(o.submittedAt).getTime() : 0;
  const ref = `Reference ${o.clientOrderId}${o.exchangeOrderId ? `, exchange order ${o.exchangeOrderId}` : ''}.`;
  if (o.state === 'FILLED') {
    if (position && position.status !== 'OPEN')
      return { phase: 'CONFIRMED_FLAT', sentToExchange: true, retryAllowed: false, message: position.exchangeCloseState === 'FILLS_PENDING' ? `Closed. The exchange confirmed the position is flat; final price and fees are added when the exchange lists the fills. ${ref}` : `Closed: the exchange confirmed the fill. ${ref}` };
    return { phase: 'FILLED', sentToExchange: true, retryAllowed: true, message: `The close order filled ${o.filledContracts}; the position still holds the rest. ${ref}` };
  }
  if (o.state === 'REJECTED' || o.state === 'CANCELLED' || o.state === 'EXPIRED') {
    const before = REFUSED_BEFORE_SEND.test(o.stateReason ?? '') && !o.exchangeOrderId;
    const why = o.stateReason ?? o.state;
    const hint = /^CLOSE_POSITION_MISMATCH:AMBIGUOUS/.test(why)
      ? ' The exchange holds more than one position on this side, so TrendPilot cannot tell which one is this trade. Nothing was closed. Contact support; do not repeat the request.'
      : /^REDUCE_ONLY_NO_POSITION/.test(why)
        ? ' The exchange shows no open position for this trade (it may already be closed on the exchange). TrendPilot updates it from the exchange records.'
        : before
          ? ' Nothing was sent to the exchange.'
          : ' The exchange did not execute it.';
    return { phase: filled > 0 ? 'PARTIAL' : 'REJECTED', sentToExchange: before ? false : o.exchangeOrderId ? true : null, retryAllowed: !/^CLOSE_POSITION_MISMATCH|^REDUCE_ONLY_NO_POSITION/.test(why), message: `Close not completed: ${why}.${hint} ${ref}` };
  }
  if (o.state === 'INTENT') return { phase: 'QUEUED', sentToExchange: false, retryAllowed: false, message: `Close queued; it is sent to the exchange within seconds. ${ref}` };
  if (o.state === 'PARTIALLY_FILLED' || filled > 0) return { phase: 'PARTIAL', sentToExchange: true, retryAllowed: false, message: `Partly filled: ${o.filledContracts} of ${o.contracts}. Waiting for the rest. ${ref}` };
  if (o.state === 'UNKNOWN' || o.job?.status === 'DEAD' || sentAgo > CLOSE_UNCERTAIN_AFTER_MS)
    return { phase: 'UNCERTAIN', sentToExchange: null, retryAllowed: false, message: `Not confirmed yet: TrendPilot has no reliable answer from the exchange and is checking its records. It is not treated as closed and not sent again. ${ref}` };
  return { phase: 'SENT', sentToExchange: true, retryAllowed: false, message: `Sent to the exchange; waiting for confirmation. ${ref}` };
}

export async function getMyCommand(db: Executor, ownerId: string, id: string, now: Date = new Date()) {
  const o = await getMyOrder(db, ownerId, id);
  if (!o || o.kind !== 'CLOSE') return undefined;
  const [pos] = o.positionId ? await db.select({ status: positions.status, exchangeCloseState: positions.exchangeCloseState }).from(positions).where(and(eq(positions.id, o.positionId), eq(positions.ownerId, ownerId))) : [];
  return {
    id: o.id,
    kind: 'POSITION_CLOSE',
    state: o.state,
    stateReason: o.stateReason,
    positionId: o.positionId,
    exitReason: o.exitReason,
    requestedContracts: o.contracts,
    filledContracts: o.filledContracts,
    fills: o.fills,
    createdAt: o.createdAt,
    resolvedAt: o.resolvedAt,
    reference: o.clientOrderId,
    exchangeOrderId: o.exchangeOrderId,
    outcome: closeOutcome(o, pos ?? null, now)
  };
}
