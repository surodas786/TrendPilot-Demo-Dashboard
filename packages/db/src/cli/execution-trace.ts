/**
 * READ-ONLY trace of how ONE Live position's entry and take-profit targets were executed: the
 * maker-execution settings that were resolved (order block now, snapshot saved with the intent and
 * position, the execution decision recorded at submission), the platform flag and capabilities, the
 * deployed worker revision and its own flags (from its heartbeat), every TrendPilot order record
 * (entry_executions, venue_orders, fills with fee source and maker/taker), the take-profit job, and
 * — with the investor's stored key, GET requests only — Bitunix's own records: the entry order and
 * its trades (fee, roleType), open orders, order history and TP/SL orders for the symbol.
 *
 *   npm run ops:execution-trace -- --investor "Surodas" --symbol XAGUSDT --opened 2026-11-30T17:55:09Z
 *   npm run ops:execution-trace -- --position <position uuid> [--no-exchange]
 *
 * Database: one READ ONLY transaction. Bitunix: GET endpoints only; nothing is placed, changed or
 * cancelled, and no reconciliation is run. Keys, secrets and signatures are never printed.
 */
import { and, desc, eq, gte, ilike, inArray, lte, or, sql } from 'drizzle-orm';
import { createDb } from '../client';
import { loadRootEnv, requireEnv } from '../env';
import { entryExecutions, exchangeConnections, fills, instruments, jobs, liveControl, orderBlocks, orderIntents, paperAccounts, positions, positionTargets, serviceHeartbeats, users, venueOrders } from '../schema';
import { readHistoryTrades, readPendingPositions, readPendingTpsl } from '../live/bitunixAccount';
import { bitunixRequesterFor } from '../live/bitunixConnection';
import { capabilityStateOf } from '../live/liveMode';
import { limitTakeProfitFlag, makerExecutionFlag, makerSupportFor } from '../live/makerAvailability';
import { MAKER_ENTRY_CAPABILITIES, MAKER_TP_CAPABILITIES } from '../live/capabilities';
import { codeRevision } from '../revision';
import { entryOutcomeOf, takeProfitTargetView, venueOrderDto } from '../live/makerReadModels';

loadRootEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const positionArg = arg('position');
const investor = arg('investor');
const symbolArg = arg('symbol')?.toUpperCase();
const opened = arg('opened') ? new Date(arg('opened')!) : null;
if (!positionArg && !(investor && symbolArg)) {
  console.error('usage: npm run ops:execution-trace -- --position <uuid>\n       npm run ops:execution-trace -- --investor <name or email> --symbol XAGUSDT [--opened <UTC ISO>]');
  process.exit(2);
}
const tz = 'Asia/Dhaka';
const local = (d: Date | string | null | undefined) => (d ? `${new Date(d).toISOString()} (${new Date(d).toLocaleString('en-GB', { timeZone: tz })} BDT)` : null);
const show = (title: string, v: unknown) => console.log(`\n## ${title}\n${JSON.stringify(v, (_k, x) => (x instanceof Date ? local(x) : x), 2)}`);

