import Link from 'next/link';
import { BellRingIcon } from 'lucide-react';
import { getDb, listMyOutcomes, orderBlocksFor } from '@trendpilot/db';
import { EMA_CATEGORY_LABELS, EMA_CAUSE_CATEGORY, exchangeLabel, isReversalWithheld, OUTSIDE_WINDOW_TEXT, SIGNAL_GENERATOR_LABELS, SMT_MODE_LABELS, type EmaUnavailableCause, type SmtGateDetail } from '@trendpilot/domain';
import type { SignalOutcomeDto } from '@trendpilot/db';
import { PageContainer } from '@/components/layout/PageContainer';
import { EmptyState } from '@/components/ui/EmptyState';
import { SmtEventText } from '@/components/smt/SmtEventText';
import { StatusPill } from '@/components/ui/StatusPill';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

const ACTION_LABEL: Record<string, string> = { BULLISH_FLIP: 'Bullish flip', BEARISH_FLIP: 'Bearish flip', CLOSE_LONG: 'Close long', CLOSE_SHORT: 'Close short' };

/** Reason codes with an investor-facing label; others show their code. */
const REASON_LABEL: Record<string, string> = {
  OUTSIDE_TRADING_WINDOW: OUTSIDE_WINDOW_TEXT,
  DAY_DISABLED: 'Day not selected',
  ADX_WARMING_UP: 'ADX warming up',
  ADX_DATA_UNAVAILABLE: 'ADX data unavailable',
  ADX_DATA_STALE: 'ADX data stale',
  ADX_BELOW_ACTIVATION: 'ADX below activation threshold',
  ADX_CONFIRMATION_PENDING: 'ADX confirmation pending',
  ADX_BELOW_BLOCKING_THRESHOLD: 'ADX below blocking threshold',
  ADX_BELOW_FIXED_MINIMUM: 'ADX below fixed minimum',
  ADX_BELOW_CONDITIONAL_LOWER: 'ADX below conditional lower bound',
  ADX_NOT_RISING: 'ADX not rising',
  DI_DIRECTION_MISMATCH: 'DI direction mismatch',
  DI_EQUAL: '+DI equals −DI',
  DI_DIFFERENCE_BELOW_MINIMUM: 'DI difference below minimum',
  INDICATOR_DATA_UNAVAILABLE: 'Candle data unavailable',
  INDICATOR_DATA_INVALID: 'Candle data invalid',
  SMT_OPPOSING_DIVERGENCE: 'Opposing SMT divergence',
  SMT_NO_SUPPORTING_DIVERGENCE: 'No supporting SMT divergence',
  SMT_NOT_READY: 'SMT waiting for matched pivots',
  SMT_DATA_UNAVAILABLE: 'SMT data unavailable',
  SMT_CORRELATION_INSUFFICIENT: 'SMT suspended: correlation insufficient',
  SMT_PASSED: 'would pass',
  FILTER_PASSED: 'filter passed',
  FILTER_DISABLED: 'filter off'
};
const reasonLabel = (code: string | null | undefined) => (code ? (REASON_LABEL[code] ?? code) : '');
/** An entry cancelled at submission records "<CODE> at submission (…)" on the order. */
const submissionBlock = (stateReason: string | null | undefined) => (stateReason ? (/^(OUTSIDE_TRADING_WINDOW|DAY_DISABLED|ADX_[A-Z_]+|SMT_[A-Z_]+) at submission/.exec(stateReason)?.[1] ?? null) : null);
/** The block's own mode as recorded at evaluation: a Live block's order is never labelled Paper. */
const modeLabel = (mode: 'PAPER' | 'LIVE') => (mode === 'LIVE' ? 'Live' : 'Paper');
const sideLabel = (side: 'LONG' | 'SHORT' | null) => (side === 'LONG' ? 'Long' : 'Short');
/** How the original close of a withheld reversal ended, from its order state. */
const closeOutcome = (state: string | null | undefined, reason: string | null | undefined) =>
  reason === 'REVERSAL_CLOSED_ON_EXCHANGE'
    ? 'overtaken by a close on the exchange'
    : state === 'REJECTED' || state === 'CANCELLED'
      ? 'rejected'
      : state === 'EXPIRED' || state === 'PARTIALLY_FILLED'
        ? 'partially filled'
        : state === 'FILLED'
          ? 'filled'
          : 'unconfirmed';

