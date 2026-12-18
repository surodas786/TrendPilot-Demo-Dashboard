import React from 'react';
import type { SmtObservationCounts, SmtStatusDto } from '@trendpilot/db';
import { exchangeLabel, SMT_MODE_LABELS, type SmtStatus as Status } from '@trendpilot/domain';
import { SmtEventText } from '../smt/SmtEventText';
import { StatusPill, type PillTone } from '../ui/StatusPill';

const TONE: Record<Status, PillTone> = { ACTIVE: 'warn', NO_DIVERGENCE: 'neutral', NOT_READY: 'neutral', UNAVAILABLE: 'loss', CORRELATION_INSUFFICIENT: 'warn', EXPIRED: 'neutral', INVALIDATED: 'neutral' };

/** Admin → Market Data Feed: every SMT analysis in use (shared per pair and parameters) and what OBSERVE recorded. */
export function SmtStatus({ items, observations, timezone, checkedAt }: { items: SmtStatusDto[]; observations: SmtObservationCounts[]; timezone: string; checkedAt: string }) {
  const fmt = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  return (
    <section className="space-y-2" data-testid="smt-status">
      <h3 className="text-sm font-semibold text-ink">SMT divergence</h3>
      <p className="text-xs text-subtle">
        Confirmed-pivot comparison of two correlated contracts, shared by every strategy version with the same pair and parameters. It describes the pair and does not predict a reversal. Observation counts cover the last 30 days and show how often each enforcing mode would have skipped an entry; they are not profit or loss. Checked {fmt(checkedAt)}; reload to refresh.
      </p>
      {items.length === 0 ? (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">No order block uses a strategy version with SMT divergence on.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((r) => {
            const d = r.detail;
            const versions = [...new Map(r.uses.map((u) => [u.versionId, u])).values()];
            return (
              <li key={r.key} className="space-y-1.5 rounded-xl border border-line bg-surface px-4 py-3 text-sm" data-testid="smt-analysis" data-status={d.status}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-ink">
                    {d.comparison.exchange ? exchangeLabel(d.comparison.exchange) : '—'} {d.comparison.traded} / {d.comparison.comparison ?? '—'} {d.comparison.timeframe}
                  </span>
                  <StatusPill tone={TONE[d.status]}>{d.statusText}</StatusPill>
                  {d.candlesThrough && <span className="text-xs text-subtle">candles through {fmt(d.candlesThrough)}</span>}
                </div>
                {d.causeText && (
                  <p className="text-xs text-loss">
                    {d.causeText}
                    {d.causeAt ? ` (${d.causeAt})` : ''}
                  </p>
                )}
                {d.correlation && (
                  <p className="text-xs text-muted">
                    Return correlation {d.correlation.value === null ? 'unavailable' : d.correlation.value.toFixed(3)} over {d.correlation.lookback} returns (minimum {d.correlation.minimum})
                  </p>
                )}
                {versions.map((u) => {
                  const n = observations.find((x) => x.strategyVersionId === u.versionId);
                  return (
                    <p key={u.versionId} className="text-xs text-muted">
                      {u.packageName} v{u.version}: {SMT_MODE_LABELS[u.mode]}
                      {n
                        ? ` · ${n.total} observed entries: Block opposing would skip ${n.blockOpposingWouldSkip}, Require supporting would skip ${n.requireSupportingWouldSkip}, not evaluable ${n.unavailable}${n.pending ? `, pending ${n.pending}` : ''}`
                        : ''}
                    </p>
                  );
                })}
                {r.recentEvents.length > 0 && (
                  <details className="text-xs text-muted">
                    <summary className="cursor-pointer">Recent events ({r.recentEvents.length})</summary>
                    <ul className="mt-1 space-y-1">
                      {r.recentEvents.map((e) => (
                        <li key={e.id} data-testid="smt-event">
                          <SmtEventText event={e} fmt={fmt} />
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
