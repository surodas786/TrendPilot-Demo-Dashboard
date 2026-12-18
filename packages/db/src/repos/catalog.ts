import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { adxDefaults, DomainError, type AdxMode, type AdxSettings, ErrorCode, hullEffectiveLength, isHullDraft, normDecimal, type Direction, type HullSource, type HullVariation, type SignalGenerator, type SmtSettings, type StrategyVersionDraft, smtDefaults } from '@trendpilot/domain';
import type { Executor } from '../client';
import { FIXTURE_LABEL, leverageChoicesFor, type MexcContractFixture } from '../mexcFixtures';
import { instruments, strategyPackages, strategyVersionInstruments, strategyVersions } from '../schema';
import { routesDeliveringTo } from '../signals/routeTargets';

/* ───────────────────────────── Instruments (trading pairs) ───────────────────────────── */

export interface InstrumentDto {
  id: string;
  exchange: string;
  symbol: string;
  exchangeSymbol: string;
  /** A numeric exchange market ID (legacy Lighter rows only); null for exchanges addressed by symbol. */
  marketId: number | null;
  base: string;
  quote: string;
  status: 'PUBLISHED' | 'DISABLED';
  leverageChoices: number[];
  contract: { multiplier: string; qtyStep: string; minQty: string; maxQty: string; priceTick: string; takerFeeRate: string; minNotional: string | null; maxNotional: string | null };
  suggested: { stopPct: string; takeProfitPct: string; trailingEnabled: boolean; trailingPct: string };
  isFixture: boolean;
  fixtureLabel: string | null;
  revision: number;
  updatedAt: string;
  /** TradingView sources whose alerts reach this contract (enabled routes, primary or Bitunix target). */
  signalSources?: string[];
}

type InstrumentRow = typeof instruments.$inferSelect;

const toInstrument = (r: InstrumentRow): InstrumentDto => ({
  id: r.id,
  exchange: r.exchange,
  symbol: r.symbol,
  exchangeSymbol: r.exchangeSymbol,
  marketId: r.exchangeMarketId ?? null,
  base: r.base,
  quote: r.quote,
  status: r.status,
  leverageChoices: [...r.leverageChoices].sort((a, b) => a - b),
  contract: {
    multiplier: normDecimal(r.contractMultiplier),
    qtyStep: normDecimal(r.qtyStep),
    minQty: normDecimal(r.minQty),
    maxQty: normDecimal(r.maxQty),
    priceTick: normDecimal(r.priceTick),
    takerFeeRate: normDecimal(r.takerFeeRate),
    minNotional: r.minNotional === null ? null : normDecimal(r.minNotional),
    maxNotional: r.maxNotional === null ? null : normDecimal(r.maxNotional)
  },
  suggested: {
    stopPct: normDecimal(r.suggestedStopPct),
    takeProfitPct: normDecimal(r.suggestedTakeProfitPct),
    trailingEnabled: r.suggestedTrailingEnabled,
    trailingPct: normDecimal(r.suggestedTrailingPct)
  },
  isFixture: r.isFixture,
  fixtureLabel: r.isFixture ? FIXTURE_LABEL : null,
  revision: r.revision,
  updatedAt: r.updatedAt.toISOString()
});

export async function listPublishedInstruments(db: Executor): Promise<InstrumentDto[]> {
  const rows = await db.select().from(instruments).where(eq(instruments.status, 'PUBLISHED')).orderBy(asc(instruments.exchange), asc(instruments.symbol));
  const out: InstrumentDto[] = [];
  for (const r of rows) {
    const routes = (await routesDeliveringTo(db, r.id)).filter((x) => x.enabled);
    out.push({ ...toInstrument(r), signalSources: [...new Set(routes.map((x) => `${x.source} ${x.interval}m`))].sort() });
  }
  return out;
}

export async function listAllInstruments(db: Executor): Promise<InstrumentDto[]> {
  const rows = await db.select().from(instruments).orderBy(asc(instruments.symbol));
  return rows.map(toInstrument);
}

export async function getInstrument(db: Executor, id: string): Promise<InstrumentDto | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(instruments).where(eq(instruments.id, id)).limit(1);
  return row && toInstrument(row);
}

export interface Suggestions {
  suggestedStopPct: string;
  suggestedTakeProfitPct: string;
  suggestedTrailingEnabled: boolean;
  suggestedTrailingPct: string;
}

