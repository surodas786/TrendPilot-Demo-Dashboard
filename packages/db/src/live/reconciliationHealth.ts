import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { Decimal } from '@trendpilot/domain';
import type { Executor } from '../client';
import { exchangeAccountEvents, exchangeConnections, exchangePositions, instruments, jobs, orderBlocks, orderIntents, paperAccounts, positions, users } from '../schema';

/**
 * Live reconciliation monitor (read-only). One assessment per run; nothing is changed.
 *
 * It answers, per investor exchange connection: is TrendPilot's view of the account CURRENT, and
 * does it AGREE with the exchange? Private-stream health is reported separately from the last
 * successful REST position sync: a connected stream does not prove the positions are reconciled,
 * and a successful REST sync does not prove pushes are arriving.
 *
 * Thresholds follow the worker's cadence (BITUNIX_SYNC_MS 60 s REST sync, supervisor tick 15 s,
 * LIVE_SYNC_MS 30 s for MEXC, job backoff ≤ 60 s) and the 7 Dec 2026 incident:
 *  - SYNC_STALE warn after 3 missed REST syncs (180 s), error after 10 min;
 *  - STREAM_DOWN when the private stream is not OPEN+AUTHENTICATED (Bitunix);
 *  - STREAM_SILENT after 15 min without any private message while the stream says OPEN
 *    (balance/position pushes arrive several times an hour on an active account);
 *  - UNRESOLVED_INTENT after 5 min (Bitunix read lag was ≤ 135 s on 7 Dec; normal ≤ 5 s);
 *  - UNLINKED_POSITION after 5 min without a Bitunix positionId (late linking runs up to 60 min);
 *  - REPEATED_CLOSE_FAILURE: ≥ 2 rejected closes for a position still open, in 24 h;
 *  - FILLS_PENDING_STALE: a flat-confirmed close whose fills are still not listed after 30 min;
 *  - QUANTITY_MISMATCH: exchange leg quantity ≠ TrendPilot open quantity per symbol and side,
 *    only judged on a fresh sync (< 180 s) and with no order in flight on that contract;
 *  - DUPLICATE_CLIENT_ORDER: one TrendPilot client ID on two or more exchange orders (7 days);
 *  - FINALIZATION_PENDING: the exchange confirms the position flat but it is still OPEN after 5 min
 *    (finalization runs in the next sync, 60 s; it is blocked only by incomplete fills or an
 *    unresolved order, both named in the detail).
 */
export const RECONCILIATION_THRESHOLDS = {
  syncWarnMs: 180_000,
  syncErrorMs: 600_000,
  streamSilentMs: 900_000,
  intentStaleMs: 300_000,
  unlinkedGraceMs: 300_000,
  closeRejectWindowMs: 86_400_000,
  closeRejectCount: 2,
  fillsPendingMs: 1_800_000,
  duplicateLookbackMs: 7 * 86_400_000,
  deadJobLookbackMs: 86_400_000,
  finalizationPendingMs: 300_000
} as const;

export type ReconciliationCode =
  | 'SYNC_FAILING'
  | 'SYNC_STALE'
  | 'STREAM_DOWN'
  | 'STREAM_SILENT'
  | 'QUANTITY_MISMATCH'
  | 'UNLINKED_POSITION'
  | 'ZERO_CONTRACTS_OPEN'
  | 'DUPLICATE_CLIENT_ORDER'
  | 'UNRESOLVED_INTENT'
  | 'REPEATED_CLOSE_FAILURE'
  | 'EXITS_HALTED'
  | 'FILLS_PENDING_STALE'
  | 'DEAD_LIVE_JOB'
  | 'FINALIZATION_PENDING';

export interface ReconciliationIssue {
  level: 'ERROR' | 'WARN';
  code: ReconciliationCode;
  exchange: string | null;
  connectionId: string | null;
  ownerEmail: string | null;
  positionId?: string;
  intentId?: string;
  symbol?: string;
  detail: string;
}