type EntryEma = NonNullable<NonNullable<SignalOutcomeDto['entry']>['ema']>;
/** Decisions recorded before categories existed carry only the cause: derive the category from it. */
const emaCategoryLabel = (d: NonNullable<EntryEma['diagnostics']>) =>
  d.categoryLabel || (d.cause in EMA_CAUSE_CATEGORY ? EMA_CATEGORY_LABELS[EMA_CAUSE_CATEGORY[d.cause as EmaUnavailableCause]] : d.cause);

/** The EMA 200 filter as applied to this entry, and why it was unavailable when it was. */
function EmaLine({ ema, fmt }: { ema: EntryEma; fmt: (iso: string) => string }) {
  if (ema.filter === 'OFF') return <span className="mt-1 block text-[11px] text-subtle" data-testid="outcome-ema">EMA 200 filter: off for this strategy version</span>;
  const d = ema.diagnostics;
  return (
    <span className="mt-1 block text-[11px] text-subtle" data-testid="outcome-ema" data-ema-category={d?.category ?? ''}>
      EMA 200 filter: on
      {ema.relation && ema.ema ? ` · close ${ema.close} ${ema.relation.toLowerCase()} EMA ${Number(ema.ema).toPrecision(8)}` : ''}
      {d && (
        <span className="mt-0.5 block" data-testid="outcome-ema-diagnostics">
          <span className="font-semibold text-warn">{emaCategoryLabel(d)}</span> · {exchangeLabel(d.exchange)} {d.instrument} {d.timeframe} · {d.available}/{d.required} consecutive closed candles · signal bar {fmt(d.signalCutoff)} · latest
          stored candle {d.latestEligibleCandle ? fmt(d.latestEligibleCandle) : 'none'}
          {d.lastSyncError ? ` · candle sync error: ${d.lastSyncError}` : ''}
        </span>
      )}
    </span>
  );
}

/** The SMT divergence check of this entry: comparison, status, event evidence and the decision (or the hypothetical one). */
function SmtLine({ smt, fmt }: { smt: SmtGateDetail; fmt: (iso: string) => string }) {
  const age = smt.eventAgeSeconds;
  return (
    <span className="mt-1 block text-[11px] text-subtle" data-testid="outcome-smt" data-smt-status={smt.status} data-smt-mode={smt.mode} data-smt-reason={smt.reason}>
      SMT ({SMT_MODE_LABELS[smt.mode].toLowerCase()}) {smt.comparison.exchange ? `${exchangeLabel(smt.comparison.exchange)} ` : ''}
      {smt.comparison.traded} vs {smt.comparison.comparison ?? '—'} {smt.comparison.timeframe}: <span className="font-semibold text-ink">{smt.statusText}</span>
      {smt.causeText ? ` ${smt.causeText}${smt.causeAt ? ` (${smt.causeAt})` : ''}` : ''}
      {smt.event ? (
        <>
          {' · '}
          <SmtEventText event={smt.event} fmt={fmt} />
          {age !== null ? ` Age at the decision: ${Math.floor(age / 60)} min.` : ''}
        </>
      ) : null}
      {smt.correlation ? ` · return correlation ${smt.correlation.value === null ? 'unavailable' : smt.correlation.value.toFixed(3)} (minimum ${smt.correlation.minimum})` : ''}
      {smt.enforced ? (
        <>
          {' · '}
          <span className={smt.pass ? 'font-semibold text-gain' : 'font-semibold text-warn'}>{smt.pass ? 'SMT check passed' : reasonLabel(smt.reason)}</span>
        </>
      ) : smt.cause === 'CANDLE_PENDING' ? (
        ' · observing only: evaluated when the signal candle is stored; entry not affected'
      ) : (
        ` · observing only, entry not affected. Block opposing: ${reasonLabel(smt.hypothetical.BLOCK_OPPOSING.reason)}; Require supporting: ${reasonLabel(smt.hypothetical.REQUIRE_SUPPORTING.reason)}`
      )}
    </span>
  );
}