/** UI-05: create an approved pair from a validated (fixture) exchange contract. */
/** Creates a PUBLISHED pair from a validated contract. `isFixture` marks unverified fixture metadata. */
export async function createInstrumentFromContract(db: Executor, spec: MexcContractFixture & { minLeverage?: number; isFixture?: boolean }, s: Suggestions): Promise<InstrumentDto> {
  const [row] = await db
    .insert(instruments)
    .values({
      exchange: 'MEXC',
      symbol: spec.symbol,
      exchangeSymbol: spec.exchangeSymbol,
      base: spec.base,
      quote: spec.quote,
      status: 'PUBLISHED',
      contractMultiplier: spec.contractMultiplier,
      qtyStep: spec.qtyStep,
      minQty: spec.minQty,
      maxQty: spec.maxQty,
      priceTick: spec.priceTick,
      takerFeeRate: spec.takerFeeRate,
      leverageChoices: leverageChoicesFor(spec.maxLeverage, spec.minLeverage ?? 1),
      ...s,
      isFixture: spec.isFixture ?? true
    })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new DomainError(409, ErrorCode.DUPLICATE, `${spec.symbol} is already a trading pair.`);
  return toInstrument(row);
}

export async function updateInstrument(
  db: Executor,
  id: string,
  expectedRevision: number,
  patch: Partial<Suggestions> & { status?: 'PUBLISHED' | 'DISABLED' }
): Promise<{ ok: true; before: InstrumentDto; after: InstrumentDto } | { ok: false; reason: 'NOT_FOUND' | 'REVISION_CONFLICT' }> {
  const before = await getInstrument(db, id);
  if (!before) return { ok: false, reason: 'NOT_FOUND' };
  const [row] = await db
    .update(instruments)
    .set({ ...patch, revision: sql`${instruments.revision} + 1`, updatedAt: sql`now()` })
    .where(and(eq(instruments.id, id), eq(instruments.revision, expectedRevision)))
    .returning();
  if (!row) return { ok: false, reason: 'REVISION_CONFLICT' };
  return { ok: true, before, after: toInstrument(row) };
}

/* ─────────────────────────────── Strategy versions ─────────────────────────────── */

export interface StrategyVersionDto {
  id: string;
  packageId: string;
  packageName: string;
  /** Archived packages are hidden from new selections (routes, Trade Settings, new drafts). */
  packageArchived: boolean;
  version: number;
  status: 'DRAFT' | 'PUBLISHED';
  timeframe: '5m' | '15m';
  /** The package's TradingView indicator (SUPERTREND for every version created before migration 0040). */
  signalGenerator: SignalGenerator;
  /** Supertrend inputs; null on Hull Suite versions. */
  atrLength: number | null;
  atrFactor: string | null;
  /** Hull Suite by InSilico inputs of the configured alert; null on Supertrend versions. */
  hull: { variation: HullVariation; source: HullSource; length: number; lengthMultiplier: string; effectiveLength: number; useHigherTimeframe: false } | null;
  permittedDirections: Direction;
  emaFilter: 'OFF' | 'EMA200';
  /** Optional ADX entry filter (independent of emaFilter); off on every version created before migration 0043. */
  adxFilter: AdxSettings;
  /** Optional SMT divergence context; OFF on every version created before migration 0050. */
  smtFilter: SmtSettings;
  oppositePolicy: 'KEEP_OPEN' | 'CLOSE_ONLY' | 'CLOSE_AND_REVERSE';
  signalMaxAgeSeconds: number;
  maxPriceDeviationPct: string;
  instrumentIds: string[];
  published: boolean;
  publishedAt: string | null;
  /** True for the newest published version of its package. */
  isLatest: boolean;
  revision: number;
}

type AdxVersionColumns = Pick<
  typeof strategyVersions.$inferSelect,
  | 'adxEnabled'
  | 'adxMode'
  | 'adxDiLength'
  | 'adxSmoothing'
  | 'adxActivationThreshold'
  | 'adxBlockingThreshold'
  | 'adxConfirmationBars'
  | 'adxFixedMinimum'
  | 'adxConditionalLower'
  | 'adxConditionalUpper'
  | 'adxRequireRising'
  | 'adxRiseCount'
  | 'adxDiScope'
  | 'adxMinDiDifference'
>;

/**
 * The ADX settings stored on a version row (the analysis timeframe is always the version's own).
 * A row from before migration 0044 has no stored mode: ADX on → LEGACY_HYSTERESIS (unchanged 0043
 * behaviour), ADX off → OFF.
 */
