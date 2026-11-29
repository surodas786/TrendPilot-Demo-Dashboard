'use client';

import React, { useEffect, useState } from 'react';
import { RefreshCwIcon } from 'lucide-react';
import { request } from '@/lib/api';
import { Button } from '../ui/Button';

interface OrderView {
  id: string;
  purpose: string;
  orderType: string;
  postOnly: boolean;
  price: string | null;
  requestedContracts: string;
  filledContracts: string;
  avgFillPrice: string | null;
  fee: string | null;
  liquidity: { maker: string; taker: string; unknown: string; classification: string };
  status: string;
  reason: string | null;
}

interface EntryView {
  intentId: string;
  symbol: string;
  side: string;
  phaseText: string;
  labels: string[];
  waitSeconds: number | null;
  maxAdverseDeviationPct: string | null;
  referencePrice: string | null;
  deadlineAt: string | null;
  requestedContracts: string;
  limitFilledContracts: string;
  fallbackFilledContracts: string;
  skippedContracts: string;
  skipReason: string | null;
  skipText: string | null;
  postOnlyRejections: number;
  orders: OrderView[];
  createdAt: string;
}

const PURPOSE: Record<string, string> = { ENTRY_LIMIT: 'Post Only limit', ENTRY_MARKET_FALLBACK: 'Market fallback', TP_LIMIT: 'Take-profit limit' };

/**
 * Live Trading → Maker entries: progress and audit of the investor's maker-first entries (Bitunix).
 * Fees and maker / taker are as the exchange reported them; "unknown" means the exchange did not
 * classify the fill (it is never assumed maker because the order was a limit).
 */
export function MakerExecutionsCard() {
  const [items, setItems] = useState<EntryView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    const r = await request<{ items: EntryView[] }>('GET', '/v1/me/maker-executions?limit=10');
    if (r.ok) setItems(r.data.items);
    setLoading(false);
  };
  useEffect(() => {
    void load();
  }, []);
  if (items && items.length === 0) return null;
  return (
    <section className="rounded-xl border border-line bg-surface p-5" data-testid="maker-executions">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-ink">Maker entries</h2>
          <p className="text-xs text-subtle">Post Only limit first, then the unfilled remainder at market within your price guard. Fees and maker / taker as reported by the exchange.</p>
        </div>
        <Button size="sm" icon={RefreshCwIcon} onClick={() => void load()} loading={loading}>
          Refresh
        </Button>
      </div>
      {!items ? (
        <p className="mt-3 text-xs text-subtle">Loading…</p>
      ) : (
        <ul className="mt-3 space-y-3">
          {items.map((e) => (
            <li key={e.intentId} className="rounded-lg border border-line p-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium text-ink">
                  {e.symbol} · {e.side === 'LONG' ? 'Long' : 'Short'} · {e.requestedContracts}
                </span>
                <span className="text-xs text-subtle">{new Date(e.createdAt).toLocaleString()}</span>
              </div>
              <p className="mt-1 text-xs text-muted">{e.phaseText}</p>
              {e.labels.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {e.labels.map((l) => (
                    <span key={l} className="rounded-full border border-line px-2 py-0.5 text-[11px] text-ink">
                      {l}
                    </span>
                  ))}
                </div>
              )}
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
                <dt className="text-subtle">Reference</dt>
                <dd className="text-ink">{e.referencePrice ?? '—'}</dd>
                <dt className="text-subtle">Limit filled</dt>
                <dd className="text-ink">{e.limitFilledContracts}</dd>
                <dt className="text-subtle">Market filled</dt>
                <dd className="text-ink">{e.fallbackFilledContracts}</dd>
                <dt className="text-subtle">Skipped</dt>
                <dd className="text-ink">{e.skippedContracts}</dd>
              </dl>
              {e.skipText && <p className="mt-1 text-xs text-warn">{e.skipText}</p>}
              {e.orders.length > 0 && (
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full min-w-[520px] text-left text-xs">
                    <thead className="text-subtle">
                      <tr>
                        <th className="py-1 pr-2 font-normal">Order</th>
                        <th className="py-1 pr-2 font-normal">Price</th>
                        <th className="py-1 pr-2 font-normal">Filled</th>
                        <th className="py-1 pr-2 font-normal">Avg</th>
                        <th className="py-1 pr-2 font-normal">Fee</th>
                        <th className="py-1 pr-2 font-normal">Maker / taker / unknown</th>
                        <th className="py-1 font-normal">Status</th>
                      </tr>
                    </thead>
                    <tbody className="text-ink">
                      {e.orders.map((o) => (
                        <tr key={o.id} className="border-t border-line">
                          <td className="py-1 pr-2">{PURPOSE[o.purpose] ?? o.purpose}</td>
                          <td className="py-1 pr-2">{o.price ?? 'market'}</td>
                          <td className="py-1 pr-2">
                            {o.filledContracts} / {o.requestedContracts}
                          </td>
                          <td className="py-1 pr-2">{o.avgFillPrice ?? '—'}</td>
                          <td className="py-1 pr-2">{o.fee ?? (Number(o.filledContracts) > 0 ? 'not reported' : '—')}</td>
                          <td className="py-1 pr-2">
                            {o.liquidity.maker} / {o.liquidity.taker} / {o.liquidity.unknown}
                          </td>
                          <td className="py-1" title={o.reason ?? undefined}>
                            {o.status.replaceAll('_', ' ').toLowerCase()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
