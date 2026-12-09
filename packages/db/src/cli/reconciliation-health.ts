/**
 * Live reconciliation health (read-only; sends nothing, changes nothing).
 *
 *   npm run ops:reconciliation-health                      # all Live connections
 *   npm run ops:reconciliation-health -- --owner <userId>  # one investor
 *   npm run ops:reconciliation-health -- --json
 *
 * Per connection: last successful REST sync age, private-stream state, and whether TrendPilot's
 * open Live quantities agree with the exchange mirror; then anomalies (unlinked / zero-contract
 * OPEN positions, stale intents, repeated close rejections, duplicate client IDs, DEAD Live jobs,
 * long FILLS_PENDING). Thresholds: RECONCILIATION_THRESHOLDS in live/reconciliationHealth.ts.
 * Exit code 1 when any ERROR is found (usable from cron/monitoring).
 */
import { createDb } from '../client';
import { loadRootEnv, requireEnv } from '../env';
import { assessLiveReconciliation, reconciliationIssueText } from '../live/reconciliationHealth';

loadRootEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const h = createDb(requireEnv('DATABASE_URL'), 1);
let errors = 0;
try {
  const r = await assessLiveReconciliation(h.db, new Date(), { ownerId: arg('owner') });
  errors = r.issues.filter((i) => i.level === 'ERROR').length;
  if (process.argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`Live reconciliation health at ${r.checkedAt}`);
    console.table(r.connections.map((c) => ({ exchange: c.exchange, owner: c.ownerEmail, status: c.status, syncAgeS: c.syncAgeSeconds, stream: c.stream ? `${c.stream.state}/${c.stream.auth} silent ${c.stream.silentSeconds ?? '?'}s` : '-', syncError: c.lastSyncError ?? '' })));
    console.log(r.issues.length ? `${r.issues.length} issue(s):` : 'No issues.');
    for (const i of r.issues) console.log(`  [${i.level}] ${reconciliationIssueText(i)}`);
  }
} finally {
  await h.close();
}
process.exit(errors ? 1 : 0);
