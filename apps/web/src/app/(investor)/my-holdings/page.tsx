import { connectionFor, getDb, getMyPaperAccount, listBitunixExchangeOnlyLegs, listLatestQuotes, listMyHoldings, listMyPositions } from '@trendpilot/db';
import { HoldingsClient } from '@/components/holdings/HoldingsClient';
import { ExchangeSyncPanel } from '@/components/trades/ExchangeSyncPanel';
import { holdingsSyncState, manualSyncUnavailable } from '@/server/investorSync';
import { PageContainer } from '@/components/layout/PageContainer';
import { connectableView, ExchangeTabs, ModeTabs, paperExchangeOf, viewCurrency, viewExchangeOf, viewModeOf, liveViewExchanges } from '@/components/ui/ModeTabs';
import { LIGHTER_REMOVED_TEXT } from '@trendpilot/domain';
import { now } from '@/server/clock';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

/** My Holdings: the signed-in investor's own positions only (owner-scoped read models). */
export default async function MyHoldingsPage({ searchParams }: { searchParams: Promise<{ mode?: string; exchange?: string }> }) {
  const { user } = await requirePageRole('INVESTOR');
  const sp = await searchParams;
  const mode = viewModeOf(sp.mode);
  // Live is per exchange (its own account and connection); Paper is MEXC (USDT). Lighter: legacy history only.
  const exchange = mode === 'LIVE' ? viewExchangeOf(sp.exchange) : paperExchangeOf(sp.exchange);
  const connectable = connectableView(exchange);
  const db = getDb();
  const at = now();
  const [open, all, quotes, connection, bitunix, lighterPaper, lighterLive] = await Promise.all([
    listMyHoldings(db, user.id, at, mode, exchange),
    listMyPositions(db, user.id),
    listLatestQuotes(db, at, { publishedOnly: true }),
    mode === 'LIVE' && connectable ? connectionFor(db, user.id, connectable) : null,
    connectionFor(db, user.id, 'BITUNIX'),
    getMyPaperAccount(db, user.id, 'PAPER', 'LIGHTER'),
    getMyPaperAccount(db, user.id, 'LIVE', 'LIGHTER')
  ]);
  const liveOptions = liveViewExchanges({ bitunix, lighterHistory: !!lighterLive });
  const paperOptions = lighterPaper ? (['MEXC', 'LIGHTER'] as const) : undefined;
  const closed = all.filter((p) => p.status === 'CLOSED' && p.mode === mode && p.exchange === exchange).sort((a, b) => Date.parse(b.closedAt ?? b.openedAt) - Date.parse(a.closedAt ?? a.openedAt));
  const showExchanges = mode === 'LIVE' ? liveOptions.length > 1 : !!paperOptions;
  // Bitunix Hedge legs TrendPilot does not manage (the other leg, or opened on Bitunix): read-only.
  const otherLegs = mode === 'LIVE' && exchange === 'BITUNIX' ? await listBitunixExchangeOnlyLegs(db, user.id) : [];
  return (
    <PageContainer
      title="My Holdings"
      description="Your positions with live prices, unrealized P&L and stop protection. Select a holding for its fills and chart."
      scope={`${user.name} · My Account · ${mode === 'LIVE' ? `Live — your ${exchange === 'BITUNIX' ? 'Bitunix Futures' : exchange === 'LIGHTER' ? 'Lighter (removed; read-only history, USDC)' : 'MEXC Futures'} account` : exchange === 'LIGHTER' ? 'Paper (Lighter, USDC) — read-only history' : 'Paper — simulated'}`}
      actions={
        <div className="flex flex-wrap gap-2">
          {showExchanges && <ExchangeTabs options={mode === 'LIVE' ? liveOptions : paperOptions ? [...paperOptions] : undefined} exchange={exchange} path="/my-holdings" mode={mode} />}
          <ModeTabs mode={mode} path="/my-holdings" />
        </div>
      }
    >
      {exchange === 'LIGHTER' && (
        <p className="mb-3 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-xs text-warn" data-testid="lighter-removed">
          {LIGHTER_REMOVED_TEXT}
        </p>
      )}
      {mode === 'LIVE' && connectable && connection && connection.status !== 'REVOKED' && (
        <ExchangeSyncPanel
          key={`LIVE:${exchange}`}
          exchange={connectable}
          lastSyncOkAt={connection.lastSyncOkAt?.toISOString() ?? null}
          lastSyncAt={connection.lastSyncAt?.toISOString() ?? null}
          lastSyncError={connection.lastSyncError}
          drift={(connection.drift ?? []) as { kind: string; symbol: string; detail: string }[]}
          timezone={user.timezone}
          unavailableReason={manualSyncUnavailable(connectable)}
        />
      )}
      <HoldingsClient
        open={open}
        closed={closed}
        quotes={quotes}
        timezone={user.timezone}
        mode={mode}
        currency={viewCurrency(exchange)}
        sync={mode === 'LIVE' && connectable && connection && connection.status !== 'REVOKED' ? holdingsSyncState(connectable, connection) : null}
      />
      {mode === 'LIVE' && exchange === 'BITUNIX' && (
        <section className="mt-6 rounded-xl border border-line bg-surface" data-testid="bitunix-other-legs">
          <h3 className="border-b border-line px-4 py-3 text-sm font-semibold text-ink">
            Other Bitunix legs (not managed by TrendPilot)
            {connection && holdingsSyncState(exchange, connection).stale && <span className="ml-2 text-xs font-normal text-warn">as of the last successful sync; the latest sync failed</span>}
          </h3>
          {otherLegs.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted">None: every open Bitunix leg in your account is a TrendPilot position above.</p>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-subtle">
                <tr>
                  <th className="px-4 py-2 font-normal">Contract</th>
                  <th className="px-4 py-2 font-normal">Side</th>
                  <th className="px-4 py-2 font-normal">Quantity</th>
                  <th className="px-4 py-2 font-normal">Entry</th>
                  <th className="px-4 py-2 font-normal">Liquidation (Bitunix est.)</th>
                  <th className="px-4 py-2 font-normal">Funding total (as reported)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {otherLegs.map((l) => (
                  <tr key={l.exchangePositionId} data-testid={`bitunix-leg-${l.exchangePositionId}`}>
                    <td className="px-4 py-2 text-ink">
                      Bitunix · <span className="font-mono">{l.symbol}</span>
                    </td>
                    <td className="px-4 py-2">{l.side === 'LONG' ? 'Long' : 'Short'}</td>
                    <td className="px-4 py-2 font-mono">{l.qty}</td>
                    <td className="px-4 py-2 font-mono">{l.avgOpenPrice ?? '—'}</td>
                    <td className="px-4 py-2 font-mono">{l.liqPrice ?? '—'}</td>
                    <td className="px-4 py-2 font-mono">{l.reportedFunding ?? 'unknown'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </PageContainer>
  );
}
