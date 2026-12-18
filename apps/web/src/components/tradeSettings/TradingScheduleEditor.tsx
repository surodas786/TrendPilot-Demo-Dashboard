'use client';

import React, { useMemo } from 'react';
import { PlusIcon, Trash2Icon } from 'lucide-react';
import { crossesMidnight, isHhMm, TRADING_WINDOW_HELP, weekdaysSummary, windowLabel, type TradingScheduleMode, type TradingWindowEntry, type Weekday } from '@trendpilot/domain';
import { Button } from '../ui/Button';
import { FilterSelect } from '../ui/FilterSelect';
import { SegmentedControl } from '../ui/SegmentedControl';
import { TextField } from '../ui/TextField';
import { blankWindow } from './draft';

interface Props {
  mode: TradingScheduleMode;
  windows: TradingWindowEntry[];
  timezone: string;
  weekdays: Weekday[];
  /** The block is paused (trading disabled) — shown so the three states are told apart. */
  paused: boolean;
  onChange: (patch: { scheduleMode?: TradingScheduleMode; windows?: TradingWindowEntry[]; timezone?: string }) => void;
  err: (path: string) => string | undefined;
  commit: (path: string) => void;
}

/** IANA zones offered: the runtime's list, plus Asia/Dhaka and the saved zone if missing. */
function timeZoneOptions(current: string): string[] {
  let all: string[] = [];
  try {
    all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    all = [];
  }
  const set = new Set(all);
  for (const z of ['Asia/Dhaka', 'UTC', current]) if (z) set.add(z);
  return [...set].sort((a, b) => a.localeCompare(b));
}

const validSpan = (w: TradingWindowEntry) => isHhMm(w.start.trim()) && isHhMm(w.end.trim()) && w.start.trim() !== w.end.trim();

/**
 * CFG-04 schedule editor: timezone, All day vs Scheduled, and window rows (one by default, any
 * number added, extra rows removable, each with its own enabled toggle). Validation messages come
 * from the shared schema (the server applies the same rules).
 */
