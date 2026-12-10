import { connectionFor, executionSaveIssue, listMakerEntries, makerSupportForInstrument, takeProfitLegsFor, effectiveExitPlan, fixtureQuote, resolveAdminExit, lighterLiveRefusalFor, getDb, getInstrument, latestQuote, getVersion, orderBlocksFor, partialCloseProtection, recordAudit, type BlockRemovalReason, type Executor, type InstrumentDto, type PartialCloseProtection, type PublicUser } from '@trendpilot/db';
import {
  assertModeAllowed,
  catalogIssues,
  changedFields,
  MODE_LABELS,
  modeChangeBlocker,
  exchangeLabel,
  exchangeUnavailableReason,
  isTradableExchange,
  liftLegacyExitPlan,
  paperUnsupportedReason,
  DomainError,
  ErrorCode,
  notFound,
  orderBlockCreateSchema,
  orderBlockPatchSchema,
  orderBlockSettingsSchema,
  parseWith,
  previewOrder,
  quoteAgeState,
  settingsOf,
  exitPlanSourceLabel,
  type EffectiveExitPlanDto,
  type OrderPreview,
  type OrderBlockSettings,
  type BlockStatus,
  type Issue,
  type OrderBlockDto,
  type Quote,
  type BlockMode,
  type ModeChangeBlocker,
  type ExchangeId,
  type ExecutionSettings
} from '@trendpilot/domain';
import { now } from './clock';
import { validationError } from './http';

/**
 * Order block use cases (CFG-03/04/05, UI-03). The owner is always the session user;
 * every repository call is scoped through orderBlocksFor(…, owner.id).
 */

async function catalogCheck(db: Executor, instrumentId: string, s: { strategyVersionId: string; leverage: number; direction: OrderBlockDto['direction']; execution?: ExecutionSettings | null }, mode?: BlockMode): Promise<Issue[]> {
  const [instrument, version] = await Promise.all([getInstrument(db, instrumentId), getVersion(db, s.strategyVersionId)]);
  const issues: Issue[] = [];
  if (!instrument) issues.push({ path: 'instrumentId', message: 'Select a trading pair.' });
  if (!version) issues.push({ path: 'strategyVersionId', message: 'Select a strategy.' });
  else if (version.packageArchived) issues.push({ path: 'strategyVersionId', message: `“${version.packageName}” has been archived by the administrator. Select another strategy.` });
  if (instrument && mode === 'PAPER') {
    const reason = paperUnsupportedReason(instrument.exchange);
    if (reason) issues.push({ path: 'instrumentId', message: reason });
  }
  // Maker execution only where the exchange adapter implements it (Bitunix); never applied elsewhere.
  if (instrument) {
    const ex = executionSaveIssue(instrument.exchange, s.execution);
    if (ex) issues.push(ex);
  }
  if (instrument && version) {
    // CFG-02: the version must be approved for this pair (contract mapping).
    issues.push(...catalogIssues(s, { instrument, version }));
  }
  return issues;
}

/** The admin definition a block of this instrument would follow (its pair override, else the global rule). */
async function adminExitForInstrument(db: Executor, instrumentId: string) {
  const inst = await getInstrument(db, instrumentId);
  return inst ? resolveAdminExit(db, { exchange: inst.exchange, symbol: inst.symbol }) : null;
}

/** "Sync Admin Setting" can only be turned on once an admin definition exists for the block's pair (global or its own override). */
async function syncCheck(db: Executor, turningOn: boolean, instrumentId: string): Promise<Issue[]> {
  if (!turningOn) return [];
  return (await adminExitForInstrument(db, instrumentId)) ? [] : [{ path: 'syncAdminExit', message: 'No Common Exit Definition is published yet, so there is no admin setting to follow. Keep your own exit plan until an administrator publishes one.' }];
}

/**
 * A PATCH from a client written before per-side trailing sends one `trailing`: it is converted per
 * side against the Take Profit the merged block will have, with that Take Profit's allocation
 * re-derived from the old "Position to close (%)" (unless the request sets one itself).
 */