const h = createDb(requireEnv('DATABASE_URL'), 1);
try {
  const ctx = await h.db.transaction(
    async (tx) => {
      let candidates: (typeof positions.$inferSelect)[] = [];
      if (positionArg) candidates = await tx.select().from(positions).where(eq(positions.id, positionArg));
      else {
        const owners = await tx.select().from(users).where(or(ilike(users.name, `%${investor}%`), ilike(users.email, `%${investor}%`)));
        const insts = await tx.select().from(instruments).where(or(eq(instruments.symbol, symbolArg!), eq(instruments.exchangeSymbol, symbolArg!)));
        if (owners.length && insts.length)
          candidates = await tx
            .select()
            .from(positions)
            .where(
              and(
                inArray(positions.ownerId, owners.map((o) => o.id)),
                inArray(positions.instrumentId, insts.map((i) => i.id)),
                ...(opened ? [gte(positions.openedAt, new Date(opened.getTime() - 10 * 60_000)), lte(positions.openedAt, new Date(opened.getTime() + 10 * 60_000))] : [])
              )
            )
            .orderBy(desc(positions.openedAt))
            .limit(5);
      }
      if (!candidates.length) return null;
      const p = candidates[0]!;
      const [owner] = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, p.ownerId));
      const [inst] = await tx.select().from(instruments).where(eq(instruments.id, p.instrumentId));
      const [acct] = await tx.select().from(paperAccounts).where(eq(paperAccounts.id, p.paperAccountId));
      const [intent] = await tx.select().from(orderIntents).where(eq(orderIntents.id, p.openIntentId));
      const [block] = await tx.select().from(orderBlocks).where(eq(orderBlocks.id, p.orderBlockId));
      const [conn] = await tx.select().from(exchangeConnections).where(and(eq(exchangeConnections.ownerId, p.ownerId), eq(exchangeConnections.exchange, acct?.exchange ?? 'BITUNIX')));
      const [control] = await tx.select().from(liveControl).limit(1);
      const [ex] = await tx.select().from(entryExecutions).where(eq(entryExecutions.intentId, p.openIntentId));
      const orders = await tx.select().from(venueOrders).where(or(eq(venueOrders.positionId, p.id), eq(venueOrders.intentId, p.openIntentId))).orderBy(venueOrders.createdAt);
      const fillRows = await tx.select().from(fills).where(eq(fills.intentId, p.openIntentId));
      const targets = await tx.select().from(positionTargets).where(eq(positionTargets.positionId, p.id)).orderBy(positionTargets.ordinal);
      const closes = await tx.select().from(orderIntents).where(and(eq(orderIntents.positionId, p.id), eq(orderIntents.kind, 'CLOSE'))).orderBy(orderIntents.createdAt);
      const jobRows = await tx
        .select()
        .from(jobs)
        .where(or(sql`${jobs.dedupeKey} LIKE ${'%' + p.id + '%'}`, sql`${jobs.dedupeKey} LIKE ${'%' + p.openIntentId + '%'}`))
        .orderBy(jobs.createdAt);
      const beats = await tx.select().from(serviceHeartbeats).orderBy(desc(serviceHeartbeats.lastSeenAt)).limit(6);
      const migrations = await tx.execute(sql`SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 3`).catch(() => ({ rows: [] as unknown[] }));
      return { candidates, p, owner, inst, acct, intent, block, conn, control, ex, orders, fillRows, targets, closes, jobRows, beats, migrations: migrations.rows };
    },
    { accessMode: 'read only' }
  );
  if (!ctx) {
    console.log('No matching position.');
    process.exit(1);
  }
  const { candidates, p, owner, inst, acct, intent, block, conn, control, ex, orders, fillRows, targets, closes, jobRows, beats, migrations } = ctx;
  console.log(`Execution trace (read-only) · position ${p.id} · ${local(new Date())}`);
  if (candidates.length > 1) show('Other matching positions (newest first; the first is traced)', candidates.map((c) => ({ id: c.id, side: c.side, status: c.status, openedAt: c.openedAt })));

  show('Deployment as seen from this checkout and the running worker', {
    checkoutRevision: codeRevision(process.env),
    thisProcessEnv: { MAKER_EXECUTION: makerExecutionFlag(process.env) ? 'on' : 'off (or unset)', LIMIT_TAKE_PROFIT: limitTakeProfitFlag(process.env) ? 'on' : 'off (or unset)', LIVE_ORDER_TRANSPORT: process.env.LIVE_ORDER_TRANSPORT ?? 'unset' },
    workerHeartbeats: beats.map((b) => ({ service: b.service, instance: b.instance, revision: (b.detail as { revision?: string })?.revision ?? null, flags: (b.detail as { flags?: unknown })?.flags ?? 'not reported (worker revision predates flag reporting)', lastSeenAt: b.lastSeenAt, stoppedAt: b.stoppedAt })),
    latestMigrations: migrations
  });

  const capabilities = control ? capabilityStateOf(control) : undefined;
  const support = makerSupportFor({ exchange: acct?.exchange ?? 'UNKNOWN', mode: p.mode as 'PAPER' | 'LIVE', positionMode: conn?.positionMode ?? null, capabilities, env: process.env });
  show('Maker capabilities (Admin → Live Trading) and availability now (with THIS process env)', {
    entryCapabilities: Object.fromEntries(MAKER_ENTRY_CAPABILITIES.map((c) => [c, (capabilities as Record<string, unknown> | undefined)?.[c] ?? 'PENDING'])),
    takeProfitCapabilities: Object.fromEntries(MAKER_TP_CAPABILITIES.map((c) => [c, (capabilities as Record<string, unknown> | undefined)?.[c] ?? 'PENDING'])),
    connection: conn ? { id: conn.id, status: conn.status, positionMode: conn.positionMode, entriesHalted: conn.entriesHalted } : null,
    availability: support
  });

  const snapExec = (intent?.settingsSnapshot as { block?: { execution?: unknown } } | null)?.block?.execution;
  show('Execution settings', {
    orderBlockNow: block?.execution ?? null,
    savedWithIntent: snapExec ?? null,
    savedWithPosition: (p.settingsSnapshot as { block?: { execution?: unknown } } | null)?.block?.execution ?? null,
    executionDecisionAtSubmit: intent?.executionDecision ?? 'not recorded (submitted by a revision before execution_decision existed)',
    lastReconcileNote: intent?.lastReconcileNote ?? null
  });

  show('Position', { owner: owner ? `${owner.name} <${owner.email}>` : p.ownerId, instrument: inst ? `${inst.exchange} ${inst.exchangeSymbol}` : p.instrumentId, mode: p.mode, side: p.side, status: p.status, contracts: p.contracts, avgEntryPrice: p.avgEntryPrice, stop: { price: p.stopPrice, contracts: p.stopContracts, protection: p.protectionStatus, ref: p.stopOrderRef }, exchangePositionRef: p.exchangePositionRef, openedAt: p.openedAt, feesUsdt: p.feesUsdt });
  show('Opening intent', intent ? { id: intent.id, clientOrderId: intent.clientOrderId, exchangeOrderId: intent.exchangeOrderId, state: intent.state, stateReason: intent.stateReason, contracts: intent.contracts, expectedPrice: intent.expectedPrice, createdAt: intent.createdAt, submittedAt: intent.submittedAt, resolvedAt: intent.resolvedAt, venueRequest: intent.venueRequest, venueResponse: intent.venueResponse } : null);
  show('Maker entry (entry_executions)', ex ?? 'none — no maker-first entry was started for this intent');
  show('Fills booked (fee source and maker/taker; null source = booked before 0041)', fillRows.map((f) => ({ id: f.exchangeFillId, contracts: f.contracts, price: f.price, fee: f.fee, feeSource: f.feeSource, maker: f.makerContracts, taker: f.takerContracts, unknown: f.unknownLiquidityContracts, filledAt: f.filledAt })));
  show(
    'Entry outcome (as the investor page now shows it)',
    entryOutcomeOf({
      mode: p.mode,
      requested: snapExec === undefined ? null : (snapExec as { entry?: { mode?: string } } | null)?.entry?.mode === 'MAKER_FIRST' ? 'MAKER_FIRST' : 'MARKET',
      decision: intent?.executionDecision as { used?: string; reason?: string | null } | null,
      legacyNote: intent?.lastReconcileNote ?? null,
      maker: ex ? { limitFilled: ex.limitFilledContracts, fallbackFilled: ex.fallbackFilledContracts } : null,
      fills: fillRows.map((f) => ({ fee: f.fee, feeSource: f.feeSource, maker: f.makerContracts, taker: f.takerContracts, unknown: f.unknownLiquidityContracts, contracts: f.contracts }))
    })
  );
  const dtos = orders.map(venueOrderDto);
  show('TrendPilot order records (venue_orders: entry limit, fallback, TP legs)', dtos.length ? dtos : 'none — TrendPilot never created a limit or fallback order record for this position');
  show(
    'Take-profit targets',
    targets.map((t) => ({ ordinal: t.ordinal, levelId: t.levelId, trigger: t.triggerPrice, planned: t.plannedContracts, filled: t.filledContracts, status: t.status, triggerRule: t.triggerRule, armedAt: t.armedAt, execution: t.execution, executionNote: t.executionNote, ...takeProfitTargetView(t, dtos.filter((o) => o.targetLevelId === t.levelId)) }))
  );
  show('Close orders of this position', closes.map((c) => ({ id: c.id, clientOrderId: c.clientOrderId, exchangeOrderId: c.exchangeOrderId, exitReason: c.exitReason, state: c.state, contracts: c.contracts, filled: c.filledContracts, createdAt: c.createdAt })));
  show('Jobs for this position / intent (entry.maker, tp.limit, submit, close)', jobRows.map((j) => ({ kind: j.kind, dedupeKey: j.dedupeKey, status: j.status, attempts: `${j.attempts}/${j.maxAttempts}`, lastError: j.lastError, runAfter: j.runAfter, completedAt: j.completedAt })));

  if (!conn || acct?.exchange !== 'BITUNIX') {
    console.log('\nNot a Bitunix connection: no exchange query.');
    process.exit(0);
  }
  if (process.argv.includes('--no-exchange')) {
    console.log('\n--no-exchange: Bitunix was not queried.');
    process.exit(0);
  }
  // Bitunix: GET only, with the investor's stored key.
  const r = bitunixRequesterFor(conn);
  const symbol = inst!.exchangeSymbol;
  const safe = async <T>(label: string, f: () => Promise<T>): Promise<T | { error: string }> => {
    try {
      return await f();
    } catch (e) {
      return { error: `${label}: ${(e as Error).name} ${(e as Error).message}` };
    }
  };
  const pick = (o: Record<string, unknown>) => ({
    orderId: o.orderId, clientId: o.clientId, side: o.side, tradeSide: o.tradeSide, positionId: o.positionId, orderType: o.orderType, effect: o.effect, price: o.price, qty: o.qty, tradeQty: o.tradeQty, avgPrice: o.avgPrice, fee: o.fee, status: o.status, reduceOnly: o.reduceOnly, ctime: o.ctime ? new Date(Number(o.ctime)).toISOString() : null
  });
  const rowsOf = (d: unknown): Record<string, unknown>[] => (Array.isArray(d) ? d : d && typeof d === 'object' ? (((d as Record<string, unknown>).orderList ?? (d as Record<string, unknown>).list ?? []) as Record<string, unknown>[]) : []);
  if (intent) {
    const detail = await safe('get_order_detail', () => r.get<Record<string, unknown>>('/api/v1/futures/trade/get_order_detail', { clientId: intent.clientOrderId }));
    show(`Bitunix entry order (get_order_detail clientId ${intent.clientOrderId})`, detail && !('error' in (detail as object)) ? pick(detail as Record<string, unknown>) : detail);
    const orderId = intent.exchangeOrderId ?? (detail && typeof detail === 'object' && 'orderId' in detail ? String((detail as { orderId: unknown }).orderId) : null);
    if (orderId)
      show(
        `Bitunix trades of the entry order ${orderId} (fee and roleType as reported)`,
        await safe('get_history_trades', async () => (await readHistoryTrades(r, { orderId }, { maxPages: 5 })).items.filter((t) => t.orderId === orderId).map((t) => ({ tradeId: t.tradeId, qty: t.qty, price: t.price, fee: t.fee, roleType: t.roleType, ctime: t.ctimeMs ? new Date(t.ctimeMs).toISOString() : null })))
      );
  }
  for (const o of orders.filter((x) => x.exchangeOrderId || x.clientOrderId))
    show(`Bitunix record of TrendPilot order ${o.purpose} ${o.targetLevelId ?? ''} (clientId ${o.clientOrderId})`, await safe('get_order_detail', async () => pick(await r.get<Record<string, unknown>>('/api/v1/futures/trade/get_order_detail', { clientId: o.clientOrderId }))));
  const pending = await safe('get_pending_orders', () => r.get<unknown>('/api/v1/futures/trade/get_pending_orders', { symbol }));
  const pendingRows = 'error' in (pending as object) ? pending : rowsOf(pending).map(pick);
  show(`Bitunix OPEN orders ${symbol} (any limit close resting for this position appears here)`, pendingRows);
  const hist = await safe('get_history_orders', () => r.get<unknown>('/api/v1/futures/trade/get_history_orders', { symbol, startTime: String(p.openedAt.getTime() - 10 * 60_000) }));
  show(`Bitunix order HISTORY ${symbol} since 10 min before entry`, 'error' in (hist as object) ? hist : rowsOf(hist).map(pick));
  show(`Bitunix TP/SL orders ${symbol}`, await safe('tpsl/get_pending_orders', async () => (await readPendingTpsl(r)).items.filter((t) => t.symbol === symbol)));
  show(`Bitunix open positions ${symbol}`, await safe('get_pending_positions', async () => (await readPendingPositions(r, { symbol })).items));
} finally {
  await h.close();
}
