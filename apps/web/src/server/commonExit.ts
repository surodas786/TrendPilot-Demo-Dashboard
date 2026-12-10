import {
  adminExitResolver,
  applyExitPlanToPosition,
  getDb,
  latestCommonExit,
  latestPairOverride,
  linkedExposure,
  listAllInstruments,
  listCommonExitRevisions,
  listPairOverrideRevisions,
  publishCommonExit,
  publishPairOverride,
  quoteFor,
  resolveAdminExitFrom,
  type ExitPlanApplyOutcome,
  type PairKey
} from '@trendpilot/db';
import {
  basisPrice,
  commonExitDefinitionSchema,
  commonExitPairPublishSchema,
  commonExitPublishSchema,
  DomainError,
  ErrorCode,
  pairKeyLabel,
  parseWith,
  type CommonExitDefinition,
  type PriceBasis
} from '@trendpilot/domain';
import { now } from './clock';
import { validationError } from './http';
import { partialExitProtectionMatrix } from './orderBlocks';

/**
 * Admin → Common Exit Definition use cases. Validation is the same shared schema as an investor's
 * exit plan (commonExitDefinitionSchema → refineExitPlan), for the global definition and for every
 * pair-specific override.
 */

/** One row of the pair table: every instrument (exchange + canonical pair) and what its synced blocks use. */
export interface PairExitRow {
  exchange: string;
  symbol: string;
  instrumentId: string;
  label: string;
  status: string;
  /** Latest override revision of this pair (null = never customised: follows the global definition). */
  override: { version: number; enabled: boolean; publishedAt: string; author: string; hasPlan: boolean } | null;
  /** What linked blocks of this pair use now. */
  effective: { scope: 'GLOBAL' | 'PAIR'; version: number | null; pairVersion: number | null } | null;
  linkedBlocks: number;
  openPositions: number;
}

export async function commonExitView() {
  const db = getDb();
  const [revisions, resolver, linked, instruments] = await Promise.all([listCommonExitRevisions(db, 20), adminExitResolver(db), linkedExposure(db), listAllInstruments(db)]);
  const byPair = new Map(resolver.overrides.map((o) => [`${o.exchange}|${o.symbol}`, o]));
  const pairs: PairExitRow[] = instruments
    .map((i) => {
      const key = { exchange: i.exchange, symbol: i.symbol };
      const o = byPair.get(`${i.exchange}|${i.symbol}`) ?? null;
      const r = resolver.resolve(key);
      return {
        ...key,
        instrumentId: i.id,
        label: pairKeyLabel(key),
        status: i.status,
        override: o ? { version: o.version, enabled: o.enabled, publishedAt: o.publishedAt, author: o.author.name, hasPlan: o.plan !== null } : null,
        effective: r ? { scope: r.scope, version: r.version, pairVersion: r.pairVersion } : null,
        linkedBlocks: linked.blocks.filter((b) => b.exchange === i.exchange && b.symbol === i.symbol).length,
        openPositions: linked.open.filter((p) => p.exchange === i.exchange && p.symbol === i.symbol).length
      };
    })
    .sort((a, b) => a.exchange.localeCompare(b.exchange) || a.symbol.localeCompare(b.symbol));
  return {
    current: revisions[0] ?? null,
    revisions,
    pairs,
    linked: {
      blocks: linked.blocks.map((b) => ({ id: b.id, owner: b.ownerName, symbol: b.symbol, exchange: b.exchange, mode: b.mode })),
      openPositions: linked.open.map((o) => ({
        id: o.p.id,
        owner: o.ownerName,
        symbol: o.symbol,
        exchange: o.exchange,
        mode: o.p.mode,
        side: o.p.side,
        contracts: o.p.contracts,
        exitPlan: {
          source: o.p.exitPlanSource,
          adminScope: o.p.exitPlanSource === 'ADMIN' ? (o.p.exitPlanAdminScope ?? 'GLOBAL') : null,
          adminVersion: o.p.exitPlanAdminVersion,
          pairVersion: o.p.exitPlanPairVersion,
          appliedAt: o.p.exitPlanAppliedAt?.toISOString() ?? null
        }
      }))
    },
    partialExitProtection: partialExitProtectionMatrix()
  };
}

function parsePlan(raw: unknown): CommonExitDefinition {
  const r = parseWith(commonExitDefinitionSchema, raw);
  if (!r.ok) throw validationError(r.issues);
  return r.value;
}

function parsePair(raw: unknown): PairKey | null {
  const b = raw as { exchange?: unknown; symbol?: unknown } | null;
  if (!b || (b.exchange === undefined && b.symbol === undefined)) return null;
  if (typeof b.exchange !== 'string' || typeof b.symbol !== 'string' || !b.exchange.trim() || !b.symbol.trim()) {
    throw validationError([{ path: 'symbol', message: 'Choose the exchange and the trading pair.' }]);
  }
  return { exchange: b.exchange.trim(), symbol: b.symbol.trim() };
}

