import { and, asc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import {
  ADX_INITIAL_STATE,
  adxConfigHash,
  adxFreshFloor,
  adxObservedOnTime,
  adxWarmupBars,
  evaluateAdxGate,
  isForeignPublicSource,
  newestClosedOpen,
  stepAdxState,
  wilderAdx,
  type AdxGateResult,
  type AdxMachineState,
  type AdxReason,
  type AdxSettings,
  type AdxStateView,
  type Candle
} from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { adxFilterStates, instruments, orderBlocks, strategyPackages, strategyVersions } from '../schema';
import { loadClosedCandles } from '../paper/market';
import { adxModeOfVersion, adxSettingsOfVersion } from '../repos/catalog';

/**
 * Optional ADX entry filter: candle source resolution, the durable per-context state and the entry
 * gate. See docs/ADX_ENTRY_FILTER.md.
 *
 * Analysis source: the closed candles of the order block's OWN execution contract on its own
 * exchange (`<EXCHANGE>_PUBLIC`, or FIXTURE in replays/tests), exactly like EMA 200. Another
 * exchange's candles are never substituted (a Bitunix contract never falls back to MEXC candles).
 * The TradingView chart that sent the signal is recorded next to it, so a different signal source
 * stays visible. Timeframe: the strategy version's own timeframe (this iteration).
 *
 * State: one row per (strategy version, contract, timeframe) with the source and every parameter in
 * config_hash. It is updated once per newly completed candle by `refreshAdxContext` (worker loop,
 * and right before a signal dispatch or reversal) in its own short transaction under a row lock;
 * `last_candle_open` makes a closed candle count once however many workers, retries or webhooks see
 * it. Entry decisions only READ the state (`adxGateFor`), so trading transactions never wait on it.
 * With ADX off nothing here runs for that version: no candle read, no state, no delay.
 */

export const ADX_MAX_WINDOW = 1000;
const HISTORY_KEEP = 40;

const KNOWN_SOURCES: Record<string, string> = { MEXC: 'MEXC_PUBLIC', BITUNIX: 'BITUNIX_PUBLIC', LIGHTER: 'LIGHTER_PUBLIC' };

/** The configured analysis feed of a contract: its own exchange's public candles; null = unresolved (entries blocked). */
export const adxSourceFor = (exchange: string | null | undefined): string | null => (exchange ? (KNOWN_SOURCES[exchange] ?? null) : null);

export const intervalOfTimeframe = (tf: string): '5' | '15' => (tf === '5m' ? '5' : '15');

type VersionRow = typeof strategyVersions.$inferSelect;
type StateRow = typeof adxFilterStates.$inferSelect;

export interface AdxContext {
  strategyVersionId: string;
  instrumentId: string;
  exchange: string;
  exchangeSymbol: string;
  interval: '5' | '15';
  settings: AdxSettings;
  /** When this configuration revision took effect: the version's publication. Candles closing at or before it never count. */
  effectiveFrom: Date;
}

export const adxContextOf = (version: VersionRow, inst: { id: string; exchange: string; exchangeSymbol: string }): AdxContext => ({
  strategyVersionId: version.id,
  instrumentId: inst.id,
  exchange: inst.exchange,
  exchangeSymbol: inst.exchangeSymbol,
  interval: intervalOfTimeframe(version.timeframe),
  settings: adxSettingsOfVersion(version),
  effectiveFrom: version.publishedAt ?? version.createdAt
});

const hashOf = (ctx: AdxContext) =>
  adxConfigHash({ strategyVersionId: ctx.strategyVersionId, instrumentId: ctx.instrumentId, source: adxSourceFor(ctx.exchange) ?? 'UNRESOLVED', interval: ctx.interval, settings: ctx.settings, effectiveFrom: ctx.effectiveFrom });

const keyOf = (ctx: AdxContext) => and(eq(adxFilterStates.strategyVersionId, ctx.strategyVersionId), eq(adxFilterStates.instrumentId, ctx.instrumentId), eq(adxFilterStates.interval, ctx.interval));

const fmt = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : v.toFixed(6));