function liftLegacyPatch(raw: unknown, current: OrderBlockDto): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('trailing' in raw)) return raw;
  const r = raw as Record<string, unknown>;
  const strip = (tp: OrderBlockDto['takeProfitLong']) => {
    const { allocationPct: _drop, ...rest } = tp;
    void _drop;
    return rest;
  };
  const shared = r.takeProfit;
  return liftLegacyExitPlan({
    ...r,
    ...(shared === undefined ? { takeProfitLong: r.takeProfitLong ?? strip(current.takeProfitLong), takeProfitShort: r.takeProfitShort ?? strip(current.takeProfitShort) } : {})
  });
}

export async function listBlocks(owner: PublicUser): Promise<OrderBlockDto[]> {
  return orderBlocksFor(getDb(), owner.id).list();
}

export async function getBlock(owner: PublicUser, id: string): Promise<OrderBlockDto> {
  const block = await orderBlocksFor(getDb(), owner.id).get(id);
  if (!block) throw notFound();
  return block;
}

export async function createBlock(owner: PublicUser, raw: unknown, correlationId: string): Promise<OrderBlockDto> {
  const parsed = parseWith(orderBlockCreateSchema, raw);
  if (!parsed.ok) throw validationError(parsed.issues);
  const input = parsed.value;
  assertModeAllowed(input.mode);

  const db = getDb();
  const issues = [...(await catalogCheck(db, input.instrumentId, input, input.mode as BlockMode)), ...(await syncCheck(db, input.syncAdminExit === true, input.instrumentId))];
  if (issues.length) throw validationError(issues);

  return db.transaction(async (tx) => {
    const block = await orderBlocksFor(tx, owner.id).create(input, owner.timezone);
    await recordAudit(tx, {
      actorUserId: owner.id,
      action: 'ORDER_BLOCK_CREATE',
      targetType: 'order_block',
      targetId: block.id,
      result: 'SUCCESS',
      after: changedFields({}, block).after,
      metadata: { symbol: block.symbol, mode: block.mode },
      correlationId
    });
    return block;
  });
}

/** A mutation on an unknown or unowned ID: audited as denied, answered as not found. */
async function deny(owner: PublicUser, action: string, id: string, correlationId: string): Promise<never> {
  await recordAudit(getDb(), {
    actorUserId: owner.id,
    action,
    targetType: 'order_block',
    targetId: id.slice(0, 64),
    result: 'DENIED',
    metadata: { reason: 'NOT_FOUND_OR_NOT_OWNED' },
    correlationId
  });
  throw notFound();
}

const conflict = () => new DomainError(409, ErrorCode.REVISION_CONFLICT, 'This block changed since you loaded it. Reload and try again.');

/**
 * Why this block cannot switch to `to`, or null. Same rules the editor shows: Live needs a
 * verified MEXC connection (the New Entry rule), one block per pair and mode, and a block that
 * manages an open position or unfinished order keeps its mode. `lock` (inside a transaction)
 * serialises with entries for the block's current mode before counting.
 */
async function modeChangeBlockerFor(db: Executor, owner: PublicUser, block: OrderBlockDto, to: BlockMode, lock = false): Promise<ModeChangeBlocker | null> {
  const repo = orderBlocksFor(db, owner.id);
  const from = block.mode as BlockMode;
  const [conn, instrument, destinationBlockId, activity] = await Promise.all([
    // Only an exchange TrendPilot can trade has a connection; Lighter (selection only) has none and
    // modeChangeBlocker reports it as unavailable for Live.
    isTradableExchange(block.exchange) || block.exchange === 'LIGHTER' ? connectionFor(db, owner.id, block.exchange as ExchangeId) : Promise.resolve(undefined),
    getInstrument(db, block.instrumentId),
    repo.idFor(block.instrumentId, to),
    repo.activity(block.id, lock ? { lockMode: from } : {})
  ]);
  // Lighter Live: only inside the Lighter Live scope (account + market; the route is checked per alert).
  const lighterLive = block.exchange === 'LIGHTER' && to === 'LIVE' && !(await lighterLiveRefusalFor(db, { ownerId: owner.id, instrumentId: block.instrumentId }, 'SEND'));
  return modeChangeBlocker({
    from,
    to,
    pair: instrument ? `${instrument.base}/${instrument.quote}` : block.symbol,
    liveConnectionStatus: conn?.status ?? null,
    exchange: block.exchange,
    lighterLive,
    destinationBlockId: destinationBlockId === block.id ? null : destinationBlockId,
    ...activity
  });
}