export function TradingScheduleEditor({ mode, windows, timezone, weekdays, paused, onChange, err, commit }: Props) {
  const zones = useMemo(() => timeZoneOptions(timezone), [timezone]);
  const setWindow = (i: number, patch: Partial<TradingWindowEntry>) => onChange({ windows: windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) });
  const commitRow = (i: number) => {
    // Overlap messages sit on the later window's Start: reveal every row's fields together.
    windows.forEach((_, j) => {
      commit(`tradingSchedule.windows.${j}.start`);
      commit(`tradingSchedule.windows.${j}.end`);
    });
    commit(`tradingSchedule.windows.${i}.start`);
    commit('tradingSchedule.windows');
  };
  const enabledValid = windows.filter((w) => w.enabled && validSpan(w));
  const days = weekdaysSummary(weekdays);

  return (
    <div className="space-y-3" data-testid="trading-schedule">
      <FilterSelect label="Schedule timezone (trading days and windows)" value={timezone} options={zones.map((z) => ({ value: z, label: z }))} onChange={(v) => onChange({ timezone: v })} />
      {err('timezone') && <p className="text-xs text-loss">{err('timezone')}</p>}

      <SegmentedControl<TradingScheduleMode>
        label={`Trading hours · ${timezone} · 24-hour HH:mm`}
        value={mode}
        onChange={(v) => onChange({ scheduleMode: v })}
        options={[
          { value: 'ALL_DAY', label: 'All day (unrestricted)' },
          { value: 'WINDOWS', label: 'Scheduled windows' }
        ]}
        hint={TRADING_WINDOW_HELP}
      />
      <p className="text-xs text-subtle" data-testid="trading-schedule-state">
        {paused
          ? 'Trading disabled: this block is paused, so no new entries open whatever the schedule. Use Resume to enable it.'
          : mode === 'ALL_DAY'
            ? `Unrestricted: new entries at any time on the selected days (${days}).`
            : `Scheduled: new entries only inside an enabled window that starts on a selected day (${days}).`}
      </p>

      {mode === 'WINDOWS' && (
        <div className="space-y-2">
          {windows.map((w, i) => {
            const overnight = validSpan(w) && crossesMidnight({ start: w.start.trim(), end: w.end.trim() });
            const rowErr = err(`tradingSchedule.windows.${i}.start`) ?? err(`tradingSchedule.windows.${i}.end`) ?? err(`tradingSchedule.windows.${i}.id`);
            return (
              <div key={w.id} className="rounded-lg border border-line bg-inset/40 p-3" data-testid={`trading-window-row-${i}`}>
                <div className="flex flex-wrap items-end gap-3">
                  <span className="w-20 pb-2 text-sm font-medium text-ink">{windowLabel(i)}</span>
                  <TextField
                    className="w-28"
                    label="Start"
                    inputMode="numeric"
                    placeholder="HH:mm"
                    maxLength={5}
                    autoComplete="off"
                    value={w.start}
                    onChange={(v) => setWindow(i, { start: v })}
                    onBlur={() => commitRow(i)}
                    aria-label={`${windowLabel(i)} start`}
                  />
                  <TextField
                    className="w-28"
                    label="End (not included)"
                    inputMode="numeric"
                    placeholder="HH:mm"
                    maxLength={5}
                    autoComplete="off"
                    value={w.end}
                    onChange={(v) => setWindow(i, { end: v })}
                    onBlur={() => commitRow(i)}
                    aria-label={`${windowLabel(i)} end`}
                  />
                  {overnight && (
                    <span className="pb-2 text-xs font-medium text-warn" data-testid={`trading-window-next-day-${i}`}>
                      Ends next day
                    </span>
                  )}
                  <label className="flex items-center gap-2 pb-2 text-sm text-ink">
                    <input type="checkbox" checked={w.enabled} onChange={(e) => setWindow(i, { enabled: e.target.checked })} onBlur={() => commitRow(i)} data-testid={`trading-window-enabled-${i}`} />
                    Enabled
                  </label>
                  {windows.length > 1 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={Trash2Icon}
                      onClick={() => onChange({ windows: windows.filter((_, j) => j !== i) })}
                      aria-label={`Remove ${windowLabel(i)}`}
                      data-testid={`trading-window-remove-${i}`}
                    >
                      Remove
                    </Button>
                  )}
                </div>
                {rowErr && (
                  <p className="mt-2 text-xs text-loss" role="alert">
                    {rowErr}
                  </p>
                )}
              </div>
            );
          })}
          {err('tradingSchedule.windows') && (
            <p className="text-xs text-loss" role="alert">
              {err('tradingSchedule.windows')}
            </p>
          )}
          <Button variant="secondary" size="sm" icon={PlusIcon} onClick={() => onChange({ windows: [...windows, blankWindow()] })} data-testid="trading-window-add">
            Add time window
          </Button>
          <div className="rounded-lg bg-inset px-3 py-2 text-xs text-muted" data-testid="trading-schedule-preview">
            <p className="font-medium text-ink">Preview ({timezone})</p>
            {enabledValid.length === 0 ? (
              <p>No enabled window yet — new entries would be blocked.</p>
            ) : (
              <ul className="list-disc pl-4">
                {enabledValid.map((w) => (
                  <li key={w.id}>
                    {crossesMidnight({ start: w.start.trim(), end: w.end.trim() })
                      ? `${w.start.trim()} on each selected day until ${w.end.trim()} the next day (the starting day decides)`
                      : `${w.start.trim()} until ${w.end.trim()} on each selected day`}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-1">Selected starting days: {days}. Entries outside these windows are skipped, not queued for later. Stop loss, take profit, trailing and closes keep working at all times.</p>
          </div>
        </div>
      )}
    </div>
  );
}
