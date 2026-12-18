import { getDb, getFeedTransport, listAdxStatus, listCandleReadiness, listFeedEvents, listFeedHealth, listSmtStatus } from '@trendpilot/db';
import { AdxStatus } from '@/components/admin/AdxStatus';
import { CandleReadiness } from '@/components/admin/CandleReadiness';
import { SmtStatus } from '@/components/admin/SmtStatus';
import { MarketFeedsAdmin } from '@/components/admin/MarketFeedsAdmin';
import { PageContainer } from '@/components/layout/PageContainer';
import { now } from '@/server/clock';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

export default async function AdminMarketDataPage() {
  const { user } = await requirePageRole('ADMIN');
  const db = getDb();
  const at = now();
  const [items, events, transport, readiness, adx, smt] = await Promise.all([listFeedHealth(db, at), listFeedEvents(db, 50), getFeedTransport(db, at), listCandleReadiness(db, at), listAdxStatus(db, at), listSmtStatus(db, at)]);
  return (
    <PageContainer
      title="Market Data Feed"
      description="Public MEXC and Bitunix Futures prices and closed candles, per contract: feed state, freshness, current price source, EMA 200 candle readiness and recent feed events. Prices arrive over the public WebSockets and update here live."
      scope="Public market data only. No API keys or private endpoints are used."
    >
      <div className="space-y-6">
        <MarketFeedsAdmin initial={{ items, events, transport, checkedAt: at.toISOString() }} timezone={user.timezone} />
        <CandleReadiness items={readiness} timezone={user.timezone} checkedAt={at.toISOString()} />
        <AdxStatus items={adx} timezone={user.timezone} checkedAt={at.toISOString()} />
        <SmtStatus {...smt} timezone={user.timezone} checkedAt={at.toISOString()} />
      </div>
    </PageContainer>
  );
}
