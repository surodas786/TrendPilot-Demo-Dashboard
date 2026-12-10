import { json, readJson, route } from '@/server/http';
import { pairExitView, publishPair } from '@/server/commonExit';
import { requireAdmin } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * GET /v1/admin/common-exit-definition/pairs?exchange=BITUNIX&symbol=XAUUSDT — one pair's override:
 * its revision history, what it resolves to now, the global rule it falls back to, linked blocks
 * and open positions of that pair only.
 */
export const GET = route(async (req, { correlationId }) => {
  await requireAdmin(req);
  const u = new URL(req.url);
  return json(correlationId, await pairExitView({ exchange: u.searchParams.get('exchange'), symbol: u.searchParams.get('symbol') }));
});

/**
 * POST /v1/admin/common-exit-definition/pairs — publish a revision of one pair's override.
 * Body: { exchange, symbol, enabled, plan?, scope: FUTURE_ENTRIES | EXISTING_POSITIONS, expectedVersion, note? }.
 * enabled = true: "Customize this pair" (plan required). enabled = false: "Use global defaults".
 */
export const POST = route(async (req, { correlationId }) => {
  const { user } = await requireAdmin(req);
  const result = await publishPair(user.id, await readJson(req), correlationId);
  return json(correlationId, result, 201);
});
