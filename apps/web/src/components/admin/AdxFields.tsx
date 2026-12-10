'use client';

import React from 'react';
import {
  ADX_DEFAULTS,
  ADX_HELP_TEXT,
  ADX_MODE_LABELS,
  adxRulePreview,
  adxSettingsSchema,
  CONDITIONAL_DEFAULT_DI_SCOPE,
  DI_SCOPE_LABELS,
  DMI_HELP_TEXT,
  dmiWindowBars,
  adxWarmupBars,
  type AdxMode,
  type AdxSettings,
  type DiConfirmationScope
} from '@trendpilot/domain';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Switch } from '../ui/Switch';
import { TextField } from '../ui/TextField';

/** Editable text values of the trend strength and direction filter (text keeps exactly what was typed). */
export interface AdxFormValues {
  mode: AdxMode;
  diLength: string;
  adxSmoothing: string;
  fixedAdxMinimum: string;
  conditionalAdxLower: string;
  conditionalAdxUpper: string;
  requireAdxRising: boolean;
  adxRiseCount: string;
  diConfirmationScope: DiConfirmationScope;
  /** DI points; shown only while DI confirmation is on (kept and validated while hidden). */
  minimumDiDifference: string;
  /** LEGACY_HYSTERESIS only (shown read-only-ish for versions that already use it). */
  activationThreshold: string;
  blockingThreshold: string;
  confirmationBars: string;
}

export const adxFormFrom = (s?: AdxSettings | null): AdxFormValues => {
  const d = s ?? ADX_DEFAULTS;
  return {
    mode: d.mode,
    diLength: String(d.diLength),
    adxSmoothing: String(d.adxSmoothing),
    fixedAdxMinimum: String(d.fixedAdxMinimum),
    conditionalAdxLower: String(d.conditionalAdxLower),
    conditionalAdxUpper: String(d.conditionalAdxUpper),
    requireAdxRising: d.requireAdxRising,
    adxRiseCount: String(d.adxRiseCount),
    diConfirmationScope: d.diConfirmationScope,
    minimumDiDifference: String(d.minimumDiDifference),
    activationThreshold: String(d.activationThreshold),
    blockingThreshold: String(d.blockingThreshold),
    confirmationBars: String(d.confirmationBars)
  };
};

/** Blank text stays NaN (rejected), never silently 0 or a default. */
const num = (s: string) => (s.trim() === '' ? Number.NaN : Number(s.trim()));

/** The request body block (validated by the same schema on the server). */
export const adxBodyOf = (f: AdxFormValues) => ({
  mode: f.mode,
  diLength: num(f.diLength),
  adxSmoothing: num(f.adxSmoothing),
  fixedAdxMinimum: num(f.fixedAdxMinimum),
  conditionalAdxLower: num(f.conditionalAdxLower),
  conditionalAdxUpper: num(f.conditionalAdxUpper),
  requireAdxRising: f.requireAdxRising,
  adxRiseCount: num(f.adxRiseCount),
  diConfirmationScope: f.diConfirmationScope,
  minimumDiDifference: num(f.minimumDiDifference),
  activationThreshold: num(f.activationThreshold),
  blockingThreshold: num(f.blockingThreshold),
  confirmationBars: num(f.confirmationBars),
  timeframeMode: 'STRATEGY' as const
});

/** Client-side check with the server's schema; errors keyed like the server's issue paths (`<prefix>.<field>`). */
export function adxClientErrors(f: AdxFormValues, prefix = 'adxFilter'): Record<string, string> {
  const r = adxSettingsSchema.safeParse(adxBodyOf(f));
  if (r.success) return {};
  const out: Record<string, string> = {};
  for (const i of r.error.issues) out[`${prefix}.${i.path.join('.')}`] ??= i.message;
  return out;
}

/**
 * "Trend strength and direction filter" controls. `modes` limits the selectable modes (the observation
 * candidate allows only Fixed / Conditional). Irrelevant controls are hidden; the DI scope option that
 * does not apply to Fixed mode is disabled with the reason.
 */
