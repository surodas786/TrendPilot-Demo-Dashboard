import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { Decimal, realizedPnl, type ExitReason } from '@trendpilot/domain';
import type { Db } from '../client';
import { book } from '../paper/accounts';
import { recordExitFill } from '../paper/exits';
import { recordAudit } from '../repos/audit';
import { exchangeAccountEvents, exchangePositions, fills, instruments, orderIntents, paperAccounts, positionExits, positions, positionTargets, venueOrders } from '../schema';
import { bookTakeProfitTrades, scheduleTakeProfitSync, wantsLimitTakeProfit } from './takeProfitLimits';
import { isTrendPilotClientId, readHistoryPositions, readHistoryTrades, readPendingPositions, type BitunixHistoryPosition, type BitunixTrade } from './bitunixAccount';
import { bitunixVenue } from './bitunixOrders';
import { BitunixPrivateError, type BitunixRequester } from './bitunixPrivate';
import type { ConnectionRow } from './liveMode';
import { INFLIGHT_CLOSE_GRACE_MS } from './liveSync';

/**
 * Links the Step 2 Bitunix position mirror to TrendPilot's Live positions (Step 4), by exchange
 * connection and Bitunix positionId. When Bitunix holds less of a leg than TrendPilot (a manual
 * close on Bitunix, a partial close, the exchange stop executing, a liquidation), the difference is
 * booked from Bitunix's own fills for that position:
 *  - each closing Bitunix order becomes one exit fill keyed `bitunix:<orderId>` — the same key
 *    TrendPilot's own close orders use, so a close is booked exactly once whichever path sees it;
 *  - a FULL close is recorded only when the mirror says CLOSED, which itself needs Bitunix's
 *    position history (a tpsl trigger, a missing row or a CLOSE push never closes anything);
 *  - fills not listed yet leave the difference pending; nothing is estimated.
 * After a partial close the remaining quantity's protection is resized/verified through the
 * Bitunix venue (read-only here): a whole-leg TP/SL follows the leg; a fixed-quantity TP/SL cannot
 * be modified in this release and leaves the position UNPROTECTED (existing recovery policy).
 */

export interface BitunixPositionLink {
  positionId: string;
  exchangePositionId: string;
  symbol: string;
  side: string;
  /**
   * FULL_FILLS_PENDING: Bitunix's position history confirms the leg closed but its closing fills are
   * not listed yet: the position is Closed with price, fee and P&L pending (never estimated).
   * FILLS_BACKFILLED: those fills were booked on a later run. LINKED: a fresh position without its
   * Bitunix positionId was tied to the leg its opening order's trades went into.
   * ANOMALY: a state the sync does not repair on its own (unlinked older position, OPEN with zero
   * contracts); reported for the operator (ops:position-recovery), nothing changed.
   */
  result: 'IN_SYNC' | 'PARTIAL' | 'FULL' | 'FILLS_PENDING' | 'FULL_FILLS_PENDING' | 'FILLS_BACKFILLED' | 'LINKED' | 'FINALIZED' | 'ANOMALY' | 'SKIPPED';
  booked: { fillId: string; contracts: string; reason: ExitReason }[];
  pendingContracts?: string;
  protection?: { kind: 'WHOLE_LEG' | 'FIXED_QTY' | 'NONE'; status: string; stopContracts: string | null; note?: string };
  reason?: string;
}

const D = (v: Decimal.Value) => new Decimal(v);

/** Read-only Bitunix venue for position reads and protection checks (any order call is refused). */
function readOnlyVenue(db: Db, r: BitunixRequester) {
  return bitunixVenue({
    requester: {
      get: (path, params) => r.get(path, params),
      post: async () => {
        throw new BitunixPrivateError('the reconciliation path never places orders', 'REFUSED');
      }
    },
    contractFor: async (instrumentId) => {
      const [i] = await db.select().from(instruments).where(eq(instruments.id, instrumentId));
      if (!i) throw new Error(`instrument ${instrumentId} not found`);
      return { symbol: i.exchangeSymbol, qtyStep: i.qtyStep, minQty: i.minQty, maxQty: i.maxQty, priceTick: i.priceTick, takerFeeRate: i.takerFeeRate };
    },
    confirm: { attempts: 1, delayMs: 0 }
  });
}

/**
 * Closed Bitunix positions whose history was confirmed after TrendPilot closed them: the position's
 * funding total and settled figures as Bitunix's history reports them (once, idempotently).
 */
async function backfillClosedFacts(db: Db, conn: ConnectionRow, now: Date): Promise<void> {
  const rows = await db
    .select({ id: positions.id, fundingNow: positions.exchangeFundingUsdt, m: exchangePositions })
    .from(positions)
    .innerJoin(paperAccounts, eq(paperAccounts.id, positions.paperAccountId))
    .innerJoin(exchangePositions, and(eq(exchangePositions.connectionId, conn.id), eq(exchangePositions.exchangePositionId, positions.exchangePositionRef)))
    .where(and(eq(positions.ownerId, conn.ownerId), eq(positions.mode, 'LIVE'), eq(positions.status, 'CLOSED'), eq(paperAccounts.exchange, 'BITUNIX'), eq(exchangePositions.status, 'CLOSED'), isNull(positions.exchangeSyncedAt)));
  for (const r of rows) {
    await db
      .update(positions)
      .set({ exchangeFundingUsdt: r.m.settledFunding ?? r.m.reportedFunding, exchangeContracts: '0', exchangeLiquidationPrice: null, exchangeSyncedAt: now, updatedAt: sql`now()` })
      .where(eq(positions.id, r.id));
  }
}

