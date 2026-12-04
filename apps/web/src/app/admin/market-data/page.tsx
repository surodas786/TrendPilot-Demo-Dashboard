import { getDb, getFeedTransport, listAdxStatus, listCandleReadiness, listFeedEvents, listFeedHealth } from '@trendpilot/db';
import { AdxStatus } from '@/components/admin/AdxStatus';
import { CandleReadiness } from '@/components/admin/CandleReadiness';
import { MarketFeedsAdmin } from '@/components/admin/MarketFeedsAdmin';
import { PageContainer } from '@/components/layout/PageContainer';
import { now } from '@/server/clock';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

export default async function AdminMarketDataPage() {
  const { user } = await requirePageRole('ADMIN');
  const db = getDb();
  const at = now();
  const [items, events, transport, readiness, adx] = await Promise.all([listFeedHealth(db, at), listFeedEvents(db, 50), getFeedTransport(db, at), listCandleReadiness(db, at), listAdxStatus(db, at)]);
  return (
    <PageContainer
      title="Market Data Feed"
      description="Public MEXC, Bitunix and Lighter Futures prices and closed candles, per contract: feed state, freshness, current price source, EMA 200 candle readiness and recent feed events. Prices arrive over the public WebSockets and update here live."
      scope="Public market data only. No API keys or private endpoints are used."
    >
      <div className="space-y-6">
        <MarketFeedsAdmin initial={{ items, events, transport, checkedAt: at.toISOString() }} timezone={user.timezone} />
        <CandleReadiness items={readiness} timezone={user.timezone} checkedAt={at.toISOString()} />
        <AdxStatus items={adx} timezone={user.timezone} checkedAt={at.toISOString()} />
      </div>
    </PageContainer>
  );
}