const modeChangeError = (b: ModeChangeBlocker) =>
  new DomainError(b.code === 'LIVE_UNAVAILABLE' || b.code === 'PAPER_UNSUPPORTED' ? 422 : 409, ErrorCode.MODE_CHANGE_BLOCKED, b.message, [{ path: 'mode', message: b.message }], { blocker: b });

/** GET …/mode-change?to=: whether the block may switch to `to` now, and why not (read-only). */
export async function modeChangeStatus(owner: PublicUser, id: string, to: string | null) {
  if (to !== 'PAPER' && to !== 'LIVE') throw validationError([{ path: 'to', message: 'Use to=PAPER or to=LIVE.' }]);
  const db = getDb();
  const block = await orderBlocksFor(db, owner.id).get(id);
  if (!block) throw notFound();
  const blocker = await modeChangeBlockerFor(db, owner, block, to);
  return { from: block.mode, to, allowed: blocker === null, blocker };
}

export async function updateBlock(owner: PublicUser, id: string, revision: number, raw: unknown, correlationId: string): Promise<OrderBlockDto> {
  const db = getDb();
  const repo = orderBlocksFor(db, owner.id);
  const current = await repo.get(id);
  const patch = parseWith(orderBlockPatchSchema, current ? liftLegacyPatch(raw, current) : raw);
  if (!patch.ok) throw validationError(patch.issues);
  const { mode: requestedMode, ...settingsPatch } = patch.value;
  if (!current) return deny(owner, 'ORDER_BLOCK_UPDATE', id, correlationId);
  if (current.revision !== revision) throw conflict();
  const toMode = requestedMode !== undefined && requestedMode !== current.mode ? requestedMode : undefined;
  if (toMode) assertModeAllowed(toMode);

  // CFG-05: the merged result must be a complete, valid configuration.
  const merged = parseWith(orderBlockSettingsSchema, { ...settingsOf(current), ...settingsPatch });
  if (!merged.ok) throw validationError(merged.issues);
  const issues = [...(await catalogCheck(db, current.instrumentId, merged.value)), ...(await syncCheck(db, merged.value.syncAdminExit === true && !current.syncAdminExit, current.instrumentId))];
  if (issues.length) throw validationError(issues);

  // A legacy trailing stop converts only when this save carries trailing settings, which the
  // merged validation above held to Trailing Take Profit rules (explicit activation value).
  const trailingConverted = current.trailingConversionRequired && (settingsPatch.trailingLong !== undefined || settingsPatch.trailingShort !== undefined);

  return db.transaction(async (tx) => {
    if (toMode) {
      // Rechecked under the account lock entries take, so the answer cannot go stale before commit.
      const blocker = await modeChangeBlockerFor(tx, owner, current, toMode, true);
      if (blocker) throw modeChangeError(blocker);
    }
    const result = await orderBlocksFor(tx, owner.id).update(id, revision, merged.value, { trailingConverted, mode: toMode });
    if (!result.ok) {
      if (result.reason === 'REVISION_CONFLICT') throw conflict();
      throw notFound();
    }
    const diff = changedFields(current, result.block);
    await recordAudit(tx, {
      actorUserId: owner.id,
      action: 'ORDER_BLOCK_UPDATE',
      targetType: 'order_block',
      targetId: id,
      result: 'SUCCESS',
      before: toMode ? { ...diff.before, mode: current.mode } : diff.before,
      after: toMode ? { ...diff.after, mode: result.block.mode } : diff.after,
      metadata: {
        revision: result.block.revision,
        ...(trailingConverted ? { trailingConvertedToTakeProfit: true } : {}),
        ...(toMode ? { modeChange: { from: current.mode, to: toMode, note: `Switched from ${MODE_LABELS[current.mode as BlockMode]} to ${MODE_LABELS[toMode]} for future entries; paused.` } } : {})
      },
      correlationId
    });
    return result.block;
  });
}

