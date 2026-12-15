import Link from 'next/link';
import { FlaskConicalIcon, HourglassIcon, ListChecksIcon, ShieldCheckIcon, ShieldAlertIcon, ZapIcon } from 'lucide-react';
import { connectionFor, getDb, getMyPaperAccount, listMyOrders, listMyPositions } from '@trendpilot/db';
import { PageContainer } from '@/components/layout/PageContainer';
import { EmptyState } from '@/components/ui/EmptyState';
import { StatusPill } from '@/components/ui/StatusPill';
import { ClosePositionButton } from '@/components/trades/ClosePositionButton';
import { ExchangeSyncPanel } from '@/components/trades/ExchangeSyncPanel';
import { manualSyncUnavailable } from '@/server/investorSync';
import { EXIT_LABEL, signedUsdt as signedMoney, TARGET_STATUS_LABEL, TRAILING_STATUS_LABEL, targetSummary, trailingName } from '@/lib/exitLabels';
import { requirePageRole } from '@/server/pageSession';
import { connectableView, ExchangeTabs, ModeTabs, paperExchangeOf, viewCurrency, viewExchangeOf, viewModeOf, liveViewExchanges } from '@/components/ui/ModeTabs';
import { LIGHTER_REMOVED_TEXT } from '@trendpilot/domain';

export const dynamic = 'force-dynamic';

/** The position's own stored mode, never the page's: a Live position is never labelled Paper. */
function ModeBadge({ mode }: { mode: string }) {
  return mode === 'LIVE' ? (
    <StatusPill tone="warn" icon={ZapIcon}>
      Live
    </StatusPill>
  ) : (
    <StatusPill tone="accent" icon={FlaskConicalIcon}>
      Paper
    </StatusPill>
  );
}

const UNRESOLVED_STATES = ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN'];
/** One timestamp per request (server component). */
const requestTime = () => new Date().toISOString();

