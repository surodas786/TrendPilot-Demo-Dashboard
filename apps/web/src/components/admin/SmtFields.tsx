'use client';

import React from 'react';
import {
  exchangeLabel,
  isSmtEnforcing,
  SMT_DEFAULTS,
  SMT_HELP_TEXT,
  SMT_MODE_EFFECT,
  SMT_MODE_LABELS,
  SMT_MODES,
  SMT_TIMEFRAMES,
  smtCounterpartBase,
  smtDetectionDelayCandles,
  smtSettingsSchema,
  type SmtMode,
  type SmtSettings,
  type SmtTimeframe
} from '@trendpilot/domain';
import type { InstrumentDto } from '@trendpilot/db';
import { SegmentedControl } from '../ui/SegmentedControl';
import { StatusPill } from '../ui/StatusPill';
import { Switch } from '../ui/Switch';
import { TextField } from '../ui/TextField';

/** Editable values of the SMT divergence section (text keeps exactly what was typed). */
export interface SmtFormValues {
  mode: SmtMode;
  /** "EXCHANGE:SYMBOL", or '' while nothing is chosen. */
  comparison: string;
  timeframe: SmtTimeframe;
  pivotLeft: string;
  pivotRight: string;
  pairToleranceCandles: string;
  minSwingBps: string;
  validityCandles: string;
  correlationEnabled: boolean;
  correlationLookback: string;
  minCorrelation: string;
}

export const smtFormFrom = (s?: SmtSettings | null): SmtFormValues => {
  const d = s ?? SMT_DEFAULTS;
  return {
    mode: d.mode,
    comparison: d.comparisonExchange && d.comparisonSymbol ? `${d.comparisonExchange}:${d.comparisonSymbol}` : '',
    timeframe: d.timeframe,
    pivotLeft: String(d.pivotLeft),
    pivotRight: String(d.pivotRight),
    pairToleranceCandles: String(d.pairToleranceCandles),
    minSwingBps: String(d.minSwingBps),
    validityCandles: String(d.validityCandles),
    correlationEnabled: d.correlationEnabled,
    correlationLookback: String(d.correlationLookback),
    minCorrelation: String(d.minCorrelation)
  };
};

/** Blank text stays NaN (rejected), never silently 0 or a default. */
const num = (s: string) => (s.trim() === '' ? Number.NaN : Number(s.trim()));

/** The request body block (validated by the same schema on the server). */
export const smtBodyOf = (f: SmtFormValues) => {
  const [exchange, symbol] = f.comparison.split(':');
  return {
    mode: f.mode,
    comparisonExchange: exchange || null,
    comparisonSymbol: symbol || null,
    timeframe: f.timeframe,
    pivotLeft: num(f.pivotLeft),
    pivotRight: num(f.pivotRight),
    pairToleranceCandles: num(f.pairToleranceCandles),
    minSwingBps: num(f.minSwingBps),
    validityCandles: num(f.validityCandles),
    correlationEnabled: f.correlationEnabled,
    correlationLookback: num(f.correlationLookback),
    minCorrelation: num(f.minCorrelation)
  };
};

/** Client-side check with the server's schema; errors keyed like the server's issue paths. */
export function smtClientErrors(f: SmtFormValues): Record<string, string> {
  const r = smtSettingsSchema.safeParse(smtBodyOf(f));
  if (r.success) return {};
  const out: Record<string, string> = {};
  for (const i of r.error.issues) out[`smtFilter.${i.path.join('.')}`] ??= i.message;
  return out;
}

