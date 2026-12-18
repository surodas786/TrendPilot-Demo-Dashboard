import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import {
  ADX_CANDLE_GRACE_MS,
  adxFreshFloor,
  advanceSmt,
  candleOpenConventionFor,
  checkCandleOhlc,
  createSmtState,
  endSmtEvent,
  evaluateSmtGate,
  isForeignPublicSource,
  isSmtEnforcing,
  newestClosedOpen,
  SMT_CAUSE_TEXT,
  smtConfigKey,
  smtConfigOf,
  smtIntervalFor,
  smtPairFor,
  type Candle,
  type SmtBar,
  type SmtComparison,
  type SmtConfig,
  type SmtData,
  type SmtDataCause,
  type SmtEvent,
  type SmtGateDetail,
  type SmtGateResult,
  type SmtMode,
  type SmtSettings,
  type SmtState
} from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { instruments, orderBlocks, signalEvents, smtEvents, smtObservations, smtStates, strategyPackages, strategyVersions } from '../schema';
import { loadClosedCandles, signalCandlePending } from '../paper/market';
import { smtSettingsOfVersion } from '../repos/catalog';

/**
 * Optional SMT divergence: pair resolution, the shared persisted analysis and the entry check.
 * Rules: docs/SMT_DIVERGENCE.md. The calculation itself is the pure engine in @trendpilot/domain.
 *
 * Candles: the stored closed candles of the two contracts on their OWN exchange, the same rows EMA 200
 * and ADX read. Both contracts must have the candle of the same open time from the same source; nothing
 * is forward-filled and no other exchange is substituted.
 *
 * State: one row per analysis configuration (smtConfigKey: exchange, canonical pair, timeframe and
 * parameters; no strategy, mode or investor), shared by every strategy version that uses it. It moves
 * only over newly closed consecutive candles, under a row lock, so restarts, retries and parallel
 * workers never process a candle twice and never change a finalized match or an event's expiry. Entry
 * decisions only read it. With SMT off nothing here runs for a version.
 */

/** Candles replayed when an analysis starts (the feed keeps 300 closed candles per contract). */
export const SMT_HISTORY_BARS = 300;
/** Synchronized candles needed after an unfilled gap before the analysis starts again behind it. */
export const SMT_GAP_RESTART_BARS = 10;
/** An observation whose candles arrive later than this is recorded as missed. */
export const SMT_OBSERVATION_MAX_WAIT_MS = 10 * 60_000;

type VersionRow = typeof strategyVersions.$inferSelect;
type StateRow = typeof smtStates.$inferSelect;
type Inst = { id: string; exchange: string; symbol: string; base: string; quote: string; status: string };
const instColumns = { id: instruments.id, exchange: instruments.exchange, symbol: instruments.symbol, base: instruments.base, quote: instruments.quote, status: instruments.status };

export interface SmtContext {
  config: SmtConfig;
  configKey: string;
  instrumentA: Inst;
  instrumentB: Inst;
}
type Resolved = { comparison: SmtComparison } & ({ ok: true; ctx: SmtContext } | { ok: false; cause: SmtDataCause });

/** The analysis a version uses for one traded contract, or why there is none. */
export async function resolveSmtContext(db: Executor, settings: SmtSettings, strategyTimeframe: string, inst: Inst): Promise<Resolved> {
  const timeframe = `${smtIntervalFor(settings, strategyTimeframe)}m`;
  const pair = smtPairFor(inst, settings);
  if (!pair.ok) {
    return { ok: false, cause: pair.cause, comparison: { exchange: settings.comparisonExchange, traded: inst.symbol, comparison: settings.comparisonSymbol, pairKey: null, timeframe } };
  }
  const comparison: SmtComparison = { exchange: inst.exchange, traded: inst.symbol, comparison: pair.counterpart, pairKey: pair.pairKey, timeframe };
  const [other] = await db
    .select(instColumns)
    .from(instruments)
    .where(and(eq(instruments.exchange, inst.exchange), eq(instruments.symbol, pair.counterpart)));
  if (!other) return { ok: false, cause: 'COMPARISON_NOT_REGISTERED', comparison };
  if (other.status !== 'PUBLISHED') return { ok: false, cause: 'COMPARISON_DISABLED', comparison };
  const config = smtConfigOf(settings, pair, strategyTimeframe);
  const [instrumentA, instrumentB] = pair.symbolA === inst.symbol ? [inst, other] : [other, inst];
  return { ok: true, comparison, ctx: { config, configKey: smtConfigKey(config), instrumentA, instrumentB } };
}

