import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getDb, getMyTrade } from '@trendpilot/db';
import { isReversalWithheld } from '@trendpilot/domain';
import { PageContainer } from '@/components/layout/PageContainer';
import { StatusPill } from '@/components/ui/StatusPill';
import { ClosePositionButton } from '@/components/trades/ClosePositionButton';
import { EntryExecutionRows, TakeProfitExecutionNote, TargetExecution } from '@/components/trades/ExecutionEvidence';
import { EXIT_LABEL, signedUsdt, takeProfitPlanLabel, TARGET_STATUS_LABEL, TRAILING_STATUS_LABEL, trailingName } from '@/lib/exitLabels';
import { requirePageRole } from '@/server/pageSession';

export const dynamic = 'force-dynamic';

function Row({ label, value, testId }: { label: string; value: React.ReactNode; testId?: string }) {
  return (
    <div className="flex justify-between gap-4 py-1">
      <dt className="text-subtle">{label}</dt>
      <dd className="text-right text-ink tabular-nums" data-testid={testId}>
        {value}
      </dd>
    </div>
  );
}

/** UI-04 trade detail (paper). Owner-scoped: another investor's position ID is a 404 page. */
export default async function TradeDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { user } = await requirePageRole('INVESTOR');
  const { id } = await params;
  const t = await getMyTrade(getDb(), user.id, id);
  if (!t) notFound();
  const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: user.timezone });
  const live = t.mode === 'LIVE';
  const fillsPending = t.venueSync?.closeState === 'FILLS_PENDING';
  const venue = t.exchange === 'BITUNIX' ? 'Bitunix' : 'MEXC';

  return (
    <PageContainer
      title={`${t.symbol} ${t.side === 'LONG' ? 'Long' : 'Short'} · ${live ? 'Live' : 'Paper'}`}
      description={live ? `Position on your own ${venue} Futures account with its exchange-hosted stop loss.` : 'Simulated position with its exchange-hosted (simulated) stop loss.'}
      scope={`${user.name} · My Account`}
    >
      <p>
        <Link href="/my-trades" className="text-sm text-accent hover:underline">
          ← My Trades
        </Link>
      </p>
      {fillsPending && (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink" data-testid="fills-pending">
          {t.status === 'CLOSED'
            ? `Closed on ${venue}${t.venueSync!.flatAt ? ` (seen ${fmt(t.venueSync!.flatAt)})` : ''} · fill details pending for ${t.venueSync!.pendingContracts ?? t.initialContracts} contracts. Remaining is 0 and the margin was released; exit price, fees and realized P&L are filled in from ${venue} on a later sync.${t.venueSync!.pendingReason ? ` Why still pending: ${t.venueSync!.pendingReason}.` : ''}`
            : `${venue} now holds ${t.venueSync!.contracts} of these ${t.contracts} contracts · fill details pending; the next sync books them.`}
        </p>
      )}
      <p className="text-xs text-muted" data-testid="exit-plan-version">
        Exit plan: {t.exitPlan.source === 'ADMIN' ? `admin Common Exit Definition version ${t.exitPlan.adminVersion}` : "this order block's own plan"}
        {t.exitPlan.appliedAt ? ` (applied to this open position ${fmt(t.exitPlan.appliedAt)})` : ' (saved at entry)'}
      </p>
      {t.status !== 'CLOSED' && t.exitNotice && (
        <p className="rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-sm text-ink" data-testid="exit-notice" role="status">
          {t.exitNotice.text} <span className="text-subtle">({fmt(t.exitNotice.at)})</span>
        </p>
      )}
      {t.status !== 'CLOSED' && t.exitHalt && (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink" data-testid="exit-halt" role="alert">
          {t.exitHalt.text} <span className="text-subtle">({t.exitHalt.reason}, {fmt(t.exitHalt.at)})</span>
        </p>
      )}
      {t.status !== 'CLOSED' && !fillsPending && t.venueSync?.exposure !== 'FLAT_CONFIRMED' && (
        <div>
          <ClosePositionButton positionId={t.id} symbol={t.symbol} side={t.side} contracts={t.contracts} mode={t.mode} exchange={t.exchange} />
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-line bg-surface p-4 text-sm">
          <h3 className="mb-2 font-semibold text-ink">Position</h3>
          <dl>
            <Row label="Status" value={t.status} testId="position-status" />
            {t.closeReason && <Row label="Exit reason" value={EXIT_LABEL[t.closeReason] ?? t.closeReason} testId="exit-reason" />}
            <Row label="Remaining contracts" value={`${t.contracts} of ${t.initialContracts}`} testId="remaining" />
            <Row label="Quantity" value={t.quantity} />
            <Row label="Average entry" value={t.avgEntryPrice} />
            <Row label="Leverage · margin mode" value={`${t.leverage}× · ${t.marginMode}`} />
            {t.status === 'OPEN' && t.venueSync?.exposure !== 'FLAT_CONFIRMED' ? (
              <>
                <Row label="Margin" value={`${t.marginUsdt} USDT`} />
                <Row label="Liquidation (estimate, isolated)" value={t.liquidationEstimate} />
              </>
            ) : (
              <>
                {/* No exposure left: these are historical values from entry, not current risk. */}
                <Row label="Margin (current)" value={`${t.marginUsdt} USDT · released`} />
                <Row label="Liquidation estimate at entry (historical)" value={`${t.liquidationEstimate} · no open exposure`} />
              </>
            )}
            {t.venueSync?.exposure === 'FLAT_CONFIRMED' && <Row label="Exchange" value="Flat (confirmed by the exchange) · accounting pending" testId="exposure-flat" />}
            <Row label="Realized P&L (gross)" value={fillsPending && t.status === 'CLOSED' ? 'Pending' : signedUsdt(t.realizedPnlUsdt)} testId="realized-pnl" />
            <Row label={fillsPending ? 'Recorded fees so far' : 'Fees (open + close)'} value={`${t.feesUsdt} USDT`} testId="fees" />
            <Row label="Net realized (after fees)" value={fillsPending && t.status === 'CLOSED' ? 'Pending' : signedUsdt(t.netRealizedUsdt)} testId="net-pnl" />
            <Row label="Funding (simulated, booked)" value={t.funding.length ? signedUsdt(t.fundingUsdt) : 'None booked'} testId="funding-total" />
            <Row label="Net realized incl. funding" value={fillsPending && t.status === 'CLOSED' ? 'Pending' : signedUsdt(t.netRealizedWithFundingUsdt)} testId="net-with-funding" />
            <Row
              label="Triggering signal"
              value={
                t.signal ? (
                  <Link href="/signals" className="text-accent hover:underline" data-testid="trade-signal">
                    {t.signal.action.replace('_', ' ').toLowerCase()} · bar closed {fmt(t.signal.barCloseAt)}
                  </Link>
                ) : (
                  'None (manual or no signal)'
                )
              }
            />
            <Row label="Entry price data" value={`${t.marketData.label} · ${live ? `fills from ${venue} (Live)` : 'fills simulated (Paper)'}`} testId="market-source" />
            <Row label="Opened" value={fmt(t.openedAt)} />
            {t.closedAt && <Row label={fillsPending ? `Closed (detected by TrendPilot; ${venue} time pending)` : 'Closed'} value={fmt(t.closedAt)} />}
          </dl>
        </section>
        <section className="rounded-xl border border-line bg-surface p-4 text-sm" data-testid="stop-detail">
          <h3 className="mb-2 flex items-center gap-2 font-semibold text-ink">
            Stop loss <StatusPill tone={t.stop.protection === 'PROTECTED' ? 'gain' : 'loss'}>{t.stop.protection}</StatusPill>
          </h3>
          <dl>
            <Row label="Trigger price" value={t.stop.price} testId="stop-price" />
            <Row label="Trigger basis" value={t.stop.basis === 'MARK' ? 'Mark price' : 'Last price'} />
            <Row label="Covers contracts" value={t.stop.contracts ?? '—'} testId="stop-contracts" />
            <Row label="Venue order" value={<span className="font-mono text-xs">{t.stop.orderRef}</span>} />
            <Row label="Verified" value={t.stop.verifiedAt ? fmt(t.stop.verifiedAt) : 'not verified'} />
          </dl>
          <p className="mt-2 text-xs text-subtle">
            {live ? `Attached to the opening order at ${venue} and verified against the filled quantity.` : 'Sent in the same simulated opening request as the entry and verified against the filled quantity.'}
          </p>
        </section>
        <section className="rounded-xl border border-line bg-surface p-4 text-sm">
          <h3 className="mb-2 font-semibold text-ink">Opening order</h3>
          <dl>
            <Row label="State" value={t.order.state} />
            <Row label="Client order ID" value={<span className="font-mono text-xs">{t.order.clientOrderId}</span>} />
            <Row label="Expected price" value={t.order.expectedPrice} />
            <Row label="Reserved" value={`${t.order.reservedUsdt} USDT`} />
            <Row label="Submitted" value={t.order.submittedAt ? fmt(t.order.submittedAt) : '—'} />
          </dl>
          <h4 className="mt-3 text-xs font-semibold text-subtle">Fills</h4>
          <ul className="mt-1 space-y-1 text-xs text-muted">
            {t.order.fills.map((f) => (
              <li key={f.id} data-testid="fill">
                {f.contracts} @ {f.price} · fee {f.feeUsdt} USDT · {fmt(f.filledAt)} · <span className="font-mono">{f.exchangeFillId}</span>
              </li>
            ))}
          </ul>
          <EntryExecutionRows entry={t.execution.entry} />
        </section>
        {(t.reversal || t.reversedFromPositionId) && (
          <section className="rounded-xl border border-line bg-surface p-4 text-sm lg:col-span-2" data-testid="reversal" data-status={t.reversal?.status ?? 'FROM'}>
            <h3 className="mb-2 font-semibold text-ink">Close and reverse</h3>
            {t.reversedFromPositionId && (
              <p className="text-muted">
                Opened by a reversal after the previous position was confirmed closed.{' '}
                <Link href={`/my-trades/${t.reversedFromPositionId}`} className="font-semibold text-accent hover:underline">
                  View the closed position
                </Link>
              </p>
            )}
            {t.reversal && (
              <p className="text-muted">
                {t.reversal.status === 'ENTRY_APPROVED' ? (
                  <StatusPill tone="gain">Reversed into a {live ? 'Live' : 'paper'} {t.reversal.side === 'LONG' ? 'Long' : 'Short'} · {(t.reversal.orderState ?? 'pending').toLowerCase()}</StatusPill>
                ) : t.reversal.status === 'SKIPPED' && isReversalWithheld(t.reversal.reason) ? (
                  <StatusPill tone="warn">Reverse entry withheld · {t.reversal.reason}</StatusPill>
                ) : t.reversal.status === 'SKIPPED' ? (
                  <StatusPill tone="neutral">Stayed flat · {t.reversal.reason}</StatusPill>
                ) : (
                  <StatusPill tone="warn">Opening leg pending</StatusPill>
                )}{' '}
                <span data-testid="reversal-reason">{t.reversal.reasonText}</span>{' '}
                {t.reversal.positionId && (
                  <Link href={`/my-trades/${t.reversal.positionId}`} className="font-semibold text-accent hover:underline">
                    View the new position
                  </Link>
                )}
              </p>
            )}
          </section>
        )}
        <section className="rounded-xl border border-line bg-surface p-4 text-sm" data-testid="targets">
          <h3 className="mb-2 font-semibold text-ink">Take-profit targets</h3>
          <p className="mb-2 text-xs text-muted" data-testid="trade-tp-plan">
            {takeProfitPlanLabel(t.takeProfitPlan, t.side)}
          </p>
          {t.targets.length === 0 ? (
            <p className="text-xs text-subtle">Take profit is off for this position.</p>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="text-subtle">
                <tr>
                  <th className="py-1 font-medium">Target</th>
                  <th className="py-1 font-medium">Trigger</th>
                  <th className="py-1 font-medium">Planned</th>
                  <th className="py-1 font-medium">Requested</th>
                  <th className="py-1 font-medium">Filled</th>
                  <th className="py-1 font-medium">Status</th>
                  <th className="py-1 font-medium">Execution</th>
                </tr>
              </thead>
              <tbody className="tabular-nums text-muted">
                {t.targets.map((x) => (
                  <tr key={x.levelId} data-testid="target" data-level={x.levelId} data-status={x.status}>
                    <td className="py-1 text-ink">
                      {x.ordinal}. {x.levelId} <span className="text-subtle">(+{x.movePct}% · {x.closePct}%)</span>
                    </td>
                    <td className="py-1">
                      {x.triggerPrice} <span className="text-subtle">{x.basis.toLowerCase()}</span>
                    </td>
                    <td className="py-1">{x.plannedContracts}</td>
                    <td className="py-1">{x.requestedContracts}</td>
                    <td className="py-1" data-testid="target-filled">
                      {x.filledContracts}
                    </td>
                    <td className="py-1 text-ink">{TARGET_STATUS_LABEL[x.status] ?? x.status}</td>
                    <td className="py-1">
                      <TargetExecution t={t} levelId={x.levelId} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <TakeProfitExecutionNote t={t} />
          <p className="mt-1 text-xs text-subtle">Only confirmed fills count; the stop is resized after each fill.</p>
        </section>
        <section className="rounded-xl border border-line bg-surface p-4 text-sm" data-testid="trailing-detail" data-status={t.trailing?.status ?? 'OFF'} data-kind={t.trailing?.kind ?? 'NONE'}>
          <h3 className="mb-2 font-semibold text-ink">{t.trailing ? trailingName(t.trailing.kind) : 'Trailing take profit'}</h3>
          {!t.trailing ? (
            <p className="text-xs text-subtle">No trailing exit for this position.</p>
          ) : (
            <dl>
              <Row label="State" value={TRAILING_STATUS_LABEL[t.trailing.status] ?? t.trailing.status} testId="trailing-state" />
              <Row label="Activation price" value={t.trailing.activationPrice ?? 'from entry (legacy)'} testId="trailing-activation" />
              <Row label="Trail distance · basis" value={`${t.trailing.distancePct}% · ${t.trailing.basis === 'MARK' ? 'mark price' : 'last price'}`} />
              <Row label={t.side === 'LONG' ? 'Highest since activation' : 'Lowest since activation'} value={t.trailing.watermark ?? '—'} testId="trailing-watermark" />
              <Row label="Closes at (only tightens)" value={t.trailing.level ?? '—'} testId="trailing-level" />
              <Row label="Quantity it manages" value={t.trailing.contracts !== null ? `${t.trailing.contracts} contracts` : '—'} testId="trailing-contracts" />
              <Row label="Activated" value={t.trailing.activatedAt ? fmt(t.trailing.activatedAt) : '—'} />
              {t.trailing.partial && (
                <>
                  <Row label="Close on each trigger" value={`${t.trailing.partial.closePct}% of the pool`} testId="trailing-close-pct" />
                  <Row label="Completed cycles" value={String(t.trailing.partial.cycles)} testId="trailing-cycles" />
                  <Row label={t.side === 'LONG' ? 'Rearms above' : 'Rearms below'} value={t.trailing.status === 'REARM' ? (t.trailing.partial.cycleExtreme ?? '—') : '—'} testId="trailing-rearm" />
                  <Row label="Trigger completing" value={t.trailing.partial.pendingContracts ? `${t.trailing.partial.pendingFilled}/${t.trailing.partial.pendingContracts} contracts` : '—'} testId="trailing-pending" />
                  <Row
                    label="Target close"
                    value={t.trailing.partial.targetClose ? `${t.trailing.partial.targetClose.price} · ${t.trailing.partial.targetClose.closePct}% · ${t.trailing.partial.targetClose.status}${t.trailing.partial.targetClose.contracts ? ` (${t.trailing.partial.targetClose.filled}/${t.trailing.partial.targetClose.contracts})` : ''}` : 'none'}
                    testId="trailing-target-close"
                  />
                </>
              )}
            </dl>
          )}
          <p className="mt-2 text-xs text-subtle">
            {t.trailing?.kind === 'STOP'
              ? 'Legacy trailing stop saved with this position: it closes the whole remaining quantity at market. The fixed stop stays at the venue.'
              : t.trailing?.partial
                ? 'Arms after the activation move, then on each pullback by the retracement closes its share of the pool (what the targets do not reserve). The rest stays open under the same stop loss at its original price; trailing rearms only after a new best price beyond the completed cycle.'
                : 'Arms after the activation move from the average entry, then closes its quantity at market when price pulls back by the trail distance from the best level. Targets keep their own quantity; the fixed stop loss stays at the venue for the whole position.'}
          </p>
        </section>
        <section className="rounded-xl border border-line bg-surface p-4 text-sm lg:col-span-2" data-testid="exits">
          <h3 className="mb-2 font-semibold text-ink">Exits</h3>
          {t.exits.length === 0 ? (
            <p className="text-xs text-subtle">No exit fills yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-xs">
                <thead className="text-subtle">
                  <tr>
                    <th className="py-1 font-medium">Filled</th>
                    <th className="py-1 font-medium">Reason</th>
                    <th className="py-1 font-medium">Contracts</th>
                    <th className="py-1 font-medium">Price</th>
                    <th className="py-1 font-medium">Realized P&amp;L</th>
                    <th className="py-1 font-medium">Fee</th>
                    <th className="py-1 font-medium">Margin released</th>
                    <th className="py-1 font-medium">Remaining</th>
                  </tr>
                </thead>
                <tbody className="text-muted tabular-nums">
                  {t.exits.map((x) => (
                    <tr key={x.id} data-testid="exit" data-reason={x.reason}>
                      <td className="py-1">{fmt(x.filledAt)}</td>
                      <td className="py-1 text-ink">{EXIT_LABEL[x.reason] ?? x.reason}</td>
                      <td className="py-1">{x.contracts}</td>
                      <td className="py-1">{x.price}</td>
                      <td className={`py-1 ${Number(x.realizedPnlUsdt) >= 0 ? 'text-gain' : 'text-loss'}`}>{signedUsdt(x.realizedPnlUsdt)}</td>
                      <td className="py-1">{x.feeUsdt} USDT</td>
                      <td className="py-1">{x.marginReleasedUsdt} USDT</td>
                      <td className="py-1">{x.remainingContracts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {t.closeOrders.length > 0 && (
            <>
              <h4 className="mt-3 text-xs font-semibold text-subtle">Close orders (reduce-only, simulated)</h4>
              <ul className="mt-1 space-y-1 text-xs text-muted">
                {t.closeOrders.map((o) => (
                  <li key={o.id} data-testid="close-order" data-state={o.state}>
                    {EXIT_LABEL[o.exitReason ?? ''] ?? o.exitReason} · {o.filledContracts}/{o.contracts} filled · {o.state}
                    {o.stateReason ? ` (${o.stateReason})` : ''} · {fmt(o.createdAt)} · <span className="font-mono">{o.clientOrderId}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
        <section className="rounded-xl border border-line bg-surface p-4 text-sm" data-testid="funding">
          <h3 className="mb-2 font-semibold text-ink">Funding (simulated)</h3>
          {t.funding.length === 0 ? (
            <p className="text-xs text-subtle">No funding booked. Funding is booked only from a settled funding rate at a settlement while the position was open; a predicted rate is never booked.</p>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="text-subtle">
                <tr>
                  <th className="py-1 font-medium">Settled</th>
                  <th className="py-1 font-medium">Rate</th>
                  <th className="py-1 font-medium">Contracts</th>
                  <th className="py-1 font-medium">Mark</th>
                  <th className="py-1 font-medium">Amount</th>
                </tr>
              </thead>
              <tbody className="text-muted tabular-nums">
                {t.funding.map((f) => (
                  <tr key={f.settledAt} data-testid="funding-row">
                    <td className="py-1">{fmt(f.settledAt)}</td>
                    <td className="py-1">{(Number(f.rate) * 100).toFixed(4)}%</td>
                    <td className="py-1">{f.contracts}</td>
                    <td className="py-1">{f.markPrice}</td>
                    <td className={`py-1 ${Number(f.amountUsdt) >= 0 ? 'text-gain' : 'text-loss'}`}>{signedUsdt(f.amountUsdt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <section className="rounded-xl border border-line bg-surface p-4 text-sm">
          <h3 className="mb-2 font-semibold text-ink">{live ? 'Live' : 'Paper'} ledger</h3>
          <ul className="space-y-1 text-xs">
            {t.ledger.map((l) => (
              <li key={l.id} className="flex justify-between gap-3">
                <span className="text-muted">
                  {l.kind} <span className="text-subtle">({l.bucket.toLowerCase().replace('_', ' ')})</span>
                </span>
                <span className="text-ink tabular-nums">{l.amountUsdt} USDT</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </PageContainer>
  );
}
