/**
 * Read-only incident report: why Live entries stopped on each investor's exchange connection.
 *
 *   npm run ops:halt-incidents                     # last 14 days, every connection
 *   npm run ops:halt-incidents -- --days 30 --email investor@example.com
 *
 * Database only, in one READ ONLY transaction; nothing is sent to an exchange, changed or replayed.
 * Times are shown in UTC and Asia/Dhaka.
 *
 * For every halt (audit LIVE_ENTRIES_HALT) it prints the investor, exchange, connection and Live
 * account, origin (OPERATOR / INVESTOR / SYSTEM), reason, the order behind it (state, seconds from
 * submission to resolution, last reconciliation note), the last successful entry before it, the
 * first signal it blocked and how many, and how it ended (automatic recovery, operator resume, or
 * still halted). Then the current state per connection, and running service revisions / migrations.
 *
 * Recurrence check after the 29 Nov 2026 fix: SYSTEM halts with kind UNCERTAIN_ORDER should no
 * longer appear for orders Bitunix accepted, and every AUTO halt should end with
 * LIVE_ENTRIES_AUTO_RESUME within a couple of sync cycles once its order is resolved.
 */
import { sql } from 'drizzle-orm';
import { createDb } from '../client';
import { loadRootEnv, requireEnv } from '../env';

loadRootEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const days = Math.max(1, Math.min(365, Number(arg('days') ?? 14)));
const email = arg('email')?.toLowerCase() ?? null;
type Row = Record<string, unknown>;
const print = (title: string, rows: Row[]) => {
  console.log(`\n## ${title} (${rows.length})`);
  if (rows.length) console.table(rows);
};
const both = (col: string) => sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') || ' UTC / ' || to_char(${col} AT TIME ZONE 'Asia/Dhaka', 'MM-DD HH24:MI') || ' Dhaka'`);