export interface OrderGroup {
  orderId: string;
  clientId: string | null;
  qty: Decimal;
  notional: Decimal;
  fee: Decimal;
  feeKnown: boolean;
  realized: Decimal;
  reduceOnly: boolean;
  at: number;
}

export function groupByOrder(trades: BitunixTrade[]): OrderGroup[] {
  const m = new Map<string, OrderGroup>();
  const seen = new Set<string>();
  for (const t of trades) {
    // Each trade counts once, even if a caller passes overlapping reads.
    if (seen.has(t.tradeId)) continue;
    seen.add(t.tradeId);
    const g = m.get(t.orderId) ?? { orderId: t.orderId, clientId: t.clientId, qty: D(0), notional: D(0), fee: D(0), feeKnown: true, realized: D(0), reduceOnly: false, at: 0 };
    if (t.reduceOnly) g.reduceOnly = true;
    g.qty = g.qty.plus(t.qty);
    g.notional = g.notional.plus(D(t.qty).times(t.price));
    if (t.fee === null) g.feeKnown = false;
    else g.fee = g.fee.plus(t.fee);
    g.realized = g.realized.plus(t.realizedPNL ?? 0);
    g.at = Math.max(g.at, t.ctimeMs ?? 0);
    m.set(t.orderId, g);
  }
  return [...m.values()].sort((a, b) => a.at - b.at || a.orderId.localeCompare(b.orderId));
}

/** A position without its Bitunix positionId is linked automatically only this soon after opening. */
export const BITUNIX_LATE_LINK_MS = 60 * 60_000;

export interface LegAttribution {
  /** The Bitunix leg the position's opening order(s) went into, proven by trade history; null if not proven. */
  exchangePositionId: string | null;
  openingOrderIds: string[];
  candidates: { exchangePositionId: string; status: string; qty: string; holdsOpeningOrder: boolean | null }[];
  reason: string;
}

/**
 * Which Bitunix leg a TrendPilot position belongs to, from evidence only: the position's booked
 * opening fills (`bitunix:<orderId>`) and Bitunix's trade history filtered by each candidate leg's
 * positionId (same connection, symbol and side, opened around the position). Exactly one leg must
 * list the opening order; otherwise nothing is linked. Read-only.
 */
export async function attributeOpeningLeg(db: Db, conn: Pick<ConnectionRow, 'id' | 'ownerId'>, r: BitunixRequester, p: typeof positions.$inferSelect): Promise<LegAttribution> {
  const [inst] = await db.select({ symbol: instruments.exchangeSymbol }).from(instruments).where(eq(instruments.id, p.instrumentId));
  const openingOrderIds = (await db.select({ id: fills.exchangeFillId }).from(fills).where(and(eq(fills.intentId, p.openIntentId), eq(fills.paperAccountId, p.paperAccountId))))
    .map((f) => f.id.replace(/^bitunix:/, ''))
    .filter((id) => /^\d+$/.test(id));
  const none = (reason: string, candidates: LegAttribution['candidates'] = []): LegAttribution => ({ exchangePositionId: null, openingOrderIds, candidates, reason });
  if (!inst?.symbol) return none('instrument has no Bitunix symbol');
  if (!openingOrderIds.length) return none('no booked Bitunix opening fill for this position');
  const since = p.openedAt.getTime() - 5 * 60_000;
  const mirrors = (await db.select().from(exchangePositions).where(and(eq(exchangePositions.connectionId, conn.id), eq(exchangePositions.symbol, inst.symbol), eq(exchangePositions.side, p.side)))).filter(
    (m) => m.status !== 'DETACHED' && (!m.openedAt || m.openedAt.getTime() >= since)
  );
  // Candidates: legs the mirror knows, plus legs Bitunix lists now or in its position history for this
  // symbol and side (a leg can open and close between two snapshots and never reach the mirror).
  const pool = new Map<string, { status: string; qty: string }>(mirrors.map((m) => [m.exchangePositionId, { status: m.status, qty: m.qty }]));
  for (const l of (await readPendingPositions(r, { symbol: inst.symbol })).items) if (l.side === p.side && !pool.has(l.positionId)) pool.set(l.positionId, { status: 'OPEN', qty: l.qty });
  for (const h of (await readHistoryPositions(r, { symbol: inst.symbol }, { maxPages: 5 })).items)
    if (h.side === p.side && !pool.has(h.positionId) && (h.mtimeMs === null || h.mtimeMs >= since)) pool.set(h.positionId, { status: 'CLOSED', qty: '0' });
  const candidates: LegAttribution['candidates'] = [];
  for (const [id, m] of pool) {
    const t = (await readHistoryTrades(r, { positionId: id, startTime: since }, { maxPages: 10 })).items;
    candidates.push({ exchangePositionId: id, status: m.status, qty: m.qty, holdsOpeningOrder: t.length ? t.some((x) => openingOrderIds.includes(x.orderId)) : null });
  }
  const proven = candidates.filter((c) => c.holdsOpeningOrder === true);
  if (proven.length === 1) return { exchangePositionId: proven[0]!.exchangePositionId, openingOrderIds, candidates, reason: `opening order ${openingOrderIds.join(', ')} is listed in the trades of Bitunix position ${proven[0]!.exchangePositionId}` };
  return none(proven.length > 1 ? `${proven.length} legs list the opening order` : `no ${p.side} leg on ${inst.symbol} lists opening order ${openingOrderIds.join(', ')} yet (${candidates.length} candidate(s))`, candidates);
}

