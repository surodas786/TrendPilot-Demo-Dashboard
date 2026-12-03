'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { KeyRoundIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { toast } from 'sonner';
import type { InstrumentDto, PackageDto, SignalEventOpsDto, SignalRouteDto } from '@trendpilot/db';
import {
  contractMatchesSource,
  exchangeLabel,
  HULL_CONDITION_TITLES,
  normalizeSource,
  SIGNAL_ACTIONS,
  SIGNAL_GENERATOR_LABELS,
  signalContractIssue,
  tradingViewAlertTemplate,
  type SignalAction
} from '@trendpilot/domain';
import { issueMap, request } from '@/lib/api';
import { CopyButtonInline } from './CopyButtonInline';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { FilterSelect } from '../ui/FilterSelect';
import { SegmentedControl } from '../ui/SegmentedControl';
import { StatusPill } from '../ui/StatusPill';
import { TextField } from '../ui/TextField';

/**
 * Alert messages to paste into TradingView, per indicator. Supertrend keeps the original message (no
 * strategy_id). A Hull Suite message carries the chosen package's strategy_id and signal_generator,
 * so it reaches only that strategy even on a chart, interval and direction a Supertrend route also
 * uses. The intake validator requires that ID for Hull, so a Hull message is only offered for copy
 * once a Hull package exists: a placeholder ID would be rejected.
 */
type Indicator = 'SUPERTREND' | 'HULL_SUITE';
function TemplateCard({ testId, title, hint, text, copyable = true }: { testId: string; title: string; hint: React.ReactNode; text: string; copyable?: boolean }) {
  return (
    <div className="rounded-xl border border-line bg-surface p-4" data-testid={testId}>
      <p className="text-sm font-semibold text-ink">{title}</p>
      <p className="mt-0.5 text-xs text-subtle">{hint}</p>
      <pre className="mt-2 overflow-x-auto rounded-lg bg-inset p-3 text-xs text-ink">{text}</pre>
      {copyable ? <CopyButtonInline value={text} /> : <p className="mt-2 text-xs text-warn">Create a Hull Suite strategy package first: this message needs its strategy ID.</p>}
    </div>
  );
}

const directionLabel = (a: 'BULLISH_FLIP' | 'BEARISH_FLIP') => (a === 'BULLISH_FLIP' ? 'bullish' : 'bearish');

