'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRightIcon, CalculatorIcon, CopyIcon, InfoIcon, LockIcon, PencilIcon, RotateCcwIcon, ZapIcon } from 'lucide-react';
import { toast } from 'sonner';
import {
  Decimal,
  crossesMidnight,
  directionPermitted,
  isDecimalString,
  isHhMm,
  isTradableExchange,
  adxSummary,
  liveUnavailableReason,
  MODE_LABELS,
  SIGNAL_GENERATOR_LABELS,
  NO_DAYS_WARNING,
  TRADING_DAYS_HELP,
  TRADING_WINDOW_HELP,
  WEEKDAY_LABELS,
  WEEKDAYS,
  sidesOf,
  type BlockMode,
  exitPlanSourceLabel,
  type AdminExitView,
  type Direction,
  type MarginMode,
  type OrderBlockDto,
  type PriceBasis,
  type StopType,
  type Weekday
} from '@trendpilot/domain';
import type { InstrumentDto, StrategyVersionDto } from '@trendpilot/db';
import { api, type ApiFailure, type ModeChangeStatus } from '@/lib/api';
import { Button } from '../ui/Button';
import { ChipCheckboxGroup } from '../ui/ChipCheckboxGroup';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { DecimalField } from '../ui/DecimalField';
import { FilterSelect } from '../ui/FilterSelect';
import { SegmentedControl } from '../ui/SegmentedControl';
import { TextField } from '../ui/TextField';
import { MultipleEntriesSection } from './MultipleEntriesSection';
import { PreviewPanel, type PreviewResult } from './PreviewPanel';
import { RiskSection } from './RiskSection';
import { ExecutionSection } from './ExecutionSection';
import { ExitPlanEditor } from './ExitPlanEditor';
import {
  BASIS_LABELS,
  exitDraftFrom,
  defaultLeverage,
  DIRECTION_LABELS,
  draftFromBlock,
  errorMap,
  exitDefaults,
  indicatorText,
  newDraft,
  OPPOSITE_LABELS,
  pairLabel,
  pairOptionLabel,
  costCurrency,
  exchangeName,
  supportsMode,
  settingsPayload,
  validateDraft,
  versionChoices,
  versionLabel,
  type Draft
} from './draft';

const pct = <span className="pr-2 text-xs text-subtle">%</span>;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4 border-b border-line pb-5 last:border-b-0">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {children}
    </section>
  );
}

const formatMoney = (v: Decimal, currency: string) => `${v.toDecimalPlaces(2).toFixed(2)} ${currency}`;

interface Props {
  existing?: OrderBlockDto;
  instruments: InstrumentDto[];
  versions: StrategyVersionDto[];
  /** Instruments that already have a block in each mode (one block per pair and mode). */
  takenByMode: { PAPER: string[]; LIVE: string[] };
  /** Status of the investor's MEXC connection (null = none). Live needs VERIFIED (liveUnavailableReason). */
  liveConnectionStatus: string | null;
  bitunixConnectionStatus?: string | null;
  /** Lighter connection status and the Lighter markets in this investor's Lighter Live scope. */
  lighterConnectionStatus?: string | null;
  lighterLiveIds?: string[];
  /** New entry prefilled from a saved block's settings, in `mode` (same pair). */
  copyFrom?: { block: OrderBlockDto; mode: BlockMode };
  timezone: string;
  onDone: (saved?: OrderBlockDto) => void;
  /** Open another saved block in the editor (the existing block in the destination mode). */
  onEditBlock?: (id: string) => void;
  /** Start a new block in `mode` from this block's saved settings. */
  onCopyToMode?: (block: OrderBlockDto, mode: BlockMode) => void;
  /**
   * Per instrument ID: the admin definition a synced block of that pair follows (its enabled pair
   * override, else the global rule). Missing = none published for that pair.
   */
  adminExits?: Record<string, AdminExitView>;
  /** Per exchange and mode: why partial exits are not verified as protected (null = verified). */
  protectionLimitations?: Record<string, { PAPER: string | null; LIVE: string | null }>;
}

