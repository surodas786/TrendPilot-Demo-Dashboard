import {
  createDraft,
  createInstrumentFromContract,
  createPackage,
  FIXTURE_LABEL,
  getDb,
  getInstrument,
  getObservationConfig,
  getVersion,
  leverageChoicesFor,
  listAllInstruments,
  observationSummary,
  setObservationConfig,
  MexcPublicClient,
  MEXC_PUBLIC_DEFAULT_BASE_URL,
  pairContractSource,
  publishDraft,
  resolvePairContract,
  recordAudit,
  updateDraft,
  updateInstrument,
  type ContractInfoSource,
  type InstrumentDto,
  type ObservationConfigDto,
  type ObservationSummaryDto,
  type PairContract,
  type PairContractSource,
  type PublicUser,
  type StrategyVersionDto
} from '@trendpilot/db';
import {
  adxObservationBodySchema,
  isSmtEnforcing,
  smtPairFor,
  type SmtSettings,
  DomainError,
  ErrorCode,
  instrumentCreateSchema,
  instrumentUpdateSchema,
  instrumentValidateSchema,
  notFound,
  packageCreateSchema,
  parseWith,
  versionDraftSchemaFor,
  type Issue
} from '@trendpilot/domain';
import { validationError } from './http';
import { assertPackageActive } from './strategyPackages';

/** UI-05 admin configuration: trading pairs and CFG-02 strategy versions. */

function parse<T>(schema: Parameters<typeof parseWith<T>>[0], raw: unknown): T {
  const r = parseWith(schema, raw);
  if (!r.ok) throw validationError(r.issues);
  return r.value;
}

const conflict = (what: string) => new DomainError(409, ErrorCode.REVISION_CONFLICT, `This ${what} changed since you loaded it. Reload and try again.`);
const immutable = () => new DomainError(409, ErrorCode.IMMUTABLE, 'Published versions cannot be changed. Create a new draft instead.');

/* ───────────── UI-05 pair validation: MEXC Get Contract Info (deployed) or fixtures (tests, demo) ───────────── */

let override: { source: PairContractSource; client?: ContractInfoSource } | null = null;

/** Test-only: force the contract source (and a stub client). Refuses to run in production. */
export function setPairContractSourceForTests(o: { source: PairContractSource; client?: ContractInfoSource } | null): void {
  if (process.env.NODE_ENV === 'production') throw new Error('Pair contract overrides cannot be used in production.');
  override = o;
}

function contractSource(): { source: PairContractSource; client?: ContractInfoSource } {
  if (override) return override;
  const source = pairContractSource();
  return source === 'FIXTURE' ? { source } : { source, client: new MexcPublicClient({ baseUrl: process.env.MEXC_PUBLIC_BASE_URL || MEXC_PUBLIC_DEFAULT_BASE_URL, timeoutMs: 8_000 }) };
}

/** Resolves an admin's ticker to a contract, or throws the matching API error. */
async function lookupPair(symbol: string): Promise<PairContract> {
  const r = await resolvePairContract(symbol, contractSource());
  if (r.ok) return r.contract;
  switch (r.reason) {
    case 'RATE_LIMITED':
      throw new DomainError(429, ErrorCode.RATE_LIMITED, r.message);
    case 'EXCHANGE_UNAVAILABLE':
      throw new DomainError(503, ErrorCode.EXCHANGE_UNAVAILABLE, r.message);
    default:
      throw validationError([{ path: 'symbol', message: r.message }]);
  }
}

/** "Type a ticker, validate it against the exchange." Accepts XAUUSDT or XAU_USDT. */
export async function validateTicker(raw: unknown) {
  const { symbol } = parse(instrumentValidateSchema, raw);
  const c = await lookupPair(symbol);
  return {
    symbol: c.symbol,
    exchangeSymbol: c.exchangeSymbol,
    base: c.base,
    quote: c.quote,
    settleCoin: c.settleCoin,
    displayName: c.displayName,
    contract: { multiplier: c.contractMultiplier, qtyStep: c.qtyStep, minQty: c.minQty, maxQty: c.maxQty, priceTick: c.priceTick, takerFeeRate: c.takerFeeRate },
    leverage: { min: c.minLeverage, max: c.maxLeverage },
    leverageChoices: leverageChoicesFor(c.maxLeverage, c.minLeverage),
    source: c.source,
    fixtureLabel: c.source === 'FIXTURE' ? FIXTURE_LABEL : null,
    warnings: c.warnings,
    checkedAt: c.checkedAt
  };
}

