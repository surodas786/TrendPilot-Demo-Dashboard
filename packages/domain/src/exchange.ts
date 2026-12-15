/**
 * Exchanges TrendPilot can connect to, and the symbol rules for each. Pure; no I/O.
 *
 * Three symbols exist for one contract and are kept apart on purpose:
 *  - the TradingView SOURCE symbol in an alert (`BTCUSDT.P`, `BITUNIX:BTCUSDT.P`), matched by a
 *    signal route to a platform instrument;
 *  - the platform symbol (`BTCUSDT`), shown to people;
 *  - the exchange EXECUTION symbol the exchange API takes (MEXC `BTC_USDT`, Bitunix `BTCUSDT`).
 */

export const EXCHANGES = ['MEXC', 'BITUNIX'] as const;
export type ExchangeId = (typeof EXCHANGES)[number];

/**
 * Exchanges TrendPilot no longer supports (15 Dec 2026: Lighter removed, migration 0049). Their
 * value stays valid in historical records (accounts, trades, fills, fees, P&L, audit) so reports stay
 * accurate, but it is never offered, accepted as input, connected, routed or traded.
 */
export const LEGACY_EXCHANGES = ['LIGHTER'] as const;
export type LegacyExchangeId = (typeof LEGACY_EXCHANGES)[number];
export const isLegacyExchange = (v: unknown): v is LegacyExchangeId => typeof v === 'string' && (LEGACY_EXCHANGES as readonly string[]).includes(v);

export const EXCHANGE_LABEL: Record<ExchangeId, string> = { MEXC: 'MEXC', BITUNIX: 'Bitunix' };
const LEGACY_LABEL: Record<LegacyExchangeId, string> = { LIGHTER: 'Lighter (removed)' };

/** Display name for any stored exchange value; a removed exchange is labelled as such, unknown values are shown as stored. */
export const exchangeLabel = (exchange: string | null | undefined): string =>
  exchange && isExchangeId(exchange) ? EXCHANGE_LABEL[exchange] : exchange && isLegacyExchange(exchange) ? LEGACY_LABEL[exchange] : (exchange ?? '');

/** Exchanges TrendPilot can trade Live on. */
export const TRADABLE_EXCHANGES = ['MEXC', 'BITUNIX'] as const satisfies readonly ExchangeId[];
export type TradableExchangeId = (typeof TRADABLE_EXCHANGES)[number];
export const isTradableExchange = (v: unknown): v is TradableExchangeId => typeof v === 'string' && (TRADABLE_EXCHANGES as readonly string[]).includes(v);

/** Exchanges with a Paper simulator account: MEXC (USDT). Bitunix is Live only. Paper never reaches an exchange. */
export const PAPER_EXCHANGES = ['MEXC'] as const satisfies readonly ExchangeId[];
export type PaperExchangeId = (typeof PAPER_EXCHANGES)[number];
export const isPaperExchange = (v: unknown): v is PaperExchangeId => typeof v === 'string' && (PAPER_EXCHANGES as readonly string[]).includes(v);

/** Shown wherever a removed exchange is met in configuration (an old block, connection or route target). */
export const LIGHTER_REMOVED_TEXT = 'Lighter is no longer supported by TrendPilot. Trading on Lighter is disabled; configure MEXC or Bitunix to trade. Your Lighter history stays available.';

/** Why an exchange cannot be connected or traded LIVE, or null when it can. */
export function exchangeUnavailableReason(exchange: string | null | undefined): string | null {
  if (isTradableExchange(exchange)) return null;
  if (exchange === 'LIGHTER') return LIGHTER_REMOVED_TEXT;
  return `Exchange ${exchange ?? '(none)'} is not supported.`;
}

export const isExchangeId = (v: unknown): v is ExchangeId => typeof v === 'string' && (EXCHANGES as readonly string[]).includes(v);

/**
 * Request input → exchange. Missing means MEXC (every record and client from before Bitunix). A
 * removed exchange (Lighter) is not accepted: new configuration on it is refused.
 */
export function parseExchangeId(v: unknown): ExchangeId | null {
  if (v === undefined || v === null || v === '') return 'MEXC';
  const s = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return isExchangeId(s) ? s : null;
}

/** Bitunix Futures symbol format: base + USDT, no separator (BTCUSDT, XAUUSDT). */
export const isBitunixFuturesSymbol = (s: string) => /^[A-Z0-9]{2,20}USDT$/.test(s);

/**
 * A TradingView source symbol (or a platform symbol) → the Bitunix execution symbol, or null.
 * Accepts `BTCUSDT`, `BTCUSDT.P`, `BITUNIX:BTCUSDT.P`, `BTC_USDT`, `btcusdt`. The source symbol
 * itself is never rewritten: routes keep matching what TradingView sends.
 */
export function bitunixSymbolFor(raw: string): string | null {
  let s = (raw ?? '').trim().toUpperCase();
  const colon = s.lastIndexOf(':');
  if (colon >= 0) s = s.slice(colon + 1);
  s = s.replace(/\.P$/, '').replace(/PERP$/, '').replace(/_/g, '');
  return isBitunixFuturesSymbol(s) ? s : null;
}

/** Key of the in-memory market-data cache: exchange first, so equal symbols never collide. */
export const marketKey = (exchange: ExchangeId, exchangeSymbol: string) => `${exchange}:${exchangeSymbol}`;
