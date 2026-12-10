import { adminExitResolver, connectionFor, getDb, lighterLiveRefusalFor, listPublishedInstruments, listPublishedVersions, notificationsFor, orderBlocksFor } from '@trendpilot/db';
import { TradeSettingsClient } from '@/components/tradeSettings/TradeSettingsClient';
import { partialExitProtectionMatrix, removalPreview } from '@/server/orderBlocks';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

export default async function TradeSettingsPage() {
  const { user } = await requirePageRole('INVESTOR');
  const db = getDb();
  // Owner comes from the session; the browser never names whose blocks to load.
  const [blocks, removal, instruments, versions, conn, bitunix, lighter, adminExit, notes] = await Promise.all([
    orderBlocksFor(db, user.id).list(),
    removalPreview(user),
    listPublishedInstruments(db),
    listPublishedVersions(db),
    connectionFor(db, user.id),
    connectionFor(db, user.id, 'BITUNIX'),
    connectionFor(db, user.id, 'LIGHTER'),
    adminExitResolver(db),
    notificationsFor(db, user.id).list(10)
  ]);
  // Each pair resolves on its own exchange + canonical pair: its enabled override, else the global rule.
  // Published pairs plus the pairs of the investor's own blocks (a pair may have been unpublished since).
  const pairsShown = [...instruments.map((i) => ({ id: i.id, exchange: i.exchange, symbol: i.symbol })), ...blocks.map((b) => ({ id: b.instrumentId, exchange: b.exchange, symbol: b.symbol }))];
  const adminExits = Object.fromEntries(
    pairsShown.flatMap((i) => {
      const r = adminExit.resolve({ exchange: i.exchange, symbol: i.symbol });
      return r ? [[i.id, r]] : [];
    })
  );
  const matrix = partialExitProtectionMatrix();
  const protectionLimitations = Object.fromEntries(Object.entries(matrix).map(([x, m]) => [x, { PAPER: m.PAPER.limitation, LIVE: m.LIVE.limitation }]));
  // Lighter markets this investor may trade Live (the Lighter Live scope; none by default).
  const lighterLiveIds: string[] = [];
  for (const i of instruments) if (i.exchange === 'LIGHTER' && !(await lighterLiveRefusalFor(db, { ownerId: user.id, instrumentId: i.id }, 'SEND'))) lighterLiveIds.push(i.id);
  return (
    <TradeSettingsClient
      ownerName={user.name}
      timezone={user.timezone}
      blocks={blocks}
      removal={removal}
      instruments={instruments}
      versions={versions}
      liveConnectionStatus={conn?.status ?? null}
      bitunixConnectionStatus={bitunix && bitunix.status !== 'REVOKED' ? bitunix.status : null}
      lighterConnectionStatus={lighter && lighter.status !== 'REVOKED' ? lighter.status : null}
      lighterLiveIds={lighterLiveIds}
      adminExits={adminExits}
      protectionLimitations={protectionLimitations}
      notifications={notes.filter((n) => !n.readAt).map((n) => ({ id: n.id, title: n.title, body: n.body, createdAt: n.createdAt }))}
    />
  );
}
