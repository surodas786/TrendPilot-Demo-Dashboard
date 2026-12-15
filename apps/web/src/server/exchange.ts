import { DomainError, ErrorCode, exchangeUnavailableReason, isLegacyExchange, parseExchangeId, type TradableExchangeId } from '@trendpilot/domain';

/**
 * The exchange a connection or Live request is about: `?exchange=` or the body's `exchange`, MEXC
 * when neither is given (every client from before Bitunix). An unknown value is a 400, never a
 * fallback. A removed exchange (Lighter) is refused with the removal reason: no new Lighter
 * connection, check, sync or activation is accepted.
 */
export function exchangeOf(req: Request, body?: Record<string, unknown>): TradableExchangeId {
  const fromQuery = new URL(req.url).searchParams.get('exchange');
  for (const v of [fromQuery, body?.exchange]) {
    const up = typeof v === 'string' ? v.trim().toUpperCase() : v;
    if (isLegacyExchange(up)) throw new DomainError(400, ErrorCode.VALIDATION_FAILED, exchangeUnavailableReason(up) ?? 'Exchange not supported.');
  }
  const q = parseExchangeId(fromQuery);
  const b = parseExchangeId(body?.exchange);
  if (!q || !b) throw new DomainError(400, ErrorCode.VALIDATION_FAILED, 'exchange must be MEXC or BITUNIX.');
  if (fromQuery && body?.exchange !== undefined && q !== b) throw new DomainError(400, ErrorCode.VALIDATION_FAILED, 'The exchange in the URL and in the body differ.');
  const exchange = fromQuery ? q : b;
  const unavailable = exchangeUnavailableReason(exchange);
  if (unavailable) throw new DomainError(400, ErrorCode.VALIDATION_FAILED, unavailable);
  return exchange as TradableExchangeId;
}

/** Exchanges an investor can connect: MEXC and Bitunix. */
export type ConnectableExchangeId = TradableExchangeId;

/** The exchange of a CONNECTION request (save, check, sync, remove): same rules as `exchangeOf`. */
export const connectionExchangeOf = exchangeOf;
