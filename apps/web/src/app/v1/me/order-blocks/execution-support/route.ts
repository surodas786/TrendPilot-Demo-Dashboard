import { json, route } from '@/server/http';
import { executionSupport } from '@/server/orderBlocks';
import { requireInvestor } from '@/server/session';

export const dynamic = 'force-dynamic';

/** GET /v1/me/order-blocks/execution-support?instrumentId=…&mode=LIVE — maker execution availability (and the reason when unavailable). */
export const GET = route(async (req, { correlationId }) => {
  const { user } = await requireInvestor(req);
  const u = new URL(req.url);
  return json(correlationId, await executionSupport(user, u.searchParams.get('instrumentId') ?? '', u.searchParams.get('mode') ?? 'LIVE'));
});
