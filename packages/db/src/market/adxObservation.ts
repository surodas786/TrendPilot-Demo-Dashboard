import { and, desc, eq, gte } from 'drizzle-orm';
import { DomainError, ErrorCode, observationCandidateSchema, type AdxGateResult, type AdxSettings } from '@trendpilot/domain';
import type { Executor } from '../client';
import { adxObservationConfigs, adxObservationDecisions, instruments, orderBlocks, signalEvents, strategyVersions } from '../schema';
import { dmiGateFor } from './dmiFilter';

/**
 * Optional observation of a CANDIDATE trend-filter configuration beside a strategy version's active
 * one (migration 0044). Off by default.
 *
 * - Only the active configuration controls real orders. The candidate is evaluated after the active
 *   entry decision, from the same signal candle, and only RECORDED in adx_observation_decisions
 *   (never in signal_decisions, never an order intent, never a venue call).
 * - It runs inside a savepoint and swallows every error: a candidate failure never disturbs the
 *   active entry, its reservation or the dispatch.
 * - It compares filter DECISIONS only. There is no shadow-position simulator in TrendPilot, so no
 *   P&L comparison is produced; a count of accepted/rejected signals is not a profitability result.
 */

export const OBSERVATION_NOTE =
  'Hypothetical: the candidate configuration never places, cancels or changes orders. These are filter decisions only; no P&L comparison is available (TrendPilot has no isolated shadow-position replay).';


export interface ObservationConfigDto {
  strategyVersionId: string;
  enabled: boolean;
  candidate: AdxSettings | null;
  revision: number;
  updatedAt: string | null;
}

export async function getObservationConfig(db: Executor, strategyVersionId: string): Promise<ObservationConfigDto> {
  const [row] = await db.select().from(adxObservationConfigs).where(eq(adxObservationConfigs.strategyVersionId, strategyVersionId));
  if (!row) return { strategyVersionId, enabled: false, candidate: null, revision: 0, updatedAt: null };
  const parsed = observationCandidateSchema.safeParse(row.candidate);
  return { strategyVersionId, enabled: row.enabled && parsed.success, candidate: parsed.success ? parsed.data : null, revision: row.revision, updatedAt: row.updatedAt.toISOString() };
}

/** Admin: turn observation on/off and set the candidate. Allowed on published versions (it never affects orders). */
export async function setObservationConfig(db: Executor, i: { strategyVersionId: string; enabled: boolean; candidate: AdxSettings; updatedBy: string; expectedRevision?: number | null; now: Date }): Promise<ObservationConfigDto> {
  const [v] = await db.select({ id: strategyVersions.id }).from(strategyVersions).where(eq(strategyVersions.id, i.strategyVersionId));
  if (!v) throw new DomainError(404, ErrorCode.NOT_FOUND, 'Not found.');
  const [row] = await db.select().from(adxObservationConfigs).where(eq(adxObservationConfigs.strategyVersionId, i.strategyVersionId)).for('update');
  if (i.expectedRevision !== undefined && i.expectedRevision !== null && (row?.revision ?? 0) !== i.expectedRevision) {
    throw new DomainError(409, ErrorCode.CONFLICT, 'The observation settings were changed by someone else. Reload and try again.');
  }
  if (!row) await db.insert(adxObservationConfigs).values({ strategyVersionId: i.strategyVersionId, enabled: i.enabled, candidate: i.candidate, updatedBy: i.updatedBy, updatedAt: i.now });
  else await db.update(adxObservationConfigs).set({ enabled: i.enabled, candidate: i.candidate, updatedBy: i.updatedBy, revision: row.revision + 1, updatedAt: i.now }).where(eq(adxObservationConfigs.strategyVersionId, i.strategyVersionId));
  return getObservationConfig(db, i.strategyVersionId);
}

/**
 * Records the candidate's hypothetical filter outcome for one evaluated entry. Never throws.
 * `active` is the active configuration's filter result (null when the entry never reached it).
 */
