import { hostname } from 'node:os';
import { sql } from 'drizzle-orm';
import { assessLiveReconciliation, reconciliationIssueText, BitunixAccountSupervisor, BitunixKlineSource, configureDmiRecoverySource, MexcPublicClient, MEXC_PUBLIC_DEFAULT_BASE_URL, refreshAdxContexts, codeRevision, makerExecutionFlag, createDb, emailDeliveryMode, heartbeat, lighterTestnetEnabled, markStopped, processNextEmailJob, processNextJob, pruneRetention, recoverAutomaticHalts, requireEnv, RETENTION_DEFAULTS, signalClockFromEnv, syncAllLighterConnections, syncAllLiveAccounts, type DbHandle, type ProcessResult } from '@trendpilot/db';
import { assertLiveTransportAllowed } from '@trendpilot/domain';

/**
 * TrendPilot background worker (SRS §3). Claims durable jobs (ARC-01): signal dispatch, entries,
 * exits, reversals, market ticks and funding for Paper and Live, and runs the private MEXC sync
 * for Live accounts. Live orders need LIVE_ORDER_TRANSPORT=enabled (production only) plus the
 * platform and investor gates; with the transport disabled no order-changing request can be sent.
 */
export interface WorkerOptions {
  env?: Record<string, string | undefined>;
  heartbeatMs?: number;
  pollMs?: number;
  log?: (msg: string) => void;
  /** Disable the polling loop (used by tests that only check startup). */
  processJobs?: boolean;
}

export interface RunningWorker {
  workerId: string;
  stop: () => Promise<void>;
}

export const workerIdentity = () => `worker-${hostname()}-${process.pid}`;

/** Code revision this process runs (see codeRevision). */
export const workerRevision = (env: Record<string, string | undefined> = process.env): string => codeRevision(env);

const describe = (r: ProcessResult) =>
  r.summary
    ? `job ${r.job?.id} ${r.outcome}: event ${r.summary.eventId} evaluated=${r.summary.evaluated} new=${r.summary.inserted} ready=${r.summary.ready} skipped=${r.summary.skipped} entriesApproved=${r.summary.entriesApproved} entriesSkipped=${r.summary.entriesSkipped} exitsRequested=${r.summary.exitsRequested} exitsHeld=${r.summary.exitsHeld}${r.summary.reversalsPending ? ` reversalsPending=${r.summary.reversalsPending}` : ''}`
    : r.close
      ? `job ${r.job?.id} ${r.outcome}: paper close ${r.close.intentId} ${r.close.state}${r.close.reason ? ` (${r.close.reason})` : ''}${r.close.filled ? ` filled=${r.close.filled} remaining=${r.close.remaining}${r.close.closed ? ' position CLOSED' : ''}` : ''}${r.close.reconciled ? ' [reconciled with simulator]' : ''}${r.close.exitReason ? ` exit=${r.close.exitReason}` : ''}${r.close.targetLevelId ? ` target=${r.close.targetLevelId}` : ''}${r.close.next ? ` next=${r.close.next}` : ''}${r.close.reversalQueued ? ' reversal queued' : ''}`
      : r.tick
        ? `job ${r.job?.id} ${r.outcome}: market tick stopsTriggered=${r.tick.stopsTriggered} stopExitsRecorded=${r.tick.stopExitsRecorded} takeProfitsRequested=${r.tick.takeProfitsRequested} trailingActivated=${r.tick.trailingActivated} trailingTightened=${r.tick.trailingTightened} trailingTakeProfitsRequested=${r.tick.trailingTakeProfitsRequested} trailingStopsRequested=${r.tick.trailingStopsRequested} exitsWaiting=${r.tick.exitsWaiting} targetsArmed=${r.tick.targetsArmed}`
        : r.funding
          ? `job ${r.job?.id} ${r.outcome}: funding ${r.funding.settledAt} positions=${r.funding.positions} booked=${r.funding.booked} alreadyBooked=${r.funding.alreadyBooked}${r.funding.noMark ? ` noMark=${r.funding.noMark}` : ''}`
        : r.reverse
          ? `job ${r.job?.id} ${r.outcome}: reversal for close ${r.reverse.closeIntentId} ${r.reverse.outcome}${r.reverse.reason ? ` (${r.reverse.reason})` : ''}${r.reverse.intentId ? ` order=${r.reverse.intentId}` : ''}`
          : r.maker
            ? `job ${r.job?.id} ${r.outcome}: maker entry ${r.maker.intentId} ${r.maker.phase} ${r.maker.action}${r.maker.detail ? ` (${r.maker.detail})` : ''}`
          : r.takeProfit
            ? `job ${r.job?.id} ${r.outcome}: limit take profit ${r.takeProfit.positionId} placed=${r.takeProfit.placed} rejected=${r.takeProfit.rejected} cancelled=${r.takeProfit.cancelled} marketFallbacks=${r.takeProfit.marketFallbacks} software=${r.takeProfit.software}${r.takeProfit.note ? ` (${r.takeProfit.note})` : ''}`
          : r.submit
      ? `job ${r.job?.id} ${r.outcome}: paper order ${r.submit.intentId} ${r.submit.state}${r.submit.reason ? ` (${r.submit.reason})` : ''}${r.submit.positionId ? ` position=${r.submit.positionId}` : ''}${r.submit.reconciled ? ' [reconciled with simulator]' : ''}`
      : `job ${r.job?.id} ${r.outcome}${r.error ? `: ${r.error}` : ''}`;