export function adxSettingsOfVersion(v: AdxVersionColumns): AdxSettings {
  const mode: AdxMode = v.adxMode ?? (v.adxEnabled === true ? 'LEGACY_HYSTERESIS' : 'OFF');
  return {
    mode,
    enabled: mode !== 'OFF',
    diLength: v.adxDiLength,
    adxSmoothing: v.adxSmoothing,
    fixedAdxMinimum: Number(v.adxFixedMinimum),
    conditionalAdxLower: Number(v.adxConditionalLower),
    conditionalAdxUpper: Number(v.adxConditionalUpper),
    requireAdxRising: v.adxRequireRising,
    adxRiseCount: v.adxRiseCount,
    diConfirmationScope: v.adxDiScope,
    minimumDiDifference: Number(v.adxMinDiDifference),
    activationThreshold: Number(v.adxActivationThreshold),
    blockingThreshold: Number(v.adxBlockingThreshold),
    confirmationBars: v.adxConfirmationBars,
    timeframeMode: 'STRATEGY'
  };
}

/** The effective filter mode of a version row. */
export const adxModeOfVersion = (v: AdxVersionColumns): AdxMode => adxSettingsOfVersion(v).mode;

/** Draft ADX block → columns. Validated by adxSettingsSchema (every value, whatever the mode). */
const adxColumns = (a: AdxSettings | undefined) => {
  const s = a ?? adxDefaults();
  return {
    adxMode: s.mode,
    adxEnabled: s.mode !== 'OFF',
    adxDiLength: s.diLength,
    adxSmoothing: s.adxSmoothing,
    adxActivationThreshold: String(s.activationThreshold),
    adxBlockingThreshold: String(s.blockingThreshold),
    adxConfirmationBars: s.confirmationBars,
    adxFixedMinimum: String(s.fixedAdxMinimum),
    adxConditionalLower: String(s.conditionalAdxLower),
    adxConditionalUpper: String(s.conditionalAdxUpper),
    adxRequireRising: s.requireAdxRising,
    adxRiseCount: s.adxRiseCount,
    adxDiScope: s.diConfirmationScope,
    adxMinDiDifference: String(s.minimumDiDifference)
  };
};

/** The SMT settings of a version row. */
export const smtSettingsOfVersion = (v: typeof strategyVersions.$inferSelect): SmtSettings => ({
  mode: v.smtMode,
  comparisonExchange: v.smtComparisonExchange,
  comparisonSymbol: v.smtComparisonSymbol,
  timeframe: v.smtTimeframe,
  pivotLeft: v.smtPivotLeft,
  pivotRight: v.smtPivotRight,
  pairToleranceCandles: v.smtPairTolerance,
  minSwingBps: Number(v.smtMinSwingBps),
  validityCandles: v.smtValidity,
  correlationEnabled: v.smtCorrelationEnabled,
  correlationLookback: v.smtCorrelationLookback,
  minCorrelation: Number(v.smtMinCorrelation)
});

const smtColumns = (x: SmtSettings | undefined) => {
  const s = x ?? smtDefaults();
  return {
    smtMode: s.mode,
    smtComparisonExchange: s.comparisonExchange,
    smtComparisonSymbol: s.comparisonSymbol,
    smtTimeframe: s.timeframe,
    smtPivotLeft: s.pivotLeft,
    smtPivotRight: s.pivotRight,
    smtPairTolerance: s.pairToleranceCandles,
    smtMinSwingBps: String(s.minSwingBps),
    smtValidity: s.validityCandles,
    smtCorrelationEnabled: s.correlationEnabled,
    smtCorrelationLookback: s.correlationLookback,
    smtMinCorrelation: String(s.minCorrelation)
  };
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hullOf(v: typeof strategyVersions.$inferSelect): StrategyVersionDto['hull'] {
  if (v.signalGenerator !== 'HULL_SUITE' || !v.hullVariation || !v.hullSource || v.hullLength === null || v.hullLengthMultiplier === null) return null;
  const lengthMultiplier = normDecimal(v.hullLengthMultiplier);
  return { variation: v.hullVariation, source: v.hullSource, length: v.hullLength, lengthMultiplier, effectiveLength: hullEffectiveLength(v.hullLength, lengthMultiplier), useHigherTimeframe: false };
}

async function hydrateVersions(db: Executor, rows: { v: typeof strategyVersions.$inferSelect; packageName: string; packageArchivedAt: Date | null }[]): Promise<StrategyVersionDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.v.id);
  const maps = await db.select().from(strategyVersionInstruments).where(inArray(strategyVersionInstruments.versionId, ids));
  const latestRows = await db
    .select({ packageId: strategyVersions.packageId, latest: sql<number>`max(${strategyVersions.version})`.as('latest') })
    .from(strategyVersions)
    .where(isNotNull(strategyVersions.publishedAt))
    .groupBy(strategyVersions.packageId);
  const latest = new Map(latestRows.map((l) => [l.packageId, Number(l.latest)]));
  return rows.map(({ v, packageName, packageArchivedAt }) => ({
    id: v.id,
    packageId: v.packageId,
    packageName,
    packageArchived: packageArchivedAt !== null,
    version: v.version,
    status: v.publishedAt ? 'PUBLISHED' : 'DRAFT',
    timeframe: v.timeframe,
    signalGenerator: v.signalGenerator,
    atrLength: v.atrLength,
    atrFactor: v.atrFactor === null ? null : normDecimal(v.atrFactor),
    hull: hullOf(v),
    permittedDirections: v.permittedDirections,
    emaFilter: v.emaFilter,
    adxFilter: adxSettingsOfVersion(v),
    smtFilter: smtSettingsOfVersion(v),
    oppositePolicy: v.oppositePolicy,
    signalMaxAgeSeconds: v.signalMaxAgeSeconds,
    maxPriceDeviationPct: normDecimal(v.maxPriceDeviationPct),
    instrumentIds: maps.filter((m) => m.versionId === v.id).map((m) => m.instrumentId),
    published: v.publishedAt !== null,
    publishedAt: v.publishedAt?.toISOString() ?? null,
    isLatest: v.publishedAt !== null && latest.get(v.packageId) === v.version,
    revision: v.revision
  }));
}

