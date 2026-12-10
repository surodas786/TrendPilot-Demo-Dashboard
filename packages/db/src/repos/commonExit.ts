import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  DomainError,
  ErrorCode,
  exitPlanChanges,
  TRAILING_OFF,
  pairKeyLabel,
  type AdminExitScope,
  type CommonExitDefinition,
  type EffectiveExitPlanDto,
  type ExitApplyScope,
  type ExitPlanSettings,
  type TakeProfitSettings,
  type TrailingSideSettings
} from '@trendpilot/domain';
import type { Db, Executor } from '../client';
import { commonExitDefinitions, commonExitPairOverrides, instruments, orderBlocks, positions, userNotifications, users } from '../schema';
import { applyExitPlanToPosition, type ExitPlanApplyOutcome } from '../paper/exitPlanApply';
import { recordAudit } from './audit';

/**
 * Admin → Common Exit Definition. Published revisions are append-only; the highest version is the
 * current rule. Order blocks with "Sync Admin Setting" resolve their effective exit plan from it at
 * read and entry time (no copy is written into the block), so a publish reaches every linked block
 * at once and the block's own (custom) plan is preserved for when sync is turned off.
 *
 * Pair-specific overrides (migration 0046): an administrator may customise the exit plan of one
 * exchange + trading pair (the instrument's unique (exchange, symbol) key). Precedence for a block:
 *   1. Sync Admin Setting off → the block's own (custom) plan. The investor's choice always wins.
 *   2. Sync on and the block's pair has an ENABLED override → that pair's plan (scope PAIR).
 *   3. Sync on otherwise → the global Common Exit Definition (scope GLOBAL).
 *   4. Sync on and neither exists → the block's own plan, flagged adminUnavailable.
 * An override of one pair never affects another pair or the same asset on another exchange.
 */

/** Postgres NOTIFY channel announcing a newly published Common Exit Definition (payload: { version }). */
export const EXIT_DEFINITION_NOTIFY_CHANNEL = 'exit_definition';

export interface CommonExitRevisionDto {
  version: number;
  plan: CommonExitDefinition;
  changes: { field: string; before: unknown; after: unknown }[];
  scope: ExitApplyScope;
  note: string | null;
  applyResult: ExitPlanApplyOutcome[] | null;
  author: { id: string; name: string; email: string };
  publishedAt: string;
}

type DefRow = typeof commonExitDefinitions.$inferSelect;

const toDto = (r: DefRow, a: { id: string; name: string; email: string }): CommonExitRevisionDto => ({
  version: r.version,
  plan: r.plan as CommonExitDefinition,
  changes: (r.changes as CommonExitRevisionDto['changes']) ?? [],
  scope: r.scope as ExitApplyScope,
  note: r.note,
  applyResult: (r.applyResult as ExitPlanApplyOutcome[] | null) ?? null,
  author: a,
  publishedAt: r.publishedAt.toISOString()
});

export async function listCommonExitRevisions(db: Executor, limit = 20): Promise<CommonExitRevisionDto[]> {
  const rows = await db
    .select({ d: commonExitDefinitions, id: users.id, name: users.name, email: users.email })
    .from(commonExitDefinitions)
    .innerJoin(users, eq(users.id, commonExitDefinitions.authorId))
    .orderBy(desc(commonExitDefinitions.version))
    .limit(limit);
  return rows.map((r) => toDto(r.d, r));
}

/** The current (latest published) Common Exit Definition, or null when none is published. */
export async function latestCommonExit(db: Executor): Promise<CommonExitRevisionDto | null> {
  return (await listCommonExitRevisions(db, 1))[0] ?? null;
}

/* ───────────────────────── pair-specific overrides ───────────────────────── */

export interface PairKey {
  exchange: string;
  symbol: string;
}
const keyOf = (p: PairKey) => `${p.exchange}|${p.symbol}`;