export const stateView = (r: StateRow): AdxStateView => ({
  configHash: r.configHash,
  permission: r.permission,
  confirmations: r.confirmations,
  readiness: r.readiness,
  reason: r.reason as AdxReason,
  readinessCause: r.readinessCause,
  lastCandleOpen: r.lastCandleOpen,
  lastAdx: r.lastAdx,
  lastPlusDi: r.lastPlusDi,
  lastMinusDi: r.lastMinusDi,
  source: r.source,
  updatedAt: r.updatedAt
});

export interface AdxObservation {
  candleOpen: string;
  adx: string | null;
  before: string;
  after: string;
  /** COUNTED, PRE_ENABLEMENT (closed before the revision took effect) or LATE (not observed on time: resets). */
  kind: 'COUNTED' | 'PRE_ENABLEMENT' | 'LATE' | 'RESET';
  cause?: string;
  at: string;
}

export interface AdxRefreshOutcome {
  strategyVersionId: string;
  instrumentId: string;
  interval: string;
  readiness: 'WARMING_UP' | 'READY' | 'UNAVAILABLE';
  cause: string | null;
  permission: 'BLOCKED' | 'ALLOWED';
  confirmations: number;
  processed: number;
  counted: number;
  adx: string | null;
  lastCandleOpen: string | null;
}

const label = (s: { permission: string; confirmations: number }) => (s.permission === 'ALLOWED' ? 'ALLOWED' : `BLOCKED ${s.confirmations}`);

/**
 * Brings one context's state up to date with the newest completed candles at `now`. Idempotent and
 * safe to run concurrently: the row lock serialises writers and only candles newer than
 * last_candle_open are processed. A changed configuration (hash) starts over from BLOCKED 0.
 */
export async function refreshAdxContext(db: Db, ctx: AdxContext, now: Date): Promise<AdxRefreshOutcome> {
  return db.transaction(async (tx) => refreshInTx(tx, ctx, now));
}

