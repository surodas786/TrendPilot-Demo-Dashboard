import { getAdxObservation, setAdxObservation } from '@/server/adminCatalog';
import { etag, json, readJson, route } from '@/server/http';
import { requireAdmin } from '@/server/session';

export const dynamic = 'force-dynamic';

/** Admin: the candidate trend-filter observation of a strategy version and its decision comparison. */
export const GET = route<{ id: string }>(async (req, { correlationId, params }) => {
  await requireAdmin(req);
  const r = await getAdxObservation(params.id);
  return json(correlationId, r, 200, { etag: etag(r.config.revision) });
});

/**
 * Admin: turn observation on/off and set the candidate (Fixed or Conditional). Observation never
 * submits, cancels or modifies orders. If-Match (optional) guards against overwriting a concurrent edit.
 */
export const PUT = route<{ id: string }>(async (req, { correlationId, params }) => {
  const { user } = await requireAdmin(req);
  const m = /^"?(\d+)"?$/.exec(req.headers.get('if-match') ?? '');
  const r = await setAdxObservation(user, params.id, await readJson(req), m ? Number(m[1]) : null, correlationId);
  return json(correlationId, r, 200, { etag: etag(r.config.revision) });
});
