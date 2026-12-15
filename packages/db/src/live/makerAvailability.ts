import { isMakerExecution, type ExecutionSettings } from '@trendpilot/domain';
import type { Executor } from '../client';
import { instruments, paperAccounts } from '../schema';
import { eq } from 'drizzle-orm';
import { livePilotVerified, MAKER_ENTRY_CAPABILITIES, MAKER_TP_CAPABILITIES, type CapabilityState } from './capabilities';
import { capabilityStateOf, connectionFor, getLiveControl } from './liveMode';

/**
 * Where maker execution may run (feature flag + exchange + account mode + verified capabilities).
 *
 * - Platform flag `MAKER_EXECUTION=on` (default off): with it off, every intent executes exactly as
 *   before, whatever an order block's saved execution setting says.
 * - Exchange: Bitunix only. MEXC keeps its working market behaviour; its adapter does
 *   not implement Post Only limits, cancels or batch placement here, and Bitunix request fields or
 *   position-mode rules are never applied to them.
 * - Account mode: Bitunix Hedge mode only (the documented CLOSE + positionId mapping). TrendPilot
 *   never changes the position mode.
 * - Capabilities: each feature needs its Bitunix capabilities recorded VERIFIED / PILOT_ACCEPTED
 *   (Admin → Live Trading). Limit take profit additionally needs BITUNIX_LIMIT_TP_COEXISTENCE: the
 *   docs do not say whether resting CLOSE limits reserve position quantity or block the stop loss,
 *   so it stays unavailable until a supervised pilot shows they coexist.
 *
 * When a block asks for maker execution but it is unavailable, the intent uses the existing market
 * path and the reason is recorded with the order (never silently).
 */

export type MakerFeature = 'ENTRY' | 'TAKE_PROFIT';

export interface MakerFeatureState {
  available: boolean;
  reason: string | null;
}

export interface MakerSupport {
  entry: MakerFeatureState;
  takeProfit: MakerFeatureState;
}

export const makerExecutionFlag = (env: Record<string, string | undefined> = process.env): boolean => (env.MAKER_EXECUTION ?? 'off').trim().toLowerCase() === 'on';

/**
 * Limit take profit has its own platform flag (`LIMIT_TAKE_PROFIT=on`), so resting Post Only target
 * orders can be enabled without maker-first entries. `MAKER_EXECUTION=on` still enables both.
 */
export const limitTakeProfitFlag = (env: Record<string, string | undefined> = process.env): boolean =>
  makerExecutionFlag(env) || (env.LIMIT_TAKE_PROFIT ?? 'off').trim().toLowerCase() === 'on';

export const MAKER_REASON_TEXT = {
  MAKER_EXECUTION_OFF: 'Maker-first entry is switched off on this platform (MAKER_EXECUTION is not on); entries use market execution.',
  LIMIT_TAKE_PROFIT_OFF: 'Limit take profit is switched off on this platform (LIMIT_TAKE_PROFIT is not on); targets use the software trigger and a market close.',
  EXCHANGE_NOT_SUPPORTED: 'Maker execution is implemented for Bitunix contracts only; other exchanges keep market execution.',
  POSITION_MODE_NOT_SUPPORTED: 'Maker execution needs the Bitunix account in Hedge mode (TrendPilot never changes the position mode).',
  NOT_LIVE: 'Maker execution applies to Live orders only.'
} as const;

/**
 * Pure: support for one exchange / account mode / capability state. Each feature is judged on its
 * OWN switch and capabilities: limit take profit never depends on maker-first entry (and the
 * reverse), and each carries its own reason when blocked.
 */
export function makerSupportFor(i: { exchange: string; mode: 'PAPER' | 'LIVE'; positionMode: string | null; capabilities?: CapabilityState; env?: Record<string, string | undefined> }): MakerSupport {
  const feature = (on: boolean, offReason: string, capabilities: typeof MAKER_ENTRY_CAPABILITIES): MakerFeatureState => {
    if (i.mode !== 'LIVE') return { available: false, reason: 'NOT_LIVE' };
    if (i.exchange !== 'BITUNIX') return { available: false, reason: 'EXCHANGE_NOT_SUPPORTED' };
    if (!on) return { available: false, reason: offReason };
    // Bitunix One-Way accounts never reach here with a TrendPilot position: every Bitunix entry path
    // refuses a non-Hedge account (TrendPilot never changes the mode), so no One-Way CLOSE mapping is
    // used or guessed. See docs/MAKER_EXECUTION.md "Position modes".
    if (i.positionMode !== 'HEDGE') return { available: false, reason: 'POSITION_MODE_NOT_SUPPORTED' };
    const missing = capabilities.find((c) => !livePilotVerified(c, i.capabilities));
    return missing ? { available: false, reason: `CAPABILITY_UNVERIFIED:${missing}` } : { available: true, reason: null };
  };
  return {
    entry: feature(makerExecutionFlag(i.env), 'MAKER_EXECUTION_OFF', MAKER_ENTRY_CAPABILITIES),
    takeProfit: feature(limitTakeProfitFlag(i.env), 'LIMIT_TAKE_PROFIT_OFF', MAKER_TP_CAPABILITIES)
  };
}

/** Support for an account (its exchange, the owner's connection mode, recorded capabilities). */
export async function makerSupportForAccount(db: Executor, paperAccountId: string, env: Record<string, string | undefined> = process.env): Promise<MakerSupport> {
  const [acct] = await db.select().from(paperAccounts).where(eq(paperAccounts.id, paperAccountId));
  if (!acct) return makerSupportFor({ exchange: 'UNKNOWN', mode: 'PAPER', positionMode: null, env });
  const exchange = acct.exchange ?? 'MEXC';
  const conn = acct.mode === 'LIVE' && exchange === 'BITUNIX' ? await connectionFor(db, acct.ownerId, 'BITUNIX') : null;
  const control = await getLiveControl(db);
  return makerSupportFor({ exchange, mode: acct.mode as 'PAPER' | 'LIVE', positionMode: conn?.positionMode ?? null, capabilities: capabilityStateOf(control), env });
}

/** Support for an instrument and owner (the order-block editor and API). */
export async function makerSupportForInstrument(db: Executor, ownerId: string, instrumentId: string, mode: 'PAPER' | 'LIVE', env: Record<string, string | undefined> = process.env): Promise<MakerSupport & { exchange: string }> {
  const [inst] = await db.select({ exchange: instruments.exchange }).from(instruments).where(eq(instruments.id, instrumentId));
  const exchange = inst?.exchange ?? 'UNKNOWN';
  const conn = mode === 'LIVE' && exchange === 'BITUNIX' ? await connectionFor(db, ownerId, 'BITUNIX') : null;
  const control = await getLiveControl(db);
  return { exchange, ...makerSupportFor({ exchange, mode, positionMode: conn?.positionMode ?? null, capabilities: capabilityStateOf(control), env }) };
}

/**
 * Saving: maker execution may be configured only on contracts whose exchange implements it
 * (Bitunix). It may be saved before it is available (flag off, capability pending): it then waits,
 * and orders use market execution. Returns the issue or null.
 */
export function executionSaveIssue(exchange: string, execution: ExecutionSettings | null | undefined): { path: string; message: string } | null {
  if (!execution || !isMakerExecution(execution)) return null;
  if (exchange !== 'BITUNIX') return { path: 'execution', message: 'Maker execution is available for Bitunix contracts only. Choose Market for this pair.' };
  return null;
}