export interface ConnectionFreshness {
  connectionId: string;
  ownerEmail: string;
  exchange: string;
  lastSyncOkAt: string | null;
  syncAgeSeconds: number | null;
  lastSyncError: string | null;
  stream: { state: string | null; auth: string | null; lastMessageAt: string | null; silentSeconds: number | null; reconnects: number | null } | null;
  /** CURRENT: last REST sync within the warn threshold and no sync error. Otherwise the investor's holdings are shown as unverified. */
  status: 'CURRENT' | 'STALE' | 'FAILING';
}

export interface ReconciliationReport {
  checkedAt: string;
  thresholds: typeof RECONCILIATION_THRESHOLDS;
  connections: ConnectionFreshness[];
  issues: ReconciliationIssue[];
}

const D = (v: Decimal.Value) => new Decimal(v);
const UNRESOLVED = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'] as const;
const age = (now: Date, d: Date | null | undefined) => (d ? Math.max(0, now.getTime() - d.getTime()) : null);

/** Freshness of one connection's REST sync (used by the investor read model as well). */
export function syncFreshness(now: Date, lastSyncOkAt: Date | null, lastSyncError: string | null): ConnectionFreshness['status'] {
  const a = age(now, lastSyncOkAt);
  if (lastSyncError) return 'FAILING';
  if (a === null || a > RECONCILIATION_THRESHOLDS.syncWarnMs) return 'STALE';
  return 'CURRENT';
}