/** "SMT divergence": optional market context from the confirmed swings of two correlated contracts. */
export function SmtFields({
  value,
  onChange,
  errors,
  timeframe,
  pairs,
  approvedIds
}: {
  value: SmtFormValues;
  onChange: (v: SmtFormValues) => void;
  errors: Record<string, string>;
  timeframe: string;
  pairs: InstrumentDto[];
  approvedIds: string[];
}) {
  const set = (p: Partial<SmtFormValues>) => onChange({ ...value, ...p });
  const err = (k: string) => errors[`smtFilter.${k}`];
  const on = value.mode !== 'OFF';
  const candidates = pairs.filter((p) => smtCounterpartBase(p.base) !== null);
  const options = candidates.map((p) => ({ value: `${p.exchange}:${p.symbol}`, label: `${exchangeLabel(p.exchange)} ${p.symbol}` }));
  // Keep a saved contract that is no longer offered visible instead of silently dropping it.
  if (value.comparison && !options.some((o) => o.value === value.comparison)) options.push({ value: value.comparison, label: `${value.comparison} (not available)` });
  /** The other leg of the first approved pair, on the same exchange. */
  const suggested = () => {
    for (const p of candidates.filter((c) => approvedIds.includes(c.id))) {
      const other = candidates.find((c) => c.exchange === p.exchange && c.quote === p.quote && c.base === smtCounterpartBase(p.base));
      if (other) return `${other.exchange}:${other.symbol}`;
    }
    return '';
  };
  // Turning it on starts with OBSERVE, whichever way it was reached; enforcing is a second, deliberate step.
  const selectMode = (next: SmtMode) => set(value.mode === 'OFF' && next !== 'OFF' ? { mode: 'OBSERVE', comparison: value.comparison || suggested() } : { mode: next });
  const delay = smtDetectionDelayCandles({ pivotRight: Number(value.pivotRight) || 0, pairToleranceCandles: Number(value.pairToleranceCandles) || 0 });
  const tf = value.timeframe === 'STRATEGY' ? timeframe : value.timeframe;
  return (
    <div className="space-y-3 rounded-lg border border-line bg-inset/50 p-3" data-testid="smt-settings">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-semibold text-ink">SMT divergence</p>
        {on && <StatusPill tone={isSmtEnforcing(value.mode) ? 'warn' : 'neutral'}>{isSmtEnforcing(value.mode) ? 'Enforcing entries' : 'Observing only'}</StatusPill>}
      </div>
      <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted">
        {SMT_HELP_TEXT.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
      <SegmentedControl<SmtMode>
        label="Mode"
        value={value.mode}
        onChange={selectMode}
        options={SMT_MODES.map((x) => ({ value: x, label: SMT_MODE_LABELS[x], disabled: !on && isSmtEnforcing(x) }))}
        error={err('mode')}
        hint={on ? undefined : 'Start with Observe. The enforcing modes can be selected after that.'}
      />
      <p className="text-xs text-muted" data-testid="smt-effect">
        {SMT_MODE_EFFECT[value.mode]}
      </p>
      {on && (
        <>
          {options.length ? (
            <SegmentedControl<string> label="Comparison contract" value={value.comparison} onChange={(v) => set({ comparison: v })} options={options} error={err('comparisonSymbol') ?? err('comparisonExchange')} />
          ) : (
            <p className="text-xs text-loss">No published XAU or XAG pair. Add both contracts of the same exchange under Trading Pairs first.</p>
          )}
          <p className="text-xs text-muted">
            The contract names the XAU/XAG pair: both directions of the same pair share one analysis. Only entries on that exchange are covered, and both contracts must be published so their candles are collected.
          </p>
          <SegmentedControl<SmtTimeframe> label="Analysis timeframe" value={value.timeframe} onChange={(v) => set({ timeframe: v })} options={SMT_TIMEFRAMES.map((t) => ({ value: t, label: t === 'STRATEGY' ? `Strategy (${timeframe})` : t }))} error={err('timeframe')} />
          <div className="grid gap-3 sm:grid-cols-5 sm:items-start">
            <TextField label="Pivot left candles" inputMode="numeric" value={value.pivotLeft} onChange={(v) => set({ pivotLeft: v })} error={err('pivotLeft')} />
            <TextField label="Pivot right candles" inputMode="numeric" value={value.pivotRight} onChange={(v) => set({ pivotRight: v })} error={err('pivotRight')} />
            <TextField label="Max pair timing (candles)" inputMode="numeric" value={value.pairToleranceCandles} onChange={(v) => set({ pairToleranceCandles: v })} error={err('pairToleranceCandles')} />
            <TextField label="Min swing difference (bps)" inputMode="decimal" value={value.minSwingBps} onChange={(v) => set({ minSwingBps: v })} error={err('minSwingBps')} />
            <TextField label="Event validity (candles)" inputMode="numeric" value={value.validityCandles} onChange={(v) => set({ validityCandles: v })} error={err('validityCandles')} />
          </div>
          <p className="text-xs text-warn" data-testid="smt-delay">
            Detection delay: confirmed pivots are known late. With these values an event appears at least {delay} closed {tf} candle{delay === 1 ? '' : 's'} after the later swing candle, longer after flat tops or bottoms. Price may already have moved.
          </p>
          <Switch
            label="Return-correlation check"
            description="Pearson correlation of the two contracts' close-to-close log returns. Below the minimum, SMT is suspended; an enforcing mode then skips entries."
            checked={value.correlationEnabled}
            onChange={(v) => set({ correlationEnabled: v })}
          />
          {value.correlationEnabled && (
            <div className="grid gap-3 sm:grid-cols-2 sm:items-start">
              <TextField label="Correlation lookback (returns)" inputMode="numeric" value={value.correlationLookback} onChange={(v) => set({ correlationLookback: v })} error={err('correlationLookback')} />
              <TextField label="Minimum positive correlation" inputMode="decimal" value={value.minCorrelation} onChange={(v) => set({ minCorrelation: v })} error={err('minCorrelation')} />
            </div>
          )}
          <p className="text-xs text-subtle">These are trial settings, not optimized trading parameters.</p>
        </>
      )}
      {!on && Object.entries(errors).some(([k]) => k.startsWith('smtFilter.')) && <p className="text-xs text-loss">{Object.entries(errors).find(([k]) => k.startsWith('smtFilter.'))?.[1]}</p>}
    </div>
  );
}
