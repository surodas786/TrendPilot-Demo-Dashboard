/**
 * Operator recovery for Live Bitunix positions the exchange reconciliation cannot settle on its own
 * (unlinked positions, OPEN with 0 contracts). Account-scoped. DRY-RUN BY DEFAULT.
 *
 *   npm run ops:position-recovery -- --account <paperAccountId> [--position <positionId>] [--json]
 *   npm run ops:position-recovery -- --account <paperAccountId> [--position <positionId>] --apply --yes
 *
 * Dry run: read-only (TrendPilot records + the investor's Bitunix account via the read-only
 * transport). Prints the plan: per position the evidence, the actions, the expected state after,
 * and blockers; then the exchange account (open legs, exposure no TrendPilot position manages,
 * pending orders, pending TP/SL, duplicated client IDs) — reported, never changed.
 * Apply: re-plans from fresh data and applies only unblocked actions; idempotent; audited
 * (POSITION_RECOVERY). Never sends, cancels or changes an exchange order.
 */
import { createDb } from '../client';
import { loadRootEnv, requireEnv } from '../env';
import { eq, and } from 'drizzle-orm';
import { exchangeConnections, paperAccounts } from '../schema';
import { bitunixRequesterFor } from '../live/bitunixConnection';
import { applyBitunixRecovery, planBitunixRecovery, type AccountRecoveryReport } from '../live/positionRecovery';

loadRootEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const account = arg('account');
const position = arg('position');
const apply = process.argv.includes('--apply');
if (!account) {
  console.error('Usage: ops:position-recovery -- --account <paperAccountId> [--position <positionId>] [--apply --yes] [--json]');
  process.exit(2);
}
if (apply && !process.argv.includes('--yes')) {
  console.error('Add --yes to apply. Run without --apply first and review the plan.');
  process.exit(2);
}

function print(r: AccountRecoveryReport) {
  console.log(`Account ${r.paperAccountId} (${r.ownerEmail}), Bitunix connection ${r.connectionId}, checked ${r.checkedAt}`);
  if (!r.positions.length) console.log('No open Live positions in scope.');
  for (const p of r.positions) {
    console.log(`\n== Position ${p.positionId} ${p.symbol} ${p.side} opened ${p.openedAt} — ${p.problem}`);
    console.log('   before:', JSON.stringify(p.before));
    for (const e of p.evidence) console.log(`   evidence: ${e}`);
    for (const a of p.actions) console.log(`   action ${a.kind}: ${a.detail}${a.fill ? `\n      fill ${JSON.stringify(a.fill)}` : ''}`);
    console.log('   after: ', JSON.stringify(p.after));
    if (p.blockers.length) console.log(`   BLOCKED: ${p.blockers.join('; ')}`);
  }
  console.log('\n== Bitunix account (reported only; nothing is changed)');
  console.table(r.exchange.openLegs);
  console.log('Exposure no open TrendPilot position manages:', r.exchange.unattributedExposure.length ? '' : 'none');
  if (r.exchange.unattributedExposure.length) console.table(r.exchange.unattributedExposure);
  console.log('Pending orders:', r.exchange.pendingOrders.length ? '' : 'none');
  if (r.exchange.pendingOrders.length) console.table(r.exchange.pendingOrders);
  console.log('Pending TP/SL:', r.exchange.pendingTpsl.length ? '' : 'none');
  if (r.exchange.pendingTpsl.length) console.table(r.exchange.pendingTpsl);
  console.log('TrendPilot client IDs executed more than once:', r.exchange.duplicateClientOrders.length ? '' : 'none');
  for (const d of r.exchange.duplicateClientOrders) console.log(`   ${d.clientId} ${d.symbol ?? ''}: ${d.orderIds.join(', ')}`);
  if (r.exchange.readErrors.length) console.log('Read errors:', r.exchange.readErrors.join('; '));
}

const h = createDb(requireEnv('DATABASE_URL'), 1);
try {
  const [acct] = await h.db.select().from(paperAccounts).where(eq(paperAccounts.id, account));
  if (!acct) throw new Error(`No account ${account}.`);
  const [conn] = await h.db.select().from(exchangeConnections).where(and(eq(exchangeConnections.ownerId, acct.ownerId), eq(exchangeConnections.exchange, 'BITUNIX')));
  if (!conn) throw new Error('No Bitunix connection for this account.');
  const r = bitunixRequesterFor(conn);
  if (!apply) {
    const plan = await planBitunixRecovery(h.db, r, { paperAccountId: account, positionId: position });
    if (process.argv.includes('--json')) console.log(JSON.stringify(plan, null, 2));
    else print(plan);
    console.log('\nDRY RUN: nothing was changed. Re-run with --apply --yes to apply the unblocked actions.');
  } else {
    const { plan, results } = await applyBitunixRecovery(h.db, r, { paperAccountId: account, positionId: position }, { userId: null, correlationId: `ops-position-recovery-${Date.now()}` });
    if (process.argv.includes('--json')) console.log(JSON.stringify({ plan, results }, null, 2));
    else {
      print(plan);
      console.log('\n== Applied');
      for (const x of results) console.log(`   ${x.positionId}: ${x.outcome} — ${x.note}${x.sync?.length ? `\n      sync: ${JSON.stringify(x.sync)}` : ''}`);
    }
  }
} finally {
  await h.close();
}