type EntryAdx = NonNullable<NonNullable<NonNullable<SignalOutcomeDto['entry']>['adx']>>;
/** The ADX entry filter as applied to this entry: value, candle, state and progress (a block is not always "sideways"). */
function AdxLine({ adx, fmt }: { adx: EntryAdx; fmt: (iso: string) => string }) {
  if (adx.mode === 'FIXED' || adx.mode === 'CONDITIONAL') {
    // Signal-candle modes: the readable explanation, every failed condition and the exact values used.
    const passed = adx.filterPassed === true;
    return (
      <span className="mt-1 block text-[11px] text-subtle" data-testid="outcome-adx" data-adx-reason={adx.reason} data-adx-mode={adx.mode}>
        Trend filter ({adx.mode === 'FIXED' ? 'fixed' : 'conditional'}): <span className={passed ? 'font-semibold text-gain' : 'font-semibold text-warn'}>{passed ? 'filter passed' : (adx.failed ?? []).map(reasonLabel).join(', ') || reasonLabel(adx.reason)}</span>
        {adx.readable ? ` · ${adx.readable}` : ''}
        {/* Indicator values only when they were calculated from valid data (never on a data failure). */}
        {!adx.dataProblem && adx.adx !== null && adx.adx !== undefined ? ` · ADX ${Number(adx.adx).toFixed(2)}` : ''}
        {!adx.dataProblem && adx.plusDi !== null && adx.plusDi !== undefined && adx.minusDi !== null && adx.minusDi !== undefined ? ` · +DI ${adx.plusDi.toFixed(2)} / −DI ${adx.minusDi.toFixed(2)}` : ''}
        {adx.candleOpen && adx.candleClose ? ` · signal candle ${fmt(adx.candleOpen)}–${fmt(adx.candleClose)}` : ''}
        {adx.dataProblem ? (
          <span data-testid="outcome-adx-data" data-data-cause={adx.dataProblem.cause} data-recovery={adx.recovery?.outcome ?? ''}>
            {` · data: ${adx.dataProblem.cause}`}
            {adx.dataProblem.rule ? ` (${adx.dataProblem.rule})` : ''}
            {adx.dataProblem.failingCandleOpen ? ` at candle ${fmt(adx.dataProblem.failingCandleOpen)}` : ''}
            {adx.dataProblem.values ? ` O ${adx.dataProblem.values.open} H ${adx.dataProblem.values.high} L ${adx.dataProblem.values.low} C ${adx.dataProblem.values.close}` : ''}
          </span>
        ) : adx.cause ? (
          ` · ${adx.cause}`
        ) : (
          ''
        )}
        {adx.recovery && adx.recovery.outcome !== 'NOT_NEEDED' ? ` · recovery ${adx.recovery.outcome} (${adx.recovery.waits} wait${adx.recovery.waits === 1 ? '' : 's'}, ${adx.recovery.fetches} refetch${adx.recovery.fetches === 1 ? '' : 'es'})` : ''}
        {' · '}
        {adx.analysis}
        {adx.strategyVersion ? ` · strategy v${adx.strategyVersion}` : ''}
        {adx.signalSource ? ` · signal ${adx.signalSource}` : ''}
        {passed ? ' · a passed filter is not an executed trade' : ''}
      </span>
    );
  }
  const allowed = adx.reason === 'ADX_ENTRY_ALLOWED';
  return (
    <span className="mt-1 block text-[11px] text-subtle" data-testid="outcome-adx" data-adx-reason={adx.reason}>
      ADX filter: on · <span className={allowed ? 'font-semibold text-gain' : 'font-semibold text-warn'}>{allowed ? 'entry allowed' : reasonLabel(adx.reason)}</span>
      {adx.adx ? ` · ADX ${Number(adx.adx).toFixed(2)}` : ''}
      {adx.params ? ` (${adx.params.diLength},${adx.params.adxSmoothing}; ≥${adx.params.activationThreshold} activates, <${adx.params.blockingThreshold} blocks)` : ''}
      {adx.confirmation ? ` · confirmation ${adx.confirmation}` : ''}
      {adx.candleClose ? ` · candle closed ${fmt(adx.candleClose)}` : ''}
      {adx.cause ? ` · ${adx.cause}` : ''} · {adx.analysis}
      {adx.signalSource ? ` · signal ${adx.signalSource}` : ''}
    </span>
  );
}