/* ───────────────────────── candles ───────────────────────── */

type Problem = { open: number; cause: SmtDataCause; symbol: string };

/** Reads both contracts up to `expected` and says for each open time whether a synchronized candle exists. */
async function loadSynchronized(db: Executor, ctx: SmtContext, expected: number, bars: number) {
  const ms = Number(ctx.config.interval) * 60_000;
  const read = async (inst: Inst) => {
    // One more than needed: the previous close proves Bitunix's open-is-previous-close candles.
    const rows = (await loadClosedCandles(db, inst.id, ctx.config.interval, new Date(expected), bars + 1)).filter((c) => c.closed && !isForeignPublicSource(inst.exchange, c.source ?? ''));
    return new Map(rows.map((c) => [c.openTime.getTime(), c]));
  };
  const a = await read(ctx.instrumentA);
  const b = await read(ctx.instrumentB);
  const newestOf = (m: Map<number, Candle>) => (m.size ? Math.max(...m.keys()) : -Infinity);
  const newest = { a: newestOf(a), b: newestOf(b) };
  const check = (m: Map<number, Candle>, t: number, source: string | null): SmtDataCause | null => {
    const c = m.get(t);
    if (!c) return 'CANDLE_MISSING';
    if ((c.source ?? null) !== source) return 'CANDLE_SOURCE_CHANGED';
    const prev = m.get(t - ms);
    return checkCandleOhlc(c, prev && prev.source === c.source ? prev.close : null, candleOpenConventionFor(c.source)).ok ? null : 'CANDLE_INVALID';
  };
  const at = (t: number, source: string | null): { bar: SmtBar } | { problem: Problem } => {
    for (const [m, inst, n] of [[a, ctx.instrumentA, newest.a], [b, ctx.instrumentB, newest.b]] as const) {
      const cause = check(m, t, source);
      // Nothing newer stored for this contract: the feed stopped, rather than one candle missing.
      if (cause) return { problem: { open: t, cause: cause === 'CANDLE_MISSING' && n < t ? 'CANDLES_STALE' : cause, symbol: inst.symbol } };
    }
    const x = a.get(t)!;
    const y = b.get(t)!;
    return { bar: { open: t, a: { high: x.high, low: x.low, close: x.close }, b: { high: y.high, low: y.low, close: y.close } } };
  };
  return { at, newestSource: a.get(newest.a)?.source ?? null };
}

/* ───────────────────────── the shared analysis ───────────────────────── */

export interface SmtRefreshOutcome {
  configKey: string;
  processed: number;
  restarted: boolean;
  cause: string | null;
  lastCandleOpen: string | null;
  events: SmtEvent[];
}

/** Brings one analysis up to date with the newest synchronized closed candles at `now`. Idempotent. */
export async function refreshSmtContext(db: Db, ctx: SmtContext, now: Date): Promise<SmtRefreshOutcome> {
  const ms = Number(ctx.config.interval) * 60_000;
  const expected = newestClosedOpen(now, ms);
  // Already current (the usual case between two closes): no lock, no candle read.
  const [peek] = await db.select({ last: smtStates.lastCandleOpen }).from(smtStates).where(eq(smtStates.configKey, ctx.configKey));
  if (peek?.last && peek.last.getTime() >= expected) return { configKey: ctx.configKey, processed: 0, restarted: false, cause: null, lastCandleOpen: peek.last.toISOString(), events: [] };
  return db.transaction(async (tx) => {
    // A signal dispatch may be waiting for this: never queue long behind another worker.
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await tx
      .insert(smtStates)
      .values({ configKey: ctx.configKey, config: ctx.config, instrumentAId: ctx.instrumentA.id, instrumentBId: ctx.instrumentB.id, updatedAt: now })
      .onConflictDoNothing();
    const [row] = await tx.select().from(smtStates).where(eq(smtStates.configKey, ctx.configKey)).for('update');
    return refreshLocked(tx, ctx, row!, expected, now);
  });
}