/** Closes a position whose leg Bitunix's history confirms closed, while the closing fills are not listed yet. */
async function closeFlatFillsPending(db: Db, p: typeof positions.$inferSelect, reason: ExitReason, flatAt: Date, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select().from(positions).where(eq(positions.id, p.id)).for('update');
    if (!locked || locked.status !== 'OPEN') return false;
    await book(tx, { id: locked.paperAccountId, ownerId: locked.ownerId }, [
      { kind: 'POSITION_MARGIN_RELEASE', bucket: 'POSITION_MARGIN', amount: D(locked.marginUsdt).neg().toFixed(), refType: 'position', refId: `exchange-flat:${locked.id}`, memo: 'Margin released: closed on Bitunix (fill details pending)' }
    ]);
    await tx
      .update(positions)
      .set({
        status: 'CLOSED',
        closeReason: reason,
        closedAt: flatAt,
        contracts: '0',
        quantity: '0',
        marginUsdt: '0',
        stopContracts: '0',
        protectionStatus: 'PENDING',
        protectionVerifiedAt: now,
        exchangeContracts: '0',
        exchangeCloseState: 'FILLS_PENDING',
        exchangePendingContracts: locked.contracts,
        exchangePendingReason: 'Bitunix position history confirms the close; its closing fills are not listed in trade history yet',
        exchangeFlatAt: flatAt,
        exchangeSyncedAt: now,
        updatedAt: sql`now()`
      })
      .where(eq(positions.id, locked.id));
    await tx.update(positionTargets).set({ status: 'CANCELLED', updatedAt: sql`now()` }).where(and(eq(positionTargets.positionId, locked.id), ne(positionTargets.status, 'DONE')));
    return true;
  });
}

/**
 * Positions closed with fills pending: Bitunix's closing fills for the leg, once listed, are booked
 * (price, exchange fee, Bitunix's realized P&L) without changing quantity or margin again.
 */
/** Fills-pending checks: every sync for the first 30 min after the exchange confirmed flat, then every 10 min (alerted as FILLS_PENDING_STALE). */
export const FILLS_PENDING_FAST_MS = 30 * 60_000;
export const FILLS_PENDING_SLOW_EVERY_MS = 10 * 60_000;

