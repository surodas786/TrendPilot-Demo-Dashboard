import { and, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import type { Db, Executor } from '../client';
import { recordAudit } from '../repos/audit';
import { auditEvents, exchangeConnections, orderIntents, paperAccounts, positions } from '../schema';
const UNRESOLVED = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'] as const;

/**
 * Halt origin and recovery for one exchange connection (migration 0038).
 *
 * Production 20–27 Nov 2026: the Live guard halted Bitunix connections on orders Bitunix had
 * accepted and filled seconds later (UNCERTAIN_ORDER, and once PROTECTION_FAILURE while the new leg
 * was not listed yet). Each halt stayed until an administrator resumed it, so an investor's Bitunix
 * trading stopped about once a day.
 *
 * A SYSTEM halt for a condition that reconciliation can settle is AUTO: the worker lifts it once the
 * evidence shows recovery. Operator and investor halts, and system halts for a genuine problem
 * (position mode, a stop never found at the exchange, repeated automatic halts) are MANUAL and are
 * only resumed by an administrator, as before. Lifting a halt never replays a skipped signal.
 */
export type HaltOrigin = 'OPERATOR' | 'INVESTOR' | 'SYSTEM';
export type HaltRecovery = 'AUTO' | 'MANUAL';

export const HALT_AUTO_RESUME_ACTION = 'LIVE_ENTRIES_AUTO_RESUME';
/** More automatic recoveries than this within 24 h turn the next automatic halt MANUAL. */
export const MAX_AUTO_RECOVERIES_PER_DAY = 3;

const CLIENT_ID = /^[0-9a-f]{32}$/;

/** Who set a halt, from the actor and the reason prefix each path writes (OPERATOR … / INVESTOR …). */
export function haltOriginOf(reason: string, actorUserId: string | null): HaltOrigin {
  if (reason.startsWith('OPERATOR ')) return 'OPERATOR';
  if (reason.startsWith('INVESTOR ')) return 'INVESTOR';
  return actorUserId ? 'OPERATOR' : 'SYSTEM';
}

/** The order a system halt refers to (UNCERTAIN_ORDER <id>, PROTECTION_FAILURE <id>, POSITION_MODE <id>: …). */
export function haltRefOf(reason: string): string | null {
  const ref = reason.split(/[\s:]+/)[1] ?? '';
  return CLIENT_ID.test(ref) ? ref : null;
}

/** The first word of a halt reason: UNCERTAIN_ORDER, PROTECTION_FAILURE, POSITION_MODE, DRIFT, LIGHTER_DRIFT, OPERATOR, INVESTOR. */
export const haltKindOf = (reason: string | null): string => (reason ?? '').split(/[\s:]/)[0] || 'UNKNOWN';

/**
 * AUTO only for system halts whose cause a reconciliation can settle: an uncertain order (resolved
 * by client ID), an unverified stop (the position ends protected or closed), and exchange drift
 * (gone on a later complete sync). A position-mode change is MANUAL: the account must be checked.
 */
export function haltRecoveryPolicy(reason: string, origin: HaltOrigin): HaltRecovery {
  if (origin !== 'SYSTEM') return 'MANUAL';
  const kind = haltKindOf(reason);
  if (kind === 'UNCERTAIN_ORDER' || kind === 'PROTECTION_FAILURE') return 'AUTO';
  if ((kind === 'DRIFT' || kind === 'LIGHTER_DRIFT') && !reason.includes('POSITION_MODE_CHANGED')) return 'AUTO';
  return 'MANUAL';
}

export const HALT_RECOVERY_TEXT: Record<HaltRecovery, string> = {
  AUTO: 'Temporary automatic block: lifted automatically once a reconciliation confirms the order is resolved and every position is protected.',
  MANUAL: 'An administrator resumes entries after review.'
};

type ConnectionRow = typeof exchangeConnections.$inferSelect;

export interface RecoveryCheck {
  connectionId: string;
  exchange: string;
  ownerId: string;
  outcome: 'RECOVERED' | 'WAITING' | 'MANUAL';
  note: string;
}

const TERMINAL = ['FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED'];

/**
 * Why an AUTO halt cannot be lifted yet (WAITING), why it must stay with an administrator (MANUAL),
 * or null when every condition is met. Reads only this connection's own exchange account.
 */
export async function recoveryBlocker(tx: Executor, conn: ConnectionRow, now: Date): Promise<{ outcome: 'WAITING' | 'MANUAL'; note: string } | null> {
  const ex = conn.exchange;
  const label = ex === 'BITUNIX' ? 'Bitunix' : ex === 'LIGHTER' ? 'Lighter' : 'MEXC';
  const haltedAt = conn.haltedAt ?? now;

  // Repeated automatic halts point at a persistent problem: hand it to an administrator.
  const [recent] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(auditEvents)
    .where(and(eq(auditEvents.action, HALT_AUTO_RESUME_ACTION), eq(auditEvents.targetId, conn.id), gte(auditEvents.createdAt, new Date(now.getTime() - 86_400_000))));
  if ((recent?.n ?? 0) >= MAX_AUTO_RECOVERIES_PER_DAY) return { outcome: 'MANUAL', note: `${recent!.n} automatic recoveries in the last 24 h: an administrator reviews this account before entries resume.` };

  const accounts = (await tx.select({ id: paperAccounts.id }).from(paperAccounts).where(and(eq(paperAccounts.ownerId, conn.ownerId), eq(paperAccounts.mode, 'LIVE'), eq(paperAccounts.exchange, ex)))).map((a) => a.id);

  // The order behind the halt must be settled at the exchange, by client order ID.
  const ref = conn.haltRef;
  if (ref && accounts.length) {
    const [intent] = await tx.select().from(orderIntents).where(and(eq(orderIntents.clientOrderId, ref), inArray(orderIntents.paperAccountId, accounts)));
    if (intent && !TERMINAL.includes(intent.state)) return { outcome: 'WAITING', note: `Order ${ref} is still ${intent.state} at ${label}; it is reconciled by client order ID before anything else.` };
    if (intent?.state === 'FILLED') {
      const [pos] = await tx.select().from(positions).where(eq(positions.openIntentId, intent.id));
      if (haltKindOf(conn.haltReason) === 'PROTECTION_FAILURE') {
        // A stop that was never found at the exchange is a protection problem, not a delay.
        const stop = pos?.stopOrderRef ?? null;
        if (!stop || stop.endsWith(':missing')) return { outcome: 'MANUAL', note: `No stop was found at ${label} for order ${ref}: protection needs an administrator's review.` };
      }
      if (pos && pos.status === 'OPEN' && pos.protectionStatus !== 'PROTECTED') return { outcome: 'WAITING', note: `The position of order ${ref} is ${pos.protectionStatus}; waiting for a verified stop or its close.` };
    }
  }

  if (accounts.length) {
    const busy = await tx.select({ cid: orderIntents.clientOrderId, state: orderIntents.state }).from(orderIntents).where(and(inArray(orderIntents.paperAccountId, accounts), inArray(orderIntents.state, [...UNRESOLVED])));
    if (busy.length) return { outcome: 'WAITING', note: `${busy.length} ${label} order(s) still unresolved (${busy.map((b) => `${b.cid} ${b.state}`).join(', ').slice(0, 160)}).` };
    const unprotected = await tx.select({ id: positions.id, status: positions.protectionStatus }).from(positions).where(and(inArray(positions.paperAccountId, accounts), eq(positions.status, 'OPEN'), ne(positions.protectionStatus, 'PROTECTED')));
    if (unprotected.length) return { outcome: 'WAITING', note: `${unprotected.length} open ${label} position(s) without a verified stop.` };
  }
  if ((conn.drift as unknown[]).length) return { outcome: 'WAITING', note: `${label} and TrendPilot still disagree (${(conn.drift as { kind?: string; symbol?: string }[]).map((d) => `${d.kind} ${d.symbol}`).join(', ').slice(0, 160)}).` };
  // The decision rests on the exchange's own records: a complete sync must have run after the halt.
  if (!conn.lastSyncOkAt || conn.lastSyncOkAt.getTime() <= haltedAt.getTime()) return { outcome: 'WAITING', note: `Waiting for a successful ${label} account sync after the halt.` };
  return null;
}

/**
 * Lifts every AUTO halt whose recovery is confirmed; records the evaluation on the others. MANUAL
 * halts (operator, investor, genuine problems) are never touched. Idempotent: each connection is
 * re-read under a row lock and only an AUTO halt that is still in place is changed.
 */
export async function recoverAutomaticHalts(db: Db, now: Date): Promise<RecoveryCheck[]> {
  const candidates = await db.select({ id: exchangeConnections.id }).from(exchangeConnections).where(and(eq(exchangeConnections.entriesHalted, true), eq(exchangeConnections.haltRecovery, 'AUTO')));
  const out: RecoveryCheck[] = [];
  for (const { id } of candidates) {
    const r = await db.transaction(async (tx): Promise<RecoveryCheck | null> => {
      const [conn] = await tx.select().from(exchangeConnections).where(eq(exchangeConnections.id, id)).for('update');
      if (!conn || !conn.entriesHalted || conn.haltRecovery !== 'AUTO') return null;
      const base = { connectionId: conn.id, exchange: conn.exchange, ownerId: conn.ownerId };
      const blocker = await recoveryBlocker(tx, conn, now);
      if (blocker) {
        await tx
          .update(exchangeConnections)
          .set({ haltRecovery: blocker.outcome === 'MANUAL' ? 'MANUAL' : 'AUTO', haltRecoveryNote: blocker.note.slice(0, 500), haltCheckedAt: now, ...(blocker.outcome === 'MANUAL' ? { revision: sql`${exchangeConnections.revision} + 1` } : {}), updatedAt: sql`now()` })
          .where(eq(exchangeConnections.id, conn.id));
        return { ...base, ...blocker };
      }
      const note = 'Recovered automatically: the order is resolved at the exchange, every position is protected, no drift, and a sync after the halt succeeded.';
      await tx
        .update(exchangeConnections)
        .set({
          entriesHalted: false,
          haltReason: null,
          haltedAt: null,
          haltOrigin: null,
          haltRef: null,
          haltRecovery: null,
          haltRecoveryNote: null,
          haltCheckedAt: now,
          lastHalt: { origin: conn.haltOrigin, reason: conn.haltReason, ref: conn.haltRef, haltedAt: conn.haltedAt?.toISOString() ?? null, resumedAt: now.toISOString(), resumedBy: 'AUTO', note },
          revision: sql`${exchangeConnections.revision} + 1`,
          updatedAt: sql`now()`
        })
        .where(eq(exchangeConnections.id, conn.id));
      await recordAudit(tx, {
        actorUserId: null,
        action: HALT_AUTO_RESUME_ACTION,
        targetType: 'exchange_connection',
        targetId: conn.id,
        result: 'SUCCESS',
        metadata: { reason: conn.haltReason, ref: conn.haltRef, haltedAt: conn.haltedAt?.toISOString() ?? null, lastSyncOkAt: conn.lastSyncOkAt?.toISOString() ?? null, note },
        correlationId: 'halt-recovery'
      });
      return { ...base, outcome: 'RECOVERED', note };
    });
    if (r) out.push(r);
  }
  return out;
}
