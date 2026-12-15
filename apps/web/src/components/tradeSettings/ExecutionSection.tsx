'use client';

import React, { useEffect, useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import { MAKER_BOUNDS } from '@trendpilot/domain';
import { cn } from '@/lib/cn';
import { api } from '@/lib/api';
import { DecimalField } from '../ui/DecimalField';
import { Switch } from '../ui/Switch';
import { TextField } from '../ui/TextField';
import type { Draft } from './draft';

interface Props {
  draft: Draft;
  errors: Record<string, string>;
  showErrors: boolean;
  onChange: (patch: Partial<Draft>) => void;
  exchange: string | null;
  mode: 'PAPER' | 'LIVE';
}

type Support = { entry: { available: boolean; reason: string | null }; takeProfit: { available: boolean; reason: string | null } };

const REASON_TEXT: Record<string, string> = {
  MAKER_EXECUTION_OFF: 'switched off on this platform (MAKER_EXECUTION). Entries use market execution.',
  LIMIT_TAKE_PROFIT_OFF: 'switched off on this platform (LIMIT_TAKE_PROFIT). Targets use the software trigger and a market close.',
  EXCHANGE_NOT_SUPPORTED: 'implemented for Bitunix pairs only.',
  POSITION_MODE_NOT_SUPPORTED: 'your Bitunix account must be in Hedge mode (TrendPilot never changes it).',
  NOT_LIVE: 'applies to Live orders only.'
};
export const executionReasonText = (r: string | null) =>
  !r ? '' : r.startsWith('CAPABILITY_UNVERIFIED:') ? `waiting for the administrator to record Bitunix capability ${r.split(':')[1]} (Admin → Live Trading).` : (REASON_TEXT[r] ?? r);

/** One feature's effective state: Active, Blocked (with reason) or Not used by this entry. */
function FeatureRow({ name, requested, state, testId }: { name: string; requested: boolean; state: { available: boolean; reason: string | null } | null; testId: string }) {
  const label = !state ? 'Checking…' : state.available ? (requested ? 'Active' : 'Available (not selected)') : requested ? 'Blocked' : 'Unavailable';
  const tone = state?.available ? (requested ? 'text-gain' : 'text-subtle') : requested ? 'text-warn' : 'text-subtle';
  return (
    <li className="flex flex-wrap gap-x-2 text-xs" data-testid={testId} data-state={!state ? 'LOADING' : state.available ? 'AVAILABLE' : 'BLOCKED'}>
      <span className="font-medium text-ink">{name}:</span>
      <span className={tone}>{label}</span>
      {state && !state.available && <span className="text-subtle">— {executionReasonText(state.reason)}</span>}
    </li>
  );
}

/**
 * Order execution (fee reduction). Maker-first entry rests a Post Only limit at the touch of the
 * Bitunix book, then sends only the unfilled remainder at market within the price guard. Limit take
 * profit rests Post Only closing orders at the fixed targets. Stop loss, Trailing take profit and
 * signal / manual closes always execute at market.
 */
export function ExecutionSection({ draft, errors, showErrors, onChange, exchange, mode }: Props) {
  const configured = draft.execEntryMode !== 'MARKET' || draft.execTpMode !== 'MARKET';
  const [open, setOpen] = useState(configured);
  const [support, setSupport] = useState<Support | null>(null);
  const offered = exchange === 'BITUNIX' && mode === 'LIVE';
  useEffect(() => {
    if (!offered || !draft.instrumentId) return;
    let live = true;
    void api.executionSupport(draft.instrumentId, mode).then((r) => live && r.ok && setSupport(r.data));
    return () => {
      live = false;
    };
  }, [offered, draft.instrumentId, mode]);
  const err = (k: string) => (showErrors ? errors[`execution.${k}`] : undefined);
  const maker = draft.execEntryMode === 'MAKER_FIRST';
  const limitTp = draft.execTpMode === 'MAKER_LIMIT';
  const effEntry = !maker ? 'market' : support ? (support.entry.available ? 'maker-first' : 'market (maker-first blocked)') : 'maker-first';
  const effTp = !limitTp ? 'software trigger + market' : support ? (support.takeProfit.available ? `resting Post Only limits${draft.execTpFallback ? ', market fallback (taker)' : ', maker-only'}` : 'software trigger (limit take profit blocked)') : 'resting Post Only limits';
  const summary = !exchange
    ? 'Choose a pair first'
    : !offered
      ? `${exchange === 'MEXC' ? 'MEXC' : exchange} ${mode === 'LIVE' ? 'Live' : 'Paper'}: market entry, software take profit (maker features are Bitunix Live only)`
      : `Bitunix · Entry: ${effEntry} · Take profit: ${effTp}`;
  return (
    <section className="rounded-lg border border-line" data-testid="execution-section">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left">
        <span>
          <span className="block text-sm font-medium text-ink">Order execution</span>
          <span className="block text-xs text-subtle">{summary}</span>
        </span>
        <ChevronDownIcon className={cn('h-4 w-4 text-subtle transition-transform duration-150', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <div className="space-y-4 border-t border-line px-3 py-3">
          {!offered ? (
            <p className="text-xs text-subtle" data-testid="execution-not-offered">
              {exchange === 'MEXC'
                ? 'MEXC: entries are market orders with the stop loss attached, and take-profit targets use the software trigger with a market close. Post Only entry and resting take-profit limits are Bitunix-only features and are not available on MEXC.'
                : mode !== 'LIVE'
                  ? 'Paper orders are simulated at market. Post Only entry and resting take-profit limits apply to Bitunix Live orders only.'
                  : 'Orders on this pair use market execution.'}
            </p>
          ) : (
            <>
              <p className="text-xs text-subtle">
                A limit order is not a guarantee of a maker fill or a maker fee: maker / taker and fees are recorded as Bitunix reports them for each fill. The values below are limits you choose; they are not recommendations or proven optimal settings. Stop loss, Trailing take profit and signal or manual closes always execute at market.
              </p>
              <ul className="space-y-1 rounded-md border border-line bg-inset px-3 py-2" data-testid="execution-status">
                <li className="text-xs">
                  <span className="font-medium text-ink">Market entry:</span> <span className="text-gain">Active</span>
                  <span className="text-subtle"> — always available; used whenever maker-first is off or blocked.</span>
                </li>
                <FeatureRow name="Maker-first entry" requested={maker} state={support?.entry ?? null} testId="execution-status-entry" />
                <FeatureRow name="Limit take profit (Post Only closing limits)" requested={limitTp} state={support?.takeProfit ?? null} testId="execution-status-tp" />
                <li className="text-xs">
                  <span className="font-medium text-ink">Market fallback for targets:</span> <span className={draft.execTpFallback ? 'text-warn' : 'text-subtle'}>{draft.execTpFallback ? 'On (taker fees)' : 'Off'}</span>
                </li>
                <li className="text-xs">
                  <span className="font-medium text-ink">Stop loss:</span> <span className="text-gain">Active</span>
                  <span className="text-subtle"> — attached to the Bitunix entry and kept for the remaining position.</span>
                </li>
              </ul>
              <Switch
                label="Maker-first entry"
                description="Places a Post Only limit at the best bid (Long) or best ask (Short) of the Bitunix order book. After the waiting period the unfilled part is cancelled; only that remainder may go to market, and only if the price has not moved against the entry beyond your limit."
                checked={maker}
                onChange={(v) => onChange(v ? { execEntryMode: 'MAKER_FIRST', execWaitSeconds: draft.execWaitSeconds || '30', execDeviationPct: draft.execDeviationPct } : { execEntryMode: 'MARKET', execWaitSeconds: '', execDeviationPct: '', execRepricing: false, execRepriceSeconds: '', execRepriceAttempts: '' })}
              />
              {maker && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <TextField
                    label="Maker waiting period"
                    inputMode="numeric"
                    value={draft.execWaitSeconds}
                    onChange={(v) => onChange({ execWaitSeconds: v })}
                    error={err('entry.makerWaitSeconds')}
                    hint={`${MAKER_BOUNDS.waitSeconds.min}–${MAKER_BOUNDS.waitSeconds.max} s. Longer waits fill as maker more often but the price can move away.`}
                    trailing={<span className="pr-2 text-xs text-subtle">s</span>}
                  />
                  <DecimalField
                    label="Max adverse price deviation"
                    value={draft.execDeviationPct}
                    onChange={(v) => onChange({ execDeviationPct: v })}
                    error={err('entry.maxAdverseDeviationPct')}
                    hint={`${MAKER_BOUNDS.deviationPct.min}–${MAKER_BOUNDS.deviationPct.max}%. Measured from the best ask (Long) / best bid (Short) at the first decision, against the worst book level the remainder would reach. A pre-trade check: the final market fill can still differ.`}
                    trailing={<span className="pr-2 text-xs text-subtle">%</span>}
                  />
                  <div className="sm:col-span-2">
                    <Switch
                      label="Reprice while waiting"
                      description="Off by default. When on, the limit is cancelled (confirmed) and placed again at the new touch at most the set number of times, never past the waiting period; the reference price for the deviation limit does not move."
                      checked={draft.execRepricing}
                      onChange={(v) => onChange(v ? { execRepricing: true, execRepriceSeconds: draft.execRepriceSeconds || '10', execRepriceAttempts: draft.execRepriceAttempts || '1' } : { execRepricing: false, execRepriceSeconds: '', execRepriceAttempts: '' })}
                    />
                  </div>
                  {draft.execRepricing && (
                    <>
                      <TextField label="Repricing interval" inputMode="numeric" value={draft.execRepriceSeconds} onChange={(v) => onChange({ execRepriceSeconds: v })} error={err('entry.repricing.intervalSeconds')} hint={`${MAKER_BOUNDS.repriceIntervalSeconds.min}–${MAKER_BOUNDS.repriceIntervalSeconds.max} s, shorter than the waiting period.`} trailing={<span className="pr-2 text-xs text-subtle">s</span>} />
                      <TextField label="Maximum repricing attempts" inputMode="numeric" value={draft.execRepriceAttempts} onChange={(v) => onChange({ execRepriceAttempts: v })} error={err('entry.repricing.maxAttempts')} hint={`${MAKER_BOUNDS.repriceMaxAttempts.min}–${MAKER_BOUNDS.repriceMaxAttempts.max}.`} />
                    </>
                  )}
                  {(err('entry') || err('entry.repricing')) && <p className="text-xs text-loss sm:col-span-2">{err('entry') ?? err('entry.repricing')}</p>}
                </div>
              )}
              <Switch
                label="Limit take profit (fixed and split targets)"
                description="After Bitunix confirms the entry fill, a separate Post Only closing limit is placed at each fixed or split target for its share of the filled quantity. It fills only if the price trades through it; a touch is not a fill. Maker-only: a target the price has already reached, a share below the exchange minimum, or an order Bitunix refuses is shown as not placed and is NOT closed at market. The stop loss stays active throughout."
                checked={draft.execTpMode === 'MAKER_LIMIT'}
                onChange={(v) => onChange(v ? { execTpMode: 'MAKER_LIMIT' } : { execTpMode: 'MARKET', execTpFallback: false })}
              />
              {draft.execTpMode === 'MAKER_LIMIT' && (
                <Switch
                  label="Market fallback for targets that cannot rest (taker fees)"
                  description="Off by default. When on, a target that is already reached, below the exchange minimum, or refused by Bitunix closes its share at market instead (taker fee). Resting limits are never converted to market or moved."
                  checked={draft.execTpFallback}
                  onChange={(v) => onChange({ execTpFallback: v })}
                />
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