/** CFG-04: Pause blocks new exposure only. Resume rechecks eligibility for this slice. */
export async function setBlockStatus(owner: PublicUser, id: string, revision: number, status: BlockStatus, correlationId: string): Promise<OrderBlockDto> {
  const action = status === 'PAUSED' ? 'ORDER_BLOCK_PAUSE' : 'ORDER_BLOCK_RESUME';
  const db = getDb();
  const repo = orderBlocksFor(db, owner.id);
  const current = await repo.get(id);
  if (!current) return deny(owner, action, id, correlationId);
  if (current.revision !== revision) throw conflict();
  if (current.status === status) return current;

  if (status === 'ACTIVE') {
    // Live needs the connection of the exchange this block's contract trades on.
    const exchange = current.exchange;
    // Lighter Live: only inside the Lighter Live scope (lighterLiveScope.ts), refused by default.
    const notTradable = exchange === 'LIGHTER' && current.mode === 'LIVE' ? await lighterLiveRefusalFor(db, { ownerId: owner.id, instrumentId: current.instrumentId }, 'SEND') : exchangeUnavailableReason(exchange);
    const [instrument, version, conn] = await Promise.all([getInstrument(db, current.instrumentId), getVersion(db, current.strategyVersionId), isTradableExchange(exchange) || exchange === 'LIGHTER' ? connectionFor(db, owner.id, exchange as ExchangeId) : Promise.resolve(undefined)]);
    const reason =
      owner.status !== 'ACTIVE'
        ? 'Your account is not active.'
        : instrument?.status !== 'PUBLISHED'
          ? 'This pair is no longer available.'
          : !version?.published
            ? 'This strategy version is not published.'
            : current.mode === 'LIVE' && notTradable
              ? notTradable
            : current.mode === 'PAPER' && paperUnsupportedReason(current.exchange)
              ? paperUnsupportedReason(current.exchange)!
            : current.mode === 'LIVE' && (!conn || conn.status !== 'VERIFIED')
              ? `Connect and verify your ${exchangeLabel(exchange)} account (Live Trading page) before activating Live settings.`
              : undefined;
    if (reason) throw new DomainError(422, ErrorCode.RESUME_BLOCKED, reason);
  }

  return db.transaction(async (tx) => {
    const result = await orderBlocksFor(tx, owner.id).setStatus(id, revision, status);
    if (!result.ok) {
      if (result.reason === 'REVISION_CONFLICT') throw conflict();
      throw notFound();
    }
    await recordAudit(tx, {
      actorUserId: owner.id,
      action,
      targetType: 'order_block',
      targetId: id,
      result: 'SUCCESS',
      before: { status: current.status },
      after: { status },
      metadata: { revision: result.block.revision },
      correlationId
    });
    return result.block;
  });
}

/* ───────────── EXE-01 order preview (fixture quote, no orders) ───────────── */

/**
 * A fresh public MEXC quote when the feed is running (MKT-01), otherwise the labelled static
 * fixture. The preview always says which one it used.
 */
async function previewQuote(instrument: InstrumentDto): Promise<Quote | undefined> {
  const at = now();
  const q = await latestQuote(getDb(), instrument.id, at);
  // The contract's own exchange feed only: MEXC_PUBLIC for MEXC pairs, BITUNIX_PUBLIC for Bitunix pairs, etc.
  const own = `${instrument.exchange}_PUBLIC`;
  if (q && q.source === own && quoteAgeState(q.asOf, at) === 'FRESH') return { bid: q.bid, ask: q.ask, mark: q.mark, asOf: q.asOf.toISOString(), source: own as Quote['source'] };
  // The static fixture prices are MEXC-shaped demo data keyed by symbol. A real Bitunix contract never
  // previews on them: without a fresh Bitunix price the preview says so instead.
  // Lighter has no price feed yet and never previews on another exchange's or fixture prices.
  if (instrument.exchange !== 'MEXC' && (instrument.exchange !== 'BITUNIX' || !instrument.isFixture)) return undefined;
  return fixtureQuote(instrument.symbol);
}