export interface PairOverrideRevisionDto {
  exchange: string;
  symbol: string;
  version: number;
  /** true = "Customize this pair"; false = "Use global defaults". */
  enabled: boolean;
  /** The pair's plan (kept for review while disabled; null if never customised). */
  plan: CommonExitDefinition | null;
  changes: { field: string; before: unknown; after: unknown }[];
  scope: ExitApplyScope;
  note: string | null;
  applyResult: ExitPlanApplyOutcome[] | null;
  author: { id: string; name: string; email: string };
  publishedAt: string;
}

type PairRow = typeof commonExitPairOverrides.$inferSelect;
const pairDto = (r: PairRow, a: { id: string; name: string; email: string }): PairOverrideRevisionDto => ({
  exchange: r.exchange,
  symbol: r.symbol,
  version: r.version,
  enabled: r.enabled,
  plan: (r.plan as CommonExitDefinition | null) ?? null,
  changes: (r.changes as PairOverrideRevisionDto['changes']) ?? [],
  scope: r.scope as ExitApplyScope,
  note: r.note,
  applyResult: (r.applyResult as ExitPlanApplyOutcome[] | null) ?? null,
  author: a,
  publishedAt: r.publishedAt.toISOString()
});

/** Revision history of one pair's override, newest first. */
export async function listPairOverrideRevisions(db: Executor, pair: PairKey, limit = 20): Promise<PairOverrideRevisionDto[]> {
  const rows = await db
    .select({ d: commonExitPairOverrides, id: users.id, name: users.name, email: users.email })
    .from(commonExitPairOverrides)
    .innerJoin(users, eq(users.id, commonExitPairOverrides.authorId))
    .where(and(eq(commonExitPairOverrides.exchange, pair.exchange), eq(commonExitPairOverrides.symbol, pair.symbol)))
    .orderBy(desc(commonExitPairOverrides.version))
    .limit(limit);
  return rows.map((r) => pairDto(r.d, r));
}

