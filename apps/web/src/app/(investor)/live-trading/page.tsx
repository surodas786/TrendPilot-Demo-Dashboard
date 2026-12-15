import { PageContainer } from '@/components/layout/PageContainer';
import { BitunixConnectionCard } from '@/components/live/BitunixConnectionCard';
import { LiveTradingClient } from '@/components/live/LiveTradingClient';
import { MakerExecutionsCard } from '@/components/live/MakerExecutionsCard';
import { liveStatusFor } from '@/server/live';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

/** Live Trading: the investor's own MEXC connection, activation (default Off) and halt control. */
export default async function LiveTradingPage() {
  const { user } = await requirePageRole('INVESTOR');
  const status = await liveStatusFor(user.id);
  return (
    <PageContainer
      title="Live Trading"
      description="Connect your own MEXC Futures account and switch Live on or off. Live uses the same strategy rules and prices as Paper, with a separate balance, orders and positions."
      scope={`${user.name} · Live Trading`}
    >
      <LiveTradingClient initial={status} />
      <div className="mt-4">
        <BitunixConnectionCard initial={status.bitunix} account={status.bitunixAccount} />
      </div>
      {status.legacyLighter && (
        <div className="mt-4 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-sm text-warn" data-testid="lighter-removed">
          <p className="font-semibold">Lighter is no longer supported</p>
          <p className="mt-1 text-xs">{status.legacyLighter.notice}</p>
          {!status.legacyLighter.hasOtherExchange && <p className="mt-1 text-xs">You have no active exchange: connect MEXC or Bitunix above to trade. Nothing was switched for you.</p>}
        </div>
      )}
      <div className="mt-4">
        <MakerExecutionsCard />
      </div>
    </PageContainer>
  );
}
