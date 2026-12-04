import { getDb, listAdxStatusForOwner } from '@trendpilot/db';
import { now } from '@/server/clock';
import { json, route } from '@/server/http';
import { requireInvestor } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * GET /v1/me/adx-status: the ADX entry filter status of the signed-in investor's own order blocks
 * (Disabled / Warming up / Data unavailable / Entry blocked with progress / Entry allowed). Market
 * state only; nothing of another investor is exposed.
 */
export const GET = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  return json(correlationId, { items: await listAdxStatusForOwner(getDb(), user.id, now()) });
});