/** Adapted from the MagicPatterns TokenBlockEditor; persists through /v1/me/order-blocks. */
export function OrderBlockEditor({ existing, instruments, versions, takenByMode, liveConnectionStatus, bitunixConnectionStatus = null, lighterConnectionStatus = null, lighterLiveIds = [], copyFrom, timezone, onDone, onEditBlock, onCopyToMode, adminExits = {}, protectionLimitations = {} }: Props) {
  /** The same rule as the server: Live needs a verified connection to the pair's exchange. */
  // Live entries can be CONFIGURED with any verified exchange connection (a Lighter one included);
  // activation is decided server-side.
  const anyLive = liveUnavailableReason(liveConnectionStatus) === null || liveUnavailableReason(bitunixConnectionStatus, 'BITUNIX') === null || lighterConnectionStatus === 'VERIFIED';
  let liveReason = liveUnavailableReason(liveConnectionStatus);
  const liveConnected = anyLive;
  const savedMode = existing ? (existing.mode as BlockMode) : undefined;
  const availableFor = (m: BlockMode) => instruments.filter((i) => i.status === 'PUBLISHED' && supportsMode(i, m) && !takenByMode[m].includes(i.id));
  // A new entry starts in Paper when a Paper pair is free; otherwise in Live when Live is usable and
  // has a free pair (e.g. an investor whose only approved pair is Live-only Bitunix XAUUSDT).
  const [mode, setMode] = useState<BlockMode>(() => savedMode ?? copyFrom?.mode ?? (availableFor('PAPER').length === 0 && liveConnected && availableFor('LIVE').length > 0 ? 'LIVE' : 'PAPER'));
  /** Free published pairs that only Live can trade (Bitunix): offered with "Switch to Live" in Paper. */
  const liveOnlyPairs = instruments.filter((i) => i.status === 'PUBLISHED' && !supportsMode(i, 'PAPER') && !takenByMode.LIVE.includes(i.id));
  const available = availableFor(mode);
  const [draft, setDraft] = useState<Draft>(() =>
    existing ? draftFromBlock(existing) : copyFrom ? draftFromBlock(copyFrom.block) : newDraft(available[0], available[0] ? versionChoices(versions, available[0].id)[0] : undefined)
  );
  /** Editing: may this block switch to the other mode (server check, including open positions and orders)? */
  const otherMode: BlockMode | undefined = savedMode && (savedMode === 'PAPER' ? 'LIVE' : 'PAPER');
  const [modeStatus, setModeStatus] = useState<ModeChangeStatus | null>(null);
  const [confirmModeChange, setConfirmModeChange] = useState(false);
  const modeChanging = Boolean(savedMode && mode !== savedMode);
  const existingId = existing?.id;
  useEffect(() => {
    if (!existingId || !otherMode) return;
    let current = true;
    void api.modeChangeStatus(existingId, otherMode).then((r) => {
      if (current && r.ok) setModeStatus(r.data);
    });
    return () => {
      current = false;
    };
  }, [existingId, otherMode]);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [exitsTouched, setExitsTouched] = useState(Boolean(existing));
  const [touched, setTouched] = useState(false);
  /** Fields the investor has left (blur): their messages show before Save is pressed. */
  const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
  const [serverIssues, setServerIssues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);

  const instrument = instruments.find((i) => i.id === draft.instrumentId);
  // The admin definition of THIS block's exchange and pair (never another pair's override).
  const adminExit: AdminExitView | null = adminExits[draft.instrumentId] ?? null;
  // Once a pair is chosen, Live follows THAT exchange's connection.
  // Lighter is Live-ready only inside the server-decided Lighter Live scope (none by default).
  const lighterLive = !!instrument && instrument.exchange === 'LIGHTER' && lighterLiveIds.includes(instrument.id);
  if (instrument)
    liveReason = liveUnavailableReason(
      instrument.exchange === 'BITUNIX' ? bitunixConnectionStatus : instrument.exchange === 'MEXC' ? liveConnectionStatus : instrument.exchange === 'LIGHTER' ? lighterConnectionStatus : null,
      instrument.exchange,
      { lighterLive }
    );
  /** Order cost and money amounts are in the pair's settlement currency (USDC on Lighter). */
  const ccy = costCurrency(instrument);
  const version = versions.find((v) => v.id === draft.strategyVersionId);
  /** The version the saved block uses now (a strategy switch applies to new entries only). */
  const existingVersion = existing ? versions.find((v) => v.id === existing.strategyVersionId) : undefined;
  const issues = useMemo(() => validateDraft(draft, instrument, version), [draft, instrument, version]);
  const errors = { ...errorMap(issues), ...serverIssues };
  const err = (path: string) => (touched || left.has(path) ? errors[path] : undefined);
  const commit = (path: string) => setLeft((cur) => (cur.has(path) ? cur : new Set(cur).add(path)));

  const update = (patch: Partial<Draft>) => {
    setServerIssues({});
    setPreview(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const updateExits = (patch: Partial<Draft>) => {
    setExitsTouched(true);
    update(patch);
  };

  const changePair = (id: string) => {
    const next = instruments.find((i) => i.id === id);
    const choices = versionChoices(versions, id);
    setPreview(null);
    setDraft((d) => ({
      ...d,
      instrumentId: id,
      strategyVersionId: choices.some((v) => v.id === d.strategyVersionId) ? d.strategyVersionId : (choices[0]?.id ?? ''),
      leverage: d.leverage !== null && next?.leverageChoices.includes(d.leverage) ? d.leverage : defaultLeverage(next),
      ...(exitsTouched ? {} : exitDefaults(next))
    }));
  };

  /**
   * Trading mode first: switching it refreshes the pairs that mode can trade, keeps the pair (and
   * its strategy) when it is still free in the new mode, and otherwise clears the incompatible
   * selection by moving to the first free pair (strategy re-picked for it), or none.
   */
  const changeMode = (m: BlockMode) => {
    setMode(m);
    setServerIssues({});
    setFormError(null);
    if (existing || copyFrom) return;
    const free = availableFor(m);
    if (free.some((i) => i.id === draft.instrumentId)) return;
    if (free[0]) changePair(free[0].id);
    else {
      setPreview(null);
      setDraft((d) => ({ ...d, instrumentId: '', strategyVersionId: '' }));
    }
  };

  const changeVersion = (id: string) => {
    const v = versions.find((x) => x.id === id);
    setDraft((d) => ({ ...d, strategyVersionId: id, direction: v && !directionPermitted(d.direction, v.permittedDirections) ? v.permittedDirections : d.direction }));
  };

  const strategyOptions = versionChoices(versions, draft.instrumentId, existing?.strategyVersionId ?? copyFrom?.block.strategyVersionId);
  const newerForPinned = existing && version && !version.isLatest ? versions.find((v) => v.packageId === version.packageId && v.isLatest) : undefined;

  const runPreview = async () => {
    setTouched(true);
    setFormError(null);
    if (issues.length) return;
    setPreviewing(true);
    const r = await api.previewDraft<PreviewResult>({ ...settingsPayload(draft), instrumentId: draft.instrumentId, mode });
    setPreviewing(false);
    if (r.ok) setPreview(r.data);
    else fail(r);
  };

  const fixedPair = existing ?? copyFrom?.block;
  const pairOptions = fixedPair
    ? [{ value: fixedPair.instrumentId, label: instrument ? pairOptionLabel(instrument) : fixedPair.symbol }]
    : available.map((i) => ({ value: i.id, label: pairOptionLabel(i) }));

  const cost = isDecimalString(draft.orderCostUsdt.trim()) ? new Decimal(draft.orderCostUsdt.trim()) : null;
  const notional = cost && cost.gt(0) && draft.leverage ? cost.times(draft.leverage) : null;

  const fail = (f: ApiFailure) => {
    if (f.code === 'MODE_CHANGE_BLOCKED' && f.details?.blocker && savedMode && otherMode) {
      // Things changed since the editor opened (e.g. an entry filled): show why, keep the saved mode.
      setModeStatus({ from: savedMode, to: otherMode, allowed: false, blocker: f.details.blocker as ModeChangeStatus['blocker'] });
      setMode(savedMode);
      setFormError(f.message);
    } else if (f.code === 'REVISION_CONFLICT') setFormError('This block was changed in another window. Close the panel and reopen it to load the latest version.');
    else if (f.issues.length) {
      setServerIssues(errorMap(f.issues));
      setFormError(f.message);
    } else setFormError(f.message);
  };

  /** Save: a mode switch on a saved block is confirmed first. */
  const requestSave = () => {
    setTouched(true);
    if (issues.length) return;
    if (modeChanging) setConfirmModeChange(true);
    else void submit(false);
  };

  const submit = async (activate: boolean) => {
    setTouched(true);
    setFormError(null);
    if (issues.length) return;
    setSaving(true);
    try {
      const settings = settingsPayload(draft);
      let saved: OrderBlockDto;
      if (existing) {
        const r = await api.updateBlock(existing.id, existing.revision, modeChanging ? { ...settings, mode } : settings);
        if (!r.ok) return fail(r);
        saved = r.data;
      } else {
        const r = await api.createBlock({ ...settings, instrumentId: draft.instrumentId, mode });
        if (!r.ok) return fail(r);
        saved = r.data;
        if (activate) {
          const a = await api.resumeBlock(saved.id, saved.revision);
          if (!a.ok) {
            toast.error('Saved, but not activated', { description: a.message });
            onDone(saved);
            return;
          }
          saved = a.data;
        }
      }
      if (modeChanging) toast.success(`Switched to ${MODE_LABELS[mode]}`, { description: 'Settings kept. The entry is paused; resume it when you are ready.' });
      else
        toast.success(activate ? 'Saved & activated — waiting for signal' : 'Order block saved', {
          description: saved.status === 'ACTIVE' ? 'No position opens until a matching signal arrives.' : 'Paused until you resume it.'
        });
      onDone(saved);
    } finally {
      setSaving(false);
    }
  };

  const noDays = draft.weekdays.length === 0;

  return (
    <div className="flex h-full flex-col">
      <div className="scrollbar-thin flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <Section title="Token and strategy">
          {existing && (
            <p className="flex items-start gap-2 text-xs text-muted">
              <LockIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              The pair identifies this entry and cannot change. Other edits, including the trading mode, apply to future entries only.
            </p>
          )}
          {copyFrom && (
            <p className="flex items-start gap-2 rounded-lg bg-inset px-3 py-2 text-xs text-muted" data-testid="copy-notice">
              <CopyIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              New {MODE_LABELS[copyFrom.mode]} entry with the saved settings of your {MODE_LABELS[copyFrom.block.mode as BlockMode]} entry. That entry, its positions and orders stay as they are.
            </p>
          )}
          <SegmentedControl<'PAPER' | 'LIVE'>
            label="Trading mode"
            value={mode}
            onChange={changeMode}
            options={
              existing
                ? (['PAPER', 'LIVE'] as const).map((m) => ({ value: m, label: MODE_LABELS[m], disabled: m !== savedMode && !modeStatus?.allowed }))
                : copyFrom
                  ? [{ value: copyFrom.mode, label: MODE_LABELS[copyFrom.mode] }]
                  : [
                      { value: 'PAPER' as const, label: 'Paper' },
                      { value: 'LIVE' as const, label: liveConnected
                          ? `Live (${[liveConnectionStatus === 'VERIFIED' && 'MEXC', bitunixConnectionStatus === 'VERIFIED' && 'Bitunix', lighterConnectionStatus === 'VERIFIED' && 'Lighter'].filter(Boolean).join(' / ')})`
                          : 'Live — connect an exchange first',
                        disabled: !liveConnected }
                    ]
            }
            hint={
              mode === 'LIVE'
                ? (instrument && !isTradableExchange(instrument.exchange) && !lighterLive
                    ? `You can save this ${exchangeName(instrument.exchange)} Live entry now; it stays paused and can be activated once your ${exchangeName(instrument.exchange)} account is approved for Live and the contract is on the Live allowlist (see the reason above).`
                    : lighterLive
                      ? 'Live sends real orders to your own Lighter account (USDC) with a linked native stop loss.'
                      : `Live sends real orders to your own ${instrument?.exchange === 'BITUNIX' ? 'Bitunix (Hedge mode)' : 'MEXC'} Futures account with the stop loss in the same request.`)
                  + ' Entries also need the platform switch, administrator approval of your account and limits, your own activation (Live Trading page) and a contract on the Live allowlist. Same strategy rules and prices as Paper; separate balance, orders and positions.'
                : 'Paper uses the simulator with an isolated paper balance. Same strategy rules and public prices as Live.'
            }
          />
          {!existing && !copyFrom && liveReason && (
            <p className="-mt-2 text-xs text-warn" data-testid="mode-unavailable">
              {liveConnected && instrument ? `Live for ${pairOptionLabel(instrument)} unavailable (other pairs can still trade Live): ` : 'Live unavailable: '}
              {liveReason}
            </p>
          )}
          {existing && otherMode && !modeStatus && (
            <p className="-mt-2 text-xs text-subtle" data-testid="mode-checking">
              Checking whether this entry can switch to {MODE_LABELS[otherMode]}…
            </p>
          )}
          {existing && otherMode && modeStatus?.blocker && (
            <div className="-mt-2 space-y-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2" data-testid="mode-unavailable" data-code={modeStatus.blocker.code}>
              <p className="text-xs text-ink">
                <span className="font-semibold">{MODE_LABELS[otherMode]} unavailable for this entry:</span> {modeStatus.blocker.message}
              </p>
              {modeStatus.blocker.code === 'DESTINATION_EXISTS' && onEditBlock && (
                <Button size="sm" icon={PencilIcon} onClick={() => onEditBlock((modeStatus.blocker as { destinationBlockId: string }).destinationBlockId)}>
                  Edit the {MODE_LABELS[otherMode]} entry
                </Button>
              )}
              {modeStatus.blocker.code === 'BLOCK_IN_USE' && onCopyToMode && (
                <Button size="sm" icon={CopyIcon} onClick={() => onCopyToMode(existing, otherMode)}>
                  Copy saved settings to a new {MODE_LABELS[otherMode]} entry
                </Button>
              )}
              {modeStatus.blocker.code === 'LIVE_UNAVAILABLE' && (
                <a href="/live-trading" className="inline-block text-xs font-semibold text-accent hover:underline">
                  Open Live Trading
                </a>
              )}
            </div>
          )}
          {modeChanging && savedMode && (
            <p className="-mt-2 flex items-start gap-2 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2 text-xs text-ink" data-testid="mode-change-notice">
              <ArrowLeftRightIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                Saving switches this entry from {MODE_LABELS[savedMode]} to {MODE_LABELS[mode]} for future entries. Strategy, trading days and window, sizing and exits are kept. The
                entry is paused after saving; resume it when you are ready. Past {MODE_LABELS[savedMode]} trades stay in {MODE_LABELS[savedMode]}.
              </span>
            </p>
          )}
          <FilterSelect label="Trading pair" value={draft.instrumentId} onChange={changePair} options={pairOptions.length ? pairOptions : [{ value: '', label: 'No pairs available' }]} disabled={Boolean(fixedPair)} />
          {!fixedPair && pairOptions.length === 0 && (
            <div className="-mt-2 space-y-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2" data-testid="no-pairs-reason">
              <p className="text-xs text-ink">
                {mode === 'PAPER'
                  ? liveOnlyPairs.length
                    ? `No pair can be traded in Paper: ${liveOnlyPairs.map((i) => pairOptionLabel(i)).join(', ')} ${liveOnlyPairs.length === 1 ? 'is' : 'are'} Live only (Paper simulates MEXC and Lighter contracts).`
                    : instruments.some((i) => i.status === 'PUBLISHED' && supportsMode(i, 'PAPER'))
                      ? 'Every Paper pair already has a Paper entry (one entry per pair and mode). Edit that entry instead.'
                      : 'No pair is published for Paper trading yet.'
                  : !liveConnected
                    ? `Live needs a verified exchange connection first. ${liveReason ?? ''}`
                    : instruments.some((i) => i.status === 'PUBLISHED')
                      ? 'Every published pair already has a Live entry (one entry per pair and mode). Edit that entry instead.'
                      : 'No pair is published yet.'}
              </p>
              {mode === 'PAPER' && liveOnlyPairs.length > 0 && liveConnected && (
                <Button size="sm" icon={ZapIcon} onClick={() => changeMode('LIVE')} data-testid="switch-to-live">
                  Switch to Live
                </Button>
              )}
              {mode === 'PAPER' && liveOnlyPairs.length > 0 && !liveConnected && (
                <a href="/live-trading" className="inline-block text-xs font-semibold text-accent hover:underline">
                  Connect and verify your exchange on Live Trading to use Live
                </a>
              )}
            </div>
          )}

          {err('instrumentId') && <p className="-mt-2 text-xs text-loss">{err('instrumentId')}</p>}
          {!fixedPair && mode === 'PAPER' && liveOnlyPairs.length > 0 && pairOptions.length > 0 && (
            <p className="-mt-2 text-xs text-subtle" data-testid="live-only-pairs">
              Live only (Paper simulates MEXC and Lighter contracts): {liveOnlyPairs.map((i) => pairOptionLabel(i)).join(', ')}.{' '}
              {liveConnected ? (
                <button type="button" className="font-semibold text-accent hover:underline" onClick={() => changeMode('LIVE')} data-testid="switch-to-live-inline">
                  Switch to Live
                </button>
              ) : (
                'Connect and verify the exchange on Live Trading to select it.'
              )}
            </p>
          )}
          {instrument && (
            <p className="-mt-2 text-xs text-subtle">
              Exchange: {exchangeName(instrument.exchange)} {instrument.exchange === 'LIGHTER' ? `${instrument.quote} perpetual` : 'Futures'} (derived from the pair) · {instrument.exchange === 'LIGHTER' ? 'native symbol' : 'execution symbol'}{' '}
              <span className="font-mono" data-testid="execution-symbol">
                {instrument.exchangeSymbol}
              </span>
              {instrument.marketId !== null ? <span data-testid="market-id">{` · market ID ${instrument.marketId}`}</span> : null}
              {instrument.exchange !== 'MEXC' ? ' · quantity in the base coin' : ''}
              {instrument.exchange !== 'MEXC' ? ` · settles in ${instrument.quote}` : ''}
              {instrument.isFixture ? ' · fixture metadata, not verified exchange limits' : ''}
            </p>
          )}
          {instrument && instrument.signalSources !== undefined && (
            <p className={`-mt-2 text-xs ${instrument.signalSources.length ? 'text-subtle' : 'text-warn'}`} data-testid="signal-sources">
              {instrument.signalSources.length ? `TradingView signals: ${instrument.signalSources.join(', ')}` : 'No TradingView route delivers signals to this contract yet: entries will not open until an administrator routes one.'}
            </p>
          )}
          <FilterSelect
            label="Strategy"
            value={draft.strategyVersionId}
            onChange={changeVersion}
            options={strategyOptions.length ? strategyOptions.map((v) => ({ value: v.id, label: versionLabel(v) })) : [{ value: '', label: instrument ? 'No strategy is approved for this pair' : 'Select a trading pair first' }]}
          />
          {!instrument && !fixedPair && (
            <p className="-mt-2 text-xs text-subtle" data-testid="no-strategy-no-pair">
              Select a trading pair first: strategies are approved per pair.
            </p>
          )}
          {instrument && strategyOptions.length === 0 && (
            <p className="-mt-2 text-xs text-warn" data-testid="no-strategy">
              No published strategy version includes {pairOptionLabel(instrument)} yet. An administrator has to publish a strategy version with this pair (Admin → Strategies) before it can be saved.
            </p>
          )}
          {err('strategyVersionId') && <p className="-mt-2 text-xs text-loss">{err('strategyVersionId')}</p>}
          {newerForPinned && draft.strategyVersionId === existing?.strategyVersionId && (
            <p className="-mt-2 flex items-start gap-1.5 text-xs text-muted" data-testid="pinned-notice">
              <InfoIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              This block stays pinned to v{version?.version}. Version {newerForPinned.version} is published; select it above to move this block.
            </p>
          )}
          {version && existingVersion && existingVersion.packageId !== version.packageId && (
            <p className="-mt-2 flex items-start gap-1.5 text-xs text-warn" data-testid="strategy-switch-notice">
              <InfoIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              Saving moves this block from “{existingVersion.packageName}” ({SIGNAL_GENERATOR_LABELS[existingVersion.signalGenerator]}) to “{version.packageName}” ({SIGNAL_GENERATOR_LABELS[version.signalGenerator]}) for new entries only. A position that is already open keeps its strategy version: its
              stop loss, take profit and trailing continue, and only the old strategy&rsquo;s signals can close it (its saved opposite-signal rule). A close-and-reverse from the old strategy closes it but does not open the opposite position. New entries wait until this pair is flat.
            </p>
          )}
          {version && (
            <p className="rounded-lg bg-inset px-3 py-2 text-xs text-muted" data-testid="strategy-summary">
              {indicatorText(version)} · <span data-testid="strategy-ema">EMA 200 filter {version.emaFilter === 'OFF' ? 'off' : 'on'} (set by the administrator for this version)</span> · <span data-testid="strategy-adx">{version.adxFilter?.enabled ? `ADX entry filter on: ${adxSummary(version.adxFilter)} (new entries only; exits unaffected)` : 'ADX entry filter off'}</span> · Opposite signal: {OPPOSITE_LABELS[version.oppositePolicy]} · Signal max age {version.signalMaxAgeSeconds}s. Published by the administrator; a version never changes after publishing.
            </p>
          )}
          <SegmentedControl<Direction>
            label="Direction"
            value={draft.direction}
            onChange={(v) => update({ direction: v })}
            options={(['LONG_ONLY', 'SHORT_ONLY', 'BOTH'] as const).map((d) => ({ value: d, label: DIRECTION_LABELS[d], disabled: version ? !directionPermitted(d, version.permittedDirections) : false }))}
            error={err('direction')}
          />
        </Section>

        <Section title="Trading days">
          <ChipCheckboxGroup
            label={
              <span className="flex flex-wrap items-baseline gap-x-2">
                New entries allowed on <span className="text-xs font-normal text-subtle">Timezone: {timezone}</span>
              </span>
            }
            description={TRADING_DAYS_HELP}
            options={WEEKDAYS.map((d) => ({ value: d, label: WEEKDAY_LABELS[d] }))}
            value={draft.weekdays}
            onChange={(v) => update({ weekdays: v as Weekday[] })}
            error={err('weekdays')}
          />
          {noDays && (
            <p role="status" className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
              {NO_DAYS_WARNING}
            </p>
          )}
          <div className="space-y-3" data-testid="trading-window">
            <SegmentedControl<'ALL_DAY' | 'HOURS'>
              label={`Trading window · Timezone: ${timezone} · 24-hour HH:mm`}
              value={draft.windowMode}
              onChange={(v) => update({ windowMode: v })}
              options={[
                { value: 'ALL_DAY', label: 'All day' },
                { value: 'HOURS', label: 'Set hours' }
              ]}
              hint={TRADING_WINDOW_HELP}
            />
            {draft.windowMode === 'HOURS' && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <TextField
                    label="Start (from)"
                    inputMode="numeric"
                    placeholder="HH:mm"
                    maxLength={5}
                    autoComplete="off"
                    value={draft.windowStart}
                    onChange={(v) => update({ windowStart: v })}
                    onBlur={() => commit('tradingWindow.start')}
                    error={err('tradingWindow.start')}
                  />
                  <TextField
                    label="End (until, not included)"
                    inputMode="numeric"
                    placeholder="HH:mm"
                    maxLength={5}
                    autoComplete="off"
                    value={draft.windowEnd}
                    onChange={(v) => update({ windowEnd: v })}
                    onBlur={() => commit('tradingWindow.end')}
                    error={err('tradingWindow.end') ?? err('tradingWindow')}
                  />
                </div>
                {isHhMm(draft.windowStart.trim()) && isHhMm(draft.windowEnd.trim()) && draft.windowStart.trim() !== draft.windowEnd.trim() && (
                  <p className="text-xs text-muted" data-testid="trading-window-summary">
                    {crossesMidnight({ start: draft.windowStart.trim(), end: draft.windowEnd.trim() })
                      ? `Overnight: from ${draft.windowStart.trim()} on each selected day until ${draft.windowEnd.trim()} the next morning (${timezone}). The day the window starts decides.`
                      : `From ${draft.windowStart.trim()} until ${draft.windowEnd.trim()} on each selected day (${timezone}).`}{' '}
                    Stop loss, take profit, trailing take profit and close signals keep working outside the window.
                  </p>
                )}
              </>
            )}
          </div>
        </Section>

        <Section title="Order size">
          <DecimalField
            label={`Order cost (${ccy})`}
            value={draft.orderCostUsdt}
            onChange={(v) => update({ orderCostUsdt: v })}
            onCommit={() => commit('orderCostUsdt')}
            hint="The margin allocated to each new entry, before fees."
            error={err('orderCostUsdt')}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <FilterSelect
                label="Leverage"
                value={draft.leverage ? String(draft.leverage) : ''}
                onChange={(v) => update({ leverage: v ? Number(v) : null })}
                options={[...(draft.leverage ? [] : [{ value: '', label: 'Select leverage' }]), ...(instrument?.leverageChoices ?? []).map((l) => ({ value: String(l), label: `${l}×` }))]}
              />
              {err('leverage') && <p className="mt-1 text-xs text-loss">{err('leverage')}</p>}
            </div>
            <SegmentedControl<MarginMode>
              label="Margin mode"
              value={draft.marginMode}
              onChange={(v) => update({ marginMode: v })}
              options={[
                { value: 'ISOLATED', label: 'Isolated' },
                { value: 'CROSS', label: 'Cross' }
              ]}
            />
          </div>
          <dl className="grid grid-cols-3 gap-2 rounded-lg bg-inset px-3 py-2.5 text-xs tabular-nums">
            <div>
              <dt className="text-subtle">Margin per entry</dt>
              <dd className="mt-0.5 text-sm text-ink">{cost && cost.gt(0) ? formatMoney(cost, ccy) : '—'}</dd>
            </div>
            <div>
              <dt className="text-subtle">Leverage</dt>
              <dd className="mt-0.5 text-sm text-ink">{draft.leverage ? `${draft.leverage}×` : '—'}</dd>
            </div>
            <div>
              <dt className="text-subtle">Target notional</dt>
              <dd className="mt-0.5 text-sm font-semibold text-ink">{notional ? formatMoney(notional, ccy) : '—'}</dd>
            </div>
          </dl>
          <p className="text-xs text-subtle">Estimate before fees and contract rounding. A full order preview arrives with sizing (EXE-01).</p>
        </Section>

        <Section title="Exits">
          {existing?.trailingConversionRequired && (
            <div role="status" data-testid="trailing-conversion-banner" className="flex gap-2 rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-ink">
              <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
              <p>
                <span className="font-semibold">New entries are on hold.</span> This block was saved with the old Trailing Stop, which is replaced by Trailing take
                profit. Enter Activate after profit (%) — it is not taken from the old trailing distance — or turn trailing off, then save. Open positions keep the
                behaviour they were opened with.
              </p>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-subtle">Percentages are price movement from entry.</p>
            <Button size="sm" variant="ghost" icon={RotateCcwIcon} onClick={() => setConfirmRestore(true)} disabled={!instrument}>
              Restore suggested values
            </Button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <SegmentedControl<StopType>
              label="Stop type"
              value={draft.stopType}
              onChange={(v) => updateExits({ stopType: v })}
              options={[
                { value: 'PERCENT', label: 'Percent' },
                { value: 'PRICE', label: 'Price' }
              ]}
            />
            <FilterSelect
              label="Stop trigger basis"
              value={draft.stopBasis}
              onChange={(v) => updateExits({ stopBasis: v as PriceBasis })}
              options={(['MARK', 'LAST'] as const).map((b) => ({ value: b, label: BASIS_LABELS[b] }))}
            />
          </div>
          <DecimalField
            label="Stop loss"
            value={draft.stopPct}
            onChange={(v) => updateExits({ stopPct: v })}
            onCommit={() => commit('stop')}
            hint={
              draft.stopType === 'PERCENT'
                ? 'Required. Distance from entry: below for longs, above for shorts. Sent with the opening order; protects the whole position before and after Trailing take profit activates.'
                : 'Required. Absolute trigger price. Must be below entry for longs and above for shorts — check the preview.'
            }
            error={err('stop')}
            trailing={draft.stopType === 'PERCENT' ? pct : <span className="pr-2 text-xs text-subtle">{ccy}</span>}
          />
          <p className="text-xs text-muted" data-testid="tp-sides-note">
            Take profit and Trailing take profit are set separately for Long and Short positions. The side of each confirmed entry selects its plan, which is saved with the position (a reversal uses the new side&apos;s plan).
            {draft.direction !== 'BOTH' &&
              ` This pair currently opens ${draft.direction === 'LONG_ONLY' ? 'Long' : 'Short'} positions only; the ${draft.direction === 'LONG_ONLY' ? 'Short' : 'Long'} settings are saved and apply once that side is allowed.`}
          </p>
          <div className="space-y-2 rounded-lg border border-line p-3" data-testid="sync-admin">
            <label className="flex items-start gap-2 text-sm text-ink">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--color-accent,#4f46e5)]"
                checked={draft.syncAdminExit}
                disabled={!adminExit && !draft.syncAdminExit}
                onChange={(e) => updateExits({ syncAdminExit: e.target.checked })}
                data-testid="sync-admin-checkbox"
              />
              <span>
                <span className="font-medium">Sync Admin Setting</span>
                <span className="block text-xs text-subtle">
                  Checked: Take profit and Trailing take profit follow the administrator&apos;s latest published Common Exit Definition, and later admin changes apply automatically. Unchecked: your own exit plan below applies. Your own values are kept while sync is on and come back when you turn it off.
                </span>
              </span>
            </label>
            {!adminExit && (
              <p className="text-xs text-warn" data-testid="sync-admin-unavailable">
                No Common Exit Definition is published yet, so there is no admin setting to follow. Your own exit plan applies.
              </p>
            )}
            {draft.syncAdminExit && adminExit && (
              <p className="text-xs text-muted" data-testid="sync-admin-version">
                Using the {exitPlanSourceLabel({ source: 'ADMIN', adminScope: adminExit.scope, adminVersion: adminExit.version, pairVersion: adminExit.pairVersion, pair: adminExit.pair })}, published{' '}
                {new Date(adminExit.publishedAt).toLocaleString()}. The fields below are inherited and read-only. Open positions keep the version they were opened with unless the administrator applies a change to them.
              </p>
            )}
          </div>
          <ExitPlanEditor
            draft={draft.syncAdminExit && adminExit ? exitDraftFrom(adminExit.plan) : draft}
            err={draft.syncAdminExit && adminExit ? () => undefined : err}
            commit={commit}
            onChange={updateExits}
            readOnly={draft.syncAdminExit && !!adminExit}
            inactiveSides={(['LONG', 'SHORT'] as const).filter((x) => !sidesOf(draft.direction).includes(x))}
            protectionLimitation={instrument ? (protectionLimitations[instrument.exchange]?.[mode] ?? null) : null}
          />
        </Section>

        <MultipleEntriesSection draft={draft} errors={errors} showErrors={touched} onChange={update} />
        <ExecutionSection draft={draft} errors={errors} showErrors={touched} onChange={update} exchange={instrument?.exchange ?? null} mode={mode} />
        <RiskSection draft={draft} errors={errors} showErrors={touched} onChange={update} currency={ccy} />

        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">Order preview</h3>
            <Button size="sm" icon={CalculatorIcon} onClick={runPreview} loading={previewing}>
              Preview order
            </Button>
          </div>
          {preview ? <PreviewPanel preview={preview} /> : <p className="text-xs text-subtle">Shows contracts, margin, fees, stop and targets from fixture prices. Nothing is sent to an exchange.</p>}
        </section>
      </div>

      <footer className="space-y-2 border-t border-line px-5 py-4">
        {touched && issues.length > 0 && <p className="text-xs text-loss">Fix the highlighted fields before saving.</p>}
        {formError && (
          <p role="alert" className="text-xs text-loss">
            {formError}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button onClick={() => onDone()}>Cancel</Button>
          <Button onClick={requestSave} loading={saving}>
            {modeChanging ? `Save and switch to ${MODE_LABELS[mode]}` : 'Save'}
          </Button>
          {!existing && (
            <Button variant="primary" onClick={() => submit(true)} loading={saving}>
              Save &amp; Activate
            </Button>
          )}
        </div>
      </footer>

      <ConfirmDialog
        open={confirmRestore}
        title="Restore suggested values?"
        description={`Replace this draft's stop loss, take profit and Trailing take profit with the administrator's current ${instrument ? pairLabel(instrument) : ''} suggestions. Nothing is saved until you press Save.`}
        confirmLabel="Restore"
        onConfirm={() => {
          updateExits(exitDefaults(instrument));
          setConfirmRestore(false);
        }}
        onCancel={() => setConfirmRestore(false)}
      />
      <ConfirmDialog
        open={confirmModeChange}
        title={`Switch to ${MODE_LABELS[mode]}?`}
        description={
          savedMode
            ? `This entry will trade future signals in ${MODE_LABELS[mode]} instead of ${MODE_LABELS[savedMode]}. Your settings are kept and the entry is paused until you resume it.${mode === 'LIVE' ? ` Live sends real orders to your own ${exchangeName(instrument?.exchange ?? 'MEXC')} account once every Live check passes.` : ''}`
            : ''
        }
        confirmLabel={`Switch to ${MODE_LABELS[mode]}`}
        onConfirm={() => {
          setConfirmModeChange(false);
          void submit(false);
        }}
        onCancel={() => setConfirmModeChange(false)}
      />
    </div>
  );
}