/** Publish: the contract is looked up again on the server; nothing from the browser is trusted. */
export async function createPair(admin: PublicUser, raw: unknown, correlationId: string): Promise<InstrumentDto> {
  const input = parse(instrumentCreateSchema, raw);
  const c = await lookupPair(input.symbol);
  const { symbol: _s, ...suggestions } = input;
  return getDb().transaction(async (tx) => {
    const inst = await createInstrumentFromContract(tx, { ...c, isFixture: c.source === 'FIXTURE' }, suggestions);
    await recordAudit(tx, {
      actorUserId: admin.id,
      action: 'ADMIN_INSTRUMENT_CREATE',
      targetType: 'instrument',
      targetId: inst.id,
      result: 'SUCCESS',
      after: { symbol: inst.symbol, exchangeSymbol: inst.exchangeSymbol, status: inst.status, suggested: inst.suggested, contractSource: c.source, checkedAt: c.checkedAt },
      correlationId
    });
    return inst;
  });
}

export async function updatePair(admin: PublicUser, id: string, revision: number, raw: unknown, correlationId: string): Promise<InstrumentDto> {
  const patch = parse(instrumentUpdateSchema, raw);
  return getDb().transaction(async (tx) => {
    const r = await updateInstrument(tx, id, revision, patch);
    if (!r.ok) throw r.reason === 'NOT_FOUND' ? notFound() : conflict('pair');
    await recordAudit(tx, {
      actorUserId: admin.id,
      action: 'ADMIN_INSTRUMENT_UPDATE',
      targetType: 'instrument',
      targetId: id,
      result: 'SUCCESS',
      before: { status: r.before.status, suggested: r.before.suggested },
      after: { status: r.after.status, suggested: r.after.suggested },
      correlationId
    });
    return r.after;
  });
}

export async function createStrategyPackage(admin: PublicUser, raw: unknown, correlationId: string) {
  const { name, signalGenerator } = parse(packageCreateSchema, raw);
  return getDb().transaction(async (tx) => {
    const pkg = await createPackage(tx, name, signalGenerator);
    await recordAudit(tx, { actorUserId: admin.id, action: 'ADMIN_STRATEGY_PACKAGE_CREATE', targetType: 'strategy_package', targetId: pkg.id, result: 'SUCCESS', after: { name, signalGenerator }, correlationId });
    return pkg;
  });
}

async function checkPairs(instrumentIds: string[]): Promise<void> {
  const issues: Issue[] = [];
  for (const [i, id] of instrumentIds.entries()) {
    const inst = await getInstrument(getDb(), id);
    if (!inst) issues.push({ path: `instrumentIds.${i}`, message: 'Unknown pair.' });
    else if (inst.status !== 'PUBLISHED') issues.push({ path: `instrumentIds.${i}`, message: `${inst.symbol} is not a published pair.` });
  }
  if (issues.length) throw validationError(issues);
}

/**
 * The SMT comparison contract must be a published pair with a published counterpart on the same
 * exchange (confirmed in the pair registry, never assumed). An enforcing mode must cover every approved
 * pair, or the uncovered ones could never open a position; OBSERVE must cover at least one.
 */
async function checkSmt(draft: { smtFilter: SmtSettings; timeframe: string; instrumentIds: string[] }): Promise<void> {
  const s = draft.smtFilter;
  if (s.mode === 'OFF') return;
  const all = await listAllInstruments(getDb());
  const published = all.filter((p) => p.status === 'PUBLISHED');
  const bad = (field: string, message: string) => validationError([{ path: `smtFilter.${field}`, message }]);
  const contract = published.find((p) => p.exchange === s.comparisonExchange && p.symbol === s.comparisonSymbol);
  if (!contract) throw bad('comparisonSymbol', `${s.comparisonExchange} ${s.comparisonSymbol} is not a published pair.`);
  const pair = smtPairFor(contract, s);
  if (!pair.ok) throw bad('comparisonSymbol', 'SMT supports only the positively correlated XAU / XAG pair.');
  if (!published.some((p) => p.exchange === contract.exchange && p.symbol === pair.counterpart)) throw bad('comparisonSymbol', `${contract.exchange} ${pair.counterpart} is not a published pair, so its candles are not collected. SMT needs both contracts.`);
  const approved = all.filter((p) => draft.instrumentIds.includes(p.id));
  const uncovered = approved.filter((p) => !smtPairFor(p, s).ok);
  if (uncovered.length === approved.length) throw bad('comparisonSymbol', 'No approved pair belongs to this comparison pair on the same exchange.');
  if (isSmtEnforcing(s.mode) && uncovered.length) throw bad('mode', `This mode would skip every entry on ${uncovered.map((p) => `${p.exchange} ${p.symbol}`).join(', ')}: not part of the comparison pair. Use Observe or remove those pairs.`);
}