async function refreshInTx(tx: Executor, ctx: AdxContext, now: Date): Promise<AdxRefreshOutcome> {
  const hash = hashOf(ctx);
  const source = adxSourceFor(ctx.exchange) ?? 'UNRESOLVED';
  await tx
    .insert(adxFilterStates)
    .values({ strategyVersionId: ctx.strategyVersionId, instrumentId: ctx.instrumentId, interval: ctx.interval, source, configHash: hash, effectiveFrom: ctx.effectiveFrom, updatedAt: now })
    .onConflictDoNothing();
  let [row] = await tx.select().from(adxFilterStates).where(keyOf(ctx)).for('update');
  if (!row) throw new Error('ADX state row missing after insert.');
  if (row.configHash !== hash) {
    // Another revision of this context (should not happen for immutable versions, but never reuse it).
    const [reset] = await tx
      .update(adxFilterStates)
      .set({ configHash: hash, source, effectiveFrom: ctx.effectiveFrom, permission: 'BLOCKED', confirmations: 0, readiness: 'WARMING_UP', readinessCause: 'REVISION_CHANGED', reason: 'ADX_BELOW_ACTIVATION', lastCandleOpen: null, lastAdx: null, lastPlusDi: null, lastMinusDi: null, lastTransitionAt: now, history: [], updatedAt: now })
      .where(keyOf(ctx))
      .returning();
    row = reset!;
  }

  const intervalMs = Number(ctx.interval) * 60_000;
  const s = ctx.settings;
  const history = [...((row.history as AdxObservation[] | null) ?? [])];
  const out = (r: StateRow, processed: number, counted: number): AdxRefreshOutcome => ({
    strategyVersionId: ctx.strategyVersionId,
    instrumentId: ctx.instrumentId,
    interval: ctx.interval,
    readiness: r.readiness,
    cause: r.readinessCause,
    permission: r.permission,
    confirmations: r.confirmations,
    processed,
    counted,
    adx: r.lastAdx,
    lastCandleOpen: r.lastCandleOpen?.toISOString() ?? null
  });

  /** Data not usable: permission false, the activation sequence resets, nothing counts as an observation. */
  const notReady = async (readiness: 'WARMING_UP' | 'UNAVAILABLE', cause: string): Promise<AdxRefreshOutcome> => {
    if (row!.readiness === readiness && row!.readinessCause === cause && row!.permission === 'BLOCKED' && row!.confirmations === 0) return out(row!, 0, 0);
    history.push({ candleOpen: row!.lastCandleOpen?.toISOString() ?? '', adx: row!.lastAdx, before: label(row!), after: 'BLOCKED 0', kind: 'RESET', cause: `${readiness}:${cause}`, at: now.toISOString() });
    const [u] = await tx
      .update(adxFilterStates)
      .set({ readiness, readinessCause: cause, permission: 'BLOCKED', confirmations: 0, ...(row!.permission === 'ALLOWED' ? { lastTransitionAt: now } : {}), history: history.slice(-HISTORY_KEEP), updatedAt: now })
      .where(keyOf(ctx))
      .returning();
    return out(u!, 0, 0);
  };

  if (!adxSourceFor(ctx.exchange)) return notReady('UNAVAILABLE', 'SOURCE_UNRESOLVED');

  const expected = newestClosedOpen(now, intervalMs);
  // Already current: nothing new can have closed, so no history is read (the worker runs this every few seconds).
  if (row.readiness === 'READY' && row.lastCandleOpen && row.lastCandleOpen.getTime() >= expected) return out(row, 0, 0);
  const loaded = await loadClosedCandles(tx, ctx.instrumentId, ctx.interval, new Date(expected), ADX_MAX_WINDOW);
  const candles = loaded.filter((c) => c.closed && !isForeignPublicSource(ctx.exchange, c.source ?? ''));
  if (!candles.length) return notReady('UNAVAILABLE', 'NO_CANDLES');
  if (candles.some((c) => c.openTime.getTime() % intervalMs !== 0)) return notReady('UNAVAILABLE', 'INVALID_TIMESTAMP_ALIGNMENT');
  const latest = candles[candles.length - 1]!;
  if (latest.openTime.getTime() < adxFreshFloor(now, intervalMs)) return notReady('UNAVAILABLE', 'STALE');

  // Consecutive closed candles of one source back from the newest (a missing bar or a source change breaks it).
  const byOpen = new Map(candles.map((c) => [c.openTime.getTime(), c]));
  const run: Candle[] = [];
  for (let t = latest.openTime.getTime(); run.length < ADX_MAX_WINDOW; t -= intervalMs) {
    const c = byOpen.get(t);
    if (!c || (c.source ?? null) !== (latest.source ?? null)) break;
    run.push(c);
  }
  run.reverse();
  const warmup = adxWarmupBars(s.diLength, s.adxSmoothing);
  if (run.length < warmup) {
    // History older than the break exists: an unresolved gap (the candle sync re-requests it).
    const gap = candles.some((c) => c.openTime.getTime() < run[0]!.openTime.getTime());
    return gap ? notReady('UNAVAILABLE', 'GAP') : notReady('WARMING_UP', 'INSUFFICIENT_HISTORY');
  }

  const series = wilderAdx(run, s.diLength, s.adxSmoothing);
  const lastDone = row.lastCandleOpen?.getTime() ?? -Infinity;
  let machine: AdxMachineState = row.readiness === 'READY' ? { permission: row.permission, confirmations: row.confirmations, reason: row.reason as AdxReason } : { ...ADX_INITIAL_STATE, reason: (row.reason as AdxReason) ?? ADX_INITIAL_STATE.reason };
  if (row.readiness !== 'READY') machine = { ...machine, permission: 'BLOCKED', confirmations: 0 };
  const startPermission = row.permission;
  let processed = 0;
  let counted = 0;
  for (let i = warmup - 1; i < run.length; i++) {
    const c = run[i]!;
    const open = c.openTime.getTime();
    if (open <= lastDone) continue;
    const p = series[i]!;
    if (p.adx === null) continue;
    processed += 1;
    const before = label(machine);
    if (open + intervalMs <= ctx.effectiveFrom.getTime()) {
      // Warm-up history initialises the calculation; it never activates a new configuration.
      if (open === latest.openTime.getTime()) history.push({ candleOpen: c.openTime.toISOString(), adx: fmt(p.adx), before, after: before, kind: 'PRE_ENABLEMENT', at: now.toISOString() });
      continue;
    }
    if (!adxObservedOnTime(open, intervalMs, now)) {
      // Not observed when it closed (interruption, backfill, worker down): continuity only; fresh confirmations required.
      machine = { permission: 'BLOCKED', confirmations: 0, reason: machine.reason === 'ADX_ENTRY_ALLOWED' || machine.reason === 'ADX_CONFIRMATION_PENDING' ? 'ADX_BELOW_ACTIVATION' : machine.reason };
      history.push({ candleOpen: c.openTime.toISOString(), adx: fmt(p.adx), before, after: label(machine), kind: 'LATE', at: now.toISOString() });
      continue;
    }
    machine = stepAdxState(machine, p.adx, s);
    counted += 1;
    history.push({ candleOpen: c.openTime.toISOString(), adx: fmt(p.adx), before, after: label(machine), kind: 'COUNTED', at: now.toISOString() });
  }
  const lp = series[series.length - 1]!;
  const changed = processed > 0 || row.readiness !== 'READY';
  if (!changed) return out(row, 0, 0);
  const [u] = await tx
    .update(adxFilterStates)
    .set({
      readiness: 'READY',
      readinessCause: null,
      source: latest.source ?? source,
      permission: machine.permission,
      confirmations: machine.confirmations,
      reason: machine.reason,
      lastCandleOpen: latest.openTime,
      lastAdx: fmt(lp.adx),
      lastPlusDi: fmt(lp.plusDi),
      lastMinusDi: fmt(lp.minusDi),
      ...(machine.permission !== startPermission ? { lastTransitionAt: now } : {}),
      history: history.slice(-HISTORY_KEEP),
      updatedAt: now
    })
    .where(keyOf(ctx))
    .returning();
  return out(u!, processed, counted);
}

