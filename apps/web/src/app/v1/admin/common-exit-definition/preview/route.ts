import { json, readJson, route } from '@/server/http';
import { previewApply } from '@/server/commonExit';
import { requireAdmin } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * POST /v1/admin/common-exit-definition/preview — validate a draft plan and dry-run it on linked open
 * positions (nothing is written). Body: { plan } for the global rule (positions whose pair has no
 * enabled override), or { exchange, symbol, enabled, plan? } for one pair's override.
 */
export const POST = route(async (req, { correlationId }) => {
  await requireAdmin(req);
  return json(correlationId, await previewApply(await readJson(req)));
});
