import { and, eq, inArray, lte, ne, or, isNull, sql } from 'drizzle-orm';
import { DECISION_REASON_TEXT, decideSignalExit, DMI_LEGACY_CAUSES, ENTRY_REASON_TEXT, EMA_CANDLE_RETRY_MS, emaCandleWaitAllowed, EXIT_REASON_TEXT, evaluateBlockForSignal, isSmtEnforcing, type OppositePolicy, type SignalAction, type SignalGenerator, type SignalInterval, type SmtGateDetail, type Weekday, scheduleBlockedMessage, scheduleDecisionLog } from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { claimNextJob, completeJob, enqueueJob, failJob, FenceLostError, type JobRow } from '../jobs';
import { instruments, orderBlocks, orderIntents, positions, signalDecisions, signalEvents, smtObservations, strategyPackages, strategyVersions, users } from '../schema';
import { SIGNAL_DISPATCH_JOB } from './intake';
import { ENTRY_STEP, evaluateAndReserveEntry, PAPER_SUBMIT_JOB, processPaperSubmit, scheduleOf, type SubmitHooks, type SubmitSummary } from '../paper/entry';
import { MARKET_TICK_JOB, PAPER_CLOSE_JOB, PAPER_REVERSE_JOB, processMarketTick, processPaperClose, requestExit, type CloseSummary, type TickSummary } from '../paper/exits';
import { processPaperReverse, type ReverseSummary } from '../paper/reversal';
import { PAPER_FUNDING_JOB, processPaperFunding, type FundingSummary } from '../paper/funding';
import { signalCandlePending } from '../paper/market';
import { MAKER_ENTRY_JOB, processMakerEntry, supersedeMakerEntries, type MakerEntryStep } from '../live/makerEntry';
import { processTakeProfitLimits, TP_LIMIT_JOB, type TakeProfitSyncSummary } from '../live/takeProfitLimits';
import { refreshAdxContexts } from '../market/adx';
import { refreshSmtForEvent, smtCandlePending } from '../market/smt';
import { adxModeOfVersion, adxSettingsOfVersion } from '../repos/catalog';
import { dmiDataPending, recoverDmiForEvent } from '../market/dmiRecovery';

/**
 * Signal routing worker step (SIG-04/05, ARC-01). For one accepted event, every matching Paper
 * order block is evaluated independently and gets exactly one private outcome. The whole step
 * — outcomes, event status and fenced job completion — commits atomically, so a crash or retry
 * either finds nothing written or finds everything written; the unique (event, block, step) key
 * makes re-running harmless either way.
 */

export const DECISION_STEP = 'ENTRY_SCREEN_V1';
export const EXIT_STEP = 'EXIT_V1';

export interface DispatchHooks extends SubmitHooks {
  /** Test seam: called after each outcome insert (e.g. to simulate a crash mid-dispatch). */
  afterDecision?: (index: number) => void | Promise<void>;
}

export interface DispatchSummary {
  eventId: string;
  /** Routing screen (step ENTRY_SCREEN_V1). */
  evaluated: number;
  inserted: number;
  ready: number;
  skipped: number;
  /** Entry evaluation (step ENTRY_V1) for blocks that passed the screen. */
  entriesApproved: number;
  entriesSkipped: number;
  /** Exit evaluation (step EXIT_V1) for open positions in this strategy lineage. */
  exitsRequested: number;
  exitsHeld: number;
  /** CLOSE_AND_REVERSE: blocks whose opening leg waits for the confirmed close (paper.reverse). */
  reversalsPending: number;
  /**
   * EMA 200 entries whose signal-bar candle was not stored yet: not evaluated in this run; the event
   * is dispatched again shortly (bounded, see emaCandleWaitAllowed). Exits and screens are not delayed.
   */
  entriesWaitingForCandle: number;
}