/** One pair's editing context: its override history and what it resolves to, plus the global rule to fall back to. */
export async function pairExitView(raw: { exchange?: string | null; symbol?: string | null }) {
  const pair = parsePair(raw);
  if (!pair) throw validationError([{ path: 'symbol', message: 'Choose the exchange and the trading pair.' }]);
  const db = getDb();
  const instruments = await listAllInstruments(db);
  const inst = instruments.find((i) => i.exchange === pair.exchange && i.symbol === pair.symbol);
  if (!inst) throw new DomainError(404, ErrorCode.NOT_FOUND, `No ${pairKeyLabel(pair)} trading pair exists.`);
  const [revisions, global, linked] = await Promise.all([listPairOverrideRevisions(db, pair, 20), latestCommonExit(db), linkedExposure(db, { pair })]);
  const effective = resolveAdminExitFrom(pair, global, revisions[0] ?? null);
  return {
    pair: { ...pair, label: pairKeyLabel(pair), instrumentId: inst.id },
    current: revisions[0] ?? null,
    revisions,
    global: global ? { version: global.version, plan: global.plan, publishedAt: global.publishedAt } : null,
    effective,
    linked: {
      blocks: linked.blocks.map((b) => ({ id: b.id, owner: b.ownerName, mode: b.mode })),
      openPositions: linked.open.map((o) => ({
        id: o.p.id,
        owner: o.ownerName,
        mode: o.p.mode,
        side: o.p.side,
        contracts: o.p.contracts,
        exitPlan: { source: o.p.exitPlanSource, adminScope: o.p.exitPlanSource === 'ADMIN' ? (o.p.exitPlanAdminScope ?? 'GLOBAL') : null, adminVersion: o.p.exitPlanAdminVersion, pairVersion: o.p.exitPlanPairVersion }
      }))
    }
  };
}

export interface ApplyPreviewItem extends ExitPlanApplyOutcome {
  owner: string;
  symbol: string;
  exchange: string;
  mode: string;
}

/**
 * Dry run of "Apply to existing linked positions": what would change on each linked open position,
 * what is kept (completed / in flight), which thresholds the latest price already crosses, and which
 * positions would be left on their previous plan (with the reason). Nothing is written.
 *
 * Without a pair: the global rule's audience (linked positions whose pair has no enabled override).
 * With `{ exchange, symbol }`: only that pair's linked positions, with the plan the pair would use —
 * the submitted plan when customising, the global rule when switching to "Use global defaults".
 */
export async function previewApply(raw: unknown): Promise<{ plan: CommonExitDefinition | null; positions: ApplyPreviewItem[] }> {
  const body = (raw ?? {}) as { plan?: unknown; exchange?: unknown; symbol?: unknown; enabled?: unknown };
  const pair = parsePair(body);
  const db = getDb();
  const at = now();
  let plan: CommonExitDefinition | null;
  let open: Awaited<ReturnType<typeof linkedExposure>>['open'];
  let stamp: { version: number; scope: 'GLOBAL' | 'PAIR' };
  if (pair) {
    const enabled = body.enabled !== false;
    const prev = await latestPairOverride(db, pair);
    const global = await latestCommonExit(db);
    if (enabled) {
      plan = parsePlan(body.plan);
      stamp = { version: (prev?.version ?? 0) + 1, scope: 'PAIR' };
    } else {
      if (!global) return { plan: null, positions: [] };
      plan = global.plan;
      stamp = { version: global.version, scope: 'GLOBAL' };
    }
    open = (await linkedExposure(db, { pair })).open;
  } else {
    plan = parsePlan(body.plan);
    const resolver = await adminExitResolver(db);
    const overridden = resolver.overrides.filter((o) => o.enabled).map((o) => ({ exchange: o.exchange, symbol: o.symbol }));
    open = (await linkedExposure(db, { excludePairs: overridden })).open;
    stamp = { version: (resolver.global?.version ?? 0) + 1, scope: 'GLOBAL' };
  }
  const out: ApplyPreviewItem[] = [];
  for (const o of open) {
    const q = await quoteFor(db, o.p.instrumentId, at);
    const lastPrice = q ? basisPrice(q, (o.p.trailingBasis ?? o.p.stopBasis) as PriceBasis) : null;
    const r = await db.transaction((tx) => applyExitPlanToPosition(tx, o.p.id, plan!, { ...stamp, now: at, dryRun: true, lastPrice }));
    out.push({ ...r, owner: o.ownerName, symbol: o.symbol, exchange: o.exchange, mode: o.p.mode });
  }
  return { plan, positions: out };
}

export async function publish(adminId: string, raw: unknown, correlationId: string) {
  const body = parseWith(commonExitPublishSchema, raw);
  if (!body.ok) throw validationError(body.issues);
  const plan = parsePlan(body.value.plan);
  return publishCommonExit(getDb(), { plan, scope: body.value.scope, expectedVersion: body.value.expectedVersion, note: body.value.note, authorId: adminId, correlationId, now: now() });
}

/**
 * Publishes one pair's override. "Customize this pair" (enabled) needs a complete, valid plan; "Use
 * global defaults" (disabled) may carry the plan to keep for review (validated too) or none.
 */
export async function publishPair(adminId: string, raw: unknown, correlationId: string) {
  const body = parseWith(commonExitPairPublishSchema, raw);
  if (!body.ok) throw validationError(body.issues);
  const v = body.value;
  if (v.enabled && v.plan === undefined) throw validationError([{ path: 'plan', message: 'Enter the exit settings for this pair, or choose Use global defaults.' }]);
  const plan = v.plan === undefined || v.plan === null ? null : parsePlan(v.plan);
  return publishPairOverride(getDb(), {
    pair: { exchange: v.exchange, symbol: v.symbol },
    enabled: v.enabled,
    plan,
    scope: v.scope,
    expectedVersion: v.expectedVersion,
    note: v.note,
    authorId: adminId,
    correlationId,
    now: now()
  });
}