/**
 * Restart drill (dev/test only): PAPER_SIM_CRASH_AFTER_FILL=1 makes the process exit right after
 * the simulator fills an order and before the platform records it, like a crash mid-submission.
 * The next worker run must reconcile by client order ID instead of submitting again.
 */
function crashHooks(env: Record<string, string | undefined>, log: (m: string) => void) {
  if (env.PAPER_SIM_CRASH_AFTER_FILL !== '1') return {};
  if (env.NODE_ENV === 'production') throw new Error('PAPER_SIM_CRASH_AFTER_FILL is not allowed in production.');
  return {
    afterSimulatorFill: () => {
      log('PAPER_SIM_CRASH_AFTER_FILL: exiting after the simulated fill, before recording it');
      process.exit(75);
    }
  };
}

export async function startWorker(opts: WorkerOptions = {}): Promise<RunningWorker> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m: string) => console.log(`[worker] ${new Date().toISOString()} ${m}`));

  // OPS-02 / AT-11: checked before any connection is opened.
  const transport = assertLiveTransportAllowed(env);
  // Lighter: an invalid LIGHTER_SYNC switch, or LIGHTER_TESTNET=enabled outside an isolated test setup, refuses to start.
  const lighterMode = lighterPrivateSyncMode(env);
  const lighterTestnet = lighterTestnetEnabled(env);

  const url = env.DATABASE_URL ?? requireEnv('DATABASE_URL');
  const handle: DbHandle = createDb(url, 4);
  await handle.db.execute(sql`select 1`);
  const workerId = workerIdentity();
  const clock = signalClockFromEnv(env);
  const hooks = crashHooks(env, log);
  const recovery = configureCandleRecovery(env);
  log(`started as ${workerId} at revision ${workerRevision(env)}; database reachable; live order transport ${transport}; maker execution ${makerExecutionFlag(env) ? 'on' : 'off'}; ADX candle recovery ${recovery}`);

  let stopping = false;
  let busy: Promise<void> = Promise.resolve();
  // OPS: liveness and queue counters, visible in the admin Operations view.
  const startedAt = new Date();
  const stats = { processed: 0, failed: 0, lastJobAt: null as string | null, lastError: null as string | null, lastPrunedAt: null as string | null };
  const revision = workerRevision(env);
  // The flags this process actually runs with (the server .env can differ from a PM2 process's env).
  const flags = { makerExecution: makerExecutionFlag(env) ? 'on' : 'off', liveOrderTransport: transport };
  const beat = () => heartbeat(handle.db, { service: 'worker', instance: workerId, startedAt, detail: { ...stats, pid: process.pid, revision, flags } });
  await beat();

  const poll = async () => {
    if (stopping) return;
    try {
      for (;;) {
        const r = await processNextJob(handle.db, { workerId, now: clock(), leaseNow: new Date(), hooks });
        if (r.outcome === 'IDLE' || stopping) break;
        stats.processed += 1;
        stats.lastJobAt = new Date().toISOString();
        if (r.outcome === 'RETRY' || r.outcome === 'DEAD') {
          stats.failed += 1;
          stats.lastError = `${r.job?.kind} ${r.outcome}: ${r.error ?? ''}`.slice(0, 300);
        }
        log(describe(r));
      }
    } catch (e) {
      log(`poll failed: ${(e as Error).message}`);
    }
  };

  // Mail Box: SMTP delivery runs in its own loop so a slow mail server never delays trading jobs.
  // Logs carry the outbox id and a redacted result only, never message bodies or credentials.
  let mailBusy: Promise<void> = Promise.resolve();
  const pollMail = async () => {
    if (stopping) return;
    try {
      for (;;) {
        const r = await processNextEmailJob(handle.db, { workerId });
        if (r.outcome === 'IDLE' || stopping) break;
        if (r.outcome === 'FAILED' || r.outcome === 'RETRY') {
          stats.failed += 1;
          stats.lastError = `${r.job?.kind} ${r.outcome}: ${r.detail ?? ''}`.slice(0, 300);
        }
        log(`job ${r.job?.id} ${r.outcome}: email ${r.outboxId}${r.detail ? ` (${r.detail})` : ''}`);
      }
    } catch (e) {
      log(`mail poll failed: ${(e as Error).message}`);
    }
  };
  log(`email delivery: ${emailDeliveryMode(env) === 'smtp' ? 'SMTP (Admin → Settings → Mail Box)' : 'capture only (nothing is sent)'}`);

  const pollTimer = opts.processJobs === false ? null : setInterval(() => (busy = busy.then(poll)), opts.pollMs ?? Number(env.WORKER_POLL_MS ?? 1000));
  const mailTimer = opts.processJobs === false ? null : setInterval(() => (mailBusy = mailBusy.then(pollMail)), Math.max(1000, opts.pollMs ?? Number(env.WORKER_POLL_MS ?? 1000)));
  const beatTimer = setInterval(async () => {
    try {
      await beat();
    } catch (e) {
      log(`heartbeat failed: ${(e as Error).message}`);
    }
  }, opts.heartbeatMs ?? 30_000);
  // Retention for finished jobs and old quotes (hourly; first run a minute after start).
  const prune = async () => {
    try {
      const r = await pruneRetention(handle.db, { jobDays: Number(env.JOB_RETENTION_DAYS ?? RETENTION_DEFAULTS.jobDays), quoteDays: Number(env.QUOTE_RETENTION_DAYS ?? RETENTION_DEFAULTS.quoteDays) });
      stats.lastPrunedAt = new Date().toISOString();
      if (r.jobs || r.quotes) log(`retention: removed ${r.jobs} finished job(s) and ${r.quotes} old quote(s)`);
    } catch (e) {
      log(`retention failed: ${(e as Error).message}`);
    }
  };
  // Live: private MEXC sync (balances, positions, fills, funding, liquidation, stop coverage, drift).
  let syncBusy: Promise<void> = Promise.resolve();
  const syncLive = async () => {
    if (stopping) return;
    try {
      for (const r of await syncAllLiveAccounts(handle.db, clock(), { env })) {
        if (!r.ok) log(`live sync ${r.ownerId}: failed (${r.error})`);
        else if (r.exitsRecorded || r.protectionFailures || r.drift.length) log(`live sync ${r.ownerId}: exitsRecorded=${r.exitsRecorded} protectionFailures=${r.protectionFailures} drift=${r.drift.map((d) => `${d.kind} ${d.symbol}`).join(', ') || 'none'}`);
      }
    } catch (e) {
      log(`live sync failed: ${(e as Error).message}`);
    }
  };
  const syncTimer = opts.processJobs === false ? null : setInterval(() => (syncBusy = syncBusy.then(syncLive).then(recoverHalts)), Number(env.LIVE_SYNC_MS ?? 30_000));
  // Temporary automatic halts (UNCERTAIN_ORDER, PROTECTION_FAILURE with a stop found, cleared drift)
  // are lifted once the exchange's records confirm recovery; operator / investor halts never are.
  // Real time: the decision compares with sync times written in real time.
  const halts = new Map<string, string>();
  const recoverHalts = async () => {
    if (stopping) return;
    try {
      for (const r of await recoverAutomaticHalts(handle.db, new Date())) {
        const line = `${r.outcome}: ${r.note}`;
        if (r.outcome === 'RECOVERED') halts.delete(r.connectionId);
        else if (halts.get(r.connectionId) === line) continue; // log changes, not every identical check
        else halts.set(r.connectionId, line);
        log(`halt recovery ${r.exchange} ${r.connectionId}: ${line}`);
      }
    } catch (e) {
      log(`halt recovery failed: ${(e as Error).message}`);
    }
  };
  // Reconciliation monitor (read-only): logs each issue when it appears and when it clears, so a
  // stale sync, a quantity mismatch or a stuck intent is visible in the worker log within a minute.
  const reconSeen = new Map<string, string>();
  const reconCheck = async () => {
    if (stopping) return;
    try {
      const r = await assessLiveReconciliation(handle.db, new Date());
      const now = new Map<string, string>(r.issues.map((i) => [`${i.code}|${i.connectionId ?? ''}|${i.positionId ?? ''}|${i.intentId ?? ''}|${i.symbol ?? ''}`, `[${i.level}] ${reconciliationIssueText(i)}`]));
      for (const [k, line] of now) if (!reconSeen.has(k)) log(`reconciliation: ${line}`);
      for (const [k, line] of reconSeen) if (!now.has(k)) log(`reconciliation cleared: ${line}`);
      reconSeen.clear();
      for (const [k, v] of now) reconSeen.set(k, v);
    } catch (e) {
      log(`reconciliation monitor failed: ${(e as Error).message}`);
    }
  };
  const reconTimer = opts.processJobs === false ? null : setInterval(() => void reconCheck(), Number(env.RECONCILIATION_CHECK_MS ?? 60_000));
  // Bitunix (read-only): one authenticated private WebSocket per verified Bitunix connection plus
  // REST reconciliation into the exchange account mirror. Queries only; no order path exists.
  const bitunixMode = bitunixPrivateSyncMode(env);
  const bitunix = opts.processJobs === false || bitunixMode === 'off' ? null : new BitunixAccountSupervisor(handle.db, { env, log, syncEveryMs: Number(env.BITUNIX_SYNC_MS ?? 60_000) });
  let bitunixBusy: Promise<void> = Promise.resolve();
  const bitunixTick = async () => {
    if (stopping || !bitunix) return;
    try {
      await bitunix.tick();
    } catch (e) {
      log(`bitunix account sync failed: ${(e as Error).message}`);
    }
  };
  const bitunixTimer = bitunix ? setInterval(() => (bitunixBusy = bitunixBusy.then(bitunixTick)), Number(env.BITUNIX_SUPERVISOR_MS ?? 15_000)) : null;
  if (bitunix) {
    log('Bitunix account sync: on (read-only; private WebSocket + REST reconciliation per verified connection)');
    bitunixBusy = bitunixBusy.then(bitunixTick);
  }
  // Lighter: scheduled reconciliation = the manual Sync service, for eligible verified mainnet
  // connections (Live on, or exposure TrendPilot manages). Reads, plus a stop resize only behind the
  // execution gates. Shares the per-connection lease with manual Sync; failures wait for the next tick.
  let lighterBusy: Promise<void> = Promise.resolve();
  const syncLighter = async () => {
    if (stopping) return;
    try {
      for (const r of await syncAllLighterConnections(handle.db, clock(), { env })) {
        if (r.busy) log(`lighter sync ${r.connectionId}: skipped (a sync is already running)`);
        else if (!r.ok) log(`lighter sync ${r.connectionId}: failed (${r.error})`);
        else if (r.closedOnLighter.length || r.stopFillsBooked || r.drift.length)
          log(`lighter sync ${r.connectionId}: stopFillsBooked=${r.stopFillsBooked} closedOnLighter=${r.closedOnLighter.map((c) => c.result).join(',') || 'none'} drift=${r.drift.map((d) => `${d.kind} ${d.symbol}`).join(', ') || 'none'}`);
      }
    } catch (e) {
      log(`lighter sync failed: ${(e as Error).message}`);
    }
  };
  const lighterTimer = opts.processJobs === false || lighterMode === 'off' ? null : setInterval(() => (lighterBusy = lighterBusy.then(syncLighter)), Number(env.LIGHTER_SYNC_MS ?? 60_000));
  if (lighterTimer) log(`Lighter account sync: on (verified mainnet connections with Live on or managed exposure)${lighterTestnet ? '; LIGHTER_TESTNET enabled (isolated test setup; testnet is never scheduled)' : ''}`);
  // ADX entry filter: once per newly completed candle, also when no signal arrives (only versions with
  // ADX on and in use; nothing runs otherwise). Own loop and own short transactions: a failure here
  // never delays jobs, exits or risk monitoring; the entry gate then reports a data reason.
  let adxBusy: Promise<void> = Promise.resolve();
  const adxErrors = new Map<string, string>();
  const refreshAdx = async () => {
    if (stopping) return;
    try {
      const r = await refreshAdxContexts(handle.db, clock());
      for (const o of r.outcomes) if (o.counted || o.processed) log(`adx ${o.strategyVersionId} ${o.instrumentId} ${o.interval}m: ${o.readiness}${o.cause ? `(${o.cause})` : ''} ${o.permission} ${o.confirmations} adx=${o.adx ?? '-'} candle=${o.lastCandleOpen ?? '-'} counted=${o.counted}`);
      for (const e of r.errors) {
        if (adxErrors.get(e.context) === e.error) continue; // log changes, not every identical failure
        adxErrors.set(e.context, e.error);
        log(`adx refresh ${e.context} failed: ${e.error}`);
      }
    } catch (e) {
      log(`adx refresh failed: ${(e as Error).message}`);
    }
  };
  const adxTimer = opts.processJobs === false ? null : setInterval(() => (adxBusy = adxBusy.then(refreshAdx)), Number(env.ADX_REFRESH_MS ?? 5_000));
  const pruneStart = opts.processJobs === false ? null : setTimeout(() => void prune(), 60_000);
  const pruneTimer = opts.processJobs === false ? null : setInterval(() => void prune(), 3_600_000);

  return {
    workerId,
    stop: async () => {
      stopping = true;
      if (pollTimer) clearInterval(pollTimer);
      if (mailTimer) clearInterval(mailTimer);
      if (syncTimer) clearInterval(syncTimer);
      if (bitunixTimer) clearInterval(bitunixTimer);
      if (lighterTimer) clearInterval(lighterTimer);
      if (adxTimer) clearInterval(adxTimer);
      if (reconTimer) clearInterval(reconTimer);
      clearInterval(beatTimer);
      if (pruneStart) clearTimeout(pruneStart);
      if (pruneTimer) clearInterval(pruneTimer);
      await busy;
      await mailBusy;
      await syncBusy;
      await bitunixBusy;
      await lighterBusy;
      await adxBusy;
      await bitunix?.stop();
      await markStopped(handle.db, 'worker', workerId).catch(() => undefined);
      await handle.close();
      log('stopped');
    }
  };
}

