/**
 * Trading mode of an order block: who may choose Live, and when an existing block may switch.
 * Shared by the Trade Settings editor (New Entry and Edit) and the server, so the reason the
 * investor sees is the one the server enforces.
 */
import { exchangeLabel, exchangeUnavailableReason, isLegacyExchange, isPaperExchange } from './exchange';

export type BlockMode = 'PAPER' | 'LIVE';

/** Exchange-neutral mode names. Use `modeLabel` wherever the block's exchange is known. */
export const MODE_LABELS: Record<BlockMode, string> = { PAPER: 'Paper', LIVE: 'Live' };

/** The mode as shown for a block on a given exchange: "Live (Bitunix)", "Live (MEXC)", "Paper". */
export const modeLabel = (mode: BlockMode | string, exchange?: string | null): string =>
  mode === 'LIVE' ? (exchange ? `Live (${exchangeLabel(exchange)})` : 'Live') : 'Paper';

/**
 * The New Entry rule for Live settings: the investor's own MEXC connection is verified.
 * Returns why Live is unavailable, or null when it is available.
 */
export function liveUnavailableReason(connectionStatus: string | null | undefined, exchange: string = 'MEXC'): string | null {
  // An exchange TrendPilot cannot trade (including a removed one, such as Lighter) is never Live-ready.
  const unavailable = exchangeUnavailableReason(exchange);
  if (unavailable) return unavailable;
  const name = exchangeLabel(exchange);
  switch (connectionStatus) {
    case 'VERIFIED':
      return null;
    case 'FAILED':
      return `Your ${name} connection failed its read-only check. Fix it on the Live Trading page (Save and check) to use Live.`;
    case 'PENDING':
      return `Your ${name} connection has not been checked yet. Finish Save and check on the Live Trading page to use Live.`;
    default:
      return `Connect and verify your ${name} account on the Live Trading page to use Live.`;
  }
}

/**
 * Paper simulates MEXC contracts only (one MEXC Paper account per investor). A Bitunix contract is
 * Live-only until a Bitunix Paper simulator exists. Null when Paper is available for the exchange.
 */
export function paperUnsupportedReason(exchange: string | null | undefined): string | null {
  if (isLegacyExchange(exchange)) return exchangeUnavailableReason(exchange);
  return exchange && !isPaperExchange(exchange) ? `Paper trading simulates MEXC contracts only. ${exchangeLabel(exchange)} pairs are Live only: choose Live, or pick the MEXC pair for Paper.` : null;
}

export type ModeChangeBlocker =
  /** Paper is not available for this exchange (Bitunix is Live only). */
  | { code: 'PAPER_UNSUPPORTED'; message: string }
  /** Live is not available to this investor (same rule as New Entry). */
  | { code: 'LIVE_UNAVAILABLE'; message: string }
  /** One block per pair and mode: the investor already has one in the destination mode. */
  | { code: 'DESTINATION_EXISTS'; message: string; destinationBlockId: string }
  /** The block manages an open position or an unfinished order, which must stay in its mode. */
  | { code: 'BLOCK_IN_USE'; message: string; openPositions: number; pendingOrders: number };

export interface ModeChangeFacts {
  from: BlockMode;
  to: BlockMode;
  pair: string;
  liveConnectionStatus: string | null | undefined;
  /** Exchange of the block's contract (whose connection Live needs). Default MEXC. */
  exchange?: string;
  /** The investor's block for the same pair in the destination mode, if any. */
  destinationBlockId: string | null;
  /** Open positions and unfinished orders (intents not yet filled, rejected or cancelled) of this block. */
  openPositions: number;
  pendingOrders: number;
}

/**
 * Why `from` → `to` is not possible for this block, or null when it is. Checked in this order:
 * Live availability, an existing destination block (edit that one instead), then activity on
 * this block (copy the settings into a separate block instead).
 */
export function modeChangeBlocker(f: ModeChangeFacts): ModeChangeBlocker | null {
  if (f.from === f.to) return null;
  const to = modeLabel(f.to, f.exchange ?? 'MEXC');
  const from = modeLabel(f.from, f.exchange ?? 'MEXC');
  if (f.to === 'PAPER') {
    const reason = paperUnsupportedReason(f.exchange);
    if (reason) return { code: 'PAPER_UNSUPPORTED', message: reason };
  }
  if (f.to === 'LIVE') {
    const reason = liveUnavailableReason(f.liveConnectionStatus, f.exchange);
    if (reason) return { code: 'LIVE_UNAVAILABLE', message: reason };
  }
  if (f.destinationBlockId) {
    return { code: 'DESTINATION_EXISTS', message: `You already have a ${to} entry for ${f.pair}. Edit that entry instead.`, destinationBlockId: f.destinationBlockId };
  }
  if (f.openPositions > 0 || f.pendingOrders > 0) {
    const what = [f.openPositions > 0 ? `${f.openPositions} open position${f.openPositions === 1 ? '' : 's'}` : '', f.pendingOrders > 0 ? `${f.pendingOrders} pending order${f.pendingOrders === 1 ? '' : 's'}` : '']
      .filter(Boolean)
      .join(' and ');
    return {
      code: 'BLOCK_IN_USE',
      message: `This entry is managing ${what} in ${from}, which stay${f.openPositions + f.pendingOrders === 1 ? 's' : ''} in ${from}. Copy its settings into a separate ${to} entry instead.`,
      openPositions: f.openPositions,
      pendingOrders: f.pendingOrders
    };
  }
  return null;
}