const versionSummary = (v: StrategyVersionDto) => ({
  version: v.version,
  timeframe: v.timeframe,
  signalGenerator: v.signalGenerator,
  ...(v.hull ? { hull: v.hull } : { atrLength: v.atrLength, atrFactor: v.atrFactor }),
  permittedDirections: v.permittedDirections,
  emaFilter: v.emaFilter,
  adxFilter: v.adxFilter,
  smtFilter: v.smtFilter,
  oppositePolicy: v.oppositePolicy,
  signalMaxAgeSeconds: v.signalMaxAgeSeconds,
  maxPriceDeviationPct: v.maxPriceDeviationPct,
  instrumentIds: v.instrumentIds
});

export async function createVersionDraft(admin: PublicUser, packageId: string, raw: unknown, correlationId: string): Promise<StrategyVersionDto> {
  const pkg = await assertPackageActive(packageId);
  const draft = parse(versionDraftSchemaFor(pkg.signalGenerator), raw);
  await checkPairs(draft.instrumentIds);
  await checkSmt(draft);
  return getDb().transaction(async (tx) => {
    const v = await createDraft(tx, packageId, draft, admin.id);
    await recordAudit(tx, { actorUserId: admin.id, action: 'ADMIN_STRATEGY_DRAFT_CREATE', targetType: 'strategy_version', targetId: v.id, result: 'SUCCESS', after: versionSummary(v), metadata: { packageId }, correlationId });
    return v;
  });
}

export async function editVersionDraft(admin: PublicUser, id: string, revision: number, raw: unknown, correlationId: string): Promise<StrategyVersionDto> {
  const current = await getVersion(getDb(), id);
  if (current) await assertPackageActive(current.packageId);
  // The draft schema of the package's generator (unknown id: Supertrend's, then 404 from the update).
  const draft = parse(versionDraftSchemaFor(current?.signalGenerator ?? 'SUPERTREND'), raw);
  await checkPairs(draft.instrumentIds);
  await checkSmt(draft);
  return getDb().transaction(async (tx) => {
    const r = await updateDraft(tx, id, revision, draft);
    if (!r.ok) throw r.reason === 'NOT_FOUND' ? notFound() : r.reason === 'IMMUTABLE' ? immutable() : conflict('draft');
    await recordAudit(tx, { actorUserId: admin.id, action: 'ADMIN_STRATEGY_DRAFT_UPDATE', targetType: 'strategy_version', targetId: id, result: 'SUCCESS', before: versionSummary(r.before), after: versionSummary(r.after), correlationId });
    return r.after;
  });
}

/** CFG-02: publishing creates an immutable version. Existing order blocks stay pinned to theirs. */
export async function publishVersion(admin: PublicUser, id: string, revision: number, correlationId: string): Promise<StrategyVersionDto> {
  const current = await getVersion(getDb(), id);
  if (current) await assertPackageActive(current.packageId);
  return getDb().transaction(async (tx) => {
    const r = await publishDraft(tx, id, revision, admin.id);
    if (!r.ok) throw r.reason === 'NOT_FOUND' ? notFound() : r.reason === 'IMMUTABLE' ? immutable() : conflict('draft');
    await recordAudit(tx, { actorUserId: admin.id, action: 'ADMIN_STRATEGY_PUBLISH', targetType: 'strategy_version', targetId: id, result: 'SUCCESS', after: versionSummary(r.after), metadata: { packageId: r.after.packageId }, correlationId });
    return r.after;
  });
}

/* ───────────── trend filter observation (candidate beside the active configuration) ───────────── */

/** Admin: the observation settings of a version and its decision comparison (never a trade or P&L comparison). */
export async function getAdxObservation(id: string): Promise<{ config: ObservationConfigDto; summary: ObservationSummaryDto }> {
  const db = getDb();
  if (!(await getVersion(db, id))) throw notFound();
  return { config: await getObservationConfig(db, id), summary: await observationSummary(db, id) };
}

/** Admin: turn observation on/off or change the candidate. Never affects orders; allowed on published versions. */
export async function setAdxObservation(admin: PublicUser, id: string, raw: unknown, revision: number | null, correlationId: string): Promise<{ config: ObservationConfigDto; summary: ObservationSummaryDto }> {
  const r = parseWith(adxObservationBodySchema, raw);
  if (!r.ok) throw validationError(r.issues);
  const db = getDb();
  if (!(await getVersion(db, id))) throw notFound();
  const config = await db.transaction(async (tx) => {
    const before = await getObservationConfig(tx, id);
    const after = await setObservationConfig(tx, { strategyVersionId: id, enabled: r.value.enabled, candidate: r.value.candidate, updatedBy: admin.id, expectedRevision: revision, now: new Date() });
    await recordAudit(tx, { actorUserId: admin.id, action: 'ADMIN_ADX_OBSERVATION_SET', targetType: 'strategy_version', targetId: id, result: 'SUCCESS', before, after, metadata: { note: 'Observation only: never affects orders.' }, correlationId });
    return after;
  });
  return { config, summary: await observationSummary(db, id) };
}
