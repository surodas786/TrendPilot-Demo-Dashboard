import React from 'react';
import type { CandleReadinessDto } from '@trendpilot/db';
import { exchangeLabel } from '@trendpilot/domain';
import { StatusPill, type PillTone } from '../ui/StatusPill';

const STATE: Record<CandleReadinessDto['readiness']['state'], { label: string; tone: PillTone }> = {
  READY: { label: 'Ready', tone: 'gain' },
  INSUFFICIENT_HISTORY: { label: 'Insufficient history', tone: 'warn' },
  STALE_HISTORY: { label: 'Stale history', tone: 'loss' },
  NO_HISTORY: { label: 'No history', tone: 'loss' },
  SYNC_FAILURE: { label: 'Sync failure', tone: 'loss' }
};

const fmt = (iso: string | null | undefined, tz: string) => (iso ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(iso)) : '—');

/**
 * Admin → Market Data Feed: EMA 200 history per contract and timeframe, as a signal on the most
 * recent closed bar would see it now (consecutive closed candles of the contract's own exchange).
 */
export function CandleReadiness({ items, timezone, checkedAt }: { items: CandleReadinessDto[]; timezone: string; checkedAt: string }) {
  return (
    <section className="space-y-2" data-testid="candle-readiness">
      <h3 className="text-sm font-semibold text-ink">EMA 200 candle readiness</h3>
      <p className="text-xs text-subtle">
        Consecutive closed candles of each contract&rsquo;s own exchange, back from the newest stored bar; EMA 200 needs 200. The newest bar may trail by one while the exchange publishes it (entries wait up to 45 s for it). Checked {fmt(checkedAt, timezone)}; reload to refresh.
        Missing history is backfilled automatically (300 bars) for every published contract.
      </p>
      <div className="overflow-x-auto rounded-xl border border-line bg-surface">
        <table className="w-full min-w-[980px] text-left text-sm">
          <thead className="border-b border-line text-xs text-subtle">
            <tr>
              <th scope="col" className="px-4 py-2.5 font-medium">Contract</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Timeframe</th>
              <th scope="col" className="px-4 py-2.5 font-medium">EMA 200 history</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Newest stored / expected bar</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Last candle sync</th>
              <th scope="col" className="px-4 py-2.5 font-medium">EMA 200 order blocks</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {items.map((r) => (
              <tr key={`${r.instrumentId}-${r.interval}`} data-testid={`readiness-${r.exchange}-${r.exchangeSymbol}-${r.interval}`} data-state={r.readiness.state}>
                <td className="px-4 py-2.5 text-ink">
                  {exchangeLabel(r.exchange)} <span className="font-mono text-xs">{r.exchangeSymbol}</span>
                  {r.instrumentStatus !== 'PUBLISHED' && <span className="block text-[11px] text-subtle">{r.instrumentStatus.toLowerCase()}</span>}
                </td>
                <td className="px-4 py-2.5 text-muted">{r.interval}m</td>
                <td className="px-4 py-2.5">
                  <StatusPill tone={STATE[r.readiness.state].tone}>{STATE[r.readiness.state].label}</StatusPill>
                  <span className="ml-2 text-xs text-muted">
                    {r.readiness.consecutive}/{r.readiness.required}
                  </span>
                  {r.readiness.gapAt && <span className="block text-[11px] text-subtle">history breaks before {fmt(r.readiness.gapAt, timezone)}</span>}
                </td>
                <td className="px-4 py-2.5 text-xs text-muted">
                  {fmt(r.readiness.latestOpen, timezone)} / {fmt(r.readiness.expectedOpen, timezone)}
                  {r.readiness.behindBars > 1 && <span className="block text-loss">{r.readiness.behindBars} bar(s) behind</span>}
                </td>
                <td className="px-4 py-2.5 text-xs text-muted">
                  {r.sync.lastSuccessAt ? `OK ${fmt(r.sync.lastSuccessAt, timezone)}` : 'no successful sync recorded'}
                  {r.sync.lastError && (
                    <span className={`block ${r.sync.failing ? 'text-loss' : 'text-subtle'}`}>
                      {r.sync.failing ? 'Failing' : 'Last error'} {fmt(r.sync.lastErrorAt, timezone)}: {r.sync.lastError}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5 text-xs text-muted">{r.emaBlocks || '—'}</td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-subtle">
                  No published contracts.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