/** The latest revision of every pair that has one (enabled or not). */
export async function latestPairOverrides(db: Executor): Promise<PairOverrideRevisionDto[]> {
  const rows = await db.execute(sql`
    SELECT DISTINCT ON (o.exchange, o.symbol) o.id
    FROM common_exit_pair_overrides o
    ORDER BY o.exchange, o.symbol, o.version DESC`);
  const ids = (rows.rows as { id: string }[]).map((r) => r.id);
  if (!ids.length) return [];
  const full = await db
    .select({ d: commonExitPairOverrides, id: users.id, name: users.name, email: users.email })
    .from(commonExitPairOverrides)
    .innerJoin(users, eq(users.id, commonExitPairOverrides.authorId))
    .where(inArray(commonExitPairOverrides.id, ids));
  return full.map((r) => pairDto(r.d, r)).sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

/** The latest revision of one pair's override, or null. */
export async function latestPairOverride(db: Executor, pair: PairKey): Promise<PairOverrideRevisionDto | null> {
  return (await listPairOverrideRevisions(db, pair, 1))[0] ?? null;
}

/** The admin definition a pair resolves to (before the block's own Sync Admin Setting is considered). */
export interface ResolvedAdminExit {
  scope: AdminExitScope;
  plan: CommonExitDefinition;
  /** Global version (scope GLOBAL), else null. */
  version: number | null;
  /** Pair override version (scope PAIR), else null. */
  pairVersion: number | null;
  /** The pair whose override applies (scope PAIR), else null. */
  pair: PairKey | null;
  publishedAt: string;
}

export const resolvedFromGlobal = (g: Pick<CommonExitRevisionDto, 'version' | 'plan' | 'publishedAt'>): ResolvedAdminExit => ({ scope: 'GLOBAL', plan: g.plan, version: g.version, pairVersion: null, pair: null, publishedAt: g.publishedAt });
const resolvedFromPair = (o: PairOverrideRevisionDto): ResolvedAdminExit => ({ scope: 'PAIR', plan: o.plan!, version: null, pairVersion: o.version, pair: { exchange: o.exchange, symbol: o.symbol }, publishedAt: o.publishedAt });

/** Pure resolution: the pair's enabled override, else the global definition, else null. */
export function resolveAdminExitFrom(pair: PairKey, global: Pick<CommonExitRevisionDto, 'version' | 'plan' | 'publishedAt'> | null, latestForPair: PairOverrideRevisionDto | null | undefined): ResolvedAdminExit | null {
  if (latestForPair && latestForPair.enabled && latestForPair.plan && latestForPair.exchange === pair.exchange && latestForPair.symbol === pair.symbol) return resolvedFromPair(latestForPair);
  return global ? resolvedFromGlobal(global) : null;
}

/** The admin definition one pair uses now. */
export async function resolveAdminExit(db: Executor, pair: PairKey): Promise<ResolvedAdminExit | null> {
  const [global, own] = await Promise.all([latestCommonExit(db), latestPairOverride(db, pair)]);
  return resolveAdminExitFrom(pair, global, own);
}

/** Loads the global definition and every pair's latest override once; resolves many pairs without further reads. */
export async function adminExitResolver(db: Executor): Promise<{ global: CommonExitRevisionDto | null; overrides: PairOverrideRevisionDto[]; resolve: (pair: PairKey) => ResolvedAdminExit | null }> {
  const [global, overrides] = await Promise.all([latestCommonExit(db), latestPairOverrides(db)]);
  const byKey = new Map(overrides.map((o) => [keyOf(o), o]));
  return { global, overrides, resolve: (pair) => resolveAdminExitFrom(pair, global, byKey.get(keyOf(pair))) };
}

/** Normalises a stored side (rows saved before a field existed) to the current shape. */
const tpOf = (v: unknown): TakeProfitSettings => v as TakeProfitSettings;
const trOf = (v: unknown): TrailingSideSettings => ({ ...TRAILING_OFF, ...((v as Partial<TrailingSideSettings>) ?? {}) });

/** The block's own exit plan as stored. */
export function customExitPlanOf(b: { takeProfitLong: unknown; takeProfitShort: unknown; trailingLong: unknown; trailingShort: unknown }): ExitPlanSettings {
  return { takeProfitLong: tpOf(b.takeProfitLong), takeProfitShort: tpOf(b.takeProfitShort), trailingLong: trOf(b.trailingLong), trailingShort: trOf(b.trailingShort) };
}

/**
 * What entries of a block use. Sync on with an admin definition for the block's pair (its enabled
 * pair override, else the global rule — see resolveAdminExit): that plan (inheritance is enforced
 * here, server-side, whatever the block's own columns hold). Sync on without one: the block's own
 * plan, flagged `adminUnavailable`. Sync off: the block's own plan.
 */
export function effectiveExitPlan(
  b: { syncAdminExit: boolean; takeProfitLong: unknown; takeProfitShort: unknown; trailingLong: unknown; trailingShort: unknown },
  admin: ResolvedAdminExit | null
): EffectiveExitPlanDto {
  if (b.syncAdminExit && admin) {
    return { ...customExitPlanOf(admin.plan), source: 'ADMIN', adminScope: admin.scope, adminVersion: admin.version, pairVersion: admin.pairVersion, pair: admin.pair, adminPublishedAt: admin.publishedAt };
  }
  return { ...customExitPlanOf(b), source: 'CUSTOM', adminScope: null, adminVersion: null, pairVersion: null, pair: null, adminPublishedAt: null, ...(b.syncAdminExit ? { adminUnavailable: true } : {}) };
}

/* ───────────────────────── notifications ───────────────────────── */

export interface NotificationDto {
  id: string;
  kind: string;
  title: string;
  body: string;
  data: unknown;
  readAt: string | null;
  createdAt: string;
}

export async function notify(db: Executor, n: { userId: string; kind: string; title: string; body: string; data?: unknown; dedupeKey?: string | null }): Promise<void> {
  await db
    .insert(userNotifications)
    .values({ userId: n.userId, kind: n.kind, title: n.title, body: n.body, data: n.data ?? null, dedupeKey: n.dedupeKey ?? null })
    .onConflictDoNothing();
}

/** IAM-02: a user's own notifications only. */
export function notificationsFor(db: Executor, userId: string) {
  return {
    async list(limit = 20): Promise<NotificationDto[]> {
      const rows = await db.select().from(userNotifications).where(eq(userNotifications.userId, userId)).orderBy(desc(userNotifications.createdAt)).limit(limit);
      return rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, data: r.data, readAt: r.readAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString() }));
    },
    async markRead(ids: string[] | 'ALL'): Promise<number> {
      const rows = await db
        .update(userNotifications)
        .set({ readAt: sql`now()` })
        .where(and(eq(userNotifications.userId, userId), isNull(userNotifications.readAt), ...(ids === 'ALL' ? [] : [inArray(userNotifications.id, ids.length ? ids : ['00000000-0000-0000-0000-000000000000'])])))
        .returning({ id: userNotifications.id });
      return rows.length;
    }
  };
}