export async function assessLiveReconciliation(db: Executor, now: Date = new Date(), o: { ownerId?: string } = {}): Promise<ReconciliationReport> {
  const T = RECONCILIATION_THRESHOLDS;
  const issues: ReconciliationIssue[] = [];
  const owner = o.ownerId ? [eq(exchangeConnections.ownerId, o.ownerId)] : [];

  // Connections that matter: verified, and Live on or holding TrendPilot Live positions.
  const conns = await db
    .select({ c: exchangeConnections, email: users.email })
    .from(exchangeConnections)
    .innerJoin(users, eq(users.id, exchangeConnections.ownerId))
    .where(and(eq(exchangeConnections.status, 'VERIFIED'), ...owner));
  const openLive = await db
    .select({ p: positions, exchange: paperAccounts.exchange, symbol: instruments.exchangeSymbol, email: users.email })
    .from(positions)
    .innerJoin(paperAccounts, eq(paperAccounts.id, positions.paperAccountId))
    .innerJoin(instruments, eq(instruments.id, positions.instrumentId))
    .innerJoin(users, eq(users.id, positions.ownerId))
    .where(and(eq(positions.mode, 'LIVE'), eq(positions.status, 'OPEN'), ...(o.ownerId ? [eq(positions.ownerId, o.ownerId)] : [])));
  const unresolved = await db
    .select({ i: orderIntents, exchange: paperAccounts.exchange, email: users.email })
    .from(orderIntents)
    .innerJoin(paperAccounts, eq(paperAccounts.id, orderIntents.paperAccountId))
    .innerJoin(users, eq(users.id, orderIntents.ownerId))
    .where(and(eq(orderIntents.mode, 'LIVE'), inArray(orderIntents.state, [...UNRESOLVED]), ...(o.ownerId ? [eq(orderIntents.ownerId, o.ownerId)] : [])));
  const connOf = (ownerId: string, exchange: string) => conns.find((x) => x.c.ownerId === ownerId && x.c.exchange === exchange)?.c ?? null;

  const connections: ConnectionFreshness[] = [];
  for (const { c, email } of conns) {
    const holds = openLive.some((x) => x.p.ownerId === c.ownerId && x.exchange === c.exchange);
    if (!c.liveEnabled && !holds) continue;
    const syncAge = age(now, c.lastSyncOkAt);
    const st = (c.streamState ?? null) as { state?: string; auth?: string; lastMessageAt?: string; reconnects?: number } | null;
    const lastMsg = st?.lastMessageAt ? new Date(st.lastMessageAt) : null;
    const stream = c.exchange === 'BITUNIX' ? { state: st?.state ?? null, auth: st?.auth ?? null, lastMessageAt: st?.lastMessageAt ?? null, silentSeconds: lastMsg ? Math.round(age(now, lastMsg)! / 1000) : null, reconnects: st?.reconnects ?? null } : null;
    const status = syncFreshness(now, c.lastSyncOkAt, c.lastSyncError);
    connections.push({ connectionId: c.id, ownerEmail: email, exchange: c.exchange, lastSyncOkAt: c.lastSyncOkAt?.toISOString() ?? null, syncAgeSeconds: syncAge === null ? null : Math.round(syncAge / 1000), lastSyncError: c.lastSyncError, stream, status });
    const base = { exchange: c.exchange, connectionId: c.id, ownerEmail: email };
    if (c.lastSyncError) issues.push({ ...base, level: 'ERROR', code: 'SYNC_FAILING', detail: `last REST sync failed: ${c.lastSyncError.slice(0, 200)}; holdings keep their last confirmed state` });
    if (syncAge === null || syncAge > T.syncWarnMs)
      issues.push({ ...base, level: syncAge === null || syncAge > T.syncErrorMs ? 'ERROR' : 'WARN', code: 'SYNC_STALE', detail: syncAge === null ? 'no successful REST sync yet' : `no successful REST sync for ${Math.round(syncAge / 1000)} s` });
    if (stream) {
      if (stream.state !== 'OPEN' || stream.auth !== 'AUTHENTICATED') issues.push({ ...base, level: 'WARN', code: 'STREAM_DOWN', detail: `private stream ${stream.state ?? 'unknown'} / ${stream.auth ?? 'unknown'}; REST sync still reconciles every 60 s` });
      else if (lastMsg && age(now, lastMsg)! > T.streamSilentMs) issues.push({ ...base, level: 'WARN', code: 'STREAM_SILENT', detail: `private stream OPEN but no message for ${Math.round(age(now, lastMsg)! / 1000)} s` });
    }

    // Quantity agreement (Bitunix mirror), judged only on a fresh sync and with nothing in flight.
    if (c.exchange === 'BITUNIX' && status === 'CURRENT') {
      const legs = await db.select().from(exchangePositions).where(and(eq(exchangePositions.connectionId, c.id), eq(exchangePositions.status, 'OPEN')));
      const traded = new Set(
        (await db.select({ s: instruments.exchangeSymbol }).from(orderBlocks).innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId)).where(and(eq(orderBlocks.ownerId, c.ownerId), eq(orderBlocks.mode, 'LIVE'), eq(instruments.exchange, 'BITUNIX')))).map((x) => x.s)
      );
      const mine = openLive.filter((x) => x.p.ownerId === c.ownerId && x.exchange === 'BITUNIX');
      const keys = new Set([...legs.filter((l) => traded.has(l.symbol)).map((l) => `${l.symbol}|${l.side}`), ...mine.map((m) => `${m.symbol}|${m.p.side}`)]);
      for (const k of keys) {
        const [symbol, side] = k.split('|') as [string, string];
        const inFlight = unresolved.some((u) => u.i.ownerId === c.ownerId && u.exchange === 'BITUNIX' && mine.some((m) => m.p.instrumentId === u.i.instrumentId && m.symbol === symbol));
        if (inFlight) continue;
        const ex = legs.filter((l) => l.symbol === symbol && l.side === side).reduce((s, l) => s.plus(l.qty), D(0));
        const tp = mine.filter((m) => m.symbol === symbol && m.p.side === side).reduce((s, m) => s.plus(m.p.contracts), D(0));
        if (!ex.eq(tp))
          issues.push({
            ...base,
            level: 'ERROR',
            code: 'QUANTITY_MISMATCH',
            symbol,
            detail: `${symbol} ${side}: exchange holds ${ex.toFixed()} on ${legs.filter((l) => l.symbol === symbol && l.side === side).length} leg(s), TrendPilot manages ${tp.toFixed()}${ex.gt(tp) ? ' — exposure no TrendPilot position manages' : ' — TrendPilot shows more than the exchange holds'}`
          });
      }
    }
  }

  // Position-level anomalies.
  for (const { p, exchange, symbol, email } of openLive) {
    const c = connOf(p.ownerId, exchange);
    const base = { exchange, connectionId: c?.id ?? null, ownerEmail: email, positionId: p.id, symbol: symbol ?? undefined };
    if (p.exchangeFlatAt && p.exchangeContracts !== null && D(p.exchangeContracts).isZero() && age(now, p.exchangeFlatAt)! > T.finalizationPendingMs)
      issues.push({ ...base, level: 'ERROR', code: 'FINALIZATION_PENDING', detail: `exchange confirmed flat at ${p.exchangeFlatAt.toISOString()} but the position is still OPEN (${p.contracts} managed); shown as flat, accounting pending — see the sync log / ops:position-recovery` });
    if (D(p.contracts).isZero()) issues.push({ ...base, level: 'ERROR', code: 'ZERO_CONTRACTS_OPEN', detail: `OPEN with 0 contracts since ${p.updatedAt.toISOString()}; needs ops:position-recovery` });
    else if (exchange === 'BITUNIX' && !p.exchangePositionRef && age(now, p.openedAt)! > T.unlinkedGraceMs)
      issues.push({ ...base, level: 'ERROR', code: 'UNLINKED_POSITION', detail: `no Bitunix positionId stored ${Math.round(age(now, p.openedAt)! / 60_000)} min after opening; exchange-side closes cannot be matched; needs ops:position-recovery` });
    if (p.exitHaltedAt) issues.push({ ...base, level: 'WARN', code: 'EXITS_HALTED', detail: `automatic exits halted since ${p.exitHaltedAt.toISOString()}: ${p.exitHaltReason ?? ''}`.slice(0, 300) });
  }
  const rejected = await db
    .select({ positionId: orderIntents.positionId, n: sql<number>`count(*)::int`, last: sql<string>`max(${orderIntents.stateReason})` })
    .from(orderIntents)
    .innerJoin(positions, eq(positions.id, orderIntents.positionId))
    .where(and(eq(orderIntents.kind, 'CLOSE'), eq(orderIntents.mode, 'LIVE'), eq(orderIntents.state, 'REJECTED'), eq(positions.status, 'OPEN'), gte(orderIntents.createdAt, new Date(now.getTime() - T.closeRejectWindowMs)), ...(o.ownerId ? [eq(orderIntents.ownerId, o.ownerId)] : [])))
    .groupBy(orderIntents.positionId);
  for (const r of rejected) {
    if (r.n < T.closeRejectCount) continue;
    const pos = openLive.find((x) => x.p.id === r.positionId);
    const c = pos ? connOf(pos.p.ownerId, pos.exchange) : null;
    issues.push({ level: 'ERROR', code: 'REPEATED_CLOSE_FAILURE', exchange: pos?.exchange ?? null, connectionId: c?.id ?? null, ownerEmail: pos?.email ?? null, positionId: r.positionId ?? undefined, symbol: pos?.symbol ?? undefined, detail: `${r.n} close attempts rejected in 24 h (e.g. ${r.last ?? '?'}) and the position is still open` });
  }

  // Intents that stay unresolved.
  for (const { i, exchange, email } of unresolved) {
    const a = age(now, i.submittedAt ?? i.createdAt)!;
    if (a <= T.intentStaleMs) continue;
    const c = connOf(i.ownerId, exchange);
    issues.push({ level: 'ERROR', code: 'UNRESOLVED_INTENT', exchange, connectionId: c?.id ?? null, ownerEmail: email, intentId: i.id, detail: `${i.kind} ${i.side} ${i.state} for ${Math.round(a / 1000)} s (client ID ${i.clientOrderId}${i.exchangeOrderId ? `, exchange order ${i.exchangeOrderId}` : ''}); last note: ${(i.lastReconcileNote ?? '-').slice(0, 160)}` });
  }

  // Flat-confirmed closes whose fills are still not listed.
  const pendingFills = await db
    .select({ p: positions, exchange: paperAccounts.exchange, email: users.email })
    .from(positions)
    .innerJoin(paperAccounts, eq(paperAccounts.id, positions.paperAccountId))
    .innerJoin(users, eq(users.id, positions.ownerId))
    .where(and(eq(positions.mode, 'LIVE'), eq(positions.exchangeCloseState, 'FILLS_PENDING'), ...(o.ownerId ? [eq(positions.ownerId, o.ownerId)] : [])));
  for (const { p, exchange, email } of pendingFills) {
    const since = p.exchangeFlatAt ?? p.updatedAt;
    if (age(now, since)! <= T.fillsPendingMs) continue;
    issues.push({ level: 'WARN', code: 'FILLS_PENDING_STALE', exchange, connectionId: connOf(p.ownerId, exchange)?.id ?? null, ownerEmail: email, positionId: p.id, detail: `closing fills for ${p.exchangePendingContracts ?? '?'} still not listed ${Math.round(age(now, since)! / 60_000)} min after the exchange confirmed the close` });
  }

  // One TrendPilot client ID on several exchange orders (Bitunix accepts repeats).
  const dupes = await db
    .select({ connectionId: exchangeAccountEvents.connectionId, ownerId: exchangeAccountEvents.ownerId, exchange: exchangeAccountEvents.exchange, clientId: sql<string>`${exchangeAccountEvents.detail}->>'clientId'`, n: sql<number>`count(distinct ${exchangeAccountEvents.exchangeOrderId})::int`, symbol: sql<string>`max(${exchangeAccountEvents.symbol})` })
    .from(exchangeAccountEvents)
    .where(and(eq(exchangeAccountEvents.kind, 'ORDER'), eq(exchangeAccountEvents.origin, 'TRENDPILOT'), gte(exchangeAccountEvents.createdAt, new Date(now.getTime() - T.duplicateLookbackMs)), ...(o.ownerId ? [eq(exchangeAccountEvents.ownerId, o.ownerId)] : [])))
    .groupBy(exchangeAccountEvents.connectionId, exchangeAccountEvents.ownerId, exchangeAccountEvents.exchange, sql`${exchangeAccountEvents.detail}->>'clientId'`)
    .having(sql`count(distinct ${exchangeAccountEvents.exchangeOrderId}) > 1`);
  for (const d of dupes) {
    const email = conns.find((x) => x.c.id === d.connectionId)?.email ?? null;
    issues.push({ level: 'ERROR', code: 'DUPLICATE_CLIENT_ORDER', exchange: d.exchange, connectionId: d.connectionId, ownerEmail: email, symbol: d.symbol, detail: `client ID ${d.clientId} is on ${d.n} exchange orders (${d.symbol}): one TrendPilot order was executed ${d.n} times` });
  }

  // Live order jobs that failed permanently recently (older DEAD jobs are covered by the jobs alert).
  const dead = await db
    .select({ j: jobs, i: orderIntents, exchange: paperAccounts.exchange, email: users.email })
    .from(jobs)
    .innerJoin(orderIntents, sql`${orderIntents.id}::text = ${jobs.payload}->>'intentId'`)
    .innerJoin(paperAccounts, eq(paperAccounts.id, orderIntents.paperAccountId))
    .innerJoin(users, eq(users.id, orderIntents.ownerId))
    .where(and(eq(jobs.status, 'DEAD'), inArray(jobs.kind, ['paper.submit', 'paper.close']), eq(orderIntents.mode, 'LIVE'), gte(jobs.updatedAt, new Date(now.getTime() - T.deadJobLookbackMs)), ...(o.ownerId ? [eq(orderIntents.ownerId, o.ownerId)] : [])));
  for (const { j, i, exchange, email } of dead)
    issues.push({ level: 'ERROR', code: 'DEAD_LIVE_JOB', exchange, connectionId: connOf(i.ownerId, exchange)?.id ?? null, ownerEmail: email, intentId: i.id, detail: `${j.kind} DEAD after ${j.attempts}/${j.maxAttempts}: ${(j.lastError ?? '').slice(0, 160)} (intent ${i.state})` });

  return { checkedAt: now.toISOString(), thresholds: T, connections, issues };
}

/** One-line rendering for logs and the Operations alert list. */
export const reconciliationIssueText = (i: ReconciliationIssue): string =>
  `${i.code}${i.exchange ? ` ${i.exchange}` : ''}${i.ownerEmail ? ` ${i.ownerEmail}` : ''}${i.symbol ? ` ${i.symbol}` : ''}${i.positionId ? ` position ${i.positionId}` : ''}${i.intentId ? ` intent ${i.intentId}` : ''}: ${i.detail}`;