async function backfillPendingFills(db: Db, conn: ConnectionRow, r: BitunixRequester, out: BitunixPositionLink[], now: Date): Promise<void> {
  const rows = await db
    .select({ p: positions, symbol: instruments.exchangeSymbol })
    .from(positions)
    .innerJoin(paperAccounts, eq(paperAccounts.id, positions.paperAccountId))
    .innerJoin(instruments, eq(instruments.id, positions.instrumentId))
    .where(and(eq(positions.ownerId, conn.ownerId), eq(positions.mode, 'LIVE'), eq(positions.status, 'CLOSED'), eq(paperAccounts.exchange, 'BITUNIX'), eq(positions.exchangeCloseState, 'FILLS_PENDING'), isNotNull(positions.exchangePositionRef)));
  for (const { p, symbol } of rows) {
    const ref = p.exchangePositionRef!;
    // Bounded pacing: state lives in the row (exchangeFlatAt, exchangeSyncedAt), so it survives restarts.
    const flatFor = now.getTime() - (p.exchangeFlatAt ?? p.closedAt ?? now).getTime();
    if (flatFor > FILLS_PENDING_FAST_MS && p.exchangeSyncedAt && now.getTime() - p.exchangeSyncedAt.getTime() < FILLS_PENDING_SLOW_EVERY_MS) continue;
    let trades: BitunixTrade[];
    try {
      trades = (await readHistoryTrades(r, { positionId: ref, startTime: p.openedAt.getTime() - 60_000 }, { maxPages: 10 })).items;
    } catch (e) {
      // A failed read is never evidence of anything: the position stays fills-pending, retried later.
      await db.update(positions).set({ exchangePendingReason: `${now.toISOString()} Bitunix trade history read failed: ${(e as Error).message}`.slice(0, 300), exchangeSyncedAt: now, updatedAt: sql`now()` }).where(eq(positions.id, p.id));
      continue;
    }
    const opening = new Set((await db.select({ id: fills.exchangeFillId }).from(fills).where(eq(fills.paperAccountId, p.paperAccountId))).map((f) => f.id));
    const groups = groupByOrder(trades).filter((g) => !opening.has(`bitunix:${g.orderId}`) && (!g.realized.isZero() || g.reduceOnly));
    let booked = 0;
    for (const g of groups) {
      const fillId = `bitunix:${g.orderId}`;
      const own = isTrendPilotClientId(g.clientId) && g.clientId ? (await db.select({ reason: orderIntents.exitReason, id: orderIntents.id }).from(orderIntents).where(and(eq(orderIntents.clientOrderId, g.clientId), eq(orderIntents.ownerId, p.ownerId))))[0] : undefined;
      const ok = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(positions).where(eq(positions.id, p.id)).for('update');
        if (!locked || locked.exchangeCloseState !== 'FILLS_PENDING') return false;
        const left = D(locked.exchangePendingContracts ?? '0');
        const qty = Decimal.min(g.qty, left);
        if (qty.lte(0) || !g.feeKnown) return false;
        const price = g.notional.div(g.qty).toDecimalPlaces(12).toFixed();
        const [inst] = await tx.select({ multiplier: instruments.contractMultiplier }).from(instruments).where(eq(instruments.id, locked.instrumentId));
        const pnl = !g.realized.isZero() && qty.eq(g.qty) ? g.realized.toFixed() : realizedPnl(locked.side as 'LONG' | 'SHORT', locked.avgEntryPrice, price, qty.toFixed(), inst!.multiplier);
        const fee = qty.eq(g.qty) ? g.fee.toDecimalPlaces(8).toFixed() : g.fee.times(qty).div(g.qty).toDecimalPlaces(8).toFixed();
        const [exit] = await tx
          .insert(positionExits)
          .values({ ownerId: locked.ownerId, paperAccountId: locked.paperAccountId, positionId: locked.id, intentId: own?.id ?? null, reason: (own?.reason as ExitReason | undefined) ?? (locked.closeReason as ExitReason), exchangeFillId: fillId, contracts: qty.toFixed(), price, fee, realizedPnl: pnl, marginReleased: '0', remainingContracts: '0', filledAt: new Date(g.at) })
          .onConflictDoNothing({ target: [positionExits.paperAccountId, positionExits.exchangeFillId] })
          .returning({ id: positionExits.id });
        if (!exit) return false;
        await book(tx, { id: locked.paperAccountId, ownerId: locked.ownerId }, [
          { kind: 'REALIZED_PNL', bucket: 'WALLET', amount: pnl, refType: 'fill', refId: fillId, memo: `Realized P&L (${locked.closeReason ?? 'EXTERNAL_CLOSE'}, backfilled from Bitunix)` },
          { kind: 'TRADING_FEE', bucket: 'WALLET', amount: D(fee).neg().toFixed(), refType: 'fill', refId: fillId, memo: 'Bitunix fee (exit, backfilled)' }
        ]);
        const rest = left.minus(qty);
        await tx
          .update(positions)
          .set({
            realizedPnlUsdt: D(locked.realizedPnlUsdt).plus(pnl).toFixed(),
            feesUsdt: D(locked.feesUsdt).plus(fee).toFixed(),
            exchangePendingContracts: rest.lte(0) ? null : rest.toFixed(),
            exchangePendingReason: rest.lte(0) ? null : locked.exchangePendingReason,
            ...(rest.lte(0) ? { exchangeCloseState: null, closedAt: new Date(g.at) } : {}),
            updatedAt: sql`now()`
          })
          .where(eq(positions.id, locked.id));
        return true;
      });
      if (ok) booked += 1;
    }
    if (booked) out.push({ positionId: p.id, exchangePositionId: ref, symbol: symbol ?? '', side: p.side, result: 'FILLS_BACKFILLED', booked: [] });
    else {
      const unbooked = groups.filter((g) => !g.feeKnown).length;
      await db
        .update(positions)
        .set({ exchangePendingReason: `${now.toISOString()} checked leg ${ref}: Bitunix lists ${trades.length} trade(s), ${groups.length} unbooked closing order(s)${unbooked ? `, ${unbooked} without a reported fee yet` : ''}; ${p.exchangePendingContracts ?? '?'} still awaiting fills`.slice(0, 300), exchangeSyncedAt: now, updatedAt: sql`now()` })
        .where(and(eq(positions.id, p.id), eq(positions.exchangeCloseState, 'FILLS_PENDING')));
    }
  }
}

/**
 * Closes an OPEN position whose whole quantity was already closed by booked, exchange-confirmed fills
 * (contracts 0), once the caller has authoritative confirmation that the exchange leg is flat.
 * Accounting is taken from the booked exits as they are; nothing is estimated. Margin still reserved
 * (none in the 7 Dec case) is released once (ledger key `finalize:<id>`). Idempotent: a second call
 * finds the position closed and changes nothing.
 */
