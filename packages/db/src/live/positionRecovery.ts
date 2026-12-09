import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { Decimal, type ExitReason } from '@trendpilot/domain';
import type { Db } from '../client';
import { book } from '../paper/accounts';
import { recordAudit } from '../repos/audit';
import { exchangeAccountEvents, exchangeConnections, exchangePositions, fills, instruments, orderIntents, paperAccounts, positionExits, positions, positionTargets, users } from '../schema';
import { isTrendPilotClientId, readHistoryPositions, readHistoryTrades, readPendingOrders, readPendingPositions, readPendingTpsl } from './bitunixAccount';
import { attributeOpeningLeg, groupByOrder, linkBitunixPositions, type BitunixPositionLink } from './bitunixPositionSync';
import type { BitunixRequester } from './bitunixPrivate';

/**
 * Operator recovery for Live Bitunix positions TrendPilot can no longer reconcile on its own
 * (ops:position-recovery). Account-scoped, evidence-only, idempotent.
 *
 *  - PLAN (default, read-only): reads the TrendPilot records and the investor's Bitunix account
 *    (positions, trade history per leg, pending orders, pending TP/SL) and states exactly what would
 *    change. Nothing is written; no order endpoint is called.
 *  - APPLY: re-plans from fresh data, then per position, in its own transaction and only if the
 *    plan still holds: finalizes a position whose whole quantity was already closed by confirmed
 *    fills, or links a position to the Bitunix leg its opening order provably went into and lets the
 *    normal exchange reconciliation book that leg's real closing fills (Bitunix's price, fee and
 *    realized P&L; Closed with fills pending if they are not listed). Audited as POSITION_RECOVERY.
 *
 * Never: sends, cancels or changes an exchange order; invents a price, fee or P&L; deletes history;
 * touches another investor's records; adopts exposure no TrendPilot position opened.
 */

const D = (v: Decimal.Value) => new Decimal(v);
const UNRESOLVED = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'] as const;

export type RecoveryActionKind = 'FINALIZE_ZERO_QUANTITY' | 'LINK_LEG' | 'BOOK_EXCHANGE_CLOSE' | 'CLOSE_FILLS_PENDING' | 'NO_ACTION';

export interface RecoveryAction {
  kind: RecoveryActionKind;
  detail: string;
  /** BOOK_EXCHANGE_CLOSE: the Bitunix order and its reported figures (evidence, not estimates). */
  fill?: { exchangeFillId: string; orderId: string; clientId: string | null; contracts: string; price: string; fee: string; realizedPnl: string | null; filledAt: string; reason: ExitReason };
}

export interface PositionRecoveryPlan {
  positionId: string;
  symbol: string;
  side: string;
  openedAt: string;
  before: { status: string; contracts: string; initialContracts: string; marginUsdt: string; realizedPnlUsdt: string; feesUsdt: string; exchangePositionRef: string | null; protection: string; exitHalt: string | null; pendingTargets: number };
  problem: 'ZERO_CONTRACTS_OPEN' | 'UNLINKED' | 'LINKED_OK' | 'OTHER';
  actions: RecoveryAction[];
  /** Expected position state after APPLY (from the evidence above). */
  after: { status: string; contracts: string; marginReleasedUsdt: string; realizedPnlUsdt: string; feesUsdt: string; closeReason: string | null; closedAt: string | null; exchangePositionRef: string | null } | null;
  /** Any of these prevents APPLY for the position. */
  blockers: string[];
  evidence: string[];
}