export function AdxFields({
  value,
  onChange,
  errors,
  prefix = 'adxFilter',
  timeframe,
  sourcesText,
  modes = ['OFF', 'FIXED', 'CONDITIONAL'],
  testId = 'adx-settings'
}: {
  value: AdxFormValues;
  onChange: (v: AdxFormValues) => void;
  errors: Record<string, string>;
  prefix?: string;
  timeframe: string;
  sourcesText?: React.ReactNode;
  modes?: AdxMode[];
  testId?: string;
}) {
  const set = (p: Partial<AdxFormValues>) => onChange({ ...value, ...p });
  const err = (k: string) => errors[`${prefix}.${k}`];
  const m = value.mode;
  const offered: AdxMode[] = m === 'LEGACY_HYSTERESIS' && !modes.includes(m) ? [...modes, m] : modes;
  const selectMode = (next: AdxMode) => {
    const patch: Partial<AdxFormValues> = { mode: next };
    // Explicitly choosing Conditional starts with DI confirmation in the conditional range (editable).
    if (next === 'CONDITIONAL' && m !== 'CONDITIONAL') patch.diConfirmationScope = CONDITIONAL_DEFAULT_DI_SCOPE;
    // Fixed has no conditional range; never leave an invalid combination selected.
    if (next === 'FIXED' && value.diConfirmationScope === 'CONDITIONAL_RANGE_ONLY') patch.diConfirmationScope = 'OFF';
    if (next === 'LEGACY_HYSTERESIS' || next === 'OFF') patch.diConfirmationScope = next === 'LEGACY_HYSTERESIS' ? 'OFF' : value.diConfirmationScope;
    set(patch);
  };
  const parsed = adxSettingsSchema.safeParse(adxBodyOf(value));
  const di = Number(value.diLength) || 0;
  const sm = Number(value.adxSmoothing) || 0;
  const rc = Number(value.adxRiseCount) || 0;
  return (
    <div className="space-y-3 rounded-lg border border-line bg-inset/50 p-3" data-testid={testId}>
      <div>
        <p className="text-sm font-semibold text-ink">Trend strength and direction filter</p>
        <p className="mt-0.5 text-xs text-muted">{ADX_HELP_TEXT}</p>
      </div>
      <SegmentedControl<AdxMode> label="Mode" value={m} onChange={selectMode} options={offered.map((x) => ({ value: x, label: ADX_MODE_LABELS[x] }))} error={err('mode')} />
      {m === 'LEGACY_HYSTERESIS' && (
        <p className="text-xs text-warn" data-testid="adx-legacy-note">
          This version uses the legacy hysteresis filter (ADX on before 9 Dec 2026). It is kept so existing strategies trade exactly as before. Choose Fixed or Conditional to use the new rules and DI
          confirmation.
        </p>
      )}
      {m !== 'OFF' && (
        <>
          <div className="grid gap-3 sm:grid-cols-4 sm:items-start">
            <TextField label="DI length" inputMode="numeric" value={value.diLength} onChange={(v) => set({ diLength: v })} error={err('diLength')} />
            <TextField label="ADX smoothing" inputMode="numeric" value={value.adxSmoothing} onChange={(v) => set({ adxSmoothing: v })} error={err('adxSmoothing')} />
            {m === 'FIXED' && <TextField label="Fixed ADX minimum" inputMode="decimal" value={value.fixedAdxMinimum} onChange={(v) => set({ fixedAdxMinimum: v })} error={err('fixedAdxMinimum')} />}
            {m === 'CONDITIONAL' && (
              <>
                <TextField label="Conditional lower bound" inputMode="decimal" value={value.conditionalAdxLower} onChange={(v) => set({ conditionalAdxLower: v })} error={err('conditionalAdxLower')} />
                <TextField label="Conditional upper bound" inputMode="decimal" value={value.conditionalAdxUpper} onChange={(v) => set({ conditionalAdxUpper: v })} error={err('conditionalAdxUpper')} />
              </>
            )}
            {m === 'LEGACY_HYSTERESIS' && (
              <>
                <TextField label="Activation threshold" inputMode="decimal" value={value.activationThreshold} onChange={(v) => set({ activationThreshold: v })} error={err('activationThreshold')} />
                <TextField label="Blocking threshold" inputMode="decimal" value={value.blockingThreshold} onChange={(v) => set({ blockingThreshold: v })} error={err('blockingThreshold')} />
                <TextField label="Confirmation bars" inputMode="numeric" value={value.confirmationBars} onChange={(v) => set({ confirmationBars: v })} error={err('confirmationBars')} />
              </>
            )}
          </div>
          {m === 'CONDITIONAL' && (
            <div className="grid gap-3 sm:grid-cols-2 sm:items-start">
              <Switch label="Require rising ADX in the conditional range" description="Strict: each value must be higher than the one before; equal values fail." checked={value.requireAdxRising} onChange={(v) => set({ requireAdxRising: v })} />
              {value.requireAdxRising && (
                <TextField
                  label="Rise count"
                  inputMode="numeric"
                  value={value.adxRiseCount}
                  onChange={(v) => set({ adxRiseCount: v })}
                  error={err('adxRiseCount')}
                  hint={rc >= 1 ? `${rc} consecutive increase${rc === 1 ? '' : 's'} across ${rc + 1} completed candles.` : undefined}
                />
              )}
            </div>
          )}
          {(m === 'FIXED' || m === 'CONDITIONAL') && (
            <SegmentedControl<DiConfirmationScope>
              label="DI confirmation"
              value={value.diConfirmationScope}
              onChange={(v) => set({ diConfirmationScope: v })}
              options={(['OFF', 'CONDITIONAL_RANGE_ONLY', 'ALL_ENTRIES'] as DiConfirmationScope[]).map((x) => ({ value: x, label: DI_SCOPE_LABELS[x], disabled: m === 'FIXED' && x === 'CONDITIONAL_RANGE_ONLY' }))}
              hint={m === 'FIXED' ? '"Only in the conditional range" does not apply to Fixed mode, which has no conditional range.' : undefined}
              error={err('diConfirmationScope')}
            />
          )}
          {(m === 'FIXED' || m === 'CONDITIONAL') && value.diConfirmationScope !== 'OFF' && (
            <div className="grid gap-3 sm:grid-cols-2 sm:items-start">
              <TextField
                label="Minimum DI difference"
                inputMode="decimal"
                value={value.minimumDiDifference}
                onChange={(v) => set({ minimumDiDifference: v })}
                error={err('minimumDiDifference')}
                hint="DI points (not %), 0–100. Long needs +DI − −DI ≥ this; Short needs −DI − +DI ≥ this. 0 = direction only."
              />
            </div>
          )}
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted" data-testid="adx-help">
            {DMI_HELP_TEXT.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
          <p className="text-xs text-muted">
            Timeframe: <span className="font-medium text-ink">follows the strategy ({timeframe})</span>.{' '}
            {m === 'LEGACY_HYSTERESIS'
              ? `Warm-up: ${adxWarmupBars(di, sm)} consecutive closed candles.`
              : `Each decision uses the signal candle and the ${di && sm && rc ? dmiWindowBars({ diLength: di, adxSmoothing: sm, adxRiseCount: rc }) - 1 : '?'} completed candles before it (Wilder warm-up).`}
          </p>
          {sourcesText && (
            <p className="text-xs text-muted" data-testid="adx-sources">
              {sourcesText}
            </p>
          )}
        </>
      )}
      <div className="rounded-md border border-line bg-surface p-2 text-xs" data-testid="adx-rule-preview">
        <p className="font-semibold text-ink">Rule preview</p>
        {parsed.success ? (
          adxRulePreview(parsed.data).map((l) => (
            <p key={l} className="text-muted">
              {l}
            </p>
          ))
        ) : (
          <p className="text-loss">Fix the highlighted values to see the rule preview.</p>
        )}
        <p className="mt-1 text-subtle">These are editable starting values, not optimized parameters or guaranteed improvements.</p>
      </div>
      {errors[prefix] && <p className="text-xs text-loss">{errors[prefix]}</p>}
    </div>
  );
}
