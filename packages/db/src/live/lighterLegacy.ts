import { sql } from 'drizzle-orm';
import type { Executor } from '../client';

/**
 * Lighter support was removed (15 Dec 2026, migration 0049). Lighter rows stay as read-only history.
 * This module only READS: it tells whether any Lighter exposure or active Lighter configuration is
 * left. Exposure (an open position, an unresolved order, an unconfirmed send) blocks the removal:
 * nothing in this build monitors or manages Lighter any more. It never prints credentials (it does
 * not read the sealed columns at all).
 */
export interface LighterExposure {
  openPositions: { positionId: string; ownerId: string; symbol: string; mode: string; side: string; contracts: string; openedAt: string }[];
  unresolvedIntents: { intentId: string; ownerId: string; symbol: string; mode: string; state: string; createdAt: string }[];
  unconfirmedSends: number;
  active: { connections: number; investorsWithConnection: number; investorsLighterOnly: number; activeOrderBlocks: number; enabledRouteTargets: number; tradableInstruments: number };
  history: { accounts: number; positions: number; intents: number; sends: number; removalBackups: number; removalAuditEvents: number };
  /** True when exposure exists: the removal must not proceed (migration 0049 refuses). */
  blocking: boolean;
  summary: string;
}

const n = (v: unknown) => Number(v ?? 0);

async function tableExists(db: Executor, name: string): Promise<boolean> {
  const r = await db.execute<{ t: string | null }>(sql`SELECT to_regclass(${`public.${name}`})::text AS t`);
  return !!r.rows[0]?.t;
}

export async function lighterExposure(db: Executor): Promise<LighterExposure> {
  const open = await db.execute<{ id: string; owner_id: string; symbol: string; mode: string; side: string; contracts: string; opened_at: Date }>(sql`
    SELECT p.id, p.owner_id, i.symbol, p.mode, p.side, p.contracts::text AS contracts, p.opened_at
      FROM positions p JOIN paper_accounts a ON a.id = p.paper_account_id JOIN instruments i ON i.id = p.instrument_id
     WHERE p.status = 'OPEN' AND (a.exchange = 'LIGHTER' OR i.exchange = 'LIGHTER') ORDER BY p.opened_at`);
  const intents = await db.execute<{ id: string; owner_id: string; symbol: string; mode: string; state: string; created_at: Date }>(sql`
    SELECT o.id, o.owner_id, i.symbol, o.mode, o.state, o.created_at
      FROM order_intents o JOIN paper_accounts a ON a.id = o.paper_account_id JOIN instruments i ON i.id = o.instrument_id
     WHERE o.state IN ('INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN') AND (a.exchange = 'LIGHTER' OR i.exchange = 'LIGHTER') ORDER BY o.created_at`);
  const hasTxs = await tableExists(db, 'lighter_txs');
  const sends = hasTxs ? (await db.execute<{ unconfirmed: string; total: string }>(sql`SELECT count(*) FILTER (WHERE state IN ('SENDING', 'UNKNOWN')) AS unconfirmed, count(*) AS total FROM lighter_txs`)).rows[0] : { unconfirmed: '0', total: '0' };
  const hasBackup = await tableExists(db, 'legacy_lighter_removal');
  const [a] = (
    await db.execute<Record<string, string>>(sql`
    SELECT
      (SELECT count(*) FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED') AS connections,
      (SELECT count(DISTINCT owner_id) FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED') AS investors,
      (SELECT count(DISTINCT c.owner_id) FROM exchange_connections c WHERE c.exchange = 'LIGHTER' AND c.status <> 'REVOKED'
          AND NOT EXISTS (SELECT 1 FROM exchange_connections o WHERE o.owner_id = c.owner_id AND o.exchange <> 'LIGHTER' AND o.status <> 'REVOKED')) AS lighter_only,
      (SELECT count(*) FROM order_blocks b JOIN instruments i ON i.id = b.instrument_id WHERE i.exchange = 'LIGHTER' AND b.status = 'ACTIVE') AS blocks,
      (SELECT count(*) FROM signal_route_targets WHERE exchange = 'LIGHTER' AND enabled) AS targets,
      (SELECT count(*) FROM instruments WHERE exchange = 'LIGHTER' AND (status = 'PUBLISHED' OR live_allowed)) AS instruments,
      (SELECT count(*) FROM paper_accounts WHERE exchange = 'LIGHTER') AS h_accounts,
      (SELECT count(*) FROM positions p JOIN paper_accounts a ON a.id = p.paper_account_id WHERE a.exchange = 'LIGHTER') AS h_positions,
      (SELECT count(*) FROM order_intents o JOIN paper_accounts a ON a.id = o.paper_account_id WHERE a.exchange = 'LIGHTER') AS h_intents,
      (SELECT count(*) FROM audit_events WHERE action = 'EXCHANGE_SUPPORT_REMOVED' AND target_id = 'LIGHTER') AS h_audit`)
  ).rows;
  const backups = hasBackup ? n((await db.execute<{ c: string }>(sql`SELECT count(*) AS c FROM legacy_lighter_removal`)).rows[0]?.c) : 0;
  const x: Omit<LighterExposure, 'blocking' | 'summary'> = {
    openPositions: open.rows.map((r) => ({ positionId: r.id, ownerId: r.owner_id, symbol: r.symbol, mode: r.mode, side: r.side, contracts: r.contracts, openedAt: new Date(r.opened_at).toISOString() })),
    unresolvedIntents: intents.rows.map((r) => ({ intentId: r.id, ownerId: r.owner_id, symbol: r.symbol, mode: r.mode, state: r.state, createdAt: new Date(r.created_at).toISOString() })),
    unconfirmedSends: n(sends?.unconfirmed),
    active: { connections: n(a?.connections), investorsWithConnection: n(a?.investors), investorsLighterOnly: n(a?.lighter_only), activeOrderBlocks: n(a?.blocks), enabledRouteTargets: n(a?.targets), tradableInstruments: n(a?.instruments) },
    history: { accounts: n(a?.h_accounts), positions: n(a?.h_positions), intents: n(a?.h_intents), sends: n(sends?.total), removalBackups: backups, removalAuditEvents: n(a?.h_audit) }
  };
  const blocking = x.openPositions.length > 0 || x.unresolvedIntents.length > 0 || x.unconfirmedSends > 0;
  const summary = `${x.openPositions.length} open Lighter position(s), ${x.unresolvedIntents.length} unresolved Lighter order(s), ${x.unconfirmedSends} unconfirmed Lighter send(s)`;
  return { ...x, blocking, summary };
}

/** Whether this investor ever used Lighter (a connection in any state, or a Lighter account): their Lighter history is kept read-only. */
export async function hasLegacyLighter(db: Executor, ownerId: string): Promise<boolean> {
  const r = await db.execute<{ x: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM exchange_connections WHERE owner_id = ${ownerId} AND exchange = 'LIGHTER')
        OR EXISTS (SELECT 1 FROM paper_accounts WHERE owner_id = ${ownerId} AND exchange = 'LIGHTER') AS x`);
  return !!r.rows[0]?.x;
}