export interface AccountRecoveryReport {
  checkedAt: string;
  ownerEmail: string;
  ownerId: string;
  paperAccountId: string;
  connectionId: string;
  positions: PositionRecoveryPlan[];
  /** The Bitunix account now, for the symbols concerned (read-only): reported separately, never changed. */
  exchange: {
    openLegs: { positionId: string; symbol: string; side: string; qty: string; managedBy: string | null }[];
    /** Open exchange exposure no open TrendPilot position manages (e.g. duplicated entries). */
    unattributedExposure: { positionId: string; symbol: string; side: string; qty: string }[];
    pendingOrders: { orderId: string; clientId: string | null; symbol: string; side: string | null; qty: string | null; reduceOnly: boolean | null; trendPilot: boolean }[];
    pendingTpsl: { id: string; positionId: string | null; symbol: string; tpPrice: string | null; slPrice: string | null }[];
    duplicateClientOrders: { clientId: string; symbol: string | null; orderIds: string[] }[];
    readErrors: string[];
  };
}

async function loadScope(db: Db, paperAccountId: string) {
  const [acct] = await db.select({ a: paperAccounts, email: users.email }).from(paperAccounts).innerJoin(users, eq(users.id, paperAccounts.ownerId)).where(eq(paperAccounts.id, paperAccountId));
  if (!acct) throw new Error(`No account ${paperAccountId}.`);
  if (acct.a.exchange !== 'BITUNIX') throw new Error(`Account ${paperAccountId} is a ${acct.a.exchange} account; this tool handles Bitunix Live accounts.`);
  const [conn] = await db.select().from(exchangeConnections).where(and(eq(exchangeConnections.ownerId, acct.a.ownerId), eq(exchangeConnections.exchange, 'BITUNIX')));
  if (!conn) throw new Error(`No Bitunix connection for the owner of account ${paperAccountId}.`);
  return { acct: acct.a, email: acct.email, conn };
}

