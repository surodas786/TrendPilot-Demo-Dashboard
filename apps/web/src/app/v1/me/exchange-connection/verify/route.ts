import { connectionDto, getDb, verifyBitunixConnection, verifyConnection } from '@trendpilot/db';
import { json, readJson, route } from '@/server/http';
import { connectionExchangeOf } from '@/server/exchange';
import { requireInvestor } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * POST [?exchange=] [{ exchange }]: re-runs the verification for one exchange (default MEXC); no
 * order is sent. MEXC: signing, position mode, balances, positions, stops. Bitunix: position mode
 * and the USDT futures account. Lighter (removed): 400.
 */
export const POST = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
  const exchange = connectionExchangeOf(req, body);
  const db = getDb();
  const c = exchange === 'BITUNIX' ? await verifyBitunixConnection(db, user.id, correlationId) : await verifyConnection(db, user.id, correlationId);
  return json(correlationId, { connection: connectionDto(c) });
});