/* ───────────────────────── publish ───────────────────────── */

/**
 * Linked (synced, not archived) order blocks and their open positions.
 * - `{ pair }`: only blocks of that exchange + trading pair (a pair override's audience).
 * - `{ excludePairs }`: leaves out blocks whose pair has an enabled override (the global rule's
 *   audience: those blocks use their pair's plan, so a global change does not reach them).
 */
export async function linkedExposure(db: Executor, f: { pair?: PairKey; excludePairs?: PairKey[] } = {}) {
  const all = await db
    .select({ id: orderBlocks.id, ownerId: orderBlocks.ownerId, mode: orderBlocks.mode, symbol: instruments.symbol, exchange: instruments.exchange, ownerName: users.name })
    .from(orderBlocks)
    .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
    .innerJoin(users, eq(users.id, orderBlocks.ownerId))
    .where(and(eq(orderBlocks.syncAdminExit, true), isNull(orderBlocks.archivedAt), ...(f.pair ? [eq(instruments.exchange, f.pair.exchange), eq(instruments.symbol, f.pair.symbol)] : [])));
  const excluded = new Set((f.excludePairs ?? []).map(keyOf));
  const blocks = all.filter((b) => !excluded.has(keyOf(b)));
  const ids = blocks.map((b) => b.id);
  const open = ids.length
    ? await db
        .select({ p: positions, symbol: instruments.symbol, exchange: instruments.exchange, ownerName: users.name })
        .from(positions)
        .innerJoin(instruments, eq(instruments.id, positions.instrumentId))
        .innerJoin(users, eq(users.id, positions.ownerId))
        .where(and(inArray(positions.orderBlockId, ids), eq(positions.status, 'OPEN')))
    : [];
  return { blocks, open };
}

export interface PublishInput {
  plan: CommonExitDefinition;
  scope: ExitApplyScope;
  expectedVersion: number | null;
  note?: string;
  authorId: string;
  correlationId: string;
  now: Date;
}

export interface PublishResult {
  revision: CommonExitRevisionDto;
  linkedBlocks: number;
  notifiedInvestors: number;
  positions: ExitPlanApplyOutcome[];
  /** Pairs with an enabled override: their linked blocks and positions are not affected by this global publish. */
  overriddenPairs: PairKey[];
}

/** Pairs whose latest override is enabled (they do not follow the global definition). */
export async function enabledOverridePairs(db: Executor): Promise<PairKey[]> {
  return (await latestPairOverrides(db)).filter((o) => o.enabled).map((o) => ({ exchange: o.exchange, symbol: o.symbol }));
}