/* ───────────────────────── which contexts to refresh ───────────────────────── */

/** SQL: the version uses the stateful LEGACY_HYSTERESIS filter (an explicit mode, or ADX on before migration 0044). */
const legacyAdxVersion = () => and(eq(strategyVersions.adxEnabled, true), or(isNull(strategyVersions.adxMode), eq(strategyVersions.adxMode, 'LEGACY_HYSTERESIS')));

/**
 * LEGACY_HYSTERESIS contexts in use: published legacy-ADX versions × the contracts of their
 * non-archived order blocks. Sorted by key so concurrent refreshers lock rows in one order. FIXED and
 * CONDITIONAL versions hold no state and are never refreshed here (see dmiFilter.ts).
 */
export async function adxContextsInUse(db: Executor, filter: { instrumentIds?: string[]; packageId?: string; orderBlockId?: string } = {}): Promise<AdxContext[]> {
  const conds = [legacyAdxVersion()!, isNotNull(strategyVersions.publishedAt), isNull(orderBlocks.archivedAt)];
  if (filter.instrumentIds?.length) conds.push(inArray(orderBlocks.instrumentId, filter.instrumentIds));
  if (filter.packageId) conds.push(eq(strategyVersions.packageId, filter.packageId));
  if (filter.orderBlockId) conds.push(eq(orderBlocks.id, filter.orderBlockId));
  const rows = await db
    .selectDistinct({ v: strategyVersions, inst: { id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol } })
    .from(orderBlocks)
    .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
    .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .where(and(...conds))
    .orderBy(asc(strategyVersions.id), asc(instruments.id));
  return rows.map((r) => adxContextOf(r.v, r.inst));
}

