import { and, eq, sql } from 'drizzle-orm';
import type { Executor } from '../client';
import { exchangeAccountEvents } from '../schema';

/**
 * Evidence that an exchange ACCEPTED an order TrendPilot sent, independent of the read the
 * submit/close job is waiting on. Any of it forbids sending that order again: a resend can only
 * duplicate it (7 Dec 2026: Bitunix accepted the same XAGUSDT entry clientId three times, 44 s and
 * 77 s apart, while get_order_detail by clientId stayed empty and the private WebSocket had already
 * pushed the first order as FILLED).
 *
 *  - the exchange order ID is stored on the intent (private push or an earlier response);
 *  - the stored response of an earlier attempt says the exchange accepted it;
 *  - the investor's own private order stream reported this client ID (REST or WebSocket mirror).
 */
export async function acceptanceEvidence(
  db: Executor,
  intent: { ownerId: string; clientOrderId: string; exchangeOrderId: string | null; venueResponse?: unknown }
): Promise<string | null> {
  if (intent.exchangeOrderId) return `exchange order ID ${intent.exchangeOrderId} is known`;
  const resp = intent.venueResponse as { code?: unknown; message?: unknown } | null | undefined;
  if (resp && (resp.code === 0 || resp.code === '0') && typeof resp.message === 'string' && /^accepted\b/.test(resp.message)) return `an earlier attempt was accepted (${resp.message.slice(0, 120)})`;
  if (resp && (resp.code === 'DUPLICATE_FOUND' || resp.code === 'UNCERTAIN_FOUND')) return `an earlier attempt found the order at the exchange (${String(resp.code)})`;
  const [e] = await db
    .select({ orderId: exchangeAccountEvents.exchangeOrderId, source: exchangeAccountEvents.source })
    .from(exchangeAccountEvents)
    .where(and(eq(exchangeAccountEvents.ownerId, intent.ownerId), eq(exchangeAccountEvents.kind, 'ORDER'), sql`${exchangeAccountEvents.detail}->>'clientId' = ${intent.clientOrderId}`))
    .limit(1);
  return e ? `the exchange reported order ${e.orderId ?? '?'} for this client ID (${e.source === 'WS' ? 'private WebSocket' : e.source})` : null;
}

/**
 * Bounded wait for an acknowledged order to become readable by client/order ID. Re-checked every
 * ACK_RECHECK_MS without spending job attempts; after ACK_WAIT_MS the normal retry policy (and the
 * stale-intent alert) takes over. Chosen from production: Bitunix reads lagged ~135 s on 7 Dec 2026
 * and 2–5 s on 20–27 Nov 2026; the scheduled REST sync runs every 60 s.
 */
export const ACK_WAIT_MS = 15 * 60_000;
export const ACK_RECHECK_MS = 10_000;
