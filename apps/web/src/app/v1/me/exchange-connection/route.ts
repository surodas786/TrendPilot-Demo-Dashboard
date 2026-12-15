import { bitunixAccountView, connectionDto, connectionFor, getDb, revokeConnection, saveBitunixConnection, saveConnection } from '@trendpilot/db';
import { json, readJson, route } from '@/server/http';
import { connectionExchangeOf } from '@/server/exchange';
import { requireInvestor } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * GET [?exchange=MEXC|BITUNIX]: the investor's own connection to that exchange (default
 * MEXC): status, fingerprint, verification. Never the key or secret.
 */
export const GET = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  const exchange = connectionExchangeOf(req);
  const db = getDb();
  const c = await connectionFor(db, user.id, exchange);
  const active = c && c.status !== 'REVOKED' ? c : null;
  // Bitunix: the account as last reconciled (positions, balance, sync health).
  const account = exchange === 'BITUNIX' ? { account: active ? await bitunixAccountView(db, active) : null } : {};
  return json(correlationId, { connection: active ? connectionDto(active) : null, ...account });
});

/**
 * PUT { exchange?, ... }: saves (or replaces) the key for one exchange (default MEXC), sealed
 * server-side, and verifies it without sending any order.
 *  - MEXC / Bitunix: { accountRef, apiKey, secretKey }.
 *  - Lighter (removed): refused with 400 before anything is stored.
 */
export const PUT = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  const b = (await readJson(req)) as Record<string, unknown>;
  const exchange = connectionExchangeOf(req, b);
  const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '');
  const db = getDb();
  const input = { accountRef: s('accountRef'), apiKey: s('apiKey'), secretKey: s('secretKey') };
  const c = exchange === 'BITUNIX' ? await saveBitunixConnection(db, user.id, input, correlationId) : await saveConnection(db, user.id, input, correlationId);
  return json(correlationId, { connection: connectionDto(c) });
});

/**
 * DELETE [?exchange=]: removes the key. Refused while Live positions are open or Live orders are
 * unresolved on that exchange. Lighter connections were already revoked by migration 0049.
 */
export const DELETE = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  const exchange = connectionExchangeOf(req);
  const c = await revokeConnection(getDb(), user.id, correlationId, exchange);
  return json(correlationId, { connection: connectionDto(c) });
});
