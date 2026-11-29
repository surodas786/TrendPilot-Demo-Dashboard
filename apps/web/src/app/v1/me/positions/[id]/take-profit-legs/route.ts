import { json, route } from '@/server/http';
import { myTakeProfitLegs } from '@/server/orderBlocks';
import { requireInvestor } from '@/server/session';

export const dynamic = 'force-dynamic';

/** GET /v1/me/positions/:id/take-profit-legs — take-profit targets and their resting exchange legs (own positions only). */
export const GET = route<{ id: string }>(async (req, { correlationId, params }) => {
  const { user } = await requireInvestor(req);
  return json(correlationId, await myTakeProfitLegs(user, params.id));
});
