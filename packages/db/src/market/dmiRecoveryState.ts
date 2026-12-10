import { and, asc, eq } from 'drizzle-orm';
import type { Executor } from '../client';
import { marketCandleRecoveryFetches } from '../schema';

/**
 * Bookkeeping of the bounded candle-data recovery for one signal candle (see dmiRecovery.ts).
 * Market data only: the key is (contract, timeframe, signal candle); no investor, account or
 * credential data.
 *
 * Two kinds of state, kept apart on purpose:
 *
 *   CONTROL (durable, table market_candle_recovery_fetches, migration 0047): the refetches. A refetch
 *   is sent only after its attempt row (1..4) is inserted; the primary key makes the limit hold across
 *   worker restarts, duplicate dispatch jobs and several worker processes. `persistent` (the exchange
 *   returned the same failing data) is stored there too, so every process stops waiting at once.
 *
 *   DIAGNOSTIC (in-process, this map): `waits`, the number of dispatch runs that left the entry
 *   pending. It limits nothing (the wait itself is bounded by emaCandleWaitAllowed, from the signal's
 *   close time in the database); after a restart it restarts from 0, which only affects the count shown.
 */

export const dmiRecoveryKey = (i: { instrumentId: string; interval: string; signalBarOpen: Date }) => `${i.instrumentId}|${i.interval}m|${i.signalBarOpen.toISOString()}`;

/* ───────────── diagnostic: waits (per process) ───────────── */

const MAX = 1024;
const waits = new Map<string, number>();

export function countDmiRecoveryWait(key: string): number {
  const n = (waits.get(key) ?? 0) + 1;
  waits.delete(key);
  waits.set(key, n);
  while (waits.size > MAX) waits.delete(waits.keys().next().value!);
  return n;
}
export const dmiRecoveryWaitsOf = (key: string) => waits.get(key) ?? 0;

/** Test seam: clears the in-process wait counts (the durable fetch rows go with the database). */
export const clearDmiRecoveryState = () => waits.clear();

/* ───────────── control: refetches (durable) ───────────── */

export interface DmiRecoveryFetchState {
  /** Refetch attempts claimed so far (all processes). */
  fetches: number;
  lastFetchAtMs: number | null;
  /** A refetch returned the same failing data. */
  persistent: boolean;
  lastFetchError: string | null;
}

export interface DmiRecoveryTarget {
  instrumentId: string;
  interval: string;
  signalBarOpen: Date;
}

const where = (t: DmiRecoveryTarget) =>
  and(eq(marketCandleRecoveryFetches.instrumentId, t.instrumentId), eq(marketCandleRecoveryFetches.interval, t.interval), eq(marketCandleRecoveryFetches.signalBarOpen, t.signalBarOpen));

export async function dmiRecoveryFetchState(db: Executor, t: DmiRecoveryTarget): Promise<DmiRecoveryFetchState> {
  const rows = await db.select().from(marketCandleRecoveryFetches).where(where(t)).orderBy(asc(marketCandleRecoveryFetches.attempt));
  const last = rows.at(-1);
  return { fetches: rows.length, lastFetchAtMs: last ? last.claimedAt.getTime() : null, persistent: rows.some((r) => r.persistent), lastFetchError: last?.error ?? null };
}

/**
 * Claims refetch `attempt` for this signal candle. Returns false when another run (any process)
 * already claimed it: that run sends the request, this one does not.
 */
export async function claimDmiRecoveryFetch(db: Executor, t: DmiRecoveryTarget & { attempt: number; windowBars: number; at: Date; by: string; causeBefore: string }): Promise<boolean> {
  const rows = await db
    .insert(marketCandleRecoveryFetches)
    .values({ instrumentId: t.instrumentId, interval: t.interval, signalBarOpen: t.signalBarOpen, attempt: t.attempt, windowBars: t.windowBars, claimedAt: t.at, claimedBy: t.by, causeBefore: t.causeBefore })
    .onConflictDoNothing()
    .returning({ attempt: marketCandleRecoveryFetches.attempt });
  return rows.length === 1;
}

export async function finishDmiRecoveryFetch(
  db: Executor,
  t: DmiRecoveryTarget & { attempt: number; outcome: 'FETCHED' | 'FETCH_FAILED'; fetched?: number; written?: number; persistent?: boolean; error?: string | null; causeAfter?: string | null }
) {
  await db
    .update(marketCandleRecoveryFetches)
    .set({ outcome: t.outcome, fetched: t.fetched ?? null, written: t.written ?? null, persistent: t.persistent ?? false, error: t.error ?? null, causeAfter: t.causeAfter ?? null })
    .where(and(where(t), eq(marketCandleRecoveryFetches.attempt, t.attempt)));
}