/** The signed-in investor's own signal outcomes (SIG-05: one private decision per investor). */
export default async function SignalsPage() {
  const { user } = await requirePageRole('INVESTOR');
  const db = getDb();
  const [outcomes, blocks] = await Promise.all([listMyOutcomes(db, user.id, 100), orderBlocksFor(db, user.id).list()]);
  const symbolOf = (id: string) => blocks.find((b) => b.id === id)?.symbol ?? '—';
  const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: user.timezone, dateStyle: 'medium', timeStyle: 'short' });

  return (
    <PageContainer
      title="Signals"
      description="How each shared TradingView alert was evaluated against your own order blocks."
      scope={`${user.name} · My Account · Paper entries are simulated; Live entries are sent to your own exchange account (MEXC or Bitunix, from the pair). Each outcome shows the mode of the order block it was evaluated for.`}
    >
      {outcomes.length === 0 ? (
        <EmptyState icon={BellRingIcon} title="No signal outcomes yet" body="When an approved TradingView alert matches one of your order blocks, its outcome appears here." />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="border-b border-line text-xs text-subtle">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">Bar closed ({user.timezone})</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Signal</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Pair</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Outcome</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Why</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {outcomes.map((o) => (
                <tr key={o.id} data-testid="signal-outcome" data-status={o.status} data-reason={o.reason ?? ''} data-mode={o.mode}>
                  <td className="whitespace-nowrap px-4 py-2.5 text-muted">{fmt(o.signal.barCloseAt)}</td>
                  <td className="px-4 py-2.5 text-ink">
                    {ACTION_LABEL[o.signal.action] ?? o.signal.action}
                    <span className="block text-xs text-subtle">
                      {o.signal.sourceExchange}:{o.signal.sourceSymbol} · {o.signal.interval}m · ref {o.signal.referencePrice}
                      {o.entry?.prices?.reference.currency ? ` ${o.entry.prices.reference.currency}` : ''}
                    </span>
                    {o.entry?.prices?.venue && (o.entry.prices.venue.bid || o.entry.prices.fill) && (
                      <span className="block text-xs text-subtle" data-testid="venue-price">
                        {exchangeLabel(o.entry.prices.venue.exchange)} {o.entry.prices.venue.symbol}
                        {o.entry.prices.venue.bid ? ` · bid ${o.entry.prices.venue.bid} / ask ${o.entry.prices.venue.ask} · mark ${o.entry.prices.venue.mark} ${o.entry.prices.venue.currency}` : ''}
                        {o.entry.prices.venue.asOf ? ` · ${fmt(o.entry.prices.venue.asOf)}` : ''}
                        {o.entry.prices.fill ? ` · ${o.entry.prices.fill.simulated ? 'simulated fill' : 'fill'} ${o.entry.prices.fill.price} ${o.entry.prices.venue.currency}` : ''}
                        {o.entry.prices.comparison && o.entry.prices.comparison.policy !== 'SAME_CURRENCY' ? ` · ${o.entry.prices.comparison.note ?? o.entry.prices.comparison.policy}` : ''}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-muted">
                    <span className="flex items-center gap-1.5">
                      {symbolOf(o.orderBlockId)}
                      <StatusPill tone={o.mode === 'LIVE' ? 'warn' : 'accent'}>{modeLabel(o.mode)}</StatusPill>
                    </span>
                    <span className="block text-xs text-subtle" data-testid="outcome-strategy">
                      {SIGNAL_GENERATOR_LABELS[o.strategy.signalGenerator]} · {o.strategy.name} v{o.strategyVersion}
                    </span>
                  </td>
                  <td className="px-4 py-2.5" data-testid="outcome-status" data-entry={o.entry?.status ?? ''} data-entry-reason={o.entry?.reason ?? ''}>
                    {o.exit ? (
                      o.exit.status === 'EXIT_REQUESTED' ? (
                        <span className="flex flex-wrap gap-1">
                          <StatusPill tone="warn">
                            {o.exit.reason === 'REVERSAL_CLOSE' ? 'Close and reverse' : `${modeLabel(o.mode)} close`} · {(o.exit.orderState ?? 'pending').toLowerCase()}
                          </StatusPill>
                          {o.exit.reason === 'REVERSAL_CLOSE' && (
                            <span data-testid="reversal-status" data-reversal={o.entry?.status ?? 'PENDING'} data-reversal-reason={o.entry?.reason ?? ''}>
                              {!o.entry ? (
                                <StatusPill tone="neutral">Opening leg pending</StatusPill>
                              ) : o.entry.status === 'ENTRY_APPROVED' ? (
                                <StatusPill tone="gain">
                                  Reversed · {modeLabel(o.mode)} {sideLabel(o.side)} {o.entry.orderState === 'FILLED' ? 'filled' : (o.entry.orderState ?? 'pending').toLowerCase()}
                                </StatusPill>
                              ) : isReversalWithheld(o.entry.reason) ? (
                                // The original close was not confirmed: the position may still be open.
                                <StatusPill tone="warn">
                                  Reverse entry withheld · original close {closeOutcome(o.exit.orderState, o.entry.reason)}
                                </StatusPill>
                              ) : (
                                <StatusPill tone="neutral">Stayed flat · {reasonLabel(o.entry.reason)}</StatusPill>
                              )}
                            </span>
                          )}
                        </span>
                      ) : (
                        <StatusPill tone="neutral">Position kept open · {o.exit.reason}</StatusPill>
                      )
                    ) : o.status !== 'READY_FOR_EVALUATION' ? (
                      <StatusPill tone="neutral">Skipped · {reasonLabel(o.reason)}</StatusPill>
                    ) : !o.entry ? (
                      <StatusPill tone="accent">Ready for evaluation{o.side ? ` · ${o.side === 'LONG' ? 'Long' : 'Short'}` : ''}</StatusPill>
                    ) : o.entry.status === 'ENTRY_APPROVED' && o.entry.orderState === 'CANCELLED' && submissionBlock(o.entry.orderStateReason) ? (
                      <StatusPill tone="neutral">Entry cancelled · {reasonLabel(submissionBlock(o.entry.orderStateReason))}</StatusPill>
                    ) : o.entry.status === 'ENTRY_APPROVED' ? (
                      <StatusPill tone="gain">
                        {modeLabel(o.mode)} {sideLabel(o.side)} · {o.entry.orderState === 'FILLED' ? 'filled' : (o.entry.orderState ?? 'pending').toLowerCase()}
                      </StatusPill>
                    ) : o.entry.reason === 'LIVE_NOT_ELIGIBLE' ? (
                      <StatusPill tone="warn">Live entry blocked · {sideLabel(o.side)} not sent</StatusPill>
                    ) : (
                      <StatusPill tone="neutral">Entry skipped · {reasonLabel(o.entry.reason)}</StatusPill>
                    )}
                    {o.entry?.ema && <EmaLine ema={o.entry.ema} fmt={fmt} />}
                    {o.entry?.adx && <AdxLine adx={o.entry.adx} fmt={fmt} />}
                    {o.entry?.smt && <SmtLine smt={o.entry.smt} fmt={fmt} />}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted">
                    {o.exit ? (
                      <span>
                        {o.exit.reason === 'REVERSAL_CLOSE' && o.entry?.reasonText ? `${o.entry.reasonText} ` : (o.exit.reasonText ?? '')}{' '}
                        {o.entry?.positionId && (
                          <Link href={`/my-trades/${o.entry.positionId}`} className="mr-2 font-semibold text-accent hover:underline">
                            View new position
                          </Link>
                        )}
                        {o.exit.positionId && (
                          <Link href={`/my-trades/${o.exit.positionId}`} className="font-semibold text-accent hover:underline">
                            View position
                          </Link>
                        )}
                      </span>
                    ) : o.entry?.positionId ? (
                      <Link href={`/my-trades/${o.entry.positionId}`} className="font-semibold text-accent hover:underline">
                        View position and stop
                      </Link>
                    ) : (
                      (o.entry?.reasonText ??
                      (submissionBlock(o.entry?.orderStateReason) === 'OUTSIDE_TRADING_WINDOW' ? `${OUTSIDE_WINDOW_TEXT} when the order was submitted (${o.entry?.orderStateReason?.replace(/^.*\(|\)$/g, '')}).` : null) ??
                      o.entry?.orderStateReason ??
                      o.reasonText ??
                      'Passed pause, direction, weekday, trading window and freshness checks.')
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </PageContainer>
  );
}