/** One lock for global and pair publishes, so a global apply never races an override being enabled. */
const lockExitDefinitions = (tx: Executor) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('common_exit_definitions'))`);

/**
 * Publishes a new revision (one transaction): version check, revision row, linked blocks bumped
 * (open editors see a revision change), optional application to linked open positions (each one
 * atomically; skipped positions are listed with their reason), audit event, investor
 * notifications, and a NOTIFY so open screens refresh. The worker reads the effective plan at
 * entry time and holds no exit-plan cache, so nothing else needs invalidating.
 */
export async function publishCommonExit(db: Db, input: PublishInput): Promise<PublishResult> {
  return db.transaction(async (tx) => {
    // Serialise publishers (global and pair).
    await lockExitDefinitions(tx);
    const [prev] = await tx.select().from(commonExitDefinitions).orderBy(desc(commonExitDefinitions.version)).limit(1);
    const current = prev?.version ?? 0;
    if ((input.expectedVersion ?? 0) !== current) {
      throw new DomainError(409, ErrorCode.REVISION_CONFLICT, `The Common Exit Definition changed (now version ${current}). Reload it before publishing.`);
    }
    const version = current + 1;
    const changes = exitPlanChanges(prev ? (prev.plan as ExitPlanSettings) : null, input.plan);
    // Blocks on a pair with an enabled override use that pair's plan: the global rule does not reach them.
    const overriddenPairs = await enabledOverridePairs(tx);
    const { blocks, open } = await linkedExposure(tx, { excludePairs: overriddenPairs });

    let outcomes: ExitPlanApplyOutcome[] = [];
    if (input.scope === 'EXISTING_POSITIONS') {
      for (const o of open) {
        outcomes.push(await applyExitPlanToPosition(tx, o.p.id, input.plan, { version, scope: 'GLOBAL', now: input.now }));
      }
    } else {
      outcomes = [];
    }

    const [row] = await tx
      .insert(commonExitDefinitions)
      .values({ version, plan: input.plan, changes, scope: input.scope, note: input.note ?? null, applyResult: input.scope === 'EXISTING_POSITIONS' ? outcomes : null, authorId: input.authorId, publishedAt: input.now })
      .returning();
    if (blocks.length) {
      await tx
        .update(orderBlocks)
        .set({ revision: sql`${orderBlocks.revision} + 1`, updatedAt: sql`now()` })
        .where(inArray(orderBlocks.id, blocks.map((b) => b.id)));
    }

    const owners = [...new Set(blocks.map((b) => b.ownerId))];
    for (const ownerId of owners) {
      const mine = blocks.filter((b) => b.ownerId === ownerId);
      const theirOutcomes = outcomes.filter((o) => o.ownerId === ownerId);
      const applied = theirOutcomes.filter((o) => o.status === 'APPLIED').length;
      const skipped = theirOutcomes.filter((o) => o.status === 'SKIPPED').length;
      const scopeText =
        input.scope === 'EXISTING_POSITIONS'
          ? ` It was also applied to your open positions: ${applied} updated${skipped ? `, ${skipped} kept on their previous plan (see the position for the reason)` : ''}.`
          : ' Open positions keep the exit plan they were opened with; new entries use the new rule.';
      await notify(tx, {
        userId: ownerId,
        kind: 'COMMON_EXIT_DEFINITION',
        title: `Admin exit rule updated to version ${version}`,
        body: `Your order block(s) ${mine.map((b) => `${b.symbol} · ${b.mode === 'LIVE' ? 'Live' : 'Paper'}`).join(', ')} follow the admin Common Exit Definition (Sync Admin Setting).${scopeText}`,
        data: { version, scope: input.scope, blockIds: mine.map((b) => b.id), changes: changes.map((c) => c.field) },
        dedupeKey: `common-exit:${version}`
      });
    }

    const [author] = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, input.authorId));
    await recordAudit(tx, {
      actorUserId: input.authorId,
      action: 'common_exit_definition.publish',
      targetType: 'common_exit_definition',
      targetId: String(version),
      result: 'SUCCESS',
      before: prev ? { version: prev.version, plan: prev.plan } : null,
      after: { version, plan: input.plan },
      metadata: {
        version,
        scope: input.scope,
        note: input.note ?? null,
        changes,
        linkedBlocks: blocks.length,
        notifiedInvestors: owners.length,
        overriddenPairs: overriddenPairs.map(pairKeyLabel),
        positions: outcomes.map((o) => ({ positionId: o.positionId, status: o.status, reason: o.reason ?? null }))
      },
      correlationId: input.correlationId
    });
    await tx.execute(sql`select pg_notify(${EXIT_DEFINITION_NOTIFY_CHANNEL}, ${JSON.stringify({ version })})`);
    return { revision: toDto(row!, author!), linkedBlocks: blocks.length, notifiedInvestors: owners.length, positions: outcomes, overriddenPairs };
  });
}

/* ───────────────────────── publish a pair override ───────────────────────── */

export interface PairPublishInput {
  pair: PairKey;
  enabled: boolean;
  /** Validated plan; required when enabled. When disabled and omitted, the previous plan is kept for review. */
  plan: CommonExitDefinition | null;
  scope: ExitApplyScope;
  expectedVersion: number | null;
  note?: string;
  authorId: string;
  correlationId: string;
  now: Date;
}

export interface PairPublishResult {
  revision: PairOverrideRevisionDto;
  /** What the pair's synced blocks use from now on. */
  effective: ResolvedAdminExit | null;
  linkedBlocks: number;
  notifiedInvestors: number;
  positions: ExitPlanApplyOutcome[];
}

/**
 * Publishes a revision of one pair's override (one transaction, same lock as the global publish):
 * per-pair version check, revision row, the pair's linked blocks bumped, optional application to
 * that pair's linked open positions (only them), audit, notifications and NOTIFY. Turning the
 * override off ("Use global defaults") makes the pair follow the global definition again; applying
 * that to open positions needs a published global definition.
 */
export async function publishPairOverride(db: Db, input: PairPublishInput): Promise<PairPublishResult> {
  return db.transaction(async (tx) => {
    await lockExitDefinitions(tx);
    const pair = input.pair;
    const [inst] = await tx.select({ id: instruments.id }).from(instruments).where(and(eq(instruments.exchange, pair.exchange), eq(instruments.symbol, pair.symbol)));
    if (!inst) throw new DomainError(404, ErrorCode.NOT_FOUND, `No ${pairKeyLabel(pair)} trading pair exists.`);
    const prev = await latestPairOverride(tx, pair);
    const current = prev?.version ?? 0;
    if ((input.expectedVersion ?? 0) !== current) {
      throw new DomainError(409, ErrorCode.REVISION_CONFLICT, `The ${pairKeyLabel(pair)} override changed (now version ${current}). Reload it before publishing.`);
    }
    if (input.enabled && !input.plan) throw new DomainError(400, ErrorCode.VALIDATION_FAILED, 'Enter the exit settings for this pair, or choose Use global defaults.');
    const version = current + 1;
    const plan = input.plan ?? prev?.plan ?? null;
    const global = await latestCommonExit(tx);
    const effective: ResolvedAdminExit | null = input.enabled
      ? { scope: 'PAIR', plan: plan!, version: null, pairVersion: version, pair, publishedAt: input.now.toISOString() }
      : global
        ? resolvedFromGlobal(global)
        : null;
    if (input.scope === 'EXISTING_POSITIONS' && !effective) {
      throw new DomainError(409, ErrorCode.CONFLICT, `No global Common Exit Definition is published, so ${pairKeyLabel(pair)} has no admin plan to fall back to. Publish a global definition first, or apply to future entries only.`);
    }
    const changes = [
      ...((prev?.enabled ?? false) !== input.enabled || !prev ? [{ field: 'enabled', before: prev ? prev.enabled : null, after: input.enabled }] : []),
      ...(plan ? exitPlanChanges(prev?.plan ?? null, plan) : [])
    ];
    const { blocks, open } = await linkedExposure(tx, { pair });

    const outcomes: ExitPlanApplyOutcome[] = [];
    if (input.scope === 'EXISTING_POSITIONS' && effective) {
      for (const o of open) {
        outcomes.push(
          await applyExitPlanToPosition(tx, o.p.id, effective.plan, effective.scope === 'PAIR' ? { version, scope: 'PAIR', now: input.now } : { version: effective.version!, scope: 'GLOBAL', now: input.now })
        );
      }
    }

    const [row] = await tx
      .insert(commonExitPairOverrides)
      .values({
        exchange: pair.exchange,
        symbol: pair.symbol,
        version,
        enabled: input.enabled,
        plan,
        changes,
        scope: input.scope,
        note: input.note ?? null,
        applyResult: input.scope === 'EXISTING_POSITIONS' ? outcomes : null,
        authorId: input.authorId,
        publishedAt: input.now
      })
      .returning();
    if (blocks.length) {
      await tx
        .update(orderBlocks)
        .set({ revision: sql`${orderBlocks.revision} + 1`, updatedAt: sql`now()` })
        .where(inArray(orderBlocks.id, blocks.map((b) => b.id)));
    }

    const label = pairKeyLabel(pair);
    const owners = [...new Set(blocks.map((b) => b.ownerId))];
    for (const ownerId of owners) {
      const mine = blocks.filter((b) => b.ownerId === ownerId);
      const theirs = outcomes.filter((o) => o.ownerId === ownerId);
      const applied = theirs.filter((o) => o.status === 'APPLIED').length;
      const skipped = theirs.filter((o) => o.status === 'SKIPPED').length;
      const what = input.enabled ? `now uses the administrator's settings for ${label} (pair version ${version})` : `now follows the global Common Exit Definition${global ? ` (version ${global.version})` : ' (none is published: your own exit plan applies meanwhile)'}`;
      const scopeText =
        input.scope === 'EXISTING_POSITIONS'
          ? ` It was also applied to your open ${label} positions: ${applied} updated${skipped ? `, ${skipped} kept on their previous plan (see the position for the reason)` : ''}.`
          : ' Open positions keep the exit plan they were opened with; new entries use the new rule.';
      await notify(tx, {
        userId: ownerId,
        kind: 'COMMON_EXIT_DEFINITION',
        title: `Admin exit rule for ${label} updated (pair version ${version})`,
        body: `Your order block(s) ${mine.map((b) => `${b.exchange} ${b.symbol} · ${b.mode === 'LIVE' ? 'Live' : 'Paper'}`).join(', ')} with Sync Admin Setting ${what}.${scopeText}`,
        data: { pair, pairVersion: version, enabled: input.enabled, scope: input.scope, blockIds: mine.map((b) => b.id), changes: changes.map((c) => c.field) },
        dedupeKey: `common-exit-pair:${pair.exchange}:${pair.symbol}:${version}`
      });
    }

    const [author] = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, input.authorId));
    await recordAudit(tx, {
      actorUserId: input.authorId,
      action: 'common_exit_definition.pair_publish',
      targetType: 'common_exit_pair_override',
      targetId: `${pair.exchange}:${pair.symbol}:${version}`,
      result: 'SUCCESS',
      before: prev ? { version: prev.version, enabled: prev.enabled, plan: prev.plan } : null,
      after: { version, enabled: input.enabled, plan },
      metadata: {
        exchange: pair.exchange,
        symbol: pair.symbol,
        version,
        enabled: input.enabled,
        scope: input.scope,
        note: input.note ?? null,
        changes,
        linkedBlocks: blocks.length,
        notifiedInvestors: owners.length,
        positions: outcomes.map((o) => ({ positionId: o.positionId, status: o.status, reason: o.reason ?? null }))
      },
      correlationId: input.correlationId
    });
    await tx.execute(sql`select pg_notify(${EXIT_DEFINITION_NOTIFY_CHANNEL}, ${JSON.stringify({ version: global?.version ?? 0, pair, pairVersion: version })})`);
    return { revision: pairDto(row!, author!), effective, linkedBlocks: blocks.length, notifiedInvestors: owners.length, positions: outcomes };
  });
}