async function previewWith(instrument: InstrumentDto, settings: OrderBlockSettings, mode: BlockMode = 'PAPER'): Promise<OrderPreview & { instrument: { symbol: string; exchangeSymbol: string; fixtureLabel: string | null; exchange: string; quoteCurrency: string } }> {
  const quote = await previewQuote(instrument);
  if (!quote)
    throw new DomainError(
      422,
      ErrorCode.VALIDATION_FAILED,
      instrument.exchange === 'LIGHTER'
        ? `No fresh Lighter price is available for ${instrument.exchangeSymbol} (market ${instrument.marketId}): the preview needs a fresh Lighter bid/ask. Nothing from another exchange is used in its place.`
        : !isTradableExchange(instrument.exchange)
        ? `No ${exchangeLabel(instrument.exchange)} price is available for ${instrument.exchangeSymbol}. Nothing from another exchange is used in its place.`
        : instrument.isFixture
        ? `No fixture quote is available for ${instrument.symbol}.`
        : `No fresh public ${exchangeLabel(instrument.exchange)} price for ${instrument.symbol} (${instrument.exchangeSymbol}) yet. The market feed picks up a newly published pair within seconds; if it stays unavailable, check Admin → Market Data Feed (the contract may not be trading).`
    );
  const lighter = instrument.exchange === 'LIGHTER';
  // Lighter: base step and minimum, USDC order-value limits; no base-unit maximum (see paper/spec.ts).
  const spec = {
    contractMultiplier: instrument.contract.multiplier,
    qtyStep: instrument.contract.qtyStep,
    minQty: instrument.contract.minQty,
    maxQty: lighter ? null : instrument.contract.maxQty,
    priceTick: instrument.contract.priceTick,
    takerFeeRate: instrument.contract.takerFeeRate,
    ...(lighter ? { minNotional: instrument.contract.minNotional, maxNotional: instrument.contract.maxNotional, quoteCurrency: instrument.quote } : {})
  };
  const inst = { symbol: instrument.symbol, exchangeSymbol: instrument.exchangeSymbol, fixtureLabel: instrument.fixtureLabel, exchange: instrument.exchange, quoteCurrency: instrument.quote };
  // An exchange without a Live order path: its own fresh public price only, no Live estimates.
  if (mode === 'LIVE' && !isTradableExchange(instrument.exchange) && !lighter) {
    return { quote, sides: [], notes: [`${exchangeLabel(instrument.exchange)} public price only: Live order estimates are not available until ${exchangeLabel(instrument.exchange)} Live trading is released. Paper is available.`], instrument: inst };
  }
  if (lighter) {
    if (!instrument.contract.maxNotional) throw new DomainError(422, ErrorCode.VALIDATION_FAILED, `No verified maximum order value is stored for Lighter ${instrument.exchangeSymbol}. An administrator must refresh it from the Lighter catalog (Admin → Trading Pairs).`);
    const p = previewOrder(settings, spec, quote);
    return {
      ...p,
      notes: [
        mode === 'LIVE'
          ? `Live estimate on Lighter public prices (USDC): bid/ask ${quote.asOf ? `at ${quote.asOf}` : ''}. Live orders are sent only once the Lighter account, contract and route pass the Live checks.`
          : `Paper simulation on Lighter public prices (USDC): bid/ask ${quote.asOf ? `at ${quote.asOf}` : ''}. Nothing is sent to Lighter.`,
        `Lighter rules: size step ${instrument.contract.qtyStep} ${instrument.base}, minimum ${instrument.contract.minQty} ${instrument.base} and ${instrument.contract.minNotional ?? '?'} USDC, maximum ${instrument.contract.maxNotional} USDC per order (catalog market ${instrument.marketId}).`,
        `Fee: ${instrument.contract.takerFeeRate} taker as published by Lighter for this market; your account's fills are what count.`,
        'Market entry estimate before slippage. A preview is not a guarantee of fill price.'
      ],
      instrument: inst
    };
  }
  return { ...previewOrder(settings, spec, quote), instrument: inst };
}