export async function planBitunixRecovery(db: Db, r: BitunixRequester, scope: { paperAccountId: string; positionId?: string }, now: Date = new Date()): Promise<AccountRecoveryReport> {
  const { acct, email, conn } = await loadScope(db, scope.paperAccountId);
  const open = await db
    .select({ p: positions, symbol: instruments.exchangeSymbol })
    .from(positions)
    .innerJoin(instruments, eq(instruments.id, positions.instrumentId))
    .where(and(eq(positions.paperAccountId, acct.id), eq(positions.ownerId, acct.ownerId), eq(positions.mode, 'LIVE'), eq(positions.status, 'OPEN'), ...(scope.positionId ? [eq(positions.id, scope.positionId)] : [])))
    .orderBy(asc(positions.openedAt));

  const plans: PositionRecoveryPlan[] = [];
  for (const { p, symbol } of open) {
    const exits = await db.select().from(positionExits).where(eq(positionExits.positionId, p.id)).orderBy(asc(positionExits.filledAt));
    const targets = await db.select({ id: positionTargets.id }).from(positionTargets).where(and(eq(positionTargets.positionId, p.id), ne(positionTargets.status, 'DONE'), ne(positionTargets.status, 'CANCELLED')));
    const inflight = await db.select({ id: orderIntents.id, kind: orderIntents.kind, state: orderIntents.state }).from(orderIntents).where(and(eq(orderIntents.paperAccountId, acct.id), eq(orderIntents.instrumentId, p.instrumentId), inArray(orderIntents.state, [...UNRESOLVED])));
    const plan: PositionRecoveryPlan = {
      positionId: p.id,
      symbol: symbol ?? '',
      side: p.side,
      openedAt: p.openedAt.toISOString(),
      before: { status: p.status, contracts: p.contracts, initialContracts: p.initialContracts, marginUsdt: p.marginUsdt, realizedPnlUsdt: p.realizedPnlUsdt, feesUsdt: p.feesUsdt, exchangePositionRef: p.exchangePositionRef, protection: p.protectionStatus, exitHalt: p.exitHaltReason, pendingTargets: targets.length },
      problem: 'OTHER',
      actions: [],
      after: null,
      blockers: inflight.map((i) => `${i.kind} intent ${i.id} is ${i.state} on this contract: resolve it first`),
      evidence: []
    };
    plans.push(plan);

    if (D(p.contracts).isZero()) {
      plan.problem = 'ZERO_CONTRACTS_OPEN';
      const closedQty = exits.reduce((s, e) => s.plus(e.contracts), D(0));
      const last = exits[exits.length - 1];
      plan.evidence.push(`${exits.length} exit fill(s) booked for ${closedQty.toFixed()} of ${p.initialContracts}: ${exits.map((e) => `${e.exchangeFillId} ${e.contracts} @${e.price} fee ${e.fee} (${e.reason}, remaining ${e.remainingContracts})`).join('; ')}`);
      if (!last || !D(last.remainingContracts).isZero() || !closedQty.eq(p.initialContracts)) plan.blockers.push(`booked exits (${closedQty.toFixed()}) do not account for the whole position (${p.initialContracts}) ending at 0`);
      plan.actions.push({
        kind: 'FINALIZE_ZERO_QUANTITY',
        detail: `Mark Closed (${last?.reason ?? '?'}, at ${last?.filledAt.toISOString() ?? '?'}): its whole quantity was closed by the confirmed fills above. No ledger change except releasing margin still reserved (${p.marginUsdt}); ${targets.length} pending exit target(s) cancelled. No exchange order is involved.`
      });
      plan.after = { status: 'CLOSED', contracts: '0', marginReleasedUsdt: p.marginUsdt, realizedPnlUsdt: p.realizedPnlUsdt, feesUsdt: p.feesUsdt, closeReason: last?.reason ?? null, closedAt: last?.filledAt.toISOString() ?? null, exchangePositionRef: p.exchangePositionRef };
      continue;
    }

    let ref = p.exchangePositionRef;
    if (!ref) {
      plan.problem = 'UNLINKED';
      const a = await attributeOpeningLeg(db, conn, r, p);
      plan.evidence.push(`opening order(s) ${a.openingOrderIds.join(', ') || '—'}; candidate legs: ${a.candidates.map((c) => `${c.exchangePositionId} ${c.status} ${c.qty} lists-opening-order=${c.holdsOpeningOrder}`).join('; ') || 'none'}`);
      if (!a.exchangePositionId) {
        plan.blockers.push(`leg not proven: ${a.reason}`);
        continue;
      }
      const [taken] = await db.select({ id: positions.id }).from(positions).where(and(eq(positions.paperAccountId, acct.id), eq(positions.exchangePositionRef, a.exchangePositionId), eq(positions.status, 'OPEN')));
      if (taken) plan.blockers.push(`leg ${a.exchangePositionId} is already linked to open position ${taken.id}`);
      ref = a.exchangePositionId;
      plan.actions.push({ kind: 'LINK_LEG', detail: `Store Bitunix positionId ${ref}: ${a.reason}.` });
    } else plan.problem = 'LINKED_OK';

    // What the exchange reconciliation will book for this leg (same rules as linkBitunixPositions).
    let [mirror] = await db.select().from(exchangePositions).where(and(eq(exchangePositions.connectionId, conn.id), eq(exchangePositions.exchangePositionId, ref)));
    if (!mirror) {
      const h = (await readHistoryPositions(r, { positionId: ref, symbol: symbol ?? undefined }, { maxPages: 5 })).items.find((x) => x.positionId === ref);
      if (h) mirror = { status: 'CLOSED', qty: '0', closedAt: h.mtimeMs ? new Date(h.mtimeMs) : null } as unknown as typeof exchangePositions.$inferSelect;
    }
    if (!mirror) {
      plan.blockers.push(`leg ${ref} is neither in the exchange mirror nor in Bitunix position history yet (wait for the next Bitunix sync)`);
      continue;
    }
    plan.evidence.push(`Bitunix leg ${ref}: ${mirror.status} qty ${mirror.qty}${mirror.closedAt ? ` closed ${mirror.closedAt.toISOString()}` : ''}`);
    const booked = new Set((await db.select({ id: positionExits.exchangeFillId }).from(positionExits).where(eq(positionExits.paperAccountId, acct.id))).map((x) => x.id));
    const opening = new Set((await db.select({ id: fills.exchangeFillId }).from(fills).where(eq(fills.paperAccountId, acct.id))).map((x) => x.id));
    const trades = (await readHistoryTrades(r, { positionId: ref, startTime: p.openedAt.getTime() - 60_000 }, { maxPages: 10 })).items;
    let left = D(p.contracts);
    let realized = D(p.realizedPnlUsdt);
    let fees = D(p.feesUsdt);
    let lastAt: Date | null = null;
    let lastReason: ExitReason | null = null;
    for (const g of groupByOrder(trades)) {
      const id = `bitunix:${g.orderId}`;
      if (opening.has(id) || booked.has(id) || (g.realized.isZero() && !g.reduceOnly) || left.lte(0)) continue;
      const own = isTrendPilotClientId(g.clientId) && g.clientId ? (await db.select({ reason: orderIntents.exitReason }).from(orderIntents).where(and(eq(orderIntents.clientOrderId, g.clientId), eq(orderIntents.ownerId, p.ownerId))))[0] : undefined;
      const reason = (own?.reason as ExitReason | undefined) ?? 'EXTERNAL_CLOSE';
      const qty = Decimal.min(g.qty, left);
      if (!g.feeKnown) plan.blockers.push(`order ${g.orderId}: Bitunix did not report its fee yet`);
      const fee = qty.eq(g.qty) ? g.fee : g.fee.times(qty).div(g.qty);
      const pnl = qty.eq(g.qty) && !g.realized.isZero() ? g.realized.toFixed() : null;
      plan.actions.push({
        kind: 'BOOK_EXCHANGE_CLOSE',
        detail: `Book Bitunix order ${g.orderId} (${own ? 'TrendPilot close' : 'closed on Bitunix, not by TrendPilot'}) as exit ${reason}.`,
        fill: { exchangeFillId: id, orderId: g.orderId, clientId: g.clientId, contracts: qty.toFixed(), price: g.notional.div(g.qty).toDecimalPlaces(12).toFixed(), fee: fee.toDecimalPlaces(8).toFixed(), realizedPnl: pnl, filledAt: new Date(g.at).toISOString(), reason }
      });
      left = left.minus(qty);
      if (pnl) realized = realized.plus(pnl);
      fees = fees.plus(fee.toDecimalPlaces(8));
      lastAt = new Date(g.at);
      lastReason = reason;
    }
    if (mirror.status === 'CLOSED' && left.gt(0)) plan.actions.push({ kind: 'CLOSE_FILLS_PENDING', detail: `Bitunix confirms the leg closed but lists no fill for ${left.toFixed()}: Closed with price, fee and P&L pending (filled in when Bitunix lists them).` });
    const closes = mirror.status === 'CLOSED' || left.isZero();
    if (!plan.actions.some((a) => a.kind !== 'LINK_LEG') && mirror.status === 'OPEN') plan.actions.push({ kind: 'NO_ACTION', detail: `leg still open on Bitunix (${mirror.qty}); the scheduled sync keeps it reconciled.` });
    plan.after = {
      status: closes ? 'CLOSED' : 'OPEN',
      contracts: closes ? '0' : left.toFixed(),
      marginReleasedUsdt: closes ? p.marginUsdt : D(p.marginUsdt).times(D(p.contracts).minus(left)).div(p.contracts).toDecimalPlaces(8).toFixed(),
      realizedPnlUsdt: realized.toFixed(),
      feesUsdt: fees.toFixed(),
      closeReason: closes ? (lastReason ?? 'EXTERNAL_CLOSE') : null,
      closedAt: closes ? (lastAt ?? mirror.closedAt)?.toISOString() ?? null : null,
      exchangePositionRef: ref
    };
  }

  // The exchange account, for the symbols concerned: reported, never changed.
  const symbols = new Set(open.map((o) => o.symbol).filter(Boolean) as string[]);
  const readErrors: string[] = [];
  const safe = async <T>(label: string, f: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await f();
    } catch (e) {
      readErrors.push(`${label}: ${(e as Error).message}`);
      return [];
    }
  };
  const legs = await safe('get_pending_positions', async () => (await readPendingPositions(r)).items);
  const orders = await safe('get_pending_orders', async () => (await readPendingOrders(r)).items);
  const tpsl = await safe('tpsl/get_pending_orders', async () => (await readPendingTpsl(r)).items);
  const managed = await db.select({ id: positions.id, ref: positions.exchangePositionRef }).from(positions).where(and(eq(positions.paperAccountId, acct.id), eq(positions.status, 'OPEN')));
  const plannedRef = new Map(plans.filter((x) => x.after?.status === 'OPEN' && x.after.exchangePositionRef).map((x) => [x.after!.exchangePositionRef!, x.positionId] as const));
  const managedBy = (id: string) => managed.find((m) => m.ref === id)?.id ?? plannedRef.get(id) ?? null;
  const rel = (s: string) => symbols.size === 0 || symbols.has(s);
  const openLegs = legs.filter((l) => rel(l.symbol)).map((l) => ({ positionId: l.positionId, symbol: l.symbol, side: l.side, qty: l.qty, managedBy: managedBy(l.positionId) }));
  const dupes = await db
    .select({ clientId: sql<string>`${exchangeAccountEvents.detail}->>'clientId'`, symbol: sql<string | null>`max(${exchangeAccountEvents.symbol})`, orderIds: sql<string[]>`array_agg(distinct ${exchangeAccountEvents.exchangeOrderId})` })
    .from(exchangeAccountEvents)
    .where(and(eq(exchangeAccountEvents.connectionId, conn.id), eq(exchangeAccountEvents.kind, 'ORDER'), eq(exchangeAccountEvents.origin, 'TRENDPILOT')))
    .groupBy(sql`${exchangeAccountEvents.detail}->>'clientId'`)
    .having(sql`count(distinct ${exchangeAccountEvents.exchangeOrderId}) > 1`);

  return {
    checkedAt: now.toISOString(),
    ownerEmail: email,
    ownerId: acct.ownerId,
    paperAccountId: acct.id,
    connectionId: conn.id,
    positions: plans,
    exchange: {
      openLegs,
      unattributedExposure: openLegs.filter((l) => !l.managedBy).map(({ positionId, symbol, side, qty }) => ({ positionId, symbol, side, qty })),
      pendingOrders: orders.filter((o) => rel(o.symbol)).map((o) => ({ orderId: o.orderId, clientId: o.clientId, symbol: o.symbol, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, trendPilot: isTrendPilotClientId(o.clientId) })),
      pendingTpsl: tpsl.filter((t) => rel(t.symbol)).map((t) => ({ id: t.id, positionId: t.positionId, symbol: t.symbol, tpPrice: t.tpPrice, slPrice: t.slPrice })),
      duplicateClientOrders: dupes.map((d) => ({ clientId: d.clientId, symbol: d.symbol, orderIds: d.orderIds })),
      readErrors
    }
  };
}