const versionSelect = (db: Executor) =>
  db.select({ v: strategyVersions, packageName: strategyPackages.name, packageArchivedAt: strategyPackages.archivedAt }).from(strategyVersions).innerJoin(strategyPackages, eq(strategyPackages.id, strategyVersions.packageId));

/** Published versions, newest first within each package. */
export async function listPublishedVersions(db: Executor): Promise<StrategyVersionDto[]> {
  const rows = await versionSelect(db).where(isNotNull(strategyVersions.publishedAt)).orderBy(asc(strategyPackages.name), desc(strategyVersions.version));
  return hydrateVersions(db, rows);
}

export async function getVersion(db: Executor, id: string): Promise<StrategyVersionDto | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const rows = await versionSelect(db).where(eq(strategyVersions.id, id)).limit(1);
  return (await hydrateVersions(db, rows))[0];
}

export interface PackageDto {
  id: string;
  name: string;
  signalGenerator: SignalGenerator;
  archivedAt: string | null;
  revision: number;
  versions: StrategyVersionDto[];
}

export async function listPackages(db: Executor): Promise<PackageDto[]> {
  const pkgs = await db.select().from(strategyPackages).orderBy(asc(strategyPackages.name));
  const rows = await versionSelect(db).orderBy(desc(strategyVersions.version));
  const versions = await hydrateVersions(db, rows);
  return pkgs.map((p) => ({ id: p.id, name: p.name, signalGenerator: p.signalGenerator, archivedAt: p.archivedAt?.toISOString() ?? null, revision: p.revision, versions: versions.filter((v) => v.packageId === p.id) }));
}

export async function createPackage(db: Executor, name: string, signalGenerator: SignalGenerator = 'SUPERTREND'): Promise<{ id: string; name: string; signalGenerator: SignalGenerator }> {
  const [row] = await db.insert(strategyPackages).values({ name, signalGenerator }).returning();
  return { id: row!.id, name: row!.name, signalGenerator: row!.signalGenerator };
}

async function setMappings(db: Executor, versionId: string, instrumentIds: string[]): Promise<void> {
  await db.delete(strategyVersionInstruments).where(eq(strategyVersionInstruments.versionId, versionId));
  if (instrumentIds.length) await db.insert(strategyVersionInstruments).values([...new Set(instrumentIds)].map((instrumentId) => ({ versionId, instrumentId })));
}

/** Indicator columns: exactly one generator's inputs are set (DB CHECK strategy_versions_generator_settings). */
const indicatorColumns = (d: StrategyVersionDraft) =>
  isHullDraft(d)
    ? { atrLength: null, atrFactor: null, hullVariation: d.hullVariation, hullSource: d.hullSource, hullLength: d.hullLength, hullLengthMultiplier: d.hullLengthMultiplier, hullUseHtf: false }
    : { atrLength: d.atrLength, atrFactor: d.atrFactor, hullVariation: null, hullSource: null, hullLength: null, hullLengthMultiplier: null, hullUseHtf: null };