/** Preview unsaved settings (the editor). Validates exactly like create; persists nothing. */
/** The exit plan a draft or block would use (the admin definition while synced, when published). */
async function withEffectiveExit<T extends OrderBlockSettings & { instrumentId: string }>(db: Executor, s: T): Promise<T & { effective: EffectiveExitPlanDto }> {
  const e = effectiveExitPlan({ ...s, syncAdminExit: s.syncAdminExit === true }, s.syncAdminExit ? await adminExitForInstrument(db, s.instrumentId) : null);
  return { ...s, takeProfitLong: e.takeProfitLong, takeProfitShort: e.takeProfitShort, trailingLong: e.trailingLong, trailingShort: e.trailingShort, effective: e };
}

/** What the preview reports about the exit plan's origin. */
const exitPlanInfo = (e: EffectiveExitPlanDto) => ({ source: e.source, adminScope: e.adminScope, adminVersion: e.adminVersion, pairVersion: e.pairVersion, pair: e.pair, label: exitPlanSourceLabel(e) });

export async function previewDraft(raw: unknown) {
  const parsed = parseWith(orderBlockCreateSchema, raw);
  if (!parsed.ok) throw validationError(parsed.issues);
  const db = getDb();
  const issues = await catalogCheck(db, parsed.value.instrumentId, parsed.value);
  if (issues.length) throw validationError(issues);
  const instrument = (await getInstrument(db, parsed.value.instrumentId))!;
  const s = await withEffectiveExit(db, parsed.value);
  return { ...(await previewWith(instrument, s, parsed.value.mode as BlockMode)), exitPlan: exitPlanInfo(s.effective), partialExitProtection: partialCloseProtection(instrument.exchange, parsed.value.mode as BlockMode) };
}

/** Preview a saved block. Owner-scoped: an unowned ID is 404. */
export async function previewSaved(owner: PublicUser, id: string) {
  const block = await orderBlocksFor(getDb(), owner.id).get(id);
  if (!block) throw notFound();
  const instrument = await getInstrument(getDb(), block.instrumentId);
  if (!instrument) throw notFound();
  const e = block.effectiveExit;
  return {
    ...(await previewWith(instrument, { ...block, takeProfitLong: e.takeProfitLong, takeProfitShort: e.takeProfitShort, trailingLong: e.trailingLong, trailingShort: e.trailingShort }, block.mode as BlockMode)),
    exitPlan: exitPlanInfo(e),
    partialExitProtection: partialCloseProtection(instrument.exchange, block.mode as BlockMode)
  };
}

/** Per exchange and mode: whether a partial exit keeps the remainder under a verified, resized stop. */
export function partialExitProtectionMatrix(): Record<string, { PAPER: PartialCloseProtection; LIVE: PartialCloseProtection }> {
  const out: Record<string, { PAPER: PartialCloseProtection; LIVE: PartialCloseProtection }> = {};
  for (const x of ['MEXC', 'BITUNIX', 'LIGHTER']) out[x] = { PAPER: partialCloseProtection(x, 'PAPER'), LIVE: partialCloseProtection(x, 'LIVE') };
  return out;
}

/* ─────────────────────────── Removal (Trade Settings → Remove) ─────────────────────────── */

export interface RemovalPreviewItem {
  id: string;
  symbol: string;
  exchange: string;
  mode: BlockMode;
  status: BlockStatus;
  /** DELETE: no history at all. ARCHIVE: trade or signal history references it and is kept. */
  action: 'DELETE' | 'ARCHIVE';
}
export interface RemovalExcludedItem extends Omit<RemovalPreviewItem, 'action'> {
  reasons: BlockRemovalReason[];
}

/** Read-only: which of the investor's blocks "Remove unused" would remove, and why the others stay. */
export async function removalPreview(owner: PublicUser): Promise<{ removable: RemovalPreviewItem[]; excluded: RemovalExcludedItem[] }> {
  const repo = orderBlocksFor(getDb(), owner.id);
  const removable: RemovalPreviewItem[] = [];
  const excluded: RemovalExcludedItem[] = [];
  for (const b of await repo.list()) {
    const c = await repo.removalCheck(b.id);
    const base = { id: b.id, symbol: b.symbol, exchange: b.exchange, mode: b.mode, status: b.status };
    if (c.reasons.length) excluded.push({ ...base, reasons: c.reasons });
    else removable.push({ ...base, action: c.history ? 'ARCHIVE' : 'DELETE' });
  }
  return { removable, excluded };
}

