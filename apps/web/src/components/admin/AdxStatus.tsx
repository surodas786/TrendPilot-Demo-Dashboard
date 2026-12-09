import React from 'react';
import type { AdxStatusDto } from '@trendpilot/db';
import { ADX_STATUS_LABELS, adxSummary, exchangeLabel } from '@trendpilot/domain';
import { StatusPill, type PillTone } from '../ui/StatusPill';

const TONE: Record<AdxStatusDto['status'], PillTone> = { DISABLED: 'neutral', WARMING_UP: 'warn', UNAVAILABLE: 'loss', BLOCKED: 'warn', ALLOWED: 'gain', PER_SIGNAL: 'neutral' };

const fmt = (iso: string | null | undefined, tz: string) => (iso ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(iso)) : '—');

/**
 * Admin → Market Data Feed: the ADX entry filter of every published ADX version in use, per contract
 * and timeframe, as a new entry would see it now. "Entry blocked" does not always mean sideways
 * movement: it can be weak strength, an incomplete confirmation sequence or missing data.
 */
export function AdxStatus({ items, timezone, checkedAt }: { items: AdxStatusDto[]; timezone: string; checkedAt: string }) {
  return (
    <section className="space-y-2" data-testid="adx-status">
      <h3 className="text-sm font-semibold text-ink">ADX entry filter</h3>
      <p className="text-xs text-subtle">
        Strategy versions with the trend strength and direction filter on, per contract in use. Legacy hysteresis versions keep a state updated once per closed candle; Fixed and Conditional versions are evaluated on each signal&rsquo;s own candle (see the investor&rsquo;s Signals log). Candles always come from the contract&rsquo;s own exchange; exits never depend on it. Checked {fmt(checkedAt, timezone)}; reload to refresh.
      </p>
      {items.length === 0 ? (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">No order block uses a strategy version with the ADX entry filter on.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[980px] text-left text-sm">
            <thead className="border-b border-line text-xs text-subtle">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">Strategy version</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Analysis candles</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Status</th>
                <th scope="col" className="px-4 py-2.5 font-medium">ADX / +DI / −DI</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Last candle processed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {items.map((r) => (
                <tr key={`${r.strategyVersionId}-${r.instrumentId}-${r.timeframe}`} data-testid={`adx-${r.exchange}-${r.symbol}-${r.timeframe}`} data-status={r.status}>
                  <td className="px-4 py-2.5 text-ink">
                    {r.packageName} v{r.version}
                    <span className="block text-[11px] text-subtle">{adxSummary(r.settings)}</span>
                  </td>
                  <td className="px-4 py-2.5 text-muted">
                    {exchangeLabel(r.exchange)} <span className="font-mono text-xs">{r.symbol}</span> {r.timeframe}
                    <span className="block text-[11px] text-subtle">{r.analysisSource}</span>
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusPill tone={TONE[r.status]}>{ADX_STATUS_LABELS[r.status]}</StatusPill>
                    {r.status === 'BLOCKED' && r.confirmation && <span className="ml-2 text-xs text-muted">confirmation {r.confirmation}</span>}
                    <span className="block text-[11px] text-subtle">
                      {r.reason}
                      {r.cause ? ` · ${r.cause}` : ''}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-xs text-muted">
                    {r.adx ? Number(r.adx).toFixed(2) : '—'} / {r.plusDi ? Number(r.plusDi).toFixed(2) : '—'} / {r.minusDi ? Number(r.minusDi).toFixed(2) : '—'}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted">
                    {fmt(r.lastCandleOpen, timezone)}
                    {r.updatedAt && <span className="block text-[11px] text-subtle">state updated {fmt(r.updatedAt, timezone)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