const draftColumns = (d: StrategyVersionDraft) => ({
  timeframe: d.timeframe,
  ...indicatorColumns(d),
  permittedDirections: d.permittedDirections,
  emaFilter: d.emaFilter,
  ...adxColumns(d.adxFilter),
  ...smtColumns(d.smtFilter),
  oppositePolicy: d.oppositePolicy,
  signalMaxAgeSeconds: d.signalMaxAgeSeconds,
  maxPriceDeviationPct: d.maxPriceDeviationPct
});

/** CFG-02: editing creates a draft. One open draft per package (partial unique index). */
export async function createDraft(db: Executor, packageId: string, d: StrategyVersionDraft, createdBy: string): Promise<StrategyVersionDto> {
  const [pkg] = await db.select().from(strategyPackages).where(eq(strategyPackages.id, packageId));
  if (!pkg) throw new DomainError(404, ErrorCode.NOT_FOUND, 'Not found.');
  assertDraftMatchesGenerator(pkg.signalGenerator, d);
  const [open] = await db.select({ id: strategyVersions.id }).from(strategyVersions).where(and(eq(strategyVersions.packageId, packageId), isNull(strategyVersions.publishedAt)));
  if (open) throw new DomainError(409, ErrorCode.CONFLICT, 'This package already has an unpublished draft. Edit or publish it first.');
  const [max] = await db.select({ v: sql<number>`coalesce(max(${strategyVersions.version}), 0)` }).from(strategyVersions).where(eq(strategyVersions.packageId, packageId));
  const [row] = await db
    .insert(strategyVersions)
    .values({ packageId, version: Number(max!.v) + 1, ...draftColumns(d), createdBy })
    .returning({ id: strategyVersions.id });
  await setMappings(db, row!.id, d.instrumentIds);
  return (await getVersion(db, row!.id))!;
}

/** A draft carries exactly its package generator's inputs (the web layer parses with that schema too). */
export function assertDraftMatchesGenerator(g: SignalGenerator, d: StrategyVersionDraft): void {
  if ((g === 'HULL_SUITE') !== isHullDraft(d)) {
    throw new DomainError(422, ErrorCode.VALIDATION_FAILED, g === 'HULL_SUITE' ? 'This is a Hull Suite by InSilico package: enter Hull settings, not Supertrend ATR settings.' : 'This is a Supertrend package: enter ATR length and factor.');
  }
}

export type VersionWrite = { ok: true; before: StrategyVersionDto; after: StrategyVersionDto } | { ok: false; reason: 'NOT_FOUND' | 'REVISION_CONFLICT' | 'IMMUTABLE' };

export async function updateDraft(db: Executor, id: string, expectedRevision: number, d: StrategyVersionDraft): Promise<VersionWrite> {
  const before = await getVersion(db, id);
  if (!before) return { ok: false, reason: 'NOT_FOUND' };
  if (before.published) return { ok: false, reason: 'IMMUTABLE' };
  assertDraftMatchesGenerator(before.signalGenerator, d);
  const rows = await db
    .update(strategyVersions)
    .set({ ...draftColumns(d), revision: sql`${strategyVersions.revision} + 1` })
    .where(and(eq(strategyVersions.id, id), eq(strategyVersions.revision, expectedRevision), isNull(strategyVersions.publishedAt)))
    .returning({ id: strategyVersions.id });
  if (rows.length === 0) return { ok: false, reason: 'REVISION_CONFLICT' };
  await setMappings(db, id, d.instrumentIds);
  return { ok: true, before, after: (await getVersion(db, id))! };
}

/** Publishing freezes the version. Existing order blocks stay pinned to whatever they reference. */
export async function publishDraft(db: Executor, id: string, expectedRevision: number, publishedBy: string): Promise<VersionWrite> {
  const before = await getVersion(db, id);
  if (!before) return { ok: false, reason: 'NOT_FOUND' };
  if (before.published) return { ok: false, reason: 'IMMUTABLE' };
  const rows = await db
    .update(strategyVersions)
    .set({ publishedAt: sql`now()`, publishedBy, revision: sql`${strategyVersions.revision} + 1` })
    .where(and(eq(strategyVersions.id, id), eq(strategyVersions.revision, expectedRevision), isNull(strategyVersions.publishedAt)))
    .returning({ id: strategyVersions.id });
  if (rows.length === 0) return { ok: false, reason: 'REVISION_CONFLICT' };
  return { ok: true, before, after: (await getVersion(db, id))! };
}