console.log(`Halt incidents · last ${days} day(s)${email ? ` · ${email}` : ''} · read-only`);
const h = createDb(requireEnv('DATABASE_URL'), 1);
try {
  await h.db.transaction(
    async (tx) => {
      const q = async (s: ReturnType<typeof sql>) => (await tx.execute(s)).rows as Row[];
      const who = email ? sql`AND lower(u.email) = ${email}` : sql``;

      print(
        'Running services (heartbeat revision)',
        await q(sql`SELECT service, instance, coalesce(detail->>'revision', '(not reported)') AS revision, ${both('started_at')} AS started, ${both('last_seen_at')} AS last_seen, stopped_at IS NOT NULL AS stopped FROM service_heartbeats ORDER BY last_seen_at DESC LIMIT 8`)
      );
      print('Latest applied migrations (0038 = halt origin / recovery)', await q(sql`SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 3`).catch(() => []));

      const hasRecovery = (await q(sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'exchange_connections' AND column_name = 'halt_recovery'`)).length > 0;
      print(
        'Current state per connection',
        await q(sql`
          SELECT u.email, c.exchange, c.id AS connection_id,
                 (SELECT string_agg(a.id::text, ',') FROM paper_accounts a WHERE a.owner_id = c.owner_id AND a.mode = 'LIVE' AND a.exchange = c.exchange) AS live_account_id,
                 c.status, c.position_mode, c.approved_at IS NOT NULL AS approved, c.live_enabled, c.entries_halted, c.halt_reason,
                 ${hasRecovery ? sql.raw('c.halt_origin, c.halt_recovery, c.halt_recovery_note,') : sql.raw("NULL AS halt_origin, NULL AS halt_recovery, '(migration 0038 not applied)' AS halt_recovery_note,")}
                 ${both('c.halted_at')} AS halted_at, ${both('c.last_sync_ok_at')} AS last_sync_ok, left(c.last_sync_error, 80) AS sync_error, jsonb_array_length(c.drift) AS drift
          FROM exchange_connections c JOIN users u ON u.id = c.owner_id
          WHERE c.status <> 'REVOKED' ${who}
          ORDER BY u.email, c.exchange`)
      );

      const incidents = await q(sql`
        WITH halts AS (
          SELECT a.id, a.created_at, a.target_id::uuid AS connection_id, a.actor_user_id, a.metadata->>'reason' AS reason, a.metadata->>'origin' AS origin_recorded,
                 lead(a.created_at) OVER (PARTITION BY a.target_id ORDER BY a.created_at) AS next_halt_at
          FROM audit_events a
          WHERE a.action = 'LIVE_ENTRIES_HALT' AND a.target_type = 'exchange_connection' AND a.created_at > now() - make_interval(days => ${days})
        )
        SELECT h.created_at AS halted_raw, u.email, c.exchange, c.id AS connection_id, c.owner_id,
               (SELECT a.id FROM paper_accounts a WHERE a.owner_id = c.owner_id AND a.mode = 'LIVE' AND a.exchange = c.exchange LIMIT 1) AS account_id,
               ${both('h.created_at')} AS halted_at,
               coalesce(h.origin_recorded, CASE WHEN h.reason LIKE 'OPERATOR %' THEN 'OPERATOR' WHEN h.reason LIKE 'INVESTOR %' THEN 'INVESTOR' WHEN h.actor_user_id IS NULL THEN 'SYSTEM' ELSE 'OPERATOR' END) AS origin,
               h.reason,
               r.action AS ended_by, r.created_at AS resumed_raw, ${both('r.created_at')} AS resumed_at, coalesce(r.metadata->>'note', '') AS resume_note
        FROM halts h
        JOIN exchange_connections c ON c.id = h.connection_id
        JOIN users u ON u.id = c.owner_id
        LEFT JOIN LATERAL (
          SELECT x.action, x.created_at, x.metadata FROM audit_events x
          WHERE x.target_id = h.connection_id::text AND x.action IN ('ADMIN_LIVE_ENTRIES_RESUME', 'LIVE_ENTRIES_AUTO_RESUME') AND x.created_at > h.created_at
          ORDER BY x.created_at LIMIT 1
        ) r ON true
        WHERE true ${who}
        ORDER BY h.created_at`);

      const rows: Row[] = [];
      for (const i of incidents) {
        const ref = /^(?:UNCERTAIN_ORDER|PROTECTION_FAILURE|POSITION_MODE) ([0-9a-f]{32})/.exec(String(i.reason ?? ''))?.[1] ?? null;
        const [order] = ref
          ? await q(sql`SELECT state, state_reason, round(extract(epoch FROM (resolved_at - submitted_at))::numeric, 1) AS confirm_s, left(last_reconcile_note, 140) AS note FROM order_intents WHERE client_order_id = ${ref}`)
          : [];
        const until = (i.resumed_raw as Date | null) ?? new Date();
        const [lastOk] = await q(sql`
          SELECT ${both('o.resolved_at')} AS at FROM order_intents o
          WHERE o.paper_account_id = ${i.account_id as string} AND o.kind = 'OPEN' AND o.state = 'FILLED' AND o.resolved_at < ${i.halted_raw as Date}
          ORDER BY o.resolved_at DESC LIMIT 1`).catch(() => []);
        const blocked = await q(sql`
          SELECT ${both('d.evaluated_at')} AS at, d.order_block_id FROM signal_decisions d
          JOIN order_blocks b ON b.id = d.order_block_id JOIN instruments ins ON ins.id = b.instrument_id
          WHERE d.owner_id = ${i.owner_id as string} AND ins.exchange = ${i.exchange as string} AND d.step = 'ENTRY_V1' AND d.status = 'SKIPPED'
            AND d.reason = 'LIVE_NOT_ELIGIBLE' AND d.detail->'liveBlockers' ? 'LIVE_ACCOUNT_HALTED'
            AND d.evaluated_at >= ${i.halted_raw as Date} AND d.evaluated_at < ${until}
          ORDER BY d.evaluated_at`);
        rows.push({
          investor: i.email,
          exchange: i.exchange,
          connection: i.connection_id,
          account: i.account_id ?? '—',
          halted: i.halted_at,
          origin: i.origin,
          reason: i.reason,
          order: order ? `${order.state}${order.state_reason ? ` (${String(order.state_reason).slice(0, 40)})` : ''} confirm ${order.confirm_s ?? '?'} s` : ref ? 'not found' : '—',
          last_successful_entry: lastOk?.at ?? '—',
          first_blocked_signal: blocked[0]?.at ?? '—',
          signals_blocked: blocked.length,
          recovery: i.ended_by === 'LIVE_ENTRIES_AUTO_RESUME' ? `AUTO ${i.resumed_at}` : i.ended_by ? `OPERATOR ${i.resumed_at} "${String(i.resume_note).slice(0, 40)}"` : 'still halted'
        });
        if (order?.note) console.log(`  ${String(i.halted_at)} ${ref}: ${String(order.note)}`);
      }
      print('Halts (one row per LIVE_ENTRIES_HALT)', rows);

      print(
        'Recurrence: SYSTEM halts per connection and UTC day',
        await q(sql`
          SELECT to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day_utc, u.email, c.exchange, split_part(a.metadata->>'reason', ' ', 1) AS kind, count(*) AS halts
          FROM audit_events a JOIN exchange_connections c ON c.id::text = a.target_id JOIN users u ON u.id = c.owner_id
          WHERE a.action = 'LIVE_ENTRIES_HALT' AND a.actor_user_id IS NULL AND a.created_at > now() - make_interval(days => ${days}) ${who}
          GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3`)
      );
    },
    { accessMode: 'read only' }
  );
} finally {
  await h.close();
}