export interface RecoveryApplyResult {
  positionId: string;
  outcome: 'APPLIED' | 'ALREADY_DONE' | 'BLOCKED' | 'NOTHING_TO_DO';
  note: string;
  sync?: BitunixPositionLink[];
}

/**
 * Applies a fresh plan. Idempotent: a finalized or linked position is skipped on a second run; exit
 * fills are keyed by Bitunix order ID (unique per account) and cannot be booked twice.
 */
export async function applyBitunixRecovery(db: Db, r: BitunixRequester, scope: { paperAccountId: string; positionId?: string }, actor: { userId: string | null; correlationId: string }, now: Date = new Date()): Promise<{ plan: AccountRecoveryReport; results: RecoveryApplyResult[] }> {
  const plan = await planBitunixRecovery(db, r, scope, now);
  const { conn } = await loadScope(db, scope.paperAccountId);
  const results: RecoveryApplyResult[] = [];
  let linked = false;
  for (const pp of plan.positions) {
    if (pp.blockers.length) {
      results.push({ positionId: pp.positionId, outcome: 'BLOCKED', note: pp.blockers.join('; ') });
      continue;
    }
    const fin = pp.actions.find((a) => a.kind === 'FINALIZE_ZERO_QUANTITY');
    if (fin) {
      const done = await db.transaction(async (tx) => {
        const [p] = await tx.select().from(positions).where(and(eq(positions.id, pp.positionId), eq(positions.paperAccountId, plan.paperAccountId))).for('update');
        if (!p || p.status !== 'OPEN' || !D(p.contracts).isZero()) return false;
        const [last] = await tx.select().from(positionExits).where(eq(positionExits.positionId, p.id)).orderBy(sql`${positionExits.filledAt} desc`).limit(1);
        if (D(p.marginUsdt).gt(0))
          await book(tx, { id: p.paperAccountId, ownerId: p.ownerId }, [{ kind: 'POSITION_MARGIN_RELEASE', bucket: 'POSITION_MARGIN', amount: D(p.marginUsdt).neg().toFixed(), refType: 'position', refId: `recovery:${p.id}`, memo: 'Margin released: position recovery (quantity already closed by confirmed fills)' }]);
        await tx
          .update(positions)
          .set({ status: 'CLOSED', closeReason: last!.reason, closedAt: last!.filledAt, marginUsdt: '0', stopContracts: '0', protectionStatus: 'PENDING', protectionVerifiedAt: now, exitHaltedAt: null, exitHaltReason: null, exitHaltIntentId: null, updatedAt: sql`now()` })
          .where(eq(positions.id, p.id));
        await tx.update(positionTargets).set({ status: 'CANCELLED', updatedAt: sql`now()` }).where(and(eq(positionTargets.positionId, p.id), ne(positionTargets.status, 'DONE')));
        await recordAudit(tx, { actorUserId: actor.userId, action: 'POSITION_RECOVERY', targetType: 'position', targetId: p.id, result: 'SUCCESS', before: pp.before, after: pp.after, metadata: { action: 'FINALIZE_ZERO_QUANTITY', evidence: pp.evidence, ownerId: p.ownerId, paperAccountId: p.paperAccountId }, correlationId: actor.correlationId });
        return true;
      });
      results.push({ positionId: pp.positionId, outcome: done ? 'APPLIED' : 'ALREADY_DONE', note: fin.detail });
      continue;
    }
    const link = pp.actions.find((a) => a.kind === 'LINK_LEG');
    if (link && pp.after?.exchangePositionRef) {
      const [row] = await db
        .update(positions)
        .set({ exchangePositionRef: pp.after.exchangePositionRef, updatedAt: sql`now()` })
        .where(and(eq(positions.id, pp.positionId), eq(positions.paperAccountId, plan.paperAccountId), eq(positions.status, 'OPEN'), isNull(positions.exchangePositionRef)))
        .returning({ id: positions.id });
      if (row) {
        linked = true;
        await recordAudit(db, { actorUserId: actor.userId, action: 'POSITION_RECOVERY', targetType: 'position', targetId: pp.positionId, result: 'SUCCESS', before: pp.before, after: pp.after, metadata: { action: 'LINK_LEG', actions: pp.actions, evidence: pp.evidence, ownerId: plan.ownerId, paperAccountId: plan.paperAccountId }, correlationId: actor.correlationId });
      }
      results.push({ positionId: pp.positionId, outcome: row ? 'APPLIED' : 'ALREADY_DONE', note: link.detail });
      continue;
    }
    results.push({ positionId: pp.positionId, outcome: 'NOTHING_TO_DO', note: pp.actions.map((a) => a.detail).join(' ') || 'no recovery needed' });
  }
  // Book the linked legs' real closing fills with the production reconciliation (same code path as
  // the scheduled sync, so the result is what the worker would have produced).
  if (linked) {
    const sync = await linkBitunixPositions(db, conn, r, now);
    for (const res of results) if (res.outcome === 'APPLIED') res.sync = sync.filter((s) => s.positionId === res.positionId);
  }
  return { plan, results };
}