export async function observeCandidate(
  tx: Executor,
  i: {
    event: { id: string; interval: string; barOpenAt: Date };
    block: { id: string; ownerId: string; instrumentId: string; strategyVersionId: string };
    version: { id: string };
    side: 'LONG' | 'SHORT';
    now: Date;
    active: AdxGateResult | null;
    outcome: { status: string; reason: string | null };
  }
): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      const cfg = await getObservationConfig(sp, i.version.id);
      if (!cfg.enabled || !cfg.candidate) return;
      const [inst] = await sp.select({ id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol }).from(instruments).where(eq(instruments.id, i.block.instrumentId));
      if (!inst) return;
      const candidate = await dmiGateFor(sp, { settings: cfg.candidate, instrument: inst, interval: i.event.interval, side: i.side, signalBarOpen: i.event.barOpenAt, now: i.now });
      await sp
        .insert(adxObservationDecisions)
        .values({
          eventId: i.event.id,
          ownerId: i.block.ownerId,
          orderBlockId: i.block.id,
          strategyVersionId: i.block.strategyVersionId,
          side: i.side,
          activePass: i.active ? i.active.pass : null,
          activeReason: i.active?.reason ?? null,
          activeEntryStatus: i.outcome.status,
          activeEntryReason: i.outcome.reason,
          candidatePass: candidate.pass,
          candidateReason: candidate.reason,
          detail: { note: OBSERVATION_NOTE, candidateRevision: cfg.revision, candidate: candidate.detail, active: i.active?.detail ?? null },
          evaluatedAt: i.now
        })
        .onConflictDoNothing();
    });
  } catch {
    // Observation only: the savepoint is rolled back; the active decision stands untouched.
  }
}

export interface ObservationSummaryDto {
  strategyVersionId: string;
  note: string;
  counts: { total: number; bothPass: number; activeOnly: number; candidateOnly: number; bothReject: number; activeNotEvaluated: number; candidateDataProblems: number };
  recent: {
    eventId: string;
    signalBarOpen: string | null;
    side: 'LONG' | 'SHORT';
    activeFilter: string;
    activeEntry: string;
    candidateFilter: string;
    candidateReadable: string | null;
    evaluatedAt: string;
  }[];
}

/** Admin: decision comparison (not a trade or P&L comparison). */
export async function observationSummary(db: Executor, strategyVersionId: string, opts: { since?: Date; limit?: number } = {}): Promise<ObservationSummaryDto> {
  const conds = [eq(adxObservationDecisions.strategyVersionId, strategyVersionId)];
  if (opts.since) conds.push(gte(adxObservationDecisions.evaluatedAt, opts.since));
  const rows = await db
    .select({ d: adxObservationDecisions, barOpenAt: signalEvents.barOpenAt })
    .from(adxObservationDecisions)
    .innerJoin(signalEvents, eq(signalEvents.id, adxObservationDecisions.eventId))
    .innerJoin(orderBlocks, eq(orderBlocks.id, adxObservationDecisions.orderBlockId))
    .where(and(...conds))
    .orderBy(desc(adxObservationDecisions.evaluatedAt));
  const counts = { total: rows.length, bothPass: 0, activeOnly: 0, candidateOnly: 0, bothReject: 0, activeNotEvaluated: 0, candidateDataProblems: 0 };
  for (const { d } of rows) {
    if (d.candidateReason.startsWith('INDICATOR_DATA_')) counts.candidateDataProblems += 1;
    // An entry stopped before the filter (e.g. contract disabled) has no active filter result.
    if (d.activePass === null) {
      counts.activeNotEvaluated += 1;
      continue;
    }
    const a = d.activePass;
    const c = d.candidatePass === true;
    if (a && c) counts.bothPass += 1;
    else if (a) counts.activeOnly += 1;
    else if (c) counts.candidateOnly += 1;
    else counts.bothReject += 1;
  }
  return {
    strategyVersionId,
    note: OBSERVATION_NOTE,
    counts,
    recent: rows.slice(0, opts.limit ?? 25).map(({ d, barOpenAt }) => ({
      eventId: d.eventId,
      signalBarOpen: barOpenAt?.toISOString() ?? null,
      side: d.side,
      activeFilter: d.activePass === null ? 'not evaluated' : `${d.activePass ? 'passed' : 'rejected'} (${d.activeReason})`,
      activeEntry: `${d.activeEntryStatus === 'ENTRY_APPROVED' ? 'entry approved (an approval is not a fill)' : 'entry skipped'}${d.activeEntryReason ? ` (${d.activeEntryReason})` : ''}`,
      candidateFilter: `would ${d.candidatePass ? 'pass' : 'reject'} (${d.candidateReason})`,
      candidateReadable: ((d.detail as { candidate?: { readable?: string } }).candidate?.readable ?? null) as string | null,
      evaluatedAt: d.evaluatedAt.toISOString()
    }))
  };
}