/** LIGHTER_PRIVATE_SYNC: "on" (default, like Bitunix) or "off". Anything else is a configuration error. */
export function lighterPrivateSyncMode(env: Record<string, string | undefined>): 'on' | 'off' {
  const v = (env.LIGHTER_PRIVATE_SYNC || 'on').trim().toLowerCase();
  if (v !== 'on' && v !== 'off') throw new Error(`LIGHTER_PRIVATE_SYNC must be "on" or "off" (got "${v}").`);
  return v;
}

/** BITUNIX_PRIVATE_SYNC: "on" (default) or "off". Anything else is a configuration error. */
export function bitunixPrivateSyncMode(env: Record<string, string | undefined>): 'on' | 'off' {
  const v = (env.BITUNIX_PRIVATE_SYNC || 'on').trim().toLowerCase();
  if (v !== 'on' && v !== 'off') throw new Error(`BITUNIX_PRIVATE_SYNC must be "on" or "off" (got "${v}").`);
  return v;
}

/**
 * DMI_CANDLE_RECOVERY: "on" (default) or "off". On: the ADX/DI entry filter may refetch a signal
 * candle's window from the contract's own exchange PUBLIC kline API (no credentials) while the
 * dispatcher's bounded candle wait runs (see packages/db/src/market/dmiRecovery.ts). Off: the wait
 * relies on the feed process's candle sync alone. Anything else is a configuration error.
 */