async function refreshLocked(tx: Executor, ctx: SmtContext, row: StateRow, expected: number, now: Date): Promise<SmtRefreshOutcome> {
  const ms = Number(ctx.config.interval) * 60_000;
  const last = row.lastCandleOpen?.getTime() ?? null;
  if (last !== null && last >= expected) return { configKey: ctx.configKey, processed: 0, restarted: false, cause: row.cause, lastCandleOpen: row.lastCandleOpen!.toISOString(), events: [] };
  // Not used for a long time: the stored state is too old to continue, so it starts again from history.
  const resume = row.state && last !== null && (expected - last) / ms <= SMT_HISTORY_BARS ? (row.state as SmtState) : null;
  const c = await loadSynchronized(tx, ctx, expected, resume ? (expected - last!) / ms : SMT_HISTORY_BARS);

  let bars: SmtBar[] = [];
  let problem: Problem | null = null;
  if (resume) {
    for (let t = last! + ms; t <= expected; t += ms) {
      const r = c.at(t, row.source);
      if ('problem' in r) {
        problem = r.problem;
        break;
      }
      bars.push(r.bar);
    }
  }
  let restart = !resume;
  let source = row.source;
  if (restart || (problem && problem.open < expected)) {
    // The newest unbroken run. The newest candle itself may still be on its way.
    const tail: SmtBar[] = [];
    let newestProblem: Problem | null = null;
    for (let t = expected; tail.length < SMT_HISTORY_BARS; t -= ms) {
      const r = c.at(t, c.newestSource);
      if ('problem' in r) {
        if (t !== expected) break;
        newestProblem = r.problem;
        continue;
      }
      tail.push(r.bar);
    }
    tail.reverse();
    // A gap the feed has not filled for a while: continue behind it, with no swing carried across it.
    if (restart || tail.length >= SMT_GAP_RESTART_BARS) {
      restart = true;
      bars = tail;
      problem = newestProblem;
      source = c.newestSource;
    }
  }
  if (problem && problem.open === expected && (problem.cause === 'CANDLE_MISSING' || problem.cause === 'CANDLES_STALE') && now.getTime() - (expected + ms) < ADX_CANDLE_GRACE_MS) problem = { ...problem, cause: 'CANDLE_PENDING' };
  const status = { cause: problem?.cause ?? null, causeSymbol: problem?.symbol ?? null, blockedAt: problem ? new Date(problem.open) : null, updatedAt: now };
  if (!bars.length) {
    if (row.cause !== status.cause || row.blockedAt?.getTime() !== status.blockedAt?.getTime()) await tx.update(smtStates).set(status).where(eq(smtStates.configKey, ctx.configKey));
    return { configKey: ctx.configKey, processed: 0, restarted: false, cause: status.cause, lastCandleOpen: row.lastCandleOpen?.toISOString() ?? null, events: [] };
  }

  const r = advanceSmt(restart ? createSmtState() : resume!, bars, ctx.config);
  const state = await persistEvents(tx, ctx, r.state, r.changed, restart, now);
  await tx
    .update(smtStates)
    .set({ ...status, state, source, lastCandleOpen: new Date(bars.at(-1)!.open) })
    .where(eq(smtStates.configKey, ctx.configKey));
  return { configKey: ctx.configKey, processed: bars.length, restarted: restart, cause: status.cause, lastCandleOpen: new Date(bars.at(-1)!.open).toISOString(), events: r.changed };
}

const statusColumns = (e: SmtEvent) => ({ status: e.status, statusReason: e.statusReason, endedAt: e.endedAt ? new Date(e.endedAt) : null });
const eventRow = (e: SmtEvent) => ({ id: e.id, configKey: e.configKey, direction: e.direction, ...statusColumns(e), detectedAt: new Date(e.detectedAt), expiresAt: new Date(e.expiresAt), event: e });

/**
 * Writes created and ended events. A stored event only ever moves ACTIVE → ended; its detection and
 * expiry are never rewritten, so reprocessing candles cannot revive or extend it.
 */
