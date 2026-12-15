import React from 'react';
import type { EntryOutcomeDto, TakeProfitTargetDto, TradeDetailDto } from '@trendpilot/db';
import { StatusPill } from '../ui/StatusPill';

/**
 * What actually happened at the exchange, from TrendPilot's order records: how the entry filled,
 * where its fee came from, and each take-profit target's exchange state. Never inferred from the
 * saved settings or from the target definitions alone.
 */

const OUTCOME_TONE: Record<EntryOutcomeDto['outcome'], 'gain' | 'warn' | 'neutral' | 'accent'> = {
  MAKER_LIMIT_FILL: 'gain',
  MIXED: 'accent',
  MARKET_FALLBACK: 'warn',
  MARKET: 'neutral',
  SIMULATED: 'neutral',
  UNKNOWN: 'warn'
};
const OUTCOME_LABEL: Record<EntryOutcomeDto['outcome'], string> = {
  MAKER_LIMIT_FILL: 'Maker limit fill',
  MIXED: 'Limit + market fallback',
  MARKET_FALLBACK: 'Market fallback',
  MARKET: 'Market order',
  SIMULATED: 'Simulated',
  UNKNOWN: 'Classification unknown'
};
const REASON_TEXT: Record<string, string> = {
  MAKER_EXECUTION_OFF: 'maker execution is switched off on this platform',
  POSITION_MODE_NOT_SUPPORTED: 'the Bitunix account is not in Hedge mode',
  EXCHANGE_NOT_SUPPORTED: 'not available on this exchange',
  NOT_LIVE: 'Live orders only',
  VENUE_HAS_NO_MAKER_OPERATIONS: 'the exchange connection has no maker operations'
};
export const executionReasonText = (r: string | null) => (r ? (REASON_TEXT[r] ?? (r.startsWith('CAPABILITY_UNVERIFIED:') ? `${r.slice('CAPABILITY_UNVERIFIED:'.length)} has not been verified on a pilot` : r)) : null);

export function EntryExecutionRows({ entry }: { entry: EntryOutcomeDto | null }) {
  if (!entry) return null;
  const why = executionReasonText(entry.reason);
  return (
    <div className="mt-2 space-y-1 text-xs" data-testid="entry-execution" data-outcome={entry.outcome}>
      <p className="flex flex-wrap items-center gap-1.5 text-muted">
        <span className="text-subtle">Entry execution</span>
        <StatusPill tone={OUTCOME_TONE[entry.outcome]}>{OUTCOME_LABEL[entry.outcome]}</StatusPill>
        <span>
          {entry.text}
          {why ? ` — ${why}` : ''}
        </span>
      </p>
      <p className="text-muted" data-testid="entry-fee" data-fee-source={entry.fee.source}>
        <span className="text-subtle">Entry fee</span> {entry.fee.amount} · {entry.fee.text}
      </p>
      <p className="text-muted" data-testid="entry-liquidity">
        <span className="text-subtle">Maker / taker</span>{' '}
        {entry.liquidity
          ? `${entry.liquidity.classification.toLowerCase()} as labelled by the exchange (maker ${entry.liquidity.maker}, taker ${entry.liquidity.taker}${entry.liquidity.unknown !== '0' ? `, unlabelled ${entry.liquidity.unknown}` : ''})`
          : 'not reported for this fill'}
      </p>
    </div>
  );
}

const STATE_TONE: Record<TakeProfitTargetDto['exchange']['state'], 'gain' | 'warn' | 'neutral' | 'loss' | 'accent'> = {
  NONE: 'neutral',
  SUBMITTING: 'warn',
  PENDING: 'accent',
  PARTIALLY_FILLED: 'accent',
  CANCEL_PENDING: 'warn',
  FILLED: 'gain',
  REFUSED: 'loss',
  NOT_AT_VENUE: 'loss',
  CANCELED: 'neutral'
};

/** The target's execution label (exchange state when a limit exists; software trigger otherwise). */
export function TargetExecution({ t, levelId }: { t: Pick<TradeDetailDto, 'execution'>; levelId: string }) {
  const x = t.execution.takeProfit?.targets.find((y) => y.levelId === levelId);
  if (!x) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="target-execution" data-exchange-state={x.exchange.state}>
      {x.exchange.state !== 'NONE' && x.status !== 'DONE' && <StatusPill tone={STATE_TONE[x.exchange.state]}>{x.exchange.state.replace('_', ' ').toLowerCase()}</StatusPill>}
      <span>{x.label}</span>
    </span>
  );
}

/** One line under the targets: requested execution and why limits are not resting, when they are not. */
export function TakeProfitExecutionNote({ t }: { t: Pick<TradeDetailDto, 'execution' | 'mode'> }) {
  const tp = t.execution.takeProfit;
  if (!tp || !tp.targets.length) return null;
  const anyLimit = tp.targets.some((x) => x.exchange.state !== 'NONE');
  const software = tp.targets.filter((x) => x.status !== 'DONE' && x.execution === 'SOFTWARE');
  const fromJob = software.map((x) => x.executionNote?.match(/^limit take profit unavailable \((.*)\)$/)?.[1] ?? x.executionNote).filter(Boolean) as string[];
  const notes = [...new Set(fromJob.length ? fromJob : tp.unavailableReason ? [tp.unavailableReason] : [])];
  const policy = tp.marketFallback
    ? ' Market fallback is ON: a target that cannot rest closes at market (taker fee).'
    : ' Maker-only: a target that cannot rest is shown as not placed and is not closed at market.';
  const ownedNotResting = tp.targets.filter((x) => x.status !== 'DONE' && x.execution === 'EXCHANGE_LIMIT' && !x.exchangeConfirmed).length;
  const text =
    tp.requested === 'MAKER_LIMIT'
      ? anyLimit || ownedNotResting
        ? `Limit take profit requested: each target rests as a Post Only closing limit at Bitunix; "Resting on Bitunix" appears only after Bitunix accepted it.${policy}`
        : `Limit take profit was requested, but no closing limit has been placed at the exchange for this position.${notes.length ? ` Reason: ${notes.map((n) => executionReasonText(n)).join('; ')}.` : ''} The targets run on TrendPilot’s software trigger (market close).`
      : t.mode === 'LIVE'
        ? 'Market take profit (the saved setting): TrendPilot watches each target and closes its share with a reduce-only market order. No take-profit order rests at the exchange.'
        : 'Each target closes its share of the opening quantity with a simulated reduce-only market order.';
  return (
    <p className="mt-2 text-xs text-subtle" data-testid="tp-execution-note" data-requested={tp.requested}>
      {text}
    </p>
  );
}