function AlertTemplates({ packages }: { packages: PackageDto[] }) {
  const hull = packages.filter((p) => p.signalGenerator === 'HULL_SUITE' && !p.archivedAt);
  const [indicator, setIndicator] = useState<Indicator>('SUPERTREND');
  const [hullId, setHullId] = useState(hull[0]?.id ?? '');
  const chosen = hull.find((p) => p.id === hullId) ?? hull[0] ?? null;
  return (
    <section className="space-y-3 rounded-xl border border-line bg-surface/40 p-4" data-testid="alert-templates">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-ink">TradingView alert messages</h3>
          <p className="text-xs text-subtle">Both indicators use the webhook URL above. Choose the indicator the alert is created on, then copy its bullish and bearish messages.</p>
        </div>
        <SegmentedControl<Indicator>
          label="Indicator"
          value={indicator}
          onChange={setIndicator}
          options={[
            { value: 'SUPERTREND', label: SIGNAL_GENERATOR_LABELS.SUPERTREND },
            { value: 'HULL_SUITE', label: SIGNAL_GENERATOR_LABELS.HULL_SUITE }
          ]}
        />
      </div>
      {indicator === 'SUPERTREND' ? (
        <div className="grid gap-3 lg:grid-cols-2">
          {(['BULLISH_FLIP', 'BEARISH_FLIP'] as const).map((a) => (
            <TemplateCard
              key={a}
              testId={`template-supertrend-${a}`}
              title={`Supertrend · ${directionLabel(a)} alert message`}
              hint={<>Supertrend alert on a time-based chart, &ldquo;Once Per Bar Close&rdquo;. No strategy ID: reaches Supertrend routes only, never a Hull route.</>}
              text={tradingViewAlertTemplate(a)}
            />
          ))}
        </div>
      ) : (
        <div className="space-y-3" data-testid="templates-hull">
          {hull.length > 1 && (
            <FilterSelect label="Hull Suite strategy package" value={chosen?.id ?? ''} onChange={setHullId} options={hull.map((p) => ({ value: p.id, label: lineageLabel(p) }))} />
          )}
          {chosen ? (
            <p className="text-xs text-subtle">
              Strategy <span className="text-ink">{chosen.name}</span> · strategy ID <span className="font-mono">{chosen.id}</span>. Alerts with this ID reach only this package&rsquo;s routes.
            </p>
          ) : (
            <p className="rounded-lg border border-warn/40 bg-warn/10 p-2 text-xs text-warn" data-testid="hull-no-package">
              No Hull Suite strategy package exists yet. Create one in Admin → Strategy Packages (Signal generator: Hull Suite by InSilico), publish a version, add its routes below, then copy these messages.
            </p>
          )}
          <div className="grid gap-3 lg:grid-cols-2">
            {(['BULLISH_FLIP', 'BEARISH_FLIP'] as const).map((a) => (
              <TemplateCard
                key={a}
                testId={chosen ? `template-${chosen.id}-${a}` : `template-hull-placeholder-${a}`}
                title={`Hull Suite by InSilico · ${directionLabel(a)} alert message`}
                hint={
                  <>
                    Condition &ldquo;Hull Suite by InSilico&rdquo; → &ldquo;{HULL_CONDITION_TITLES[a]}&rdquo;, trigger &ldquo;Once Per Bar Close&rdquo;, chart timeframe = the version&rsquo;s timeframe, &ldquo;Show Hull MA from X timeframe?&rdquo; off.
                  </>
                }
                text={tradingViewAlertTemplate(a, { id: chosen?.id ?? '<strategy_id of your Hull package>', signalGenerator: 'HULL_SUITE' })}
                copyable={!!chosen}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

interface Props {
  ingress: { namespace: string; tokenHint: string; rotatedAt: string | null; urlTemplate: string } | null;
  routes: SignalRouteDto[];
  instruments: InstrumentDto[];
  packages: PackageDto[];
  events: SignalEventOpsDto[];
  rejections: { id: string; reason: string; httpStatus: number; receivedAt: string; detail: unknown }[];
  timezone: string;
}

type RouteForm = {
  name: string;
  sourceExchange: string;
  sourceSymbol: string;
  interval: '5' | '15';
  action: SignalAction;
  kind: 'ACTIONABLE' | 'INFO_ONLY';
  instrumentId: string;
  packageId: string;
  maxSignalAgeSeconds: string;
  clockToleranceSeconds: string;
};

const formFrom = (r: SignalRouteDto): RouteForm => ({
  name: r.name,
  sourceExchange: r.sourceExchange,
  sourceSymbol: r.sourceSymbol,
  interval: r.interval as '5' | '15',
  action: r.action as SignalAction,
  kind: r.kind,
  instrumentId: r.instrument.id,
  packageId: r.package.id,
  maxSignalAgeSeconds: String(r.maxSignalAgeSeconds),
  clockToleranceSeconds: String(r.clockToleranceSeconds)
});

/** The lineage's real current timeframe, so a package name like "… 15m" cannot hide that v2 runs 5m. */
const latestOf = (p: PackageDto) => p.versions.find((v) => v.isLatest) ?? null;
const lineageLabel = (p: PackageDto) => {
  const v = latestOf(p);
  const g = SIGNAL_GENERATOR_LABELS[p.signalGenerator];
  return v ? `${p.name} (${g}) — current v${v.version}: ${v.timeframe}` : `${p.name} (${g}) — no published version`;
};

function TimeframeTag({ latest, interval }: { latest: { version: number; timeframe: string } | null; interval: string }) {
  if (!latest) return <StatusPill tone="warn">no published version</StatusPill>;
  const match = latest.timeframe === `${interval}m`;
  return (
    <StatusPill tone={match ? 'neutral' : 'warn'}>
      <span data-testid="lineage-timeframe">
        v{latest.version} · {latest.timeframe}
        {match ? '' : ` ≠ route ${interval}m`}
      </span>
    </StatusPill>
  );
}

/** Signal contracts for the form's source: only the chart's own contract (same exchange and ticker). Lighter is never a source. */
const contractsForSource = (instruments: InstrumentDto[], f: Pick<RouteForm, 'sourceExchange' | 'sourceSymbol'>) =>
  instruments.filter((i) => i.exchange !== 'LIGHTER' && contractMatchesSource(i, f.sourceExchange, f.sourceSymbol));

/** Client-side copy of the server rule, so a wrong or missing contract is explained before saving. */
const contractError = (instruments: InstrumentDto[], f: RouteForm) =>
  signalContractIssue(instruments.find((i) => i.id === f.instrumentId), instruments, f.sourceExchange, f.sourceSymbol);

function RouteFields({ form, setForm, errors, instruments, packages }: { form: RouteForm; setForm: (f: RouteForm) => void; errors: Record<string, string>; instruments: InstrumentDto[]; packages: PackageDto[] }) {
  const pkg = packages.find((p) => p.id === form.packageId);
  const latest = pkg ? latestOf(pkg) : null;
  // The indicator filters the strategy list: a route's lineage decides which alerts it accepts
  // (Supertrend: the original message; Hull: messages carrying that package's strategy_id).
  const [indicatorChoice, setIndicatorChoice] = useState<Indicator>(pkg?.signalGenerator ?? 'SUPERTREND');
  const indicator: Indicator = pkg?.signalGenerator ?? indicatorChoice;
  const compatible = packages.filter((p) => p.signalGenerator === indicator && (!p.archivedAt || p.id === form.packageId));
  const chooseIndicator = (g: Indicator) => {
    setIndicatorChoice(g);
    if (pkg?.signalGenerator !== g) setForm({ ...form, packageId: packages.find((p) => p.signalGenerator === g && !p.archivedAt)?.id ?? '' });
  };
  const contracts = contractsForSource(instruments, form);
  const hasSource = normalizeSource(form.sourceExchange) !== '' && normalizeSource(form.sourceSymbol) !== '';
  // A previous choice never survives a change of source: the contract must be re-chosen for the new chart.
  const setSource = (patch: Partial<Pick<RouteForm, 'sourceExchange' | 'sourceSymbol'>>) => setForm({ ...form, ...patch, instrumentId: '' });
  const contractHint = (hasSource && !contracts.length ? signalContractIssue(null, instruments, form.sourceExchange, form.sourceSymbol) : null) ?? errors.instrumentId ?? null;
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label="Route name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} error={errors.name} />
        <TextField label="Source exchange ({{exchange}})" placeholder="MEXC or BITUNIX" value={form.sourceExchange} onChange={(v) => setSource({ sourceExchange: v })} error={errors.sourceExchange} />
        <TextField label="Source ticker ({{ticker}})" placeholder="BTCUSDT.P" value={form.sourceSymbol} onChange={(v) => setSource({ sourceSymbol: v })} error={errors.sourceSymbol} />
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <SegmentedControl<'5' | '15'> label="Interval" value={form.interval} onChange={(v) => setForm({ ...form, interval: v })} options={[{ value: '5', label: '5m' }, { value: '15', label: '15m' }]} />
          {errors.interval && <p className="mt-1 text-xs text-loss">{errors.interval}</p>}
        </div>
        <FilterSelect label="Action" value={form.action} onChange={(v) => setForm({ ...form, action: v as SignalAction })} options={SIGNAL_ACTIONS.map((a) => ({ value: a, label: a }))} />
        <SegmentedControl<'ACTIONABLE' | 'INFO_ONLY'> label="Kind" value={form.kind} onChange={(v) => setForm({ ...form, kind: v })} options={[{ value: 'ACTIONABLE', label: 'Actionable' }, { value: 'INFO_ONLY', label: 'Info only' }]} />
      </div>
      <SegmentedControl<Indicator>
        label="Indicator (TradingView alert source)"
        value={indicator}
        onChange={chooseIndicator}
        options={[
          { value: 'SUPERTREND', label: SIGNAL_GENERATOR_LABELS.SUPERTREND },
          { value: 'HULL_SUITE', label: SIGNAL_GENERATOR_LABELS.HULL_SUITE }
        ]}
      />
      <div className="grid gap-3 sm:grid-cols-4">
        <div>
          <FilterSelect
            label="Signal contract (the chart's exchange contract)"
            value={form.instrumentId}
            onChange={(v) => setForm({ ...form, instrumentId: v })}
            options={[
              {
                value: '',
                label: !hasSource ? 'Enter source exchange and ticker first' : contracts.length ? `Select the ${normalizeSource(form.sourceExchange)}:${normalizeSource(form.sourceSymbol)} contract…` : 'No matching contract',
                disabled: true
              },
              ...contracts.map((i) => ({ value: i.id, label: `${i.symbol} (${exchangeLabel(i.exchange)} ${i.exchangeSymbol}, ${i.quote})${i.status === 'PUBLISHED' ? '' : ' · disabled: signal source only, no entries'}` }))
            ]}
          />
          {contractHint && <p className="mt-1 text-xs text-loss" data-testid="signal-contract-error">{contractHint}</p>}
        </div>
        <div>
          <FilterSelect
            label="Strategy lineage"
            value={form.packageId}
            onChange={(v) => setForm({ ...form, packageId: v })}
            options={[
              ...(form.packageId && compatible.some((p) => p.id === form.packageId) ? [] : [{ value: form.packageId, label: compatible.length ? `Select a ${SIGNAL_GENERATOR_LABELS[indicator]} strategy…` : `No ${SIGNAL_GENERATOR_LABELS[indicator]} strategy package`, disabled: true }]),
              ...compatible.map((p) => ({ value: p.id, label: lineageLabel(p) + (p.archivedAt ? ' (archived)' : '') }))
            ]}
          />
          {!compatible.length && (
            <p className="mt-1 text-xs text-warn" data-testid="route-no-compatible-strategy">
              No {SIGNAL_GENERATOR_LABELS[indicator]} strategy package exists. Create one in Admin → Strategy Packages first.
            </p>
          )}
          {latest && (
            <p className={`mt-1 text-xs ${latest.timeframe === `${form.interval}m` ? 'text-subtle' : 'text-warn'}`} data-testid="form-lineage-timeframe">
              Current version v{latest.version} uses {latest.timeframe}
              {latest.timeframe === `${form.interval}m` ? '' : `; this route is ${form.interval}m`}
            </p>
          )}
          {errors.packageId && <p className="mt-1 text-xs text-loss">{errors.packageId}</p>}
        </div>
        <TextField label="Max signal age (s)" inputMode="numeric" value={form.maxSignalAgeSeconds} onChange={(v) => setForm({ ...form, maxSignalAgeSeconds: v })} error={errors.maxSignalAgeSeconds} />
        <TextField label="Clock tolerance (s)" inputMode="numeric" value={form.clockToleranceSeconds} onChange={(v) => setForm({ ...form, clockToleranceSeconds: v })} error={errors.clockToleranceSeconds} />
      </div>
    </>
  );
}

const bodyOf = (f: RouteForm) => ({ ...f, maxSignalAgeSeconds: Number(f.maxSignalAgeSeconds), clockToleranceSeconds: Number(f.clockToleranceSeconds) });
const formErrors = (r: { issues: { path: string; message: string }[]; message: string }) => (r.issues.length ? issueMap(r.issues) : { form: r.message });

/** UI-05 TradingView Webhook and Signal Routes, with operations views (counts only, no investor data). */
/** Link, pause or remove the same contract on Bitunix as an explicit target of a route. */
function BitunixTargetControl({ route, instruments, onSet }: { route: SignalRouteDto; instruments: InstrumentDto[]; onSet: (instrumentId: string | null, enabled: boolean) => void }) {
  const current = route.targets.find((t) => t.exchange === 'BITUNIX');
  // A Bitunix chart's route executes on its own Bitunix contract; an extra Bitunix target would duplicate it.
  if (route.instrument.exchange === 'BITUNIX' && !current) return <div className="mt-1 text-[11px] text-subtle">Executes on Bitunix {route.instrument.exchangeSymbol} (the signal contract).</div>;
  const candidates = instruments.filter((i) => i.exchange === 'BITUNIX' && i.status === 'PUBLISHED' && i.symbol === route.instrument.symbol);
  if (!current && !candidates.length) return <div className="mt-1 text-[11px] text-subtle">No published Bitunix {route.instrument.symbol} contract to route to.</div>;
  return (
    <div className="mt-1 flex flex-wrap gap-1.5" data-testid={`route-bitunix-${route.sourceSymbol}-${route.interval}-${route.action}`}>
      {!current ? (
        <Button size="sm" variant="ghost" onClick={() => onSet(candidates[0]!.id, true)}>
          Also route to Bitunix {candidates[0]!.exchangeSymbol}
        </Button>
      ) : (
        <>
          <Button size="sm" variant="ghost" onClick={() => onSet(current.instrumentId, !current.enabled)}>
            {current.enabled ? 'Pause Bitunix routing' : 'Resume Bitunix routing'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onSet(null, false)}>
            Remove Bitunix
          </Button>
        </>
      )}
    </div>
  );
}

/**
 * Link, pause or remove an EXPLICITLY chosen Lighter market as a target of a route. Paper blocks on it
 * trade at once; Live blocks only inside the Lighter Live scope (server settings + approvals). The
 * administrator picks the Lighter market by name and market ID: nothing is matched from the
 * TradingView ticker (Lighter XAU is not "XAUUSDT"), so no market is pre-selected.
 */
function LighterTargetControl({ route, instruments, onSet }: { route: SignalRouteDto; instruments: InstrumentDto[]; onSet: (instrumentId: string | null, enabled: boolean) => void }) {
  const current = route.targets.find((t) => t.exchange === 'LIGHTER');
  const candidates = instruments.filter((i) => i.exchange === 'LIGHTER' && i.status === 'PUBLISHED');
  const [choice, setChoice] = useState('');
  if (!current && !candidates.length) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5" data-testid={`route-lighter-${route.sourceSymbol}-${route.interval}-${route.action}`}>
      {!current ? (
        <>
          <select aria-label="Lighter market for this route" value={choice} onChange={(e) => setChoice(e.target.value)} className="h-8 rounded-md border border-line bg-inset px-2 text-xs text-ink">
            <option value="">Route to a Lighter market…</option>
            {candidates.map((i) => (
              <option key={i.id} value={i.id}>
                Lighter {i.exchangeSymbol} (market {i.marketId}) · {i.base}/{i.quote}
              </option>
            ))}
          </select>
          <Button size="sm" variant="ghost" disabled={!choice} onClick={() => onSet(choice, true)}>
            Add Lighter target
          </Button>
        </>
      ) : (
        <>
          <span className="text-[11px] text-subtle">
            Lighter {current.exchangeSymbol} · target saved{current.enabled ? '' : ' · paused'} · Live only within the Lighter Live scope
          </span>
          <Button size="sm" variant="ghost" onClick={() => onSet(current.instrumentId, !current.enabled)}>
            {current.enabled ? 'Pause Lighter routing' : 'Resume Lighter routing'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onSet(null, false)}>
            Remove Lighter
          </Button>
        </>
      )}
    </div>
  );
}

export function SignalsAdmin({ ingress, routes, instruments, packages, events, rejections, timezone }: Props) {
  const router = useRouter();
  const [revealed, setRevealed] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [form, setForm] = useState<RouteForm>({
    name: '',
    sourceExchange: 'MEXC',
    sourceSymbol: '',
    interval: '15',
    action: 'BULLISH_FLIP',
    kind: 'ACTIONABLE',
    instrumentId: '', // chosen from the contracts of the entered source exchange and ticker
    packageId: packages.find((p) => !p.archivedAt)?.id ?? '',
    maxSignalAgeSeconds: '120',
    clockToleranceSeconds: '5'
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<{ route: SignalRouteDto; form: RouteForm; errors: Record<string, string> } | null>(null);
  const [deleting, setDeleting] = useState<SignalRouteDto | null>(null);
  const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: timezone });

  const rotate = async () => {
    setConfirmRotate(false);
    const r = await request<{ url: string }>('POST', '/v1/admin/webhook/rotate');
    if (!r.ok) return toast.error(r.message);
    setRevealed(r.data.url);
    router.refresh();
  };

  const createRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    const wrong = contractError(instruments, form);
    if (wrong) return setErrors({ instrumentId: wrong });
    const r = await request('POST', '/v1/admin/signal-routes', { body: bodyOf(form) });
    if (!r.ok) {
      setErrors(r.issues.length ? issueMap(r.issues) : { sourceSymbol: r.message });
      return;
    }
    setErrors({});
    toast.success('Route created');
    router.refresh();
  };

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const wrong = contractError(instruments, editing.form);
    if (wrong) return setEditing({ ...editing, errors: { instrumentId: wrong } });
    const r = await request('PUT', `/v1/admin/signal-routes/${editing.route.id}`, { body: bodyOf(editing.form), revision: editing.route.revision });
    if (!r.ok) {
      setEditing({ ...editing, errors: formErrors(r) });
      if (r.code === 'REVISION_CONFLICT') router.refresh();
      return;
    }
    toast.success('Route updated');
    setEditing(null);
    router.refresh();
  };

  /** Step 4: the route's explicit Bitunix target (same contract on Bitunix), or none. */
  const setBitunixTarget = async (route: SignalRouteDto, instrumentId: string | null, enabled = true) => {
    const r = await request('PUT', `/v1/admin/signal-routes/${route.id}/bitunix-target`, { body: { instrumentId, enabled } });
    if (!r.ok) toast.error(r.message, { duration: 10_000 });
    else toast.success(instrumentId ? (enabled ? 'Bitunix routing on for this route' : 'Bitunix routing paused for this route') : 'Bitunix routing removed from this route');
    router.refresh();
  };

  /** An explicitly chosen Lighter market as a target of this route (Paper, and Live within the Lighter Live scope). */
  const setLighterTarget = async (route: SignalRouteDto, instrumentId: string | null, enabled = true) => {
    const r = await request('PUT', `/v1/admin/signal-routes/${route.id}/lighter-target`, { body: { instrumentId, enabled } });
    if (!r.ok) toast.error(r.message, { duration: 10_000 });
    else toast.success(instrumentId ? (enabled ? 'Lighter target saved for this route' : 'Lighter routing paused for this route') : 'Lighter routing removed from this route');
    router.refresh();
  };

  const toggle = async (route: SignalRouteDto) => {
    const r = await request('PATCH', `/v1/admin/signal-routes/${route.id}`, { body: { enabled: !route.enabled }, revision: route.revision });
    if (!r.ok) toast.error(r.message, { duration: 10_000 });
    router.refresh();
  };

  const remove = async () => {
    const route = deleting;
    setDeleting(null);
    if (!route) return;
    const r = await request('DELETE', `/v1/admin/signal-routes/${route.id}`, { revision: route.revision });
    if (!r.ok) toast.error(r.message, { duration: 10_000 });
    else toast.success('Route deleted');
    router.refresh();
  };

  const disableInstead = async () => {
    const route = deleting;
    setDeleting(null);
    if (route) await toggle(route);
  };

  return (
    <div className="space-y-6">
      <section className="space-y-3 rounded-xl border border-line bg-surface p-4">
        <h3 className="text-sm font-semibold text-ink">Webhook URL</h3>
        {ingress ? (
          <>
            <p className="break-all font-mono text-xs text-muted">
              {ingress.urlTemplate.replace('<token>', ingress.tokenHint)}
            </p>
            <p className="text-xs text-subtle">
              Namespace {ingress.namespace} · {ingress.rotatedAt ? `rotated ${fmt(ingress.rotatedAt)}` : 'never rotated'}. The full token is stored only as a hash and is shown once, when rotated.
            </p>
            {revealed && (
              <div className="space-y-2 rounded-lg border border-warn/40 bg-warn/10 p-3" data-testid="revealed-webhook-url">
                <p className="text-xs font-semibold text-warn">Copy this URL into TradingView now. It will not be shown again.</p>
                <p className="break-all font-mono text-xs text-ink">{revealed}</p>
                <CopyButtonInline value={revealed} />
              </div>
            )}
            <Button size="sm" icon={KeyRoundIcon} onClick={() => setConfirmRotate(true)}>
              Rotate token
            </Button>
          </>
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-muted">No TradingView webhook exists yet. Create it to get the webhook URL (shown once).</p>
            {revealed && (
              <div className="space-y-2 rounded-lg border border-warn/40 bg-warn/10 p-3" data-testid="revealed-webhook-url">
                <p className="text-xs font-semibold text-warn">Copy this URL into TradingView now. It will not be shown again.</p>
                <p className="break-all font-mono text-xs text-ink">{revealed}</p>
                <CopyButtonInline value={revealed} />
              </div>
            )}
            <Button size="sm" icon={KeyRoundIcon} onClick={() => void rotate()}>
              Create webhook
            </Button>
          </div>
        )}
      </section>

      <AlertTemplates packages={packages} />

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink">Signal routes</h3>
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="border-b border-line text-xs text-subtle">
              <tr>
                <th className="px-4 py-2.5 font-medium">Source</th>
                <th className="px-4 py-2.5 font-medium">Indicator</th>
                <th className="px-4 py-2.5 font-medium">Interval</th>
                <th className="px-4 py-2.5 font-medium">Action</th>
                <th className="px-4 py-2.5 font-medium">Kind</th>
                <th className="px-4 py-2.5 font-medium">Contract · lineage</th>
                <th className="px-4 py-2.5 font-medium">Max age</th>
                <th className="px-4 py-2.5 font-medium">State</th>
                <th className="px-4 py-2.5 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {routes.map((r) => (
                <tr key={r.id} data-testid={`route-${r.sourceSymbol}-${r.interval}-${r.action}${r.package.signalGenerator === 'SUPERTREND' ? '' : `-${r.package.id}`}`}>
                  <td className="px-4 py-2.5 font-mono text-xs text-ink">
                    {r.sourceExchange}:{r.sourceSymbol}
                  </td>
                  <td className="px-4 py-2.5" data-testid="route-indicator">
                    <StatusPill tone={r.package.signalGenerator === 'SUPERTREND' ? 'neutral' : 'accent'}>{SIGNAL_GENERATOR_LABELS[r.package.signalGenerator]}</StatusPill>
                  </td>
                  <td className="px-4 py-2.5 text-muted">{r.interval}m</td>
                  <td className="px-4 py-2.5 text-muted">{r.action}</td>
                  <td className="px-4 py-2.5">
                    <StatusPill tone={r.kind === 'ACTIONABLE' ? 'accent' : 'neutral'}>{r.kind === 'ACTIONABLE' ? 'Actionable' : 'Information only'}</StatusPill>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted">
                    <div>
                      {r.instrument.symbol} · {r.package.name} <span data-testid="route-generator">({SIGNAL_GENERATOR_LABELS[r.package.signalGenerator]})</span>
                    </div>
                    {r.package.signalGenerator !== 'SUPERTREND' && <div className="text-[11px] text-subtle">Alerts must carry strategy_id {r.package.id}</div>}
                    <div className="mt-1 text-[11px] text-subtle" data-testid="route-exchange-targets">
                      {r.instrument.exchange} <span className="font-mono">{r.instrument.exchangeSymbol}</span>
                      {r.targets.map((t) => (
                        <span key={t.id} className={t.enabled ? 'text-ink' : 'line-through'}>
                          {' '}+ {t.exchange === 'BITUNIX' ? 'Bitunix' : t.exchange} <span className="font-mono">{t.exchangeSymbol}</span>
                          {!t.enabled && ' (paused)'}
                        </span>
                      ))}
                    </div>
                    <BitunixTargetControl route={r} instruments={instruments} onSet={(id, enabled) => setBitunixTarget(r, id, enabled)} />
                    <LighterTargetControl route={r} instruments={instruments} onSet={(id, enabled) => setLighterTarget(r, id, enabled)} />
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <TimeframeTag latest={r.package.latest} interval={r.interval} />
                      {r.openPositions > 0 && <span className="text-[11px] text-subtle">{r.openPositions} open position(s)</span>}
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-muted">{r.maxSignalAgeSeconds}s</td>
                  <td className="px-4 py-2.5">
                    <Button size="sm" variant={r.enabled ? 'ghost' : 'secondary'} onClick={() => toggle(r)}>
                      {r.enabled ? 'Enabled — disable' : 'Disabled — enable'}
                    </Button>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className="flex gap-1.5">
                      <Button size="sm" icon={PencilIcon} onClick={() => setEditing({ route: r, form: formFrom(r), errors: {} })} aria-label={`Edit route ${r.name}`}>
                        Edit
                      </Button>
                      <Button size="sm" variant="ghost" icon={Trash2Icon} onClick={() => setDeleting(r)} aria-label={`Delete route ${r.name}`}>
                        Delete
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {editing && (
          <form onSubmit={saveEdit} className="space-y-3 rounded-xl border border-accent/40 bg-surface p-4" noValidate data-testid="edit-route-form">
            <p className="text-sm font-medium text-ink">
              Edit route “{editing.route.name}”{' '}
              <span className="text-xs font-normal text-subtle">
                ({editing.route.history.events} event(s), {editing.route.history.rejections} rejection(s) recorded)
              </span>
            </p>
            <RouteFields form={editing.form} setForm={(f) => setEditing({ ...editing, form: f })} errors={editing.errors} instruments={instruments} packages={packages} />
            {editing.errors.form && <p className="rounded-lg border border-loss/40 bg-loss/10 p-2 text-xs text-loss">{editing.errors.form}</p>}
            <span className="flex gap-2">
              <Button type="submit" variant="primary">
                Save changes
              </Button>
              <Button onClick={() => setEditing(null)}>Cancel</Button>
            </span>
          </form>
        )}
        <form onSubmit={createRoute} className="space-y-3 rounded-xl border border-line bg-surface p-4" noValidate>
          <p className="text-sm font-medium text-ink">Add a route</p>
          <RouteFields form={form} setForm={setForm} errors={errors} instruments={instruments} packages={packages} />
          <Button type="submit" icon={PlusIcon} variant="primary" disabled={!form.name || !form.sourceSymbol}>
            Create route
          </Button>
        </form>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink">Recent accepted signals</h3>
        <p className="text-xs text-subtle">Outcome counts only. Investor identities and settings are not shown here.</p>
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[920px] text-left text-sm">
            <thead className="border-b border-line text-xs text-subtle">
              <tr>
                <th className="px-4 py-2.5 font-medium">Bar open → close</th>
                <th className="px-4 py-2.5 font-medium">Fired / received</th>
                <th className="px-4 py-2.5 font-medium">Signal</th>
                <th className="px-4 py-2.5 font-medium">Dispatch</th>
                <th className="px-4 py-2.5 font-medium">Outcomes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {events.map((e) => (
                <tr key={e.id} data-testid="ops-event">
                  <td className="px-4 py-2 text-xs text-muted">
                    {fmt(e.barOpenAt)} → {fmt(e.barCloseAt)}
                  </td>
                  <td className="px-4 py-2 text-xs text-muted">
                    {fmt(e.alertFiredAt)} / {fmt(e.receivedAt)}
                  </td>
                  <td className="px-4 py-2 text-xs text-ink">
                    {e.action} · {e.source} · {e.interval}m · {e.referencePrice}
                    <span className="block text-[11px] text-subtle">
                      {SIGNAL_GENERATOR_LABELS[e.strategy.signalGenerator]} · {e.strategy.name ?? e.strategy.packageId}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-xs text-muted">
                    {e.disposition === 'INFO_ONLY' ? 'Information only' : e.job ? `${e.job.status} (attempts ${e.job.attempts})` : '—'}
                  </td>
                  <td className="px-4 py-2 text-xs text-muted">
                    {Object.entries(e.outcomes)
                      .map(([k, n]) => `${k} ×${n}`)
                      .join(', ') || '—'}
                  </td>
                </tr>
              ))}
              {events.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-subtle">
                    No signals yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink">Recent rejections</h3>
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface text-xs">
          {rejections.map((r) => (
            <li key={r.id} className="flex flex-wrap gap-x-3 px-4 py-2">
              <span className="text-muted">{fmt(r.receivedAt)}</span>
              <StatusPill tone="loss">
                {r.httpStatus} {r.reason}
              </StatusPill>
              <span className="truncate font-mono text-subtle">{JSON.stringify((r.detail as { payload?: unknown })?.payload ?? r.detail).slice(0, 160)}</span>
            </li>
          ))}
          {rejections.length === 0 && <li className="px-4 py-3 text-subtle">No rejections.</li>}
        </ul>
      </section>

      {deleting && (deleting.history.events > 0 || deleting.history.rejections > 0) ? (
        <ConfirmDialog
          open
          title="This route cannot be deleted"
          description={`“${deleting.name}” has signal history (${deleting.history.events} accepted event(s), ${deleting.history.rejections} rejection(s)) that must stay traceable. ${deleting.enabled ? 'You can disable it instead: it will stop matching alerts but keep its history.' : 'It is already disabled.'}`}
          confirmLabel={deleting.enabled ? 'Disable route' : 'Close'}
          onConfirm={deleting.enabled ? disableInstead : () => setDeleting(null)}
          onCancel={() => setDeleting(null)}
        />
      ) : (
        <ConfirmDialog
          open={deleting !== null}
          title="Delete this route permanently?"
          description={deleting ? `“${deleting.name}” (${deleting.sourceExchange}:${deleting.sourceSymbol} ${deleting.interval}m ${deleting.action}) has no signal history. Deleting it cannot be undone.` : ''}
          confirmLabel="Delete route"
          tone="danger"
          onConfirm={remove}
          onCancel={() => setDeleting(null)}
        />
      )}

      <ConfirmDialog
        open={confirmRotate}
        title="Rotate the webhook token?"
        description="TradingView alerts using the current URL stop working immediately. Update every alert with the new URL. Deduplication is unaffected."
        confirmLabel="Rotate"
        tone="danger"
        onConfirm={rotate}
        onCancel={() => setConfirmRotate(false)}
      />
    </div>
  );
}