const money = (v: string, ccy: string) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${ccy}`;

/** UI-04 My Trades: the signed-in investor's own positions and orders only, Paper or Live (separately). */
export default async function MyTradesPage({ searchParams }: { searchParams: Promise<{ mode?: string; exchange?: string }> }) {
  const { user } = await requirePageRole('INVESTOR');
  const sp = await searchParams;
  const mode = viewModeOf(sp.mode);
  const live = mode === 'LIVE';
  // Live is per exchange: its own account, positions, orders and connection.
  // Paper: the MEXC simulator account (USDT). Lighter (USDC): legacy history only, read-only.
  const exchange = live ? viewExchangeOf(sp.exchange) : paperExchangeOf(sp.exchange);
  const ccy = viewCurrency(exchange);
  const connectable = connectableView(exchange);
  const usdt = (v: string) => money(v, ccy);
  const signed = (v: string) => signedMoney(v, ccy);
  const db = getDb();
  const [account, allPositions, allOrders, connection, bitunix, lighterPaper, lighterLive] = await Promise.all([
    getMyPaperAccount(db, user.id, mode, exchange),
    listMyPositions(db, user.id),
    listMyOrders(db, user.id),
    live && connectable ? connectionFor(db, user.id, connectable) : null,
    connectionFor(db, user.id, 'BITUNIX'),
    getMyPaperAccount(db, user.id, 'PAPER', 'LIGHTER'),
    getMyPaperAccount(db, user.id, 'LIVE', 'LIGHTER')
  ]);
  const liveOptions = liveViewExchanges({ bitunix, lighterHistory: !!lighterLive });
  const paperOptions = lighterPaper ? (['MEXC', 'LIGHTER'] as const) : undefined;
  const positions = allPositions.filter((p) => p.mode === mode && p.exchange === exchange);
  const orders = allOrders.filter((o) => o.mode === mode && o.exchange === exchange);
  const showExchanges = live ? liveOptions.length > 1 : !!paperOptions;
  const venue = exchange === 'BITUNIX' ? 'Bitunix' : exchange === 'LIGHTER' ? 'Lighter' : 'MEXC';
  const open = positions.filter((p) => p.status !== 'CLOSED');
  const closed = positions.filter((p) => p.status === 'CLOSED');
  const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: user.timezone, dateStyle: 'medium', timeStyle: 'short' });
  // Bitunix (and legacy Lighter) quantities are base-asset amounts (e.g. 0.026 XAU); MEXC's are contracts.
  const unitOf = (o: { exchange: string; base: string }) => (o.exchange === 'BITUNIX' || o.exchange === 'LIGHTER' ? o.base : 'contracts');
  const unresolved = live
    ? orders
        .filter((o) => UNRESOLVED_STATES.includes(o.state))
        .map((o) => ({
          id: o.id,
          clientOrderId: o.clientOrderId,
          label: `${o.kind} ${o.side} ${o.symbol} · ${o.contracts} ${unitOf(o)}`,
          state: o.state,
          createdAt: o.createdAt,
          lastReconcileAt: o.lastReconcileAt,
          reason: o.lastReconcileNote ?? o.job?.lastError ?? o.stateReason,
          job: o.job ? `${o.job.status}${o.job.status === 'DEAD' || o.job.status === 'PENDING' ? ` after ${o.job.attempts}/${o.job.maxAttempts} attempts` : ''}` : null,
          exchangeOrderId: o.exchangeOrderId
        }))
    : [];

  return (
    <PageContainer
      title="My Trades"
      description={`${live ? 'Live' : 'Paper'} positions opened from shared signals with your own settings, each with its attached stop loss.`}
      scope={
        live
          ? `${user.name} · My Account · Live — real orders and fills on your own ${exchange === 'BITUNIX' ? 'Bitunix Futures' : exchange === 'LIGHTER' ? 'Lighter (removed; read-only history, USDC)' : 'MEXC Futures'} account.`
          : exchange === 'LIGHTER'
            ? `${user.name} · My Account · Paper (Lighter, USDC) — read-only history: Lighter is no longer supported.`
            : `${user.name} · My Account · Paper — simulated orders and fills on fixture or public MEXC prices. No order reaches a real exchange.`
      }
      actions={
        <div className="flex flex-wrap gap-2">
          {showExchanges && <ExchangeTabs options={mode === 'LIVE' ? liveOptions : paperOptions ? [...paperOptions] : undefined} exchange={exchange} path="/my-trades" mode={mode} />}
          <ModeTabs mode={mode} path="/my-trades" />
        </div>
      }
    >
      {exchange === 'LIGHTER' && (
        <p className="rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-xs text-warn" data-testid="lighter-removed">
          {LIGHTER_REMOVED_TEXT}
        </p>
      )}
      {live && connectable && connection && connection.status !== 'REVOKED' && (
        <ExchangeSyncPanel
          key={`LIVE:${exchange}`}
          exchange={connectable}
          lastSyncOkAt={connection.lastSyncOkAt?.toISOString() ?? null}
          lastSyncAt={connection.lastSyncAt?.toISOString() ?? null}
          lastSyncError={connection.lastSyncError}
          drift={(connection.drift ?? []) as { kind: string; symbol: string; detail: string }[]}
          timezone={user.timezone}
          unavailableReason={manualSyncUnavailable(connectable)}
          unresolved={unresolved}
          renderedAt={new Date(requestTime()).getTime()}
        />
      )}
      {live && connectable && (!connection || connection.status === 'REVOKED') && (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-xs text-muted" data-testid="sync-unavailable">
          No {venue} account is connected, so there is nothing to sync. Connect it on the Live Trading page.
        </p>
      )}
      {!live && (
        <p className="text-xs text-subtle" data-testid="sync-unavailable">
          Paper positions are simulated by TrendPilot{exchange === 'LIGHTER' ? ' (Lighter history, no longer traded)' : ''}; there is no exchange account to sync.
        </p>
      )}

      {account && (
        <dl className="grid gap-3 rounded-xl border border-line bg-surface p-4 text-sm sm:grid-cols-4" data-testid="paper-balance">
          <div>
            <dt className="text-xs text-subtle">{live ? `Live wallet (${venue}, synced)` : exchange === 'LIGHTER' ? 'Paper wallet (Lighter, USDC)' : 'Paper wallet'}</dt>
            <dd className="text-ink">{usdt(account.walletBalanceUsdt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-subtle">Position margin</dt>
            <dd className="text-ink">{usdt(account.positionMarginUsdt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-subtle">Reserved for orders</dt>
            <dd className="text-ink">{usdt(account.orderReserveUsdt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-subtle">Available</dt>
            <dd className="font-semibold text-ink">{usdt(account.availableUsdt)}</dd>
          </div>
        </dl>
      )}

      {open.length === 0 ? (
        <EmptyState
          icon={ListChecksIcon}
          title={live ? 'No open Live positions' : 'No open paper positions'}
          body={live ? 'When Live is active and a shared signal passes every entry and Live check, the exchange position and its stop appear here.' : 'When a shared signal passes all your entry checks, the simulated position and its stop appear here.'}
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[980px] text-left text-sm">
            <thead className="border-b border-line text-xs text-subtle">
              <tr>
                <th className="px-4 py-2.5 font-medium">Opened ({user.timezone})</th>
                <th className="px-4 py-2.5 font-medium">Pair</th>
                <th className="px-4 py-2.5 font-medium">Side</th>
                <th className="px-4 py-2.5 font-medium">Contracts · qty</th>
                <th className="px-4 py-2.5 font-medium">Avg entry</th>
                <th className="px-4 py-2.5 font-medium">Margin · lev</th>
                <th className="px-4 py-2.5 font-medium">Stop loss</th>
                <th className="px-4 py-2.5 font-medium">Take profit · trailing take profit</th>
                <th className="px-4 py-2.5 font-medium">Liq. (est.)</th>
                <th className="px-4 py-2.5 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {open.map((p) => (
                <tr key={p.id} data-testid={`position-${p.symbol}`} data-protection={p.stop.protection} data-contracts={p.contracts} data-mode={p.mode} data-exchange-close={p.venueSync?.closeState ?? ''}>
                  <td className="whitespace-nowrap px-4 py-2.5 text-muted">{fmt(p.openedAt)}</td>
                  <td className="px-4 py-2.5 text-ink">
                    {p.symbol} <ModeBadge mode={p.mode} />
                    {p.venueSync?.closeState === 'FILLS_PENDING' && (
                      <span className="mt-1 block" data-testid="fills-pending">
                        <StatusPill tone="warn" icon={HourglassIcon}>
                          {p.venueSync.contracts === '0' ? `Closed on ${venue} · fill details pending` : `${venue} holds ${p.venueSync.contracts} · fill details pending`}
                        </StatusPill>
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusPill tone={p.side === 'LONG' ? 'gain' : 'loss'}>{p.side === 'LONG' ? 'Long' : 'Short'}</StatusPill>
                  </td>
                  <td className="px-4 py-2.5 text-muted tabular-nums" data-testid="remaining">
                    {p.contracts} · {p.quantity}
                    {p.contracts !== p.initialContracts && (
                      <span className="block text-xs text-subtle">
                        of {p.initialContracts} opened · realized {signed(p.netRealizedUsdt)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-ink tabular-nums" data-testid="avg-entry">
                    {p.avgEntryPrice}
                  </td>
                  <td className="px-4 py-2.5 text-muted tabular-nums">
                    {usdt(p.marginUsdt)} · {p.leverage}× {p.marginMode === 'ISOLATED' ? 'isolated' : 'cross'}
                  </td>
                  <td className="px-4 py-2.5 tabular-nums" data-testid="stop">
                    <span className="text-ink">{p.stop.price}</span> <span className="text-xs text-subtle">({p.stop.basis.toLowerCase()})</span>
                    <span className="block">
                      {p.stop.protection === 'PROTECTED' ? (
                        <StatusPill tone="gain" icon={ShieldCheckIcon}>
                          Protected · covers {p.stop.contracts}
                        </StatusPill>
                      ) : (
                        <StatusPill tone="loss" icon={ShieldAlertIcon}>
                          {p.stop.protection}
                          {p.stop.protection === 'UNPROTECTED' && ` · stop covers ${p.stop.contracts ?? 0} of ${p.contracts}`}
                        </StatusPill>
                      )}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 tabular-nums text-ink" data-testid="take-profit">
                    {p.targets.length === 0 ? (
                      <span className="text-subtle">TP off</span>
                    ) : (
                      <span className="block" data-testid="target-progress">
                        {targetSummary(p.targets)}
                        <span className="block text-xs text-subtle">
                          {p.targets.map((t) => `${t.triggerPrice} ${TARGET_STATUS_LABEL[t.status]?.toLowerCase() ?? t.status} ${t.filledContracts}/${t.plannedContracts}`).join(' · ')}
                        </span>
                      </span>
                    )}
                    {p.trailing && (
                      <span className="block text-xs" data-testid="trailing" data-status={p.trailing.status} data-kind={p.trailing.kind}>
                        <span className="text-subtle">{trailingName(p.trailing.kind)}: </span>
                        {p.trailing.status === 'ACTIVE' ? (
                          <span className="text-ink">
                            Active · closes at {p.trailing.level} (best {p.trailing.watermark})
                          </span>
                        ) : p.trailing.status === 'WAITING' ? (
                          <span className="text-ink">{p.trailing.activationPrice ? `Waiting for activation at ${p.trailing.activationPrice}` : 'Waiting for activation'}</span>
                        ) : (
                          <span className="text-ink">{TRAILING_STATUS_LABEL[p.trailing.status] ?? p.trailing.status}</span>
                        )}
                        {p.trailing.contracts !== null && <span className="text-subtle"> · {p.trailing.contracts} contracts</span>}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted tabular-nums">{p.venueSync?.exposure === 'FLAT_CONFIRMED' ? <span title="Flat at the exchange: no liquidation risk">—</span> : p.liquidationEstimate}</td>
                  <td className="space-y-1 px-4 py-2.5">
                    <Link href={`/my-trades/${p.id}`} className="block text-sm font-semibold text-accent hover:underline">
                      Details
                    </Link>
                    {p.venueSync?.closeState !== 'FILLS_PENDING' && p.venueSync?.exposure !== 'FLAT_CONFIRMED' && <ClosePositionButton positionId={p.id} symbol={p.symbol} side={p.side} contracts={p.contracts} mode={p.mode} exchange={p.exchange} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {closed.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold text-ink">Closed {live ? 'Live' : 'paper'} positions</h3>
          <div className="overflow-x-auto rounded-xl border border-line bg-surface">
            <table className="w-full min-w-[900px] text-left text-sm">
              <thead className="border-b border-line text-xs text-subtle">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Closed ({user.timezone})</th>
                  <th className="px-4 py-2.5 font-medium">Pair</th>
                  <th className="px-4 py-2.5 font-medium">Side</th>
                  <th className="px-4 py-2.5 font-medium">Exit reason</th>
                  <th className="px-4 py-2.5 font-medium">Opened · remaining</th>
                  <th className="px-4 py-2.5 font-medium">Avg entry</th>
                  <th className="px-4 py-2.5 font-medium">Realized P&amp;L</th>
                  <th className="px-4 py-2.5 font-medium">Fees</th>
                  <th className="px-4 py-2.5 font-medium">Net</th>
                  <th className="px-4 py-2.5 font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {closed.map((p) => (
                  <tr key={p.id} data-testid={`closed-${p.symbol}`} data-reason={p.closeReason ?? ''}>
                    <td className="whitespace-nowrap px-4 py-2.5 text-muted">
                      {p.closedAt ? fmt(p.closedAt) : '—'}
                      {p.venueSync?.closeState === 'FILLS_PENDING' && <span className="block text-xs text-subtle">detected by TrendPilot</span>}
                    </td>
                    <td className="px-4 py-2.5 text-ink">
                      {p.symbol} <ModeBadge mode={p.mode} />
                    </td>
                    <td className="px-4 py-2.5">
                      <StatusPill tone={p.side === 'LONG' ? 'gain' : 'loss'}>{p.side === 'LONG' ? 'Long' : 'Short'}</StatusPill>
                    </td>
                    <td className="px-4 py-2.5 text-ink" data-testid="exit-reason">
                      {EXIT_LABEL[p.closeReason ?? ''] ?? p.closeReason}
                      {p.venueSync?.closeState === 'FILLS_PENDING' && (
                        <span className="mt-1 block" data-testid="fills-pending">
                          <StatusPill tone="warn" icon={HourglassIcon}>
                            Closed on {venue} · fill details pending
                          </StatusPill>
                          {p.venueSync.pendingReason && (
                            <span className="mt-0.5 block text-xs text-subtle" data-testid="pending-reason">
                              {p.venueSync.pendingReason}
                            </span>
                          )}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-muted tabular-nums" data-testid="remaining">
                      {p.initialContracts} · {p.contracts}
                    </td>
                    <td className="px-4 py-2.5 text-muted tabular-nums">{p.avgEntryPrice}</td>
                    <td className={`px-4 py-2.5 tabular-nums ${Number(p.realizedPnlUsdt) >= 0 ? 'text-gain' : 'text-loss'}`} data-testid="realized-pnl">
                      {p.venueSync?.closeState === 'FILLS_PENDING' ? <span className="text-subtle">Pending</span> : signed(p.realizedPnlUsdt)}
                    </td>
                    <td className="px-4 py-2.5 text-muted tabular-nums" data-testid="fees">
                      {usdt(p.feesUsdt)}
                      {p.venueSync?.closeState === 'FILLS_PENDING' && <span className="block text-xs text-subtle">Recorded fees so far</span>}
                    </td>
                    <td className={`px-4 py-2.5 font-semibold tabular-nums ${Number(p.netRealizedUsdt) >= 0 ? 'text-gain' : 'text-loss'}`} data-testid="net-pnl">
                      {p.venueSync?.closeState === 'FILLS_PENDING' ? <span className="font-normal text-subtle">Pending</span> : signed(p.netRealizedUsdt)}
                    </td>
                    <td className="px-4 py-2.5">
                      <Link href={`/my-trades/${p.id}`} className="text-sm font-semibold text-accent hover:underline">
                        Details
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-subtle">
            Realized P&amp;L and released margin come from confirmed {live ? venue : 'simulated'} fills{live ? `, including closes made directly on ${venue}` : ''}. Fees include the opening and closing fees.
          </p>
        </section>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-ink">{live ? 'Live' : 'Paper'} orders</h3>
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface text-sm">
          {orders.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2" data-testid="paper-order" data-state={o.state}>
              <span className="text-muted">{fmt(o.createdAt)}</span>
              <span className="text-ink">
                {o.kind} {o.side} {o.symbol} · {o.kind === 'CLOSE' ? `${o.filledContracts}/${o.contracts}` : o.contracts} {unitOf(o)}
                {o.exitReason && <span className="text-subtle"> · {EXIT_LABEL[o.exitReason] ?? o.exitReason}</span>}
              </span>
              <StatusPill tone={o.state === 'FILLED' ? 'gain' : o.state === 'CANCELLED' || o.state === 'EXPIRED' || o.state === 'REJECTED' ? 'neutral' : 'warn'}>{o.state}</StatusPill>
              {o.stateReason && <span className="text-xs text-subtle">{o.stateReason}</span>}
              <span className="font-mono text-xs text-subtle" title="TrendPilot client order ID (sent to the exchange as clientId)">
                {o.clientOrderId}
              </span>
              {o.exchangeOrderId && <span className="font-mono text-xs text-subtle">{venue} order {o.exchangeOrderId}</span>}
            </li>
          ))}
          {orders.length === 0 && <li className="px-4 py-3 text-subtle">No {live ? 'Live' : 'paper'} orders yet.</li>}
        </ul>
      </section>
    </PageContainer>
  );
}