export async function dispatchSignalEvent(tx: Executor, eventId: string, now: Date, hooks: DispatchHooks = {}): Promise<DispatchSummary> {
  const [event] = await tx.select().from(signalEvents).where(eq(signalEvents.id, eventId)).for('update');
  if (!event) throw new Error(`Signal event ${eventId} not found.`);
  const summary: DispatchSummary = { eventId, evaluated: 0, inserted: 0, ready: 0, skipped: 0, entriesApproved: 0, entriesSkipped: 0, exitsRequested: 0, exitsHeld: 0, reversalsPending: 0, entriesWaitingForCandle: 0 };

  if (event.disposition === 'DISPATCH') {
    // The instruments this event reaches: the route's own (MEXC) instrument and the explicit Bitunix
    // target snapshotted at intake. A block belongs to one instrument (one exchange), so it is
    // evaluated once; a block on any other instrument or exchange never sees this event.
    const instrumentIds = [event.instrumentId, ...(event.targetInstrumentIds ?? []).filter((id) => id !== event.instrumentId)];
    // STR-03/04/05: exits first, for open positions whose saved strategy is in this lineage. Pause,
    // weekday, EMA and account status are entry restrictions and never block a valid exit. Only
    // positions already open when the event arrived: re-running an older event (crash recovery)
    // must never act on a position opened after it, e.g. the opposite leg of a reversal.
    const open = await tx
      .select({ p: positions })
      .from(positions)
      .innerJoin(strategyVersions, eq(strategyVersions.id, positions.strategyVersionId))
      .innerJoin(orderIntents, eq(orderIntents.id, positions.openIntentId))
      .where(
        and(
          // The instruments this route delivers to now, OR a position this same TradingView stream
          // opened (same ingress, source chart and interval): removing or pausing a route target
          // never strands the exits of positions it opened .
          or(
            inArray(positions.instrumentId, instrumentIds),
            sql`exists (select 1 from ${signalEvents} se where se.id = ${orderIntents.eventId} and se.ingress_namespace = ${event.ingressNamespace} and se.source_exchange = ${event.sourceExchange} and se.source_symbol = ${event.sourceSymbol} and se.interval = ${event.interval})`
          ),
          eq(positions.status, 'OPEN'),
          eq(strategyVersions.packageId, event.packageId),
          lte(positions.openedAt, event.receivedAt),
          or(isNull(orderIntents.eventId), ne(orderIntents.eventId, event.id))
        )
      )
      .orderBy(positions.ownerId, positions.id);
    for (const { p } of open) {
      const [already] = await tx
        .select({ id: signalDecisions.id })
        .from(signalDecisions)
        .where(and(eq(signalDecisions.eventId, event.id), eq(signalDecisions.orderBlockId, p.orderBlockId), eq(signalDecisions.step, EXIT_STEP)));
      if (already) continue;
      const policy = ((p.settingsSnapshot as { strategyVersion?: { oppositePolicy?: OppositePolicy } }).strategyVersion?.oppositePolicy ?? 'KEEP_OPEN') as OppositePolicy;
      const d = decideSignalExit(event.action as SignalAction, p.side as 'LONG' | 'SHORT', policy);
      const base = { eventId: event.id, ownerId: p.ownerId, orderBlockId: p.orderBlockId, strategyVersionId: p.strategyVersionId!, step: EXIT_STEP, evaluatedAt: now, correlationId: event.correlationId };
      // ARC-02: exits are serialised per position; an exit already in flight is not duplicated.
      const [inFlight] =
        d.kind === 'CLOSE'
          ? await tx
              .select({ id: orderIntents.id })
              .from(orderIntents)
              .where(and(eq(orderIntents.positionId, p.id), inArray(orderIntents.state, ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'])))
          : [];
      if (d.kind === 'CLOSE' && inFlight) {
        await tx.insert(signalDecisions).values({ ...base, status: 'HELD', reason: 'EXIT_IN_PROGRESS', detail: { positionId: p.id, positionSide: p.side, savedPolicy: policy, wanted: d.reason, existingOrderId: inFlight.id } });
        summary.exitsHeld += 1;
      } else if (d.kind === 'CLOSE') {
        const [decision] = await tx
          .insert(signalDecisions)
          .values({ ...base, status: 'EXIT_REQUESTED', reason: d.reason, detail: { positionId: p.id, positionSide: p.side, savedPolicy: policy, reasonText: EXIT_REASON_TEXT[d.reason] } })
          .returning({ id: signalDecisions.id });
        const r = await requestExit(tx, { position: p, reason: d.reason, now, decisionId: decision!.id, eventId: event.id });
        if (r.status === 'REQUESTED') summary.exitsRequested += 1;
        else summary.exitsHeld += 1;
      } else {
        await tx.insert(signalDecisions).values({ ...base, status: 'HELD', reason: d.reason, detail: { positionId: p.id, positionSide: p.side, savedPolicy: policy } });
        summary.exitsHeld += 1;
      }
    }

    // STR-06: a block whose position is being closed for a reversal gets its opening leg later,
    // from paper.reverse, after the close is confirmed. Read from the recorded decisions so a
    // re-run of this dispatch behaves the same.
    const reversing = new Set(
      (
        await tx
          .select({ blockId: signalDecisions.orderBlockId })
          .from(signalDecisions)
          .where(and(eq(signalDecisions.eventId, event.id), eq(signalDecisions.step, EXIT_STEP), eq(signalDecisions.status, 'EXIT_REQUESTED'), eq(signalDecisions.reason, 'REVERSAL_CLOSE')))
      ).map((r) => r.blockId)
    );
    summary.reversalsPending = reversing.size;

    // SIG-04: the version stays pinned on the block; the route only names the lineage (package).
    const candidates = await tx
      .select({ block: orderBlocks, user: { id: users.id, status: users.status }, version: strategyVersions })
      .from(orderBlocks)
      .innerJoin(users, eq(users.id, orderBlocks.ownerId))
      .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
      // Removed (archived) blocks keep their history but never see new signals.
      .where(and(inArray(orderBlocks.instrumentId, instrumentIds), eq(strategyVersions.packageId, event.packageId), isNull(orderBlocks.archivedAt)))
      // Owner order = account-lock order: concurrent dispatches can never deadlock.
      .orderBy(orderBlocks.ownerId, orderBlocks.id);

    // Maker-first entries still working for these blocks: an opposite flip or a matching close signal
    // abandons the unfilled remainder at the entry job's next step (nothing more is sent for it).
    await supersedeMakerEntries(tx, { orderBlockIds: candidates.map((c) => c.block.id), action: event.action, eventReceivedAt: event.receivedAt, eventId: event.id }, now);

    for (const [i, c] of candidates.entries()) {
      const result = evaluateBlockForSignal({
        action: event.action as SignalAction,
        interval: event.interval as SignalInterval,
        barCloseAt: event.barCloseAt,
        evaluatedAt: now,
        user: { status: c.user.status },
        block: { status: c.block.status, mode: c.block.mode, direction: c.block.direction, weekdays: c.block.weekdays as Weekday[], timezone: c.block.timezone, tradingSchedule: scheduleOf(c.block) },
        version: { timeframe: c.version.timeframe, permittedDirections: c.version.permittedDirections, signalMaxAgeSeconds: c.version.signalMaxAgeSeconds }
      });
      summary.evaluated += 1;
      const rows = await tx
        .insert(signalDecisions)
        .values({
          eventId: event.id,
          ownerId: c.block.ownerId,
          orderBlockId: c.block.id,
          strategyVersionId: c.block.strategyVersionId,
          step: DECISION_STEP,
          status: result.status,
          reason: result.reason,
          detail: {
            side: result.side,
            failedChecks: result.failed,
            reasonText: result.reason ? ((result.reason === 'OUTSIDE_TRADING_WINDOW' || result.reason === 'DAY_DISABLED') && result.schedule ? scheduleBlockedMessage(result.schedule) : DECISION_REASON_TEXT[result.reason]) : null,
            signalAgeSeconds: result.signalAgeSeconds,
            blockRevision: c.block.revision,
            // CFG-04: decision time (UTC and schedule timezone), matched window, session date, next start.
            ...(result.schedule ? { schedule: scheduleDecisionLog(result.schedule, c.block.revision) } : {}),
            strategyVersion: c.version.version,
            mode: c.block.mode,
            note:
              result.status === 'READY_FOR_EVALUATION'
                ? 'Passed the routing checks of this slice. Not an approved entry and not a fill: EMA, market data, risk and sizing checks come later.'
                : null
          },
          evaluatedAt: now,
          correlationId: event.correlationId
        })
        .onConflictDoNothing({ target: [signalDecisions.eventId, signalDecisions.orderBlockId, signalDecisions.step] })
        .returning({ id: signalDecisions.id });
      let screenStatus: string = result.status;
      if (rows.length) {
        summary.inserted += 1;
        if (result.status === 'READY_FOR_EVALUATION') summary.ready += 1;
        else summary.skipped += 1;
      } else {
        // Retry: the screen outcome already exists; continue from what was recorded.
        const [prev] = await tx
          .select({ status: signalDecisions.status })
          .from(signalDecisions)
          .where(and(eq(signalDecisions.eventId, event.id), eq(signalDecisions.orderBlockId, c.block.id), eq(signalDecisions.step, DECISION_STEP)));
        screenStatus = prev!.status;
      }
      await hooks.afterDecision?.(i);

      // STR-01/02: a bullish flip can open a Long, a bearish flip a Short, from a confirmed flat scope.
      if (screenStatus === 'READY_FOR_EVALUATION' && result.side && !reversing.has(c.block.id)) {
        // EMA 200 and the ADX/DI filter (any mode but OFF) need the signal bar's own closed candle, which the exchange's kline API and
        // the candle sync deliver a few seconds after the bar closes, i.e. often after the alert. While
        // the bounded wait allows, leave this entry for the next run instead of recording
        // EMA_UNAVAILABLE / ADX_DATA_UNAVAILABLE (an entry already decided in an earlier run is not
        // affected: it is returned as is). Exits above never wait.
        // FIXED / CONDITIONAL ADX also waits while its window has a recoverable data problem (a gap,
        // too little history or an invalid candle that a refetch may correct, see dmiRecovery.ts): the
        // same bounded wait, never past the signal max age, and only for the original signal candle.
        // SMT in an enforcing mode waits the same way for the newest closed candle of both contracts of
        // its pair. SMT in OBSERVE mode never waits.
        const adxMode = adxModeOfVersion(c.version);
        const ownCandle = c.version.emaFilter === 'EMA200' || adxMode !== 'OFF';
        const smtEnforced = isSmtEnforcing(c.version.smtMode);
        if (
          (ownCandle || smtEnforced) &&
          emaCandleWaitAllowed({ barCloseAt: event.barCloseAt, now, signalMaxAgeSeconds: c.version.signalMaxAgeSeconds }) &&
          !(await entryDecided(tx, event.id, c.block.id)) &&
          ((ownCandle && (await signalCandlePending(tx, c.block.instrumentId, event.interval, event.barOpenAt))) ||
            (smtEnforced && (await smtWindowPending(tx, c.block.instrumentId, c.version, event.interval, event.barOpenAt))) ||
            ((adxMode === 'FIXED' || adxMode === 'CONDITIONAL') && (await adxWindowPending(tx, c.block.instrumentId, c.version, event.interval, event.barOpenAt, now))))
        ) {
          summary.entriesWaitingForCandle += 1;
          continue;
        }
        // Freshness at approval. A retry run (the candle wait above) reuses the routing screen recorded by
        // the first run, so the signal age is checked again here, at this run's time, against the pinned
        // version's max age: an entry is never approved after the signal expired while it waited.
        if (result.failed.includes('SIGNAL_STALE')) {
          const ins = await tx
            .insert(signalDecisions)
            .values({
              eventId: event.id,
              ownerId: c.block.ownerId,
              orderBlockId: c.block.id,
              strategyVersionId: c.block.strategyVersionId,
              step: ENTRY_STEP,
              status: 'SKIPPED',
              reason: 'SIGNAL_STALE',
              detail: { side: result.side, reasonText: ENTRY_REASON_TEXT.SIGNAL_STALE, signalAgeSeconds: result.signalAgeSeconds, signalMaxAgeSeconds: c.version.signalMaxAgeSeconds, strategyVersion: c.version.version, blockRevision: c.block.revision },
              evaluatedAt: now,
              correlationId: event.correlationId
            })
            .onConflictDoNothing({ target: [signalDecisions.eventId, signalDecisions.orderBlockId, signalDecisions.step] })
            .returning({ id: signalDecisions.id });
          if (ins.length) summary.entriesSkipped += 1;
          continue;
        }
        const entry = await evaluateAndReserveEntry(tx, { event, block: c.block, version: c.version, side: result.side, now });
        if (entry.status === 'ENTRY_APPROVED') summary.entriesApproved += 1;
        else summary.entriesSkipped += 1;
      }
    }
  }

  if (summary.entriesWaitingForCandle) {
    // Dispatch this event again shortly. Idempotent: one job per retry slot (dedupe key); exits,
    // screens and decided entries are not repeated. The wait is bounded by emaCandleWaitAllowed.
    const slot = Math.floor((now.getTime() - event.barCloseAt.getTime()) / EMA_CANDLE_RETRY_MS) + 1;
    await enqueueJob(tx, { kind: SIGNAL_DISPATCH_JOB, dedupeKey: `${SIGNAL_DISPATCH_JOB}:${event.id}:ema-candle:${slot}`, payload: { eventId: event.id, correlationId: event.correlationId, reason: 'EMA_SIGNAL_CANDLE_PENDING' }, runAfter: new Date(now.getTime() + EMA_CANDLE_RETRY_MS) });
  }
  await tx.update(signalEvents).set({ status: 'DISPATCHED', dispatchedAt: event.dispatchedAt ?? now }).where(eq(signalEvents.id, event.id));
  return summary;
}

async function smtWindowPending(tx: Executor, instrumentId: string, version: typeof strategyVersions.$inferSelect, interval: string, barOpen: Date): Promise<boolean> {
  const [inst] = await tx.select().from(instruments).where(eq(instruments.id, instrumentId));
  return !!inst && smtCandlePending(tx, { version, instrument: inst, signalBarOpen: barOpen, interval });
}

async function adxWindowPending(tx: Executor, instrumentId: string, version: typeof strategyVersions.$inferSelect, interval: string, barOpen: Date, now: Date): Promise<boolean> {
  const [inst] = await tx.select({ id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol }).from(instruments).where(eq(instruments.id, instrumentId));
  if (!inst) return false;
  const s = adxSettingsOfVersion(version);
  return dmiDataPending(tx, { instrument: inst, interval, settings: { diLength: s.diLength, adxSmoothing: s.adxSmoothing, adxRiseCount: s.adxRiseCount }, signalBarOpen: barOpen, now });
}

function dataProblemOf(v: unknown): NonNullable<NonNullable<NonNullable<SignalOutcomeDto['entry']>['adx']>['dataProblem']> | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' ? x : x === null || x === undefined ? undefined : String(x));
  const cause = DMI_LEGACY_CAUSES[String(d.cause)] ?? String(d.cause ?? '');
  // Old records (before 10 Dec 2026) named the failing candle candleOpen / missingCandleOpen.
  const failing = str(d.failingCandleOpen) ?? str(d.candleOpen) ?? str(d.missingCandleOpen) ?? str(d.at) ?? null;
  const hasValues = d.open !== undefined || d.high !== undefined;
  return {
    cause,
    causeText: str(d.causeText) ?? null,
    failingCandleOpen: failing,
    rule: str(d.rule) ?? null,
    values: hasValues ? { open: str(d.open), high: str(d.high), low: str(d.low), close: str(d.close), previousClose: (str(d.previousClose) ?? null) as string | null } : null
  };
}

const entryDecided = async (tx: Executor, eventId: string, blockId: string) =>
  (await tx.select({ id: signalDecisions.id }).from(signalDecisions).where(and(eq(signalDecisions.eventId, eventId), eq(signalDecisions.orderBlockId, blockId), eq(signalDecisions.step, ENTRY_STEP)))).length > 0;

export interface ProcessResult {
  job: Pick<JobRow, 'id' | 'kind' | 'attempts'> | null;
  outcome: 'IDLE' | 'DONE' | 'RETRY' | 'DEAD' | 'FENCE_LOST';
  summary?: DispatchSummary;
  submit?: SubmitSummary;
  close?: CloseSummary;
  tick?: TickSummary;
  reverse?: ReverseSummary;
  funding?: FundingSummary;
  maker?: MakerEntryStep;
  takeProfit?: TakeProfitSyncSummary;
  error?: string;
}

/** Claims one job and runs it. Safe to call concurrently from several workers. */
export async function processNextJob(
  db: Db,
  opts: { workerId: string; now?: Date; leaseMs?: number; hooks?: DispatchHooks; leaseNow?: Date }
): Promise<ProcessResult> {
  const now = opts.now ?? new Date();
  const leaseNow = opts.leaseNow ?? now;
  const job = await claimNextJob(db, { workerId: opts.workerId, now, leaseNow, leaseMs: opts.leaseMs ?? 30_000, kinds: [SIGNAL_DISPATCH_JOB, PAPER_SUBMIT_JOB, PAPER_CLOSE_JOB, PAPER_REVERSE_JOB, MARKET_TICK_JOB, PAPER_FUNDING_JOB, MAKER_ENTRY_JOB, TP_LIMIT_JOB] });
  if (!job) return { job: null, outcome: 'IDLE' };
  const ref = { id: job.id, kind: job.kind, attempts: job.attempts };
  try {
    if (job.kind === PAPER_SUBMIT_JOB) {
      const submit = await processPaperSubmit(db, job, now, opts.hooks);
      return { job: ref, outcome: 'DONE', submit };
    }
    if (job.kind === PAPER_CLOSE_JOB) {
      const close = await processPaperClose(db, job, now, opts.hooks);
      return { job: ref, outcome: 'DONE', close };
    }
    if (job.kind === PAPER_REVERSE_JOB) {
      const reverse = await processPaperReverse(db, job, now, opts.hooks);
      return { job: ref, outcome: 'DONE', reverse };
    }
    if (job.kind === PAPER_FUNDING_JOB) {
      const funding = await processPaperFunding(db, job);
      return { job: ref, outcome: 'DONE', funding };
    }
    if (job.kind === MAKER_ENTRY_JOB) {
      const maker = await processMakerEntry(db, job, now, opts.hooks);
      return { job: ref, outcome: 'DONE', maker };
    }
    if (job.kind === TP_LIMIT_JOB) {
      const takeProfit = await processTakeProfitLimits(db, job, now, { venue: opts.hooks?.venue });
      return { job: ref, outcome: 'DONE', takeProfit };
    }
    if (job.kind === MARKET_TICK_JOB) {
      const tick = await processMarketTick(db, job, now);
      return { job: ref, outcome: 'DONE', tick };
    }
    const { eventId } = job.payload as { eventId: string };
    await refreshAdxForEvent(db, eventId, now);
    await refreshSmtForEvent(db, eventId, now);
    // Bounded candle recovery for pending ADX entries (market data only; never throws).
    const startedMs = Date.now();
    const recovered = await recoverDmiForEvent(db, eventId, now);
    // A refetch is a network call (up to the client's timeout): decide with the time it actually is
    // now, so signal age, the candle wait and the max age are judged after the request, not before it.
    const decideAt = recovered.some((r) => r.action === 'FETCHED' || r.action === 'FETCH_FAILED') ? new Date(now.getTime() + Math.max(0, Date.now() - startedMs)) : now;
    const summary = await db.transaction(async (tx) => {
      const s = await dispatchSignalEvent(tx, eventId, decideAt, opts.hooks);
      // Fenced: if the lease expired and another worker reclaimed the job, this rolls back.
      await completeJob(tx, job);
      return s;
    });
    return { job: ref, outcome: 'DONE', summary };
  } catch (e) {
    if (e instanceof FenceLostError) return { job: ref, outcome: 'FENCE_LOST', error: e.message };
    const r = await failJob(db, job, e, leaseNow);
    return { job: ref, outcome: r, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Brings the ADX state of the contexts this event can open entries in up to date with the newest
 * closed candles, in short transactions of their own BEFORE the dispatch transaction (which then only
 * reads it). No ADX-enabled version in scope = one cheap query and nothing else. A failure here never
 * fails the dispatch: an out-of-date state blocks only ADX entries (data reason); exits are unaffected.
 */
export async function refreshAdxForEvent(db: Db, eventId: string, now: Date): Promise<void> {
  try {
    const [event] = await db.select({ instrumentId: signalEvents.instrumentId, targets: signalEvents.targetInstrumentIds, packageId: signalEvents.packageId, disposition: signalEvents.disposition }).from(signalEvents).where(eq(signalEvents.id, eventId));
    if (!event || event.disposition !== 'DISPATCH') return;
    await refreshAdxContexts(db, now, { instrumentIds: [event.instrumentId, ...(event.targets ?? [])], packageId: event.packageId });
  } catch {
    // The worker loop refreshes again; the entry gate reports stale data meanwhile.
  }
}

/** Processes jobs until the queue has nothing runnable. */
export async function drainJobs(db: Db, opts: { workerId: string; now?: () => Date; maxJobs?: number; hooks?: DispatchHooks }): Promise<ProcessResult[]> {
  const out: ProcessResult[] = [];
  for (let i = 0; i < (opts.maxJobs ?? 1000); i++) {
    const r = await processNextJob(db, { workerId: opts.workerId, now: opts.now?.(), hooks: opts.hooks });
    if (r.outcome === 'IDLE') break;
    out.push(r);
  }
  return out;
}

/* ───────────────────────── Read models ───────────────────────── */

export interface SignalOutcomeDto {
  id: string;
  status: 'READY_FOR_EVALUATION' | 'SKIPPED';
  reason: string | null;
  reasonText: string | null;
  side: 'LONG' | 'SHORT' | null;
  failedChecks: string[];
  evaluatedAt: string;
  orderBlockId: string;
  strategyVersion: number;
  /** The strategy (lineage) this alert was routed to and its TradingView indicator. */
  strategy: { packageId: string; name: string; signalGenerator: SignalGenerator };
  /** Trading mode of the order block when this alert was evaluated (Paper simulator or Live MEXC). */
  mode: 'PAPER' | 'LIVE';
  /** Exit decision for an open position (close requested or held). */
  exit?: { status: 'EXIT_REQUESTED' | 'HELD'; reason: string | null; reasonText: string | null; positionId: string | null; orderState: string | null };
  /** Entry evaluation and paper order, when the block passed the routing screen. */
  entry?: {
    status: 'ENTRY_APPROVED' | 'SKIPPED';
    reason: string | null;
    reasonText: string | null;
    orderId: string | null;
    orderState: string | null;
    orderStateReason: string | null;
    positionId: string | null;
    /**
     * The EMA 200 check as recorded with the decision (null when the evaluation stopped before it).
     * `diagnostics` explains EMA_UNAVAILABLE: category, exchange, contract, timeframe, required and
     * available history, signal cutoff and the latest eligible candle.
     */
    ema: {
      filter: 'OFF' | 'EMA200';
      relation: 'ABOVE' | 'BELOW' | 'EQUAL' | null;
      ema: string | null;
      close: string | null;
      diagnostics: {
        category: string;
        categoryLabel: string;
        cause: string;
        exchange: string;
        instrument: string;
        timeframe: string;
        required: number;
        available: number;
        signalCutoff: string;
        latestEligibleCandle: string | null;
        lastSyncError: string | null;
      } | null;
    } | null;
    /** The SMT divergence check as recorded with the decision (null = off, or decided before it existed). */
    smt?: SmtGateDetail | null;
    /**
     * The ADX entry filter as recorded with the decision (null when the version has ADX off or the
     * decision predates it). Recorded separately from EMA; `reason` is machine-readable.
     */
    adx?: {
      reason: string;
      cause: string | null;
      adx: string | null;
      confirmation: string;
      permission: string;
      readiness: string;
      candleOpen: string | null;
      candleClose: string | null;
      decisionAt: string | null;
      analysis: string;
      signalSource: string | null;
      params: { diLength: number; adxSmoothing: number; activationThreshold: number; blockingThreshold: number; confirmationBars: number } | null;
      /** LEGACY_HYSTERESIS, FIXED or CONDITIONAL (absent on decisions recorded before migration 0044 = legacy). */
      mode?: string;
      /** FIXED / CONDITIONAL: the readable explanation, every failed condition and the DI values (full precision). */
      readable?: string | null;
      failed?: string[];
      filterPassed?: boolean;
      plusDi?: number | null;
      minusDi?: number | null;
      adxHistory?: { candleOpen: string; adx: number }[];
      range?: string | null;
      risingRequired?: boolean;
      risingPassed?: boolean | null;
      diRequired?: boolean;
      diPassed?: boolean | null;
      settings?: Record<string, unknown> | null;
      /** Pinned strategy version number the decision used. */
      strategyVersion?: number | null;
      /** Data failure (FIXED / CONDITIONAL): exact cause, failing candle and rule; null when the data was valid. */
      dataProblem?: { cause: string; causeText: string | null; failingCandleOpen: string | null; rule: string | null; values: { open?: string; high?: string; low?: string; close?: string; previousClose?: string | null } | null } | null;
      /** Bounded data recovery: outcome (NOT_NEEDED, RECOVERED, NOT_RECOVERABLE, CANDLE_RECOVERY_EXHAUSTED, SIGNAL_EXPIRED_DURING_RECOVERY), waits and refetches. */
      recovery?: { outcome: string; waits: number; fetches: number; persistent: boolean } | null;
    } | null;
    /**
     * Prices behind this entry decision, kept apart: the TradingView reference (source chart), the
     * venue price the evaluation used (its own exchange, currency, price types and time) and the
     * simulated or real fill. `comparison` says how the two were compared for the deviation check.
     */
    prices?: {
      reference: { source: string; price: string; currency: string | null; type: string; at: string };
      venue: { exchange: string; symbol: string; currency: string; bid: string | null; ask: string | null; mark: string | null; source: string | null; types: string | null; asOf: string | null } | null;
      comparison: { policy: string; note: string | null; deviationPct: string | null } | null;
      fill: { price: string; at: string; simulated: boolean } | null;
    };
  };
  signal: {
    eventId: string;
    action: string;
    sourceExchange: string;
    sourceSymbol: string;
    interval: string;
    barOpenAt: string;
    barCloseAt: string;
    alertFiredAt: string;
    receivedAt: string;
    referencePrice: string;
  };
}

const outcomeSelect = (db: Executor) =>
  db
    .select({ d: signalDecisions, e: signalEvents, packageName: strategyPackages.name })
    .from(signalDecisions)
    .innerJoin(signalEvents, eq(signalEvents.id, signalDecisions.eventId))
    .innerJoin(strategyPackages, eq(strategyPackages.id, signalEvents.packageId));

function toOutcome({ d, e, packageName }: { d: typeof signalDecisions.$inferSelect; e: typeof signalEvents.$inferSelect; packageName: string }): SignalOutcomeDto {
  const detail = d.detail as { side: SignalOutcomeDto['side']; failedChecks: string[]; reasonText: string | null; strategyVersion: number; mode?: string };
  return {
    id: d.id,
    status: d.status as SignalOutcomeDto['status'],
    reason: d.reason,
    reasonText: detail.reasonText,
    side: detail.side,
    failedChecks: detail.failedChecks,
    evaluatedAt: d.evaluatedAt.toISOString(),
    orderBlockId: d.orderBlockId,
    strategyVersion: detail.strategyVersion,
    strategy: { packageId: e.packageId, name: packageName, signalGenerator: e.signalGenerator },
    // Recorded with every routing decision; decisions from before Live existed are Paper.
    mode: detail.mode === 'LIVE' ? 'LIVE' : 'PAPER',
    signal: {
      eventId: e.id,
      action: e.action,
      sourceExchange: e.sourceExchange,
      sourceSymbol: e.sourceSymbol,
      interval: e.interval,
      barOpenAt: e.barOpenAt.toISOString(),
      barCloseAt: e.barCloseAt.toISOString(),
      alertFiredAt: e.alertFiredAt.toISOString(),
      receivedAt: e.receivedAt.toISOString(),
      referencePrice: e.referencePrice.replace(/\.?0+$/, '')
    }
  };
}

/** IAM-02: an investor's own outcomes only (routing screen rows; entry results are attached). */
export async function listMyOutcomes(db: Executor, ownerId: string, limit = 50): Promise<SignalOutcomeDto[]> {
  const rows = await outcomeSelect(db)
    .where(and(eq(signalDecisions.ownerId, ownerId), eq(signalDecisions.step, DECISION_STEP)))
    .orderBy(sql`${signalEvents.barOpenAt} DESC`, signalDecisions.id)
    .limit(Math.min(Math.max(limit, 1), 200));
  return attachEntries(db, ownerId, rows.map(toOutcome));
}

/** Folds the ENTRY_V1 result (and its order intent) into each screen outcome. */
async function attachEntries(db: Executor, ownerId: string, outcomes: SignalOutcomeDto[]): Promise<SignalOutcomeDto[]> {
  if (!outcomes.length) return outcomes;
  const entries = await db
    .select({ d: signalDecisions, observed: smtObservations.detail, intentId: orderIntents.id, intentState: orderIntents.state, intentReason: orderIntents.stateReason, positionId: positions.id, fillPrice: positions.avgEntryPrice, openedAt: positions.openedAt, exchange: instruments.exchange, symbol: instruments.exchangeSymbol, currency: instruments.quote })
    .from(signalDecisions)
    .leftJoin(orderIntents, eq(orderIntents.decisionId, signalDecisions.id))
    .leftJoin(positions, eq(positions.openIntentId, orderIntents.id))
    .leftJoin(orderBlocks, eq(orderBlocks.id, signalDecisions.orderBlockId))
    .leftJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .leftJoin(smtObservations, and(eq(smtObservations.eventId, signalDecisions.eventId), eq(smtObservations.orderBlockId, signalDecisions.orderBlockId), eq(smtObservations.ownerId, ownerId)))
    .where(and(eq(signalDecisions.ownerId, ownerId), eq(signalDecisions.step, ENTRY_STEP), inArray(signalDecisions.eventId, outcomes.map((o) => o.signal.eventId))));
  const exits = await db
    .select({ d: signalDecisions, intentState: orderIntents.state })
    .from(signalDecisions)
    .leftJoin(orderIntents, eq(orderIntents.decisionId, signalDecisions.id))
    .where(and(eq(signalDecisions.ownerId, ownerId), eq(signalDecisions.step, EXIT_STEP), inArray(signalDecisions.eventId, outcomes.map((o) => o.signal.eventId))));
  return outcomes.map((o0) => {
    const x = exits.find((r) => r.d.eventId === o0.signal.eventId && r.d.orderBlockId === o0.orderBlockId);
    const xd = x?.d.detail as { reasonText?: string | null; positionId?: string } | undefined;
    const o: SignalOutcomeDto = x
      ? { ...o0, exit: { status: x.d.status as 'EXIT_REQUESTED' | 'HELD', reason: x.d.reason, reasonText: xd?.reasonText ?? null, positionId: xd?.positionId ?? null, orderState: x.intentState } }
      : o0;
    const e = entries.find((r) => r.d.eventId === o.signal.eventId && r.d.orderBlockId === o.orderBlockId);
    if (!e) return o;
    const detail = e.d.detail as {
      reasonText: string | null;
      emaFilter?: 'OFF' | 'EMA200';
      emaDiagnostics?: Record<string, unknown> & { lastCandleSync?: { lastError?: string | null } };
      relation?: 'ABOVE' | 'BELOW' | 'EQUAL';
      ema?: string;
      close?: string;
      checks?: {
        ema?: { emaFilter?: 'OFF' | 'EMA200'; relation?: 'ABOVE' | 'BELOW' | 'EQUAL'; ema?: string; close?: string }; quote?: { bid?: string; ask?: string; mark?: string; asOf?: string; source?: string; currency?: string; priceTypes?: string }; reference?: { currency?: string | null }; comparison?: { policy?: string; note?: string }; deviationPct?: string; adx?: Record<string, unknown>; smt?: SmtGateDetail };
      smt?: SmtGateDetail;
      referenceCurrency?: string | null;
      venueCurrency?: string;
      emaCheck?: { emaFilter?: 'OFF' | 'EMA200'; relation?: 'ABOVE' | 'BELOW' | 'EQUAL'; ema?: string; close?: string };
      adx?: Record<string, unknown>;
    };
    const q = detail.checks?.quote;
    const trim = (v: string | null | undefined) => (v ? v.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : null);
    const prices: NonNullable<SignalOutcomeDto['entry']>['prices'] = {
      reference: { source: `${o.signal.sourceExchange}:${o.signal.sourceSymbol}`, price: o.signal.referencePrice, currency: detail.checks?.reference?.currency ?? detail.referenceCurrency ?? null, type: 'TradingView alert reference (signal bar)', at: o.signal.barCloseAt },
      venue: e.exchange ? { exchange: e.exchange, symbol: e.symbol ?? '', currency: q?.currency ?? e.currency ?? detail.venueCurrency ?? '', bid: trim(q?.bid), ask: trim(q?.ask), mark: trim(q?.mark), source: q?.source ?? null, types: q?.priceTypes ?? null, asOf: q?.asOf ?? null } : null,
      comparison: detail.checks?.comparison?.policy ? { policy: detail.checks.comparison.policy, note: detail.checks.comparison.note ?? null, deviationPct: detail.checks.deviationPct ?? null } : null,
      fill: e.fillPrice && e.openedAt ? { price: trim(e.fillPrice)!, at: e.openedAt.toISOString(), simulated: o.mode !== 'LIVE' } : null
    };
    // EMA_FILTERED / EMA_UNAVAILABLE keep the EMA detail at the top level; approvals under checks.ema;
    // an ADX skip keeps the EMA result under emaCheck.
    const emaSrc = detail.checks?.ema ?? (detail.emaFilter ? detail : (detail.emaCheck ?? null));
    const ax = (detail.checks?.adx ?? detail.adx ?? null) as (Record<string, unknown> & { adxFilter?: string }) | null;
    const perSignal = ax && (ax.mode === 'FIXED' || ax.mode === 'CONDITIONAL');
    const adx: NonNullable<SignalOutcomeDto['entry']>['adx'] =
      ax && ax.adxFilter === 'ON' && perSignal
        ? {
            mode: String(ax.mode),
            reason: String(ax.filterReason ?? ''),
            cause: (ax.cause as string | null) ?? null,
            adx: ax.adx === null || ax.adx === undefined ? null : String(ax.adx),
            confirmation: '',
            permission: '',
            readiness: '',
            candleOpen: (ax.adxCandleOpen as string | null) ?? null,
            candleClose: (ax.adxCandleClose as string | null) ?? null,
            decisionAt: (ax.decisionAt as string | null) ?? null,
            analysis: `${String(ax.analysisExchange ?? '')}:${String(ax.analysisSymbol ?? '')} ${String(ax.timeframe ?? '')} (${String(ax.candleSource ?? ax.analysisSource ?? '')})`,
            signalSource: (ax.signalSource as string | null) ?? null,
            params: null,
            readable: (ax.readable as string | null) ?? null,
            failed: (ax.failedConditions as string[] | undefined) ?? [],
            filterPassed: ax.filterPassed === true,
            plusDi: (ax.plusDi as number | null | undefined) ?? null,
            minusDi: (ax.minusDi as number | null | undefined) ?? null,
            adxHistory: (ax.adxHistory as { candleOpen: string; adx: number }[] | undefined) ?? [],
            range: (ax.range as string | null | undefined) ?? null,
            risingRequired: ax.risingRequired === true,
            risingPassed: (ax.risingPassed as boolean | null | undefined) ?? null,
            diRequired: ax.diRequired === true,
            diPassed: (ax.diPassed as boolean | null | undefined) ?? null,
            settings: (ax.settings as Record<string, unknown> | undefined) ?? null,
            strategyVersion: typeof ax.strategyVersion === 'number' ? ax.strategyVersion : null,
            dataProblem: dataProblemOf(ax.dataProblem),
            recovery: ax.recovery && typeof ax.recovery === 'object' ? (({ outcome, waits, fetches, persistent }) => ({ outcome: String(outcome), waits: Number(waits ?? 0), fetches: Number(fetches ?? 0), persistent: persistent === true }))(ax.recovery as Record<string, unknown>) : null
          }
        : ax && ax.adxFilter === 'ON'
        ? {
            mode: 'LEGACY_HYSTERESIS',
            reason: String(ax.adxReason ?? ''),
            cause: (ax.cause as string | null) ?? null,
            adx: (ax.adx as string | null) ?? null,
            confirmation: String(ax.confirmation ?? ''),
            permission: String(ax.permission ?? ''),
            readiness: String(ax.readiness ?? ''),
            candleOpen: (ax.adxCandleOpen as string | null) ?? null,
            candleClose: (ax.adxCandleClose as string | null) ?? null,
            decisionAt: (ax.decisionAt as string | null) ?? null,
            analysis: `${String(ax.analysisExchange ?? '')}:${String(ax.analysisSymbol ?? '')} ${String(ax.timeframe ?? '')} (${String(ax.candleSource ?? ax.analysisSource ?? '')})`,
            signalSource: (ax.signalSource as string | null) ?? null,
            params: (ax.params as NonNullable<NonNullable<SignalOutcomeDto['entry']>['adx']>['params']) ?? null
          }
        : null;
    const dg = detail.emaDiagnostics;
    const ema: NonNullable<SignalOutcomeDto['entry']>['ema'] = emaSrc?.emaFilter
      ? {
          filter: emaSrc.emaFilter,
          relation: emaSrc.relation ?? null,
          ema: emaSrc.ema ?? null,
          close: emaSrc.close ?? null,
          diagnostics: dg
            ? {
                category: String(dg.category ?? ''),
                categoryLabel: String(dg.categoryLabel ?? ''),
                cause: String(dg.cause ?? ''),
                exchange: String(dg.exchange ?? ''),
                instrument: String(dg.instrument ?? ''),
                timeframe: String(dg.timeframe ?? ''),
                required: Number(dg.required ?? 0),
                available: Number(dg.available ?? 0),
                signalCutoff: String(dg.signalCutoff ?? ''),
                latestEligibleCandle: (dg.latestEligibleCandle as string | null) ?? null,
                lastSyncError: dg.lastCandleSync?.lastError ?? null
              }
            : null
        }
      : null;
    return {
      ...o,
      entry: {
        ema,
        adx,
        // OBSERVE: the completed record, when the signal candle arrived after the decision.
        smt: e.observed ?? detail.checks?.smt ?? detail.smt ?? null,
        prices,
        status: e.d.status as 'ENTRY_APPROVED' | 'SKIPPED',
        reason: e.d.reason,
        reasonText: detail.reasonText,
        orderId: e.intentId,
        orderState: e.intentState,
        orderStateReason: e.intentReason,
        positionId: e.positionId
      }
    };
  });
}

export async function getMyOutcome(db: Executor, ownerId: string, id: string): Promise<SignalOutcomeDto | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  const [row] = await outcomeSelect(db).where(and(eq(signalDecisions.id, id), eq(signalDecisions.ownerId, ownerId), eq(signalDecisions.step, DECISION_STEP)));
  return row && (await attachEntries(db, ownerId, [toOutcome(row)]))[0];
}