async function persistEvents(tx: Executor, ctx: SmtContext, state: SmtState, changed: SmtEvent[], restart: boolean, now: Date): Promise<SmtState> {
  for (const e of changed.filter((x) => x.status !== 'ACTIVE')) {
    await tx
      .insert(smtEvents)
      .values(eventRow(e))
      .onConflictDoUpdate({
        target: smtEvents.id,
        set: { ...statusColumns(e), event: sql`${smtEvents.event} || ${JSON.stringify({ status: e.status, statusReason: e.statusReason, endedAt: e.endedAt })}::jsonb` },
        setWhere: eq(smtEvents.status, 'ACTIVE')
      });
  }
  if (restart) {
    // An event from before the gap (or a lost state) cannot be followed any further.
    const open = await tx
      .select()
      .from(smtEvents)
      .where(and(eq(smtEvents.configKey, ctx.configKey), eq(smtEvents.status, 'ACTIVE'), ...(state.active ? [ne(smtEvents.id, state.active.id)] : [])));
    for (const o of open) {
      const ended = o.expiresAt <= now ? endSmtEvent(o.event as SmtEvent, 'EXPIRED', 'VALIDITY_ENDED', o.expiresAt.getTime()) : endSmtEvent(o.event as SmtEvent, 'INVALIDATED', 'DATA_GAP', now.getTime());
      await tx
        .update(smtEvents)
        .set({ ...statusColumns(ended), event: ended })
        .where(eq(smtEvents.id, o.id));
    }
  }
  if (!state.active) return state;
  if (changed.some((x) => x.id === state.active!.id)) await tx.insert(smtEvents).values(eventRow(state.active)).onConflictDoNothing();
  const [stored] = await tx.select().from(smtEvents).where(eq(smtEvents.id, state.active.id));
  const event = stored!.event as SmtEvent;
  return event.status === 'ACTIVE' ? { ...state, active: event, last: event } : { ...state, active: null, last: event };
}

/* ───────────────────────── which analyses run ───────────────────────── */

export interface SmtUse {
  versionId: string;
  packageName: string;
  version: number;
  mode: SmtMode;
  traded: string;
  exchange: string;
}

/** Contracts of non-archived order blocks on published versions with SMT on, with their resolved analysis. */
export async function smtContextsInUse(db: Executor, filter: { instrumentIds?: string[]; packageId?: string; orderBlockId?: string } = {}): Promise<{ use: SmtUse; resolved: Resolved }[]> {
  const conds = [ne(strategyVersions.smtMode, 'OFF'), isNotNull(strategyVersions.publishedAt), isNull(orderBlocks.archivedAt)];
  if (filter.instrumentIds?.length) conds.push(inArray(orderBlocks.instrumentId, filter.instrumentIds));
  if (filter.packageId) conds.push(eq(strategyVersions.packageId, filter.packageId));
  if (filter.orderBlockId) conds.push(eq(orderBlocks.id, filter.orderBlockId));
  const rows = await db
    .selectDistinct({ v: strategyVersions, packageName: strategyPackages.name, inst: instColumns })
    .from(orderBlocks)
    .innerJoin(strategyVersions, eq(strategyVersions.id, orderBlocks.strategyVersionId))
    .innerJoin(strategyPackages, eq(strategyPackages.id, strategyVersions.packageId))
    .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .where(and(...conds))
    .orderBy(asc(strategyVersions.id), asc(instruments.id));
  const out: { use: SmtUse; resolved: Resolved }[] = [];
  for (const r of rows) {
    const settings = smtSettingsOfVersion(r.v);
    out.push({
      use: { versionId: r.v.id, packageName: r.packageName, version: r.v.version, mode: settings.mode, traded: r.inst.symbol, exchange: r.inst.exchange },
      resolved: await resolveSmtContext(db, settings, r.v.timeframe, r.inst)
    });
  }
  return out;
}