export async function finalizeFlatZeroQuantity(db: Db, positionId: string, now: Date, o: { actor: string | null; correlationId: string; evidence: string }): Promise<{ finalized: boolean; note: string }> {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(positions).where(eq(positions.id, positionId)).for('update');
    if (!p || p.status !== 'OPEN') return { finalized: false, note: 'already closed' };
    if (!D(p.contracts).isZero()) return { finalized: false, note: `still manages ${p.contracts}` };
    const exits = await tx.select().from(positionExits).where(eq(positionExits.positionId, p.id)).orderBy(sql`${positionExits.filledAt} asc`);
    const closed = exits.reduce((t, e) => t.plus(e.contracts), D(0));
    const last = exits[exits.length - 1];
    if (!last || !D(last.remainingContracts).isZero() || !closed.eq(p.initialContracts))
      return { finalized: false, note: `ZERO_CONTRACTS_OPEN: booked exits cover ${closed.toFixed()} of ${p.initialContracts}; not finalized — operator recovery (ops:position-recovery)` };
    const busy = await tx.select({ id: orderIntents.id }).from(orderIntents).where(and(eq(orderIntents.positionId, p.id), inArray(orderIntents.state, ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'])));
    if (busy.length) return { finalized: false, note: `ZERO_CONTRACTS_OPEN: order ${busy[0]!.id} still unresolved; finalization waits` };
    if (D(p.marginUsdt).gt(0))
      await book(tx, { id: p.paperAccountId, ownerId: p.ownerId }, [{ kind: 'POSITION_MARGIN_RELEASE', bucket: 'POSITION_MARGIN', amount: D(p.marginUsdt).neg().toFixed(), refType: 'position', refId: `finalize:${p.id}`, memo: 'Margin released: position finalized (quantity closed by confirmed fills, exchange flat)' }]);
    await tx
      .update(positions)
      .set({ status: 'CLOSED', closeReason: last.reason, closedAt: last.filledAt, marginUsdt: '0', stopContracts: '0', protectionStatus: 'PENDING', protectionVerifiedAt: now, exchangeContracts: '0', exchangeFlatAt: p.exchangeFlatAt ?? now, exchangeSyncedAt: now, updatedAt: sql`now()` })
      .where(eq(positions.id, p.id));
    await tx.update(positionTargets).set({ status: 'CANCELLED', updatedAt: sql`now()` }).where(and(eq(positionTargets.positionId, p.id), ne(positionTargets.status, 'DONE')));
    const note = `finalized: Closed (${last.reason} at ${last.filledAt.toISOString()}) from ${exits.length} booked exit fill(s) for ${closed.toFixed()}; ${o.evidence}`;
    await recordAudit(tx, { actorUserId: o.actor, action: 'POSITION_FINALIZE_EXCHANGE_FLAT', targetType: 'position', targetId: p.id, result: 'SUCCESS', before: { status: p.status, contracts: p.contracts, marginUsdt: p.marginUsdt }, after: { status: 'CLOSED', closeReason: last.reason, closedAt: last.filledAt.toISOString() }, metadata: { ownerId: p.ownerId, paperAccountId: p.paperAccountId, exits: exits.map((e) => e.exchangeFillId), evidence: o.evidence }, correlationId: o.correlationId });
    return { finalized: true, note };
  });
}

export async function linkBitunixPositions(db: Db, conn: ConnectionRow, r: BitunixRequester, now: Date): Promise<BitunixPositionLink[]> {
  const out: BitunixPositionLink[] = [];
  await backfillClosedFacts(db, conn, now);
  await backfillPendingFills(db, conn, r, out, now);

  // Positions without their Bitunix positionId. A fresh one (opened within BITUNIX_LATE_LINK_MS, no
  // exit halt) is linked when its opening order's trades prove the leg; anything else is an anomaly
  // for the operator: it is reported on every run, never guessed at or closed here.
  const unlinked = await db
    .select({ p: positions, symbol: instruments.exchangeSymbol })
    .from(positions)
    .innerJoin(paperAccounts, eq(paperAccounts.id, positions.paperAccountId))
    .innerJoin(instruments, eq(instruments.id, positions.instrumentId))
    .where(and(eq(positions.ownerId, conn.ownerId), eq(positions.mode, 'LIVE'), eq(positions.status, 'OPEN'), eq(paperAccounts.exchange, 'BITUNIX'), isNull(positions.exchangePositionRef)));
  for (const { p, symbol } of unlinked) {
    const base = { positionId: p.id, exchangePositionId: '', symbol: symbol ?? '', side: p.side, booked: [] as BitunixPositionLink['booked'] };
    const fresh = now.getTime() - p.openedAt.getTime() <= BITUNIX_LATE_LINK_MS && !p.exitHaltedAt;
    const a = await attributeOpeningLeg(db, conn, r, p).catch((e) => ({ exchangePositionId: null, candidates: [], reason: `attribution failed: ${(e as Error).message}` }) as Pick<LegAttribution, 'exchangePositionId' | 'reason' | 'candidates'>);
    if (!a.exchangePositionId) {
      out.push({ ...base, result: fresh ? 'SKIPPED' : 'ANOMALY', reason: `${fresh ? 'not linked yet' : 'UNLINKED'}: ${a.reason}${p.exitHaltedAt ? ` (exits halted: ${p.exitHaltReason ?? ''})` : ''}` });
      continue;
    }
    // An older or halted position is linked only to a leg Bitunix confirms CLOSED (position history):
    // that settles it from the leg's real closing fills and adopts no live exposure. A proven leg that
    // is still open on an old/halted position stays an anomaly for the operator.
    const legState = a.candidates.find((c) => c.exchangePositionId === a.exchangePositionId)?.status;
    if (!fresh && legState !== 'CLOSED') {
      out.push({ ...base, exchangePositionId: a.exchangePositionId, result: 'ANOMALY', reason: `UNLINKED: leg ${a.exchangePositionId} is proven (${a.reason}) but still ${legState ?? 'unknown'} on Bitunix; not linked automatically — operator recovery (ops:position-recovery)` });
      continue;
    }
    const [taken] = await db.select({ id: positions.id }).from(positions).where(and(eq(positions.paperAccountId, p.paperAccountId), eq(positions.exchangePositionRef, a.exchangePositionId), eq(positions.status, 'OPEN')));
    if (taken) {
      out.push({ ...base, exchangePositionId: a.exchangePositionId, result: 'ANOMALY', reason: `leg ${a.exchangePositionId} is already linked to position ${taken.id}` });
      continue;
    }
    const linked = await db.update(positions).set({ exchangePositionRef: a.exchangePositionId, updatedAt: sql`now()` }).where(and(eq(positions.id, p.id), isNull(positions.exchangePositionRef))).returning({ id: positions.id });
    // Limit take profit waits for the positionId (a CLOSE needs it): wake it as soon as it is linked.
    if (linked.length && wantsLimitTakeProfit(p)) await db.transaction((tx) => scheduleTakeProfitSync(tx, p.id, now));
    out.push({ ...base, exchangePositionId: a.exchangePositionId, result: 'LINKED', reason: a.reason });
  }

  const open = await db
    .select({ p: positions })
    .from(positions)
    .innerJoin(paperAccounts, eq(paperAccounts.id, positions.paperAccountId))
    .where(and(eq(positions.ownerId, conn.ownerId), eq(positions.mode, 'LIVE'), eq(positions.status, 'OPEN'), eq(paperAccounts.exchange, 'BITUNIX'), isNotNull(positions.exchangePositionRef)));
  if (!open.length) return out;
  const venue = readOnlyVenue(db, r);
  const tpsl = ((conn.accountState as { tpsl?: { positionId: string | null; slPrice: string | null; slQty: string | null }[] } | null)?.tpsl ?? []).filter((t) => t.slPrice !== null);

  for (const { p } of open) {
    const ref = p.exchangePositionRef!;
    const base = { positionId: p.id, exchangePositionId: ref, symbol: '', side: p.side, booked: [] as BitunixPositionLink['booked'] };
    const [inst] = await db.select({ symbol: instruments.exchangeSymbol }).from(instruments).where(eq(instruments.id, p.instrumentId));
    base.symbol = inst?.symbol ?? '';
    // A TrendPilot order on this contract still in flight (fresh): its own job confirms it.
    const [busy] = await db
      .select({ id: orderIntents.id, kind: orderIntents.kind, at: orderIntents.submittedAt, created: orderIntents.createdAt })
      .from(orderIntents)
      .where(and(eq(orderIntents.paperAccountId, p.paperAccountId), eq(orderIntents.instrumentId, p.instrumentId), inArray(orderIntents.state, ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'])));
    if (busy && (busy.kind !== 'CLOSE' || now.getTime() - (busy.at ?? busy.created).getTime() < INFLIGHT_CLOSE_GRACE_MS)) {
      out.push({ ...base, result: 'SKIPPED', reason: `${busy.kind} order in flight` });
      continue;
    }
    let [mirror] = await db.select().from(exchangePositions).where(and(eq(exchangePositions.connectionId, conn.id), eq(exchangePositions.exchangePositionId, ref)));
    if (!mirror && base.symbol) {
      // The leg opened and closed between two snapshots, so the mirror never listed it: Bitunix's
      // own position history is the confirmation (read-only). Absent there too = not known yet.
      const h = (await readHistoryPositions(r, { positionId: ref, symbol: base.symbol }, { maxPages: 5 }).catch(() => ({ items: [] as BitunixHistoryPosition[] }))).items.find((x) => x.positionId === ref);
      if (h)
        mirror = { status: 'CLOSED', qty: '0', liqPrice: null, settledFunding: h.funding, reportedFunding: null, origin: 'TRENDPILOT', id: '', closedAt: h.mtimeMs ? new Date(h.mtimeMs) : now, closePrice: h.closePrice } as unknown as typeof exchangePositions.$inferSelect;
    }
    if (!mirror || mirror.status === 'DETACHED') {
      out.push({ ...base, result: 'SKIPPED', reason: mirror ? 'mirror detached (key replaced)' : 'not in the Bitunix mirror or position history yet' });
      continue;
    }
    // Bitunix's own figures for this leg, shown in Holdings and trade details as reported: estimated
    // liquidation price, the running funding total (no per-settlement records exist), current size.
    await db
      .update(positions)
      .set({
        exchangeLiquidationPrice: mirror.status === 'OPEN' ? mirror.liqPrice : null,
        exchangeFundingUsdt: mirror.status === 'CLOSED' ? (mirror.settledFunding ?? mirror.reportedFunding) : mirror.reportedFunding,
        exchangeContracts: mirror.status === 'OPEN' ? mirror.qty : '0',
        // Set only when Bitunix's position history confirms the leg closed (mirror CLOSED): the
        // exchange-side fact "flat", independent of TrendPilot's accounting for the position.
        exchangeFlatAt: mirror.status === 'CLOSED' ? (p.exchangeFlatAt ?? mirror.closedAt ?? now) : null,
        exchangeSyncedAt: now,
        updatedAt: sql`now()`
      })
      .where(eq(positions.id, p.id));
    // The leg is managed by this TrendPilot position (linked from the opening order's fills by its clientId).
    if (mirror.id && mirror.origin !== 'TRENDPILOT') await db.update(exchangePositions).set({ origin: 'TRENDPILOT', updatedAt: sql`now()` }).where(eq(exchangePositions.id, mirror.id));
    // Bitunix's size for this leg: CLOSED only once history confirmed it; a pending close check keeps the last size.
    const venueQty = mirror.status === 'CLOSED' ? D(0) : D(mirror.qty);
    let platformQty = D(p.contracts);
    if (platformQty.isZero()) {
      // OPEN with nothing left to manage (7 Dec 2026, left by an earlier release). A local zero alone
      // never closes it: only Bitunix's confirmation that the leg is closed does, and only when the
      // booked fills account for the whole position (accounting complete, nothing estimated).
      if (mirror.status !== 'CLOSED') {
        out.push({ ...base, result: 'ANOMALY', reason: `ZERO_CONTRACTS_OPEN: TrendPilot manages 0 but Bitunix still lists leg ${ref} ${mirror.status} ${mirror.qty}; not closed on a local zero alone` });
        continue;
      }
      const f = await finalizeFlatZeroQuantity(db, p.id, now, { actor: null, correlationId: `bitunix-sync:${conn.id}`, evidence: `Bitunix position history confirms leg ${ref} closed${mirror.closedAt ? ` at ${mirror.closedAt.toISOString()}` : ''}` });
      out.push({ ...base, result: f.finalized ? 'FINALIZED' : 'ANOMALY', reason: f.note });
      continue;
    }
    if (!venueQty.lt(platformQty)) {
      // Stamped on every confirming run: the holdings view shows when the exchange last agreed.
      await db
        .update(positions)
        .set({ exchangeSyncedAt: now, ...(p.exchangeCloseState === 'FILLS_PENDING' ? { exchangeCloseState: null, exchangePendingContracts: null, exchangePendingReason: null } : {}), updatedAt: sql`now()` })
        .where(and(eq(positions.id, p.id), eq(positions.status, 'OPEN')));
      out.push({ ...base, result: 'IN_SYNC' });
      continue;
    }

    // Closing orders for this position on Bitunix, excluding the orders that OPENED TrendPilot positions.
    const trades = (await readHistoryTrades(r, { positionId: ref, startTime: p.openedAt.getTime() - 60_000 }, { maxPages: 10 })).items;
    const opening = new Set((await db.select({ id: fills.exchangeFillId }).from(fills).where(eq(fills.paperAccountId, p.paperAccountId))).map((f) => f.id));
    const booked = new Set((await db.select({ id: positionExits.exchangeFillId }).from(positionExits).where(eq(positionExits.positionId, p.id))).map((f) => f.id));
    // A close realizes P&L (or is reduce-only); an opening/adding order does not. Bitunix's documented
    // sides cannot tell them apart in Hedge mode (close long and open long are both BUY).
    // Maker take-profit legs of this position: booked per trade (`bitunix-trade:<tradeId>`, the keys
    // the take-profit job uses) with their target, never as one external close per order.
    const legs = await db.select().from(venueOrders).where(and(eq(venueOrders.positionId, p.id), eq(venueOrders.purpose, 'TP_LIMIT')));
    const legOf = (g: { orderId: string; clientId: string | null }) => legs.find((l) => l.exchangeOrderId === g.orderId || (!!g.clientId && l.clientOrderId === g.clientId));
    for (const g of groupByOrder(trades)) {
      const leg = legOf(g);
      if (!leg) continue;
      const own = trades.filter((t) => t.orderId === g.orderId).map((t) => ({ tradeId: t.tradeId, orderId: t.orderId, qty: t.qty, price: t.price, fee: t.fee, roleType: t.roleType, realizedPnl: t.realizedPNL, filledAt: new Date(t.ctimeMs ?? now.getTime()) }));
      const r = await bookTakeProfitTrades(db, p.id, { ...leg, exchangeOrderId: leg.exchangeOrderId ?? g.orderId }, own, venue, now);
      for (let i = 0; i < r.booked; i++) base.booked.push({ fillId: `bitunix-trade:${g.orderId}`, contracts: '0', reason: 'TAKE_PROFIT' });
    }
    const [afterLegs] = await db.select().from(positions).where(eq(positions.id, p.id));
    platformQty = D(afterLegs?.contracts ?? p.contracts);
    const groups = groupByOrder(trades).filter((g) => !opening.has(`bitunix:${g.orderId}`) && !legOf(g) && (!g.realized.isZero() || g.reduceOnly));
    const stopEvents = await db
      .select({ at: exchangeAccountEvents.businessTime })
      .from(exchangeAccountEvents)
      .where(and(eq(exchangeAccountEvents.connectionId, conn.id), eq(exchangeAccountEvents.exchangePositionId, ref), inArray(exchangeAccountEvents.kind, ['TPSL_TRIGGERED', 'TPSL_EXECUTED'])));
    const liquidated = mirror.status === 'CLOSED' && (await db.select({ d: exchangeAccountEvents.detail }).from(exchangeAccountEvents).where(and(eq(exchangeAccountEvents.connectionId, conn.id), eq(exchangeAccountEvents.dedupKey, `close:${ref}`)))).some((e) => (e.d as { liquidated?: boolean }).liquidated);

    let cur = afterLegs ?? p;
    for (const g of groups) {
      const fillId = `bitunix:${g.orderId}`;
      if (booked.has(fillId)) continue;
      const need = platformQty.minus(venueQty);
      if (need.lte(0)) break;
      const qty = Decimal.min(g.qty, need);
      // TrendPilot's own close (clientId tp-…): booked by its own job under this same key; the
      // original exit reason is used if the sync gets there first.
      const own = isTrendPilotClientId(g.clientId) && g.clientId ? (await db.select({ reason: orderIntents.exitReason, id: orderIntents.id }).from(orderIntents).where(and(eq(orderIntents.clientOrderId, g.clientId), eq(orderIntents.ownerId, p.ownerId))))[0] : undefined;
      const stopTriggered = stopEvents.some((e) => e.at && e.at.getTime() <= g.at + 1_000);
      const reason: ExitReason = own?.reason ? (own.reason as ExitReason) : liquidated ? 'LIQUIDATION' : stopTriggered ? 'STOP_LOSS' : 'EXTERNAL_CLOSE';
      const flatNow = mirror.status === 'CLOSED' && platformQty.minus(qty).lte(venueQty);
      const res = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(positions).where(eq(positions.id, cur.id)).for('update');
        if (!locked || locked.status !== 'OPEN') return null;
        return recordExitFill(db, tx, {
          position: locked,
          fill: { fillId, contracts: qty.toFixed(), price: g.notional.div(g.qty).toDecimalPlaces(12).toFixed(), fee: g.feeKnown ? g.fee.toDecimalPlaces(8).toFixed() : '0', filledAt: new Date(g.at || now.getTime()), realizedPnl: g.realized.isZero() ? null : g.realized.toFixed() },
          reason,
          intentId: own?.id ?? null,
          now,
          venue,
          venueConfirmedFlat: flatNow
        });
      });
      if (!res) break;
      if (res.recorded) base.booked.push({ fillId, contracts: qty.toFixed(), reason });
      platformQty = D(res.remaining);
      const [fresh] = await db.select().from(positions).where(eq(positions.id, cur.id));
      cur = fresh!;
      if (cur.status !== 'OPEN') break;
    }

    // History confirmed the close but some of it has no listed fill yet: the position is Closed with
    // its remaining quantity's price, fee and P&L PENDING (backfilled from Bitunix's fills on a later
    // run). Nothing is booked from the position snapshot: no invented price, fee or P&L.
    if (cur.status === 'OPEN' && mirror.status === 'CLOSED' && platformQty.gt(0)) {
      const reason: ExitReason = liquidated ? 'LIQUIDATION' : stopEvents.length ? 'STOP_LOSS' : 'EXTERNAL_CLOSE';
      if (await closeFlatFillsPending(db, cur, reason, mirror.closedAt ?? now, now)) {
        const [fresh] = await db.select().from(positions).where(eq(positions.id, cur.id));
        cur = fresh!;
        out.push({ ...base, result: 'FULL_FILLS_PENDING', pendingContracts: platformQty.toFixed() });
        continue;
      }
    }
    if (cur.status === 'OPEN' && mirror.status === 'OPEN' && venueQty.lt(platformQty)) {
      // Bitunix holds less (partial close on the exchange) and not all its fills are listed yet: shown, never estimated.
      await db.update(positions).set({ exchangeCloseState: 'FILLS_PENDING', exchangePendingContracts: platformQty.minus(venueQty).toFixed(), exchangePendingReason: 'Bitunix holds less of this leg; the closing fills are not listed in trade history yet', exchangeFlatAt: null, updatedAt: sql`now()` }).where(eq(positions.id, cur.id));
    }

    const t = tpsl.find((x) => x.positionId === ref);
    const protection =
      cur.status === 'OPEN'
        ? {
            kind: (t ? (t.slQty === null ? 'WHOLE_LEG' : 'FIXED_QTY') : 'NONE') as 'WHOLE_LEG' | 'FIXED_QTY' | 'NONE',
            status: cur.protectionStatus,
            stopContracts: cur.stopContracts,
            ...(t && t.slQty !== null && cur.protectionStatus !== 'PROTECTED' ? { note: 'Fixed-quantity Bitunix TP/SL: resizing it is an order-changing call this release does not make; the existing recovery policy applies.' } : {})
          }
        : undefined;
    const pending = platformQty.minus(venueQty);
    out.push({
      ...base,
      result: cur.status === 'CLOSED' ? 'FULL' : pending.gt(0) ? 'FILLS_PENDING' : 'PARTIAL',
      ...(pending.gt(0) && cur.status === 'OPEN' ? { pendingContracts: pending.toFixed() } : {}),
      ...(protection ? { protection } : {})
    });
  }
  return out;
}
