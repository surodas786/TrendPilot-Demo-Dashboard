import { json, route } from '@/server/http';
import { myMakerEntries } from '@/server/orderBlocks';
import { requireInvestor } from '@/server/session';

export const dynamic = 'force-dynamic';

/** GET /v1/me/maker-executions — the signed-in investor's maker-first entries with their child orders and audit fields. */
export const GET = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  const limit = Number(new URL(req.url).searchParams.get('limit') ?? 20);
  return json(correlationId, { items: await myMakerEntries(user, Number.isFinite(limit) ? limit : 20) });
});