/**
 * Removes the given blocks. Ownership and eligibility are checked again per block inside its own
 * transaction, under the same account lock an entry takes, so a block that became active or got an
 * order since the preview is kept and reported. Blocks with history are archived (reversible).
 */
export async function removeBlocks(owner: PublicUser, ids: string[], correlationId: string): Promise<{ removed: { id: string; symbol: string; result: 'ARCHIVED' | 'DELETED' }[]; kept: { id: string; symbol: string | null; reasons: BlockRemovalReason[] }[] }> {
  const unique = [...new Set(ids)].slice(0, 200);
  if (!unique.length) throw validationError([{ path: 'ids', message: 'Select at least one order block.' }]);
  const db = getDb();
  const removed: { id: string; symbol: string; result: 'ARCHIVED' | 'DELETED' }[] = [];
  const kept: { id: string; symbol: string | null; reasons: BlockRemovalReason[] }[] = [];
  for (const id of unique) {
    const outcome = await db.transaction(async (tx) => {
      const repo = orderBlocksFor(tx, owner.id);
      const c = await repo.removalCheck(id, { lock: true });
      if (!c.block) return { kind: 'missing' as const };
      if (c.reasons.length) return { kind: 'kept' as const, block: c.block, reasons: c.reasons };
      const result = await repo.remove(id, c.history);
      if (result === 'NOT_FOUND') return { kind: 'missing' as const };
      await recordAudit(tx, {
        actorUserId: owner.id,
        action: 'ORDER_BLOCK_REMOVE',
        targetType: 'order_block',
        targetId: id,
        result: 'SUCCESS',
        before: { symbol: c.block.symbol, exchange: c.block.exchange, mode: c.block.mode, status: c.block.status, revision: c.block.revision },
        metadata: { result, historyKept: c.history },
        correlationId
      });
      return { kind: 'removed' as const, block: c.block, result };
    });
    if (outcome.kind === 'removed') removed.push({ id, symbol: outcome.block.symbol, result: outcome.result });
    else if (outcome.kind === 'kept') {
      kept.push({ id, symbol: outcome.block.symbol, reasons: outcome.reasons });
      await recordAudit(db, { actorUserId: owner.id, action: 'ORDER_BLOCK_REMOVE', targetType: 'order_block', targetId: id, result: 'DENIED', metadata: { reasons: outcome.reasons.map((r) => r.code) }, correlationId });
    } else {
      kept.push({ id, symbol: null, reasons: [] });
      await recordAudit(db, { actorUserId: owner.id, action: 'ORDER_BLOCK_REMOVE', targetType: 'order_block', targetId: id.slice(0, 64), result: 'DENIED', metadata: { reason: 'NOT_FOUND_OR_NOT_OWNED' }, correlationId });
    }
  }
  return { removed, kept };
}

/* ───────────────────────── Maker execution (read-only views) ───────────────────────── */

/** Whether maker execution is available for a pair and mode for this investor, and why not. */
export async function executionSupport(owner: PublicUser, instrumentId: string, mode: string) {
  if (mode !== 'PAPER' && mode !== 'LIVE') throw new DomainError(422, ErrorCode.VALIDATION_FAILED, 'mode must be PAPER or LIVE');
  return makerSupportForInstrument(getDb(), owner.id, instrumentId, mode);
}

/** The investor's maker-first entries (newest first) with their child orders. */
export async function myMakerEntries(owner: PublicUser, limit = 20) {
  return listMakerEntries(getDb(), owner.id, { limit });
}

/** Take-profit execution of one of the investor's positions (404 when not theirs). */
export async function myTakeProfitLegs(owner: PublicUser, positionId: string) {
  const r = await takeProfitLegsFor(getDb(), owner.id, positionId).catch(() => null);
  if (!r) throw notFound();
  return r;
}