/** Refreshes every analysis in use once, however many versions share it. One failure never stops the others. */
export async function refreshSmtContexts(db: Db, now: Date, filter: Parameters<typeof smtContextsInUse>[1] = {}): Promise<{ outcomes: SmtRefreshOutcome[]; errors: { context: string; error: string }[] }> {
  const byKey = new Map<string, SmtContext>();
  for (const { resolved } of await smtContextsInUse(db, filter)) if (resolved.ok) byKey.set(resolved.ctx.configKey, resolved.ctx);
  const outcomes: SmtRefreshOutcome[] = [];
  const errors: { context: string; error: string }[] = [];
  for (const ctx of [...byKey.values()].sort((x, y) => (x.configKey < y.configKey ? -1 : 1))) {
    try {
      outcomes.push(await refreshSmtContext(db, ctx, now));
    } catch (e) {
      errors.push({ context: ctx.configKey, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return { outcomes, errors };
}

/** Before a dispatch: the analyses this event's entries can use. Never throws (the check then reports stale data). */
export async function refreshSmtForEvent(db: Db, eventId: string, now: Date): Promise<void> {
  try {
    const [event] = await db.select({ instrumentId: signalEvents.instrumentId, targets: signalEvents.targetInstrumentIds, packageId: signalEvents.packageId, disposition: signalEvents.disposition }).from(signalEvents).where(eq(signalEvents.id, eventId));
    if (!event || event.disposition !== 'DISPATCH') return;
    await refreshSmtContexts(db, now, { instrumentIds: [event.instrumentId, ...(event.targets ?? [])], packageId: event.packageId });
  } catch {
    // The worker loop refreshes again.
  }
}

/* ───────────────────────── the entry check (read-only) ───────────────────────── */

/** Open of the newest analysis candle that had closed when the signal candle closed. */
const requiredOpenFor = (signalBarOpen: Date, signalInterval: string, analysisMs: number) => Math.floor((signalBarOpen.getTime() + Number(signalInterval) * 60_000) / analysisMs) * analysisMs - analysisMs;

async function smtDataFor(db: Executor, ctx: SmtContext, now: Date, requiredOpen: number): Promise<SmtData> {
  const ms = Number(ctx.config.interval) * 60_000;
  const [row] = await db.select().from(smtStates).where(eq(smtStates.configKey, ctx.configKey));
  const state = (row?.state as SmtState | null) ?? null;
  const last = row?.lastCandleOpen?.getTime() ?? null;
  const needed = Math.max(requiredOpen, adxFreshFloor(now, ms));
  if (state && last !== null && last >= needed && last + ms <= now.getTime()) return { ok: true, state };
  const at = row?.blockedAt ? `${row.causeSymbol ?? ''} candle opening ${row.blockedAt.toISOString()}`.trim() : null;
  return { ok: false, cause: (row?.cause as SmtDataCause | null) ?? (state ? 'CANDLES_STALE' : 'ANALYSIS_NOT_STARTED'), at, state };
}

export interface SmtGateInput {
  version: VersionRow;
  instrument: Inst;
  side: 'LONG' | 'SHORT';
  now: Date;
  /** The signal's bar; null = recheck of an already approved entry (the newest candles decide). */
  signal: { barOpen: Date; interval: string } | null;
}

/**
 * The SMT check of one new entry. Null = SMT off (no query). Runs in a savepoint: a failure is an
 * unavailable check (blocking only in an enforcing mode) and never breaks the caller's transaction,
 * which may also carry exits.
 */
export async function smtGateFor(db: Executor, i: SmtGateInput): Promise<SmtGateResult | null> {
  const settings = smtSettingsOfVersion(i.version);
  if (settings.mode === 'OFF') return null;
  const timeframe = `${smtIntervalFor(settings, i.version.timeframe)}m`;
  const gate = (data: SmtData, comparison: SmtComparison, configKey: string | null) => evaluateSmtGate({ settings, side: i.side, data, now: i.now, comparison, configKey });
  try {
    return await db.transaction(async (sp) => {
      const r = await resolveSmtContext(sp, settings, i.version.timeframe, i.instrument);
      if (!r.ok) return gate({ ok: false, cause: r.cause }, r.comparison, null);
      const ms = Number(r.ctx.config.interval) * 60_000;
      const data = await smtDataFor(sp, r.ctx, i.now, i.signal ? requiredOpenFor(i.signal.barOpen, i.signal.interval, ms) : -Infinity);
      return gate(data, r.comparison, r.ctx.configKey);
    });
  } catch {
    return gate({ ok: false, cause: 'EVALUATION_FAILED' }, { exchange: settings.comparisonExchange, traded: i.instrument.symbol, comparison: settings.comparisonSymbol, pairKey: null, timeframe }, null);
  }
}

/**
 * Enforcing modes: may the entry wait (inside the dispatcher's bounded candle wait) because a candle of
 * one of the two contracts is only just missing? OBSERVE never waits: it must not affect an order.
 */
export async function smtCandlePending(db: Executor, i: { version: VersionRow; instrument: Inst; signalBarOpen: Date; interval: string }): Promise<boolean> {
  const settings = smtSettingsOfVersion(i.version);
  if (!isSmtEnforcing(settings.mode)) return false;
  const r = await resolveSmtContext(db, settings, i.version.timeframe, i.instrument);
  if (!r.ok) return false;
  const { config, configKey, instrumentA, instrumentB } = r.ctx;
  const required = requiredOpenFor(i.signalBarOpen, i.interval, Number(config.interval) * 60_000);
  const [row] = await db.select({ last: smtStates.lastCandleOpen, blockedAt: smtStates.blockedAt, cause: smtStates.cause }).from(smtStates).where(eq(smtStates.configKey, configKey));
  if (row?.last && row.last.getTime() >= required) return false;
  // Stuck on an older candle, or on a stored but unusable one: waiting a few seconds cannot help.
  if (row?.blockedAt && (row.blockedAt.getTime() < required || row.cause === 'CANDLE_INVALID' || row.cause === 'CANDLE_SOURCE_CHANGED')) return false;
  for (const inst of [instrumentA, instrumentB]) if (await signalCandlePending(db, inst.id, config.interval, new Date(required))) return true;
  // Both just arrived, after this run refreshed the analysis: the next run has them.
  return row?.cause === 'CANDLE_PENDING';
}

/**
 * Recheck right before an approved entry adds exposure (market submission, resting maker entry). Like
 * the legacy ADX state, an SMT event can appear or end between candles. Null = nothing to enforce.
 */
export async function smtGateForIntent(db: Executor, intent: { instrumentId: string; side: string; settingsSnapshot: unknown }, now: Date): Promise<SmtGateResult | null> {
  const versionId = (intent.settingsSnapshot as { strategyVersion?: { id?: string } } | null)?.strategyVersion?.id;
  if (!versionId) return null;
  const [version] = await db.select().from(strategyVersions).where(eq(strategyVersions.id, versionId));
  if (!version || !isSmtEnforcing(version.smtMode)) return null;
  const [inst] = await db.select(instColumns).from(instruments).where(eq(instruments.id, intent.instrumentId));
  if (!inst) return null;
  return smtGateFor(db, { version, instrument: inst, side: intent.side as 'LONG' | 'SHORT', now, signal: null });
}

/* ───────────────────────── OBSERVE records ───────────────────────── */

/**
 * Records an OBSERVE decision apart from the entry. Alerts usually arrive before the signal candle is
 * stored; OBSERVE does not wait for it, so such a record is completed by the worker moments later.
 * Never throws and never touches the entry.
 */
export async function recordSmtObservation(tx: Executor, i: { eventId: string; block: { id: string; ownerId: string; strategyVersionId: string }; side: 'LONG' | 'SHORT'; gate: SmtGateResult | null; now: Date }): Promise<void> {
  if (!i.gate || i.gate.detail.mode !== 'OBSERVE') return;
  const detail = i.gate.detail;
  try {
    await tx.transaction(async (sp) => {
      await sp
        .insert(smtObservations)
        .values({ eventId: i.eventId, orderBlockId: i.block.id, ownerId: i.block.ownerId, strategyVersionId: i.block.strategyVersionId, side: i.side, detail, evaluatedAt: i.now, completedAt: detail.cause === 'CANDLE_PENDING' ? null : i.now })
        .onConflictDoNothing();
    });
  } catch {
    // Observation only.
  }
}

/** Completes observations that were waiting for the signal candle, as of the original decision time. */
export async function completeSmtObservations(db: Db, now: Date): Promise<number> {
  const rows = await db
    .select({ o: smtObservations, barOpen: signalEvents.barOpenAt, interval: signalEvents.interval, v: strategyVersions, inst: instColumns })
    .from(smtObservations)
    .innerJoin(signalEvents, eq(signalEvents.id, smtObservations.eventId))
    .innerJoin(strategyVersions, eq(strategyVersions.id, smtObservations.strategyVersionId))
    .innerJoin(orderBlocks, eq(orderBlocks.id, smtObservations.orderBlockId))
    .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .where(isNull(smtObservations.completedAt))
    .orderBy(asc(smtObservations.evaluatedAt))
    .limit(100);
  let done = 0;
  for (const { o, barOpen, interval, v, inst } of rows) {
    const settings = smtSettingsOfVersion(v);
    if (settings.mode === 'OFF') continue;
    const r = await resolveSmtContext(db, settings, v.timeframe, inst);
    const ms = Number(smtIntervalFor(settings, v.timeframe)) * 60_000;
    const required = requiredOpenFor(barOpen, interval, ms);
    const [row] = r.ok ? await db.select().from(smtStates).where(eq(smtStates.configKey, r.ctx.configKey)) : [];
    const last = row?.lastCandleOpen?.getTime() ?? -Infinity;
    const waiting = last < required && now.getTime() - o.evaluatedAt.getTime() <= SMT_OBSERVATION_MAX_WAIT_MS;
    if (r.ok && waiting) continue;
    // Only the state that ends at the signal's own candle shows what was known at that decision.
    const data: SmtData = !r.ok ? { ok: false, cause: r.cause } : last === required ? { ok: true, state: row!.state as SmtState } : { ok: false, cause: 'OBSERVATION_MISSED' };
    const detail: SmtGateDetail = { ...evaluateSmtGate({ settings, side: o.side, data, now: o.evaluatedAt, comparison: r.comparison, configKey: r.ok ? r.ctx.configKey : null }).detail, completedAt: now.toISOString() };
    await db
      .update(smtObservations)
      .set({ detail, completedAt: now })
      .where(and(eq(smtObservations.eventId, o.eventId), eq(smtObservations.orderBlockId, o.orderBlockId), isNull(smtObservations.completedAt)));
    done += 1;
  }
  return done;
}

/* ───────────────────────── admin read model ───────────────────────── */

export interface SmtStatusDto {
  key: string;
  uses: SmtUse[];
  /** Market status now (the direction-specific decision is made per entry). */
  detail: SmtGateDetail;
  /** Newest first. */
  recentEvents: SmtEvent[];
}
export interface SmtObservationCounts {
  strategyVersionId: string;
  total: number;
  pending: number;
  unavailable: number;
  blockOpposingWouldSkip: number;
  requireSupportingWouldSkip: number;
}

/** Admin: each SMT analysis in use, its status, its newest events and anonymous observation counts. */
export async function listSmtStatus(db: Executor, now: Date): Promise<{ items: SmtStatusDto[]; observations: SmtObservationCounts[] }> {
  const items = new Map<string, SmtStatusDto>();
  for (const { use, resolved } of await smtContextsInUse(db)) {
    const key = resolved.ok ? resolved.ctx.configKey : `${use.versionId}:${use.traded}:${resolved.cause}`;
    const known = items.get(key);
    if (known) {
      known.uses.push(use);
      continue;
    }
    const [v] = await db.select().from(strategyVersions).where(eq(strategyVersions.id, use.versionId));
    const data: SmtData = resolved.ok ? await smtDataFor(db, resolved.ctx, now, -Infinity) : { ok: false, cause: resolved.cause };
    const { detail } = evaluateSmtGate({ settings: smtSettingsOfVersion(v!), side: 'LONG', data, now, comparison: resolved.comparison, configKey: resolved.ok ? key : null });
    const events = resolved.ok ? await db.select({ event: smtEvents.event }).from(smtEvents).where(eq(smtEvents.configKey, key)).orderBy(desc(smtEvents.detectedAt)).limit(5) : [];
    items.set(key, { key, uses: [use], detail, recentEvents: events.map((e) => e.event as SmtEvent) });
  }
  const n = (where: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${where})`.mapWith(Number);
  const known = sql`${smtObservations.completedAt} is not null and ${smtObservations.detail}->>'cause' is null`;
  const observations = await db
    .select({
      strategyVersionId: smtObservations.strategyVersionId,
      total: sql<number>`count(*)`.mapWith(Number),
      pending: n(sql`${smtObservations.completedAt} is null`),
      unavailable: n(sql`${smtObservations.completedAt} is not null and ${smtObservations.detail}->>'cause' is not null`),
      blockOpposingWouldSkip: n(sql`${known} and ${smtObservations.detail}->'hypothetical'->'BLOCK_OPPOSING'->>'pass' = 'false'`),
      requireSupportingWouldSkip: n(sql`${known} and ${smtObservations.detail}->'hypothetical'->'REQUIRE_SUPPORTING'->>'pass' = 'false'`)
    })
    .from(smtObservations)
    .where(gte(smtObservations.evaluatedAt, new Date(now.getTime() - 30 * 86_400_000)))
    .groupBy(smtObservations.strategyVersionId);
  return { items: [...items.values()], observations };
}

export const smtCauseText = (c: SmtDataCause) => SMT_CAUSE_TEXT[c];