export function candleRecoveryMode(env: Record<string, string | undefined>): 'on' | 'off' {
  const v = (env.DMI_CANDLE_RECOVERY || 'on').trim().toLowerCase();
  if (v !== 'on' && v !== 'off') throw new Error(`DMI_CANDLE_RECOVERY must be "on" or "off" (got "${v}").`);
  return v;
}

export function configureCandleRecovery(env: Record<string, string | undefined>): string {
  const mode = candleRecoveryMode(env);
  if (mode === 'off') {
    configureDmiRecoverySource('BITUNIX', null);
    configureDmiRecoverySource('MEXC', null);
    return 'off';
  }
  configureDmiRecoverySource('BITUNIX', new BitunixKlineSource({ baseUrl: env.BITUNIX_PUBLIC_BASE_URL || undefined }));
  configureDmiRecoverySource('MEXC', new MexcPublicClient({ baseUrl: env.MEXC_PUBLIC_BASE_URL || MEXC_PUBLIC_DEFAULT_BASE_URL, timeoutMs: Number(env.MARKET_FEED_TIMEOUT_MS ?? 5000) }));
  return 'on (BITUNIX, MEXC public klines)';
}

/** Processes every runnable job once, then returns (used by `npm run worker -- --once`). */
export async function runOnce(opts: { env?: Record<string, string | undefined>; log?: (m: string) => void } = {}): Promise<ProcessResult[]> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m: string) => console.log(`[worker] ${m}`));
  assertLiveTransportAllowed(env);
  const clock = signalClockFromEnv(env);
  configureCandleRecovery(env);
  const handle = createDb(env.DATABASE_URL ?? requireEnv('DATABASE_URL'), 2);
  try {
    const hooks = crashHooks(env, log);
    const results: ProcessResult[] = [];
    // Log each job as it finishes, so output survives a crash later in the run.
    for (;;) {
      const r = await processNextJob(handle.db, { workerId: workerIdentity(), now: clock(), leaseNow: new Date(), hooks });
      if (r.outcome === 'IDLE') break;
      log(describe(r));
      results.push(r);
    }
    for (;;) {
      const m = await processNextEmailJob(handle.db, { workerId: workerIdentity() });
      if (m.outcome === 'IDLE') break;
      log(`job ${m.job?.id} ${m.outcome}: email ${m.outboxId}${m.detail ? ` (${m.detail})` : ''}`);
    }
    log(results.length ? `processed ${results.length} job(s)` : 'no runnable jobs');
    return results;
  } finally {
    await handle.close();
  }
}