/** Refreshes every context in use (worker loop). One context's failure never stops the others. */
export async function refreshAdxContexts(db: Db, now: Date, filter: Parameters<typeof adxContextsInUse>[1] = {}): Promise<{ outcomes: AdxRefreshOutcome[]; errors: { context: string; error: string }[] }> {
  const outcomes: AdxRefreshOutcome[] = [];
  const errors: { context: string; error: string }[] = [];
  for (const ctx of await adxContextsInUse(db, filter)) {
    try {
      outcomes.push(await refreshAdxContext(db, ctx, now));
    } catch (e) {
      errors.push({ context: `${ctx.strategyVersionId}:${ctx.instrumentId}:${ctx.interval}`, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return { outcomes, errors };
}

/* ───────────────────────── the entry gate (read-only) ───────────────────────── */

/**
 * ADX permission for a new entry at `now`, read from the persisted state (no lock, no write).
 * `requiredOpen`: the bar the decision must include (a bar-close signal's own bar). Null settings
 * or a disabled filter return a pass without touching the database.
 */
export async function adxGateFor(
  db: Executor,
  i: { version: VersionRow; instrument: { id: string; exchange: string; exchangeSymbol: string }; now: Date; requiredOpen?: Date | null; context?: Record<string, unknown> }
): Promise<AdxGateResult> {
  const ctx = adxContextOf(i.version, i.instrument);
  if (ctx.settings.mode !== 'LEGACY_HYSTERESIS') return evaluateAdxGate({ settings: ctx.settings, state: null, configHash: '', now: i.now, intervalMs: 0, context: {} });
  const [row] = await db.select().from(adxFilterStates).where(keyOf(ctx));
  const context = {
    strategyVersionId: ctx.strategyVersionId,
    analysisExchange: ctx.exchange,
    analysisSymbol: ctx.exchangeSymbol,
    analysisSource: adxSourceFor(ctx.exchange) ?? 'UNRESOLVED',
    candleSource: row?.source ?? null,
    timeframe: `${ctx.interval}m`,
    ...(i.context ?? {})
  };
  return evaluateAdxGate({ settings: ctx.settings, state: row ? stateView(row) : null, configHash: hashOf(ctx), now: i.now, intervalMs: Number(ctx.interval) * 60_000, requiredOpen: i.requiredOpen ?? null, context });
}

/**
 * Gate for an existing order intent (submission recheck, resting entry orders): its pinned version and
 * contract. LEGACY_HYSTERESIS only: its permission state moves between candles, so it is rechecked.
 * FIXED / CONDITIONAL decide on the signal candle, which cannot change after the decision, so there is
 * nothing to recheck (null).
 */
export async function adxGateForIntent(db: Executor, intent: { orderBlockId: string; instrumentId: string; settingsSnapshot: unknown }, now: Date): Promise<AdxGateResult | null> {
  const versionId = (intent.settingsSnapshot as { strategyVersion?: { id?: string } } | null)?.strategyVersion?.id;
  if (!versionId) return null;
  const [version] = await db.select().from(strategyVersions).where(eq(strategyVersions.id, versionId));
  if (!version || adxModeOfVersion(version) !== 'LEGACY_HYSTERESIS') return null;
  const [inst] = await db.select({ id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol }).from(instruments).where(eq(instruments.id, intent.instrumentId));
  if (!inst) return null;
  return adxGateFor(db, { version, instrument: inst, now });
}

/* ───────────────────────── read model (status displays) ───────────────────────── */

/** PER_SIGNAL: FIXED / CONDITIONAL, evaluated on each signal's own candle (no standing permission). */
export type AdxStatus = 'DISABLED' | 'WARMING_UP' | 'UNAVAILABLE' | 'BLOCKED' | 'ALLOWED' | 'PER_SIGNAL';

export interface AdxStatusDto {
  strategyVersionId: string;
  packageName: string;
  version: number;
  instrumentId: string;
  exchange: string;
  symbol: string;
  timeframe: string;
  analysisSource: string;
  settings: AdxSettings;
  status: AdxStatus;
  /** Gate reason now (e.g. ADX_CONFIRMATION_PENDING), cause of unavailable data, and "1/2" progress. */
  reason: string;
  cause: string | null;
  confirmation: string;
  adx: string | null;
  plusDi: string | null;
  minusDi: string | null;
  lastCandleOpen: string | null;
  updatedAt: string | null;
  recent: AdxObservation[];
}

/** The status of an ADX context as the gate would see it at `now` (distinct Disabled / Warming up / Unavailable / Blocked / Allowed). */
export function adxStatusOf(settings: AdxSettings, gate: AdxGateResult | null): { status: AdxStatus; reason: string; cause: string | null; confirmation: string } {
  if (settings.mode === 'FIXED' || settings.mode === 'CONDITIONAL') return { status: 'PER_SIGNAL', reason: 'EVALUATED_PER_SIGNAL', cause: null, confirmation: '' };
  if (settings.mode !== 'LEGACY_HYSTERESIS' || !gate) return { status: 'DISABLED', reason: 'ADX_DISABLED', cause: null, confirmation: '' };
  const d = gate.detail as { cause?: string | null; confirmation?: string };
  const status: AdxStatus = gate.pass ? 'ALLOWED' : gate.reason === 'ADX_WARMING_UP' ? 'WARMING_UP' : gate.reason === 'ADX_DATA_UNAVAILABLE' || gate.reason === 'ADX_DATA_STALE' ? 'UNAVAILABLE' : 'BLOCKED';
  return { status, reason: gate.reason, cause: d.cause ?? null, confirmation: d.confirmation ?? '' };
}

/** Admin: every ADX context in use (legacy state and per-signal modes) with its current status. */
export async function listAdxStatus(db: Executor, now: Date): Promise<AdxStatusDto[]> {
  const out: AdxStatusDto[] = [];
  const perSignal = await db
    .selectDistinct({ v: strategyVersions, inst: { id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol } })
    .from(orderBlocks)
    .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
    .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .where(and(inArray(strategyVersions.adxMode, ['FIXED', 'CONDITIONAL']), isNotNull(strategyVersions.publishedAt), isNull(orderBlocks.archivedAt)))
    .orderBy(asc(strategyVersions.id), asc(instruments.id));
  const ctxs = [...(await adxContextsInUse(db)), ...perSignal.map((r) => adxContextOf(r.v, r.inst))];
  for (const ctx of ctxs) out.push(await adxStatusForContext(db, ctx, now));
  return out;
}

/** Investor: the ADX status of their own order blocks (only contexts their blocks use). */
export async function listAdxStatusForOwner(db: Executor, ownerId: string, now: Date): Promise<(AdxStatusDto & { orderBlockId: string })[]> {
  const rows = await db
    .select({ blockId: orderBlocks.id, v: strategyVersions, inst: { id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol } })
    .from(orderBlocks)
    .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
    .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .where(and(eq(orderBlocks.ownerId, ownerId), isNull(orderBlocks.archivedAt)));
  const out: (AdxStatusDto & { orderBlockId: string })[] = [];
  for (const r of rows) out.push({ orderBlockId: r.blockId, ...(await adxStatusForContext(db, adxContextOf(r.v, r.inst), now)) });
  return out;
}

async function adxStatusForContext(db: Executor, ctx: AdxContext, now: Date): Promise<AdxStatusDto> {
  const [v] = await db.select({ row: strategyVersions, packageName: strategyPackages.name }).from(strategyVersions).innerJoin(strategyPackages, eq(strategyPackages.id, strategyVersions.packageId)).where(eq(strategyVersions.id, ctx.strategyVersionId));
  const legacy = ctx.settings.mode === 'LEGACY_HYSTERESIS';
  const [row] = legacy ? await db.select().from(adxFilterStates).where(keyOf(ctx)) : [];
  const gate = legacy ? await adxGateFor(db, { version: v!.row, instrument: { id: ctx.instrumentId, exchange: ctx.exchange, exchangeSymbol: ctx.exchangeSymbol }, now }) : null;
  return {
    strategyVersionId: ctx.strategyVersionId,
    packageName: v!.packageName,
    version: v!.row.version,
    instrumentId: ctx.instrumentId,
    exchange: ctx.exchange,
    symbol: ctx.exchangeSymbol,
    timeframe: `${ctx.interval}m`,
    analysisSource: adxSourceFor(ctx.exchange) ?? 'UNRESOLVED',
    settings: ctx.settings,
    ...adxStatusOf(ctx.settings, gate),
    adx: row?.lastAdx ?? null,
    plusDi: row?.lastPlusDi ?? null,
    minusDi: row?.lastMinusDi ?? null,
    lastCandleOpen: row?.lastCandleOpen?.toISOString() ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    recent: ((row?.history as AdxObservation[] | undefined) ?? []).slice(-10)
  };
}
