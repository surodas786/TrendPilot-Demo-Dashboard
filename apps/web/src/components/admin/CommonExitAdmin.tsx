'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangleIcon, EyeIcon, SendIcon } from 'lucide-react';
import { toast } from 'sonner';
import { commonExitDefinitionSchema, exitPlanSourceLabel, parseWith, type CommonExitDefinition } from '@trendpilot/domain';
import type { CommonExitRevisionDto, ExitPlanApplyOutcome, PairOverrideRevisionDto, PartialCloseProtection, ResolvedAdminExit } from '@trendpilot/db';
import { request } from '@/lib/api';
import { Button } from '../ui/Button';
import { FilterSelect } from '../ui/FilterSelect';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ExitPlanEditor } from '../tradeSettings/ExitPlanEditor';
import { errorMap, exitDraftFrom, exitPlanPayload, newTargetId, trailingOff, type ExitDraft } from '../tradeSettings/draft';

type PlanSource = { source: string; adminScope?: string | null; adminVersion: number | null; pairVersion?: number | null };

interface PairRow {
  exchange: string;
  symbol: string;
  instrumentId: string;
  label: string;
  status: string;
  override: { version: number; enabled: boolean; publishedAt: string; author: string; hasPlan: boolean } | null;
  effective: { scope: 'GLOBAL' | 'PAIR'; version: number | null; pairVersion: number | null } | null;
  linkedBlocks: number;
  openPositions: number;
}

interface View {
  current: CommonExitRevisionDto | null;
  revisions: CommonExitRevisionDto[];
  pairs: PairRow[];
  linked: {
    blocks: { id: string; owner: string; symbol: string; exchange: string; mode: string }[];
    openPositions: { id: string; owner: string; symbol: string; exchange: string; mode: string; side: string; contracts: string; exitPlan: PlanSource & { appliedAt: string | null } }[];
  };
  partialExitProtection: Record<string, { PAPER: PartialCloseProtection; LIVE: PartialCloseProtection }>;
}

interface PairView {
  pair: { exchange: string; symbol: string; label: string; instrumentId: string };
  current: PairOverrideRevisionDto | null;
  revisions: PairOverrideRevisionDto[];
  global: { version: number; plan: CommonExitDefinition; publishedAt: string } | null;
  effective: ResolvedAdminExit | null;
  linked: {
    blocks: { id: string; owner: string; mode: string }[];
    openPositions: { id: string; owner: string; mode: string; side: string; contracts: string; exitPlan: PlanSource }[];
  };
}

type PreviewItem = ExitPlanApplyOutcome & { owner: string; symbol: string; exchange: string; mode: string };
type Scope = 'FUTURE_ENTRIES' | 'EXISTING_POSITIONS';
type Target = 'GLOBAL' | 'PAIR';
type PairMode = 'GLOBAL_DEFAULTS' | 'CUSTOM';

const initialDraft = (): ExitDraft => {
  const fixed = () => ({ mode: 'FIXED' as const, targets: [{ id: newTargetId(), movePct: '3', closePct: '100' }], allocationPct: '100' });
  return { tp: { LONG: fixed(), SHORT: fixed() }, trailing: { LONG: trailingOff(), SHORT: trailingOff() } };
};

const FIELD_LABEL: Record<string, string> = {
  enabled: 'Use global defaults / Customize',
  takeProfitLong: 'Long take profit',
  takeProfitShort: 'Short take profit',
  trailingLong: 'Long trailing take profit',
  trailingShort: 'Short trailing take profit'
};

const sourceText = (p: PlanSource) =>
  p.source === 'ADMIN' ? (p.adminScope === 'PAIR' ? `pair override v${p.pairVersion}` : `global v${p.adminVersion}`) : 'its own plan';

const effectiveText = (r: PairRow) =>
  r.effective ? (r.effective.scope === 'PAIR' ? `Customized · pair version ${r.effective.pairVersion}` : `Global defaults · global version ${r.effective.version}`) : 'Global defaults · none published';

/**
 * Admin → Common Exit Definition: the global defaults and optional per exchange + trading pair
 * overrides. Edit, preview, publish; revision history per scope.
 */
export function CommonExitAdmin({ initial }: { initial: View }) {
  const router = useRouter();
  const [view, setView] = useState(initial);
  const [target, setTarget] = useState<Target>('GLOBAL');
  const exchanges = useMemo(() => [...new Set(view.pairs.map((p) => p.exchange))], [view.pairs]);
  const [exchange, setExchange] = useState<string>(() => exchanges[0] ?? '');
  const symbols = useMemo(() => view.pairs.filter((p) => p.exchange === exchange), [view.pairs, exchange]);
  const [symbol, setSymbol] = useState<string>(() => view.pairs.find((p) => p.exchange === (exchanges[0] ?? ''))?.symbol ?? '');
  const [pairView, setPairView] = useState<PairView | null>(null);
  const [pairMode, setPairMode] = useState<PairMode>('GLOBAL_DEFAULTS');

  const [draft, setDraft] = useState<ExitDraft>(() => (initial.current ? exitDraftFrom(initial.current.plan) : initialDraft()));
  const [touched, setTouched] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
  const [serverIssues, setServerIssues] = useState<Record<string, string>>({});
  const [scope, setScope] = useState<Scope>('FUTURE_ENTRIES');
  const [preview, setPreview] = useState<PreviewItem[] | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState<'preview' | 'publish' | 'load' | null>(null);
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const resetForm = () => {
    setTouched(false);
    setLeft(new Set());
    setServerIssues({});
    setPreview(null);
    setAck(false);
    setFormError(null);
    setScope('FUTURE_ENTRIES');
    setNote('');
  };

  /** Loads one pair; the editor starts from its own plan, else from the global defaults (an editable copy). */
  const loadPair = async (ex: string, sym: string) => {
    if (!ex || !sym) return;
    setBusy('load');
    const r = await request<PairView>('GET', `/v1/admin/common-exit-definition/pairs?exchange=${encodeURIComponent(ex)}&symbol=${encodeURIComponent(sym)}`);
    setBusy(null);
    if (!r.ok) {
      setFormError(r.message);
      setPairView(null);
      return;
    }
    resetForm();
    setPairView(r.data);
    setPairMode(r.data.current?.enabled ? 'CUSTOM' : 'GLOBAL_DEFAULTS');
    const start = r.data.current?.plan ?? r.data.global?.plan ?? null;
    setDraft(start ? exitDraftFrom(start) : initialDraft());
  };

  useEffect(() => {
    if (target === 'PAIR') void loadPair(exchange, symbol);
    else {
      resetForm();
      setDraft(view.current ? exitDraftFrom(view.current.plan) : initialDraft());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, exchange, symbol]);

  const editingPlan = target === 'GLOBAL' || pairMode === 'CUSTOM';
  const payload = useMemo(() => exitPlanPayload(draft), [draft]);
  const issues = useMemo(() => {
    if (!editingPlan) return [];
    try {
      const r = parseWith(commonExitDefinitionSchema, payload);
      return r.ok ? [] : r.issues;
    } catch {
      return [{ path: '', message: 'Some values could not be checked.' }];
    }
  }, [payload, editingPlan]);
  const errors = { ...errorMap(issues), ...serverIssues };
  const err = (path: string) => (touched || left.has(path) ? errors[path] : undefined);
  const commit = (path: string) => setLeft((c) => (c.has(path) ? c : new Set(c).add(path)));
  const onChange = (patch: Partial<ExitDraft>) => {
    setServerIssues({});
    setPreview(null);
    setAck(false);
    setDraft((d) => ({ ...d, ...patch }));
  };

  const pairBody = () => (pairView ? { exchange: pairView.pair.exchange, symbol: pairView.pair.symbol, enabled: pairMode === 'CUSTOM', ...(pairMode === 'CUSTOM' ? { plan: payload } : {}) } : null);

  const runPreview = async () => {
    setTouched(true);
    setFormError(null);
    if (issues.length) return;
    setBusy('preview');
    const r = await request<{ plan: CommonExitDefinition | null; positions: PreviewItem[] }>('POST', '/v1/admin/common-exit-definition/preview', { body: target === 'GLOBAL' ? { plan: payload } : pairBody() });
    setBusy(null);
    if (!r.ok) {
      setServerIssues(errorMap(r.issues));
      setFormError(r.message);
      return;
    }
    setPreview(r.data.positions);
  };

  const refresh = async () => {
    const v = await request<View>('GET', '/v1/admin/common-exit-definition');
    if (v.ok) setView(v.data);
    router.refresh();
  };

  const publish = async () => {
    setTouched(true);
    setFormError(null);
    if (issues.length) return;
    if (scope === 'EXISTING_POSITIONS' && (!preview || !ack)) {
      setFormError('Preview the affected positions and confirm the warning before applying the change to open positions.');
      return;
    }
    setBusy('publish');
    const common = { scope, ...(note.trim() ? { note: note.trim() } : {}) };
    if (target === 'GLOBAL') {
      const r = await request<{ revision: CommonExitRevisionDto; linkedBlocks: number; notifiedInvestors: number; positions: ExitPlanApplyOutcome[]; overriddenPairs: { exchange: string; symbol: string }[] }>('POST', '/v1/admin/common-exit-definition', {
        body: { plan: payload, expectedVersion: view.current?.version ?? null, ...common }
      });
      setBusy(null);
      if (!r.ok) {
        if (r.issues.length) setServerIssues(errorMap(r.issues));
        setFormError(r.message);
        return;
      }
      const applied = r.data.positions.filter((p) => p.status === 'APPLIED').length;
      const skipped = r.data.positions.filter((p) => p.status === 'SKIPPED').length;
      toast.success(`Global version ${r.data.revision.version} published`, {
        description: `${r.data.linkedBlocks} linked order block(s) use it for new entries; ${r.data.notifiedInvestors} investor(s) notified.${r.data.overriddenPairs.length ? ` Not affected (customized pairs): ${r.data.overriddenPairs.map((p) => `${p.exchange} ${p.symbol}`).join(', ')}.` : ''}${scope === 'EXISTING_POSITIONS' ? ` Open positions: ${applied} updated, ${skipped} kept on their previous plan.` : ''}`
      });
      resetForm();
      await refresh();
      return;
    }
    if (!pairView) return setBusy(null);
    const r = await request<{ revision: PairOverrideRevisionDto; linkedBlocks: number; notifiedInvestors: number; positions: ExitPlanApplyOutcome[] }>('POST', '/v1/admin/common-exit-definition/pairs', {
      body: { ...pairBody(), expectedVersion: pairView.current?.version ?? null, ...common }
    });
    setBusy(null);
    if (!r.ok) {
      if (r.issues.length) setServerIssues(errorMap(r.issues.map((i) => ({ ...i, path: i.path.replace(/^plan\./, '') }))));
      setFormError(r.message);
      return;
    }
    const applied = r.data.positions.filter((p) => p.status === 'APPLIED').length;
    const skipped = r.data.positions.filter((p) => p.status === 'SKIPPED').length;
    toast.success(`${pairView.pair.label}: pair version ${r.data.revision.version} published`, {
      description: `${r.data.revision.enabled ? 'Customized settings' : 'Global defaults'} for ${pairView.pair.label} only. ${r.data.linkedBlocks} linked order block(s); ${r.data.notifiedInvestors} investor(s) notified.${scope === 'EXISTING_POSITIONS' ? ` Open positions: ${applied} updated, ${skipped} kept on their previous plan.` : ''}`
    });
    await refresh();
    await loadPair(pairView.pair.exchange, pairView.pair.symbol);
  };

  const prot = Object.entries(view.partialExitProtection);
  const nextLabel = target === 'GLOBAL' ? `Publish global version ${(view.current?.version ?? 0) + 1}` : pairView ? `Publish ${pairView.pair.label} version ${(pairView.current?.version ?? 0) + 1}` : 'Publish';
  const linkedOpen = target === 'GLOBAL' ? view.linked.openPositions : (pairView?.linked.openPositions.map((p) => ({ ...p, symbol: pairView.pair.symbol, exchange: pairView.pair.exchange })) ?? []);

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)]">
      <div className="space-y-5 rounded-xl border border-line bg-surface p-5">
        <SegmentedControl<Target>
          label="Settings to edit"
          value={target}
          onChange={setTarget}
          options={[
            { value: 'GLOBAL', label: 'Global defaults' },
            { value: 'PAIR', label: 'One exchange and trading pair' }
          ]}
          hint="Global defaults apply to every pair that is not customized. A pair's own settings apply only to that exchange and trading pair (for example Bitunix XAUUSDT never affects Bitunix XAGUSDT or MEXC XAUUSDT)."
        />

        {target === 'PAIR' && (
          <div className="grid gap-3 sm:grid-cols-2" data-testid="pair-selector">
            <FilterSelect
              label="Exchange"
              value={exchange}
              onChange={(v) => {
                setExchange(v);
                setSymbol(view.pairs.find((p) => p.exchange === v)?.symbol ?? '');
              }}
              options={exchanges.map((x) => ({ value: x, label: x }))}
            />
            <FilterSelect label="Trading pair" value={symbol} onChange={setSymbol} options={symbols.map((p) => ({ value: p.symbol, label: `${p.symbol}${p.override?.enabled ? ' · customized' : ''}${p.status !== 'PUBLISHED' ? ` (${p.status.toLowerCase()})` : ''}` }))} />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink" data-testid="editing-title">
            {target === 'GLOBAL'
              ? view.current
                ? `Editing: Global defaults · version ${view.current.version} → publishes version ${view.current.version + 1}`
                : 'Editing: Global defaults · none published yet → publishes version 1'
              : pairView
                ? `Editing: ${pairView.pair.label} · ${pairView.current ? `pair version ${pairView.current.version} → publishes version ${pairView.current.version + 1}` : 'no pair settings yet → publishes version 1'}`
                : busy === 'load'
                  ? 'Loading the pair…'
                  : 'Choose an exchange and a trading pair.'}
          </h3>
          <span className="text-xs text-subtle" data-testid="linked-count">
            {target === 'GLOBAL'
              ? `${view.linked.blocks.length} linked order block(s) · ${view.linked.openPositions.length} open position(s) in total`
              : pairView
                ? `${pairView.linked.blocks.length} linked order block(s) · ${pairView.linked.openPositions.length} open position(s) on ${pairView.pair.label}`
                : ''}
          </span>
        </div>
        <p className="text-xs text-subtle">
          Units: every percentage is price movement from the confirmed average entry (before fees and leverage), or a share of the position where labelled. Stop loss stays per order block, and the opposite-signal behaviour stays on the strategy version; neither is part
          of this definition.
        </p>

        {target === 'PAIR' && pairView && (
          <div className="space-y-2" data-testid="pair-mode">
            <SegmentedControl<PairMode>
              label={`${pairView.pair.label} exit settings`}
              value={pairMode}
              onChange={(v) => {
                setPairMode(v);
                setPreview(null);
                setAck(false);
                setServerIssues({});
              }}
              options={[
                { value: 'GLOBAL_DEFAULTS', label: 'Use global defaults' },
                { value: 'CUSTOM', label: 'Customize this pair' }
              ]}
              hint={
                pairMode === 'GLOBAL_DEFAULTS'
                  ? pairView.global
                    ? `Synced order blocks on ${pairView.pair.label} follow the global defaults (version ${pairView.global.version}), shown read-only below.`
                    : `No global defaults are published yet: synced order blocks on ${pairView.pair.label} keep their own exit plan until you publish global defaults or customize this pair.`
                  : `Synced order blocks on ${pairView.pair.label} use the settings below instead of the global defaults. Other pairs and exchanges are not affected.`
              }
            />
            <p className="text-xs text-muted" data-testid="pair-effective">
              In effect now: {pairView.effective ? exitPlanSourceLabel({ source: 'ADMIN', adminScope: pairView.effective.scope, adminVersion: pairView.effective.version, pairVersion: pairView.effective.pairVersion, pair: pairView.effective.pair }) : 'no admin definition (blocks use their own plan)'}.
            </p>
          </div>
        )}

        {(target === 'GLOBAL' || pairView) &&
          (editingPlan ? (
            <ExitPlanEditor draft={draft} err={err} commit={commit} onChange={onChange} />
          ) : pairView?.global ? (
            <ExitPlanEditor draft={exitDraftFrom(pairView.global.plan)} err={() => undefined} commit={() => undefined} onChange={() => undefined} readOnly />
          ) : null)}

        {(target === 'GLOBAL' || pairView) && (
          <div className="space-y-3 border-t border-line pt-4" data-testid="apply-scope">
            <SegmentedControl<Scope>
              label="Apply to"
              value={scope}
              onChange={(v) => {
                setScope(v);
                setAck(false);
              }}
              options={[
                { value: 'FUTURE_ENTRIES', label: 'Future entries (default)' },
                { value: 'EXISTING_POSITIONS', label: target === 'GLOBAL' ? 'Also existing linked positions' : `Also existing ${pairView?.pair.label ?? ''} positions` }
              ]}
              hint={
                scope === 'FUTURE_ENTRIES'
                  ? 'Linked order blocks use the new rule for every new entry from now on. Open positions keep the exit plan snapshot they were opened with.'
                  : `Also updates the exit plan of every open position of a linked order block${target === 'GLOBAL' ? ' on a pair that is not customized' : ` on ${pairView?.pair.label ?? 'this pair'} only`}. Completed targets, pending exit quantities and trailing cycle history are kept; orders in flight are not duplicated; the exchange stop loss is not changed. Positions that cannot take the change stay on their previous plan and are listed.`
              }
            />
            {scope === 'EXISTING_POSITIONS' && (
              <div className="space-y-3">
                <Button size="sm" icon={EyeIcon} onClick={() => void runPreview()} loading={busy === 'preview'} data-testid="preview-apply">
                  Preview affected positions
                </Button>
                {preview && (
                  <div className="space-y-2" data-testid="apply-preview">
                    {preview.length === 0 && <p className="text-xs text-muted">No linked open positions.</p>}
                    {preview.map((p) => (
                      <div key={p.positionId} className="rounded-lg border border-line p-3 text-xs" data-testid="apply-preview-item" data-status={p.status}>
                        <p className="font-medium text-ink">
                          {p.owner} · {p.exchange} {p.symbol} · {p.mode === 'LIVE' ? 'Live' : 'Paper'} · {p.side} —{' '}
                          <span className={p.status === 'SKIPPED' ? 'text-warn' : 'text-gain'}>{p.status === 'SKIPPED' ? 'stays on its previous plan' : 'will be updated'}</span>
                        </p>
                        {p.reason && <p className="mt-1 text-warn">{p.reason}</p>}
                        {p.changes.length > 0 && (
                          <ul className="mt-1 list-disc pl-4 text-muted">
                            {p.changes.map((c) => (
                              <li key={c}>{c}</li>
                            ))}
                          </ul>
                        )}
                        {p.kept.length > 0 && (
                          <ul className="mt-1 list-disc pl-4 text-subtle">
                            {p.kept.map((c) => (
                              <li key={c}>Kept: {c}</li>
                            ))}
                          </ul>
                        )}
                        {p.warnings.map((w) => (
                          <p key={w} className="mt-1 text-loss">
                            {w}
                          </p>
                        ))}
                      </div>
                    ))}
                    <label className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-ink">
                      <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="apply-ack" />
                      <span>
                        <AlertTriangleIcon className="mr-1 inline h-3.5 w-3.5 text-warn" aria-hidden />I understand that changed thresholds may close part or all of a position on the next fresh price.
                      </span>
                    </label>
                  </div>
                )}
              </div>
            )}
            <label className="flex flex-col gap-1.5 text-sm font-medium text-ink">
              Change note (optional, recorded in the audit log)
              <input className="h-10 rounded-lg border border-line bg-inset px-3 text-sm" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} data-testid="publish-note" />
            </label>
            {touched && issues.length > 0 && <p className="text-xs text-loss">Fix the highlighted fields before publishing.</p>}
            {formError && (
              <p role="alert" className="text-xs text-loss">
                {formError}
              </p>
            )}
            <div className="flex justify-end">
              <Button variant="primary" icon={SendIcon} onClick={() => void publish()} loading={busy === 'publish'} data-testid="publish">
                {nextLabel}
              </Button>
            </div>
          </div>
        )}
      </div>

      <aside className="space-y-5">
        <section className="rounded-xl border border-line bg-surface p-4" data-testid="pair-overview">
          <h3 className="text-sm font-semibold text-ink">Exit settings by exchange and pair</h3>
          <ul className="mt-2 space-y-1.5 text-xs">
            {view.pairs.map((p) => (
              <li key={`${p.exchange}|${p.symbol}`} data-testid="pair-row" data-pair={`${p.exchange}:${p.symbol}`} data-scope={p.effective?.scope ?? 'NONE'}>
                <button
                  type="button"
                  className="w-full rounded-md px-2 py-1 text-left hover:bg-inset"
                  onClick={() => {
                    setTarget('PAIR');
                    setExchange(p.exchange);
                    setSymbol(p.symbol);
                  }}
                >
                  <span className="font-medium text-ink">{p.label}</span> — <span className={p.effective?.scope === 'PAIR' ? 'text-accent' : 'text-muted'}>{effectiveText(p)}</span>
                  <span className="block text-subtle">
                    {p.linkedBlocks} linked block(s) · {p.openPositions} open position(s)
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section className="rounded-xl border border-line bg-surface p-4">
          <h3 className="text-sm font-semibold text-ink">Partial-close protection by exchange</h3>
          <ul className="mt-2 space-y-2 text-xs">
            {prot.map(([x, m]) => (
              <li key={x} data-testid="protection-row" data-exchange={x} data-verified={m.LIVE.verified}>
                <span className="font-medium text-ink">{x} Live:</span> {m.LIVE.verified ? <span className="text-gain">verified — {m.LIVE.mechanism}</span> : <span className="text-warn">not verified as protected. {m.LIVE.limitation}</span>}
              </li>
            ))}
            <li className="text-subtle">Paper: the simulator resizes the stop to the remainder atomically.</li>
          </ul>
        </section>
        <section className="rounded-xl border border-line bg-surface p-4" data-testid="linked-positions">
          <h3 className="text-sm font-semibold text-ink">Linked open positions{target === 'PAIR' && pairView ? ` · ${pairView.pair.label}` : ''}</h3>
          {linkedOpen.length === 0 ? (
            <p className="mt-2 text-xs text-muted">None.</p>
          ) : (
            <ul className="mt-2 space-y-1 text-xs text-muted">
              {linkedOpen.map((p) => (
                <li key={p.id}>
                  {p.owner} · {p.exchange} {p.symbol} · {p.mode === 'LIVE' ? 'Live' : 'Paper'} · {p.side} {p.contracts} — uses {sourceText(p.exitPlan)}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="rounded-xl border border-line bg-surface p-4" data-testid="revisions">
          <h3 className="text-sm font-semibold text-ink">{target === 'GLOBAL' ? 'Published global versions' : `Published versions · ${pairView?.pair.label ?? ''}`}</h3>
          {target === 'GLOBAL' ? (
            view.revisions.length === 0 ? (
              <p className="mt-2 text-xs text-muted">Nothing published yet. Investors cannot turn on Sync Admin Setting until version 1 (or a customized pair) is published.</p>
            ) : (
              <ol className="mt-2 space-y-3 text-xs">
                {view.revisions.map((r) => (
                  <li key={r.version} className="border-b border-line pb-2 last:border-0" data-testid="revision">
                    <p className="font-medium text-ink">
                      Version {r.version} · {new Date(r.publishedAt).toLocaleString()}
                    </p>
                    <p className="text-muted">
                      By {r.author.name} · {r.scope === 'EXISTING_POSITIONS' ? 'future entries and existing linked positions' : 'future entries'}
                    </p>
                    <p className="text-subtle">Changed: {r.changes.length ? r.changes.map((c) => FIELD_LABEL[c.field] ?? c.field).join(', ') : 'nothing'}</p>
                    {r.applyResult && (
                      <p className="text-subtle">
                        Positions: {r.applyResult.filter((a) => a.status === 'APPLIED').length} updated, {r.applyResult.filter((a) => a.status === 'SKIPPED').length} kept
                      </p>
                    )}
                    {r.note && <p className="italic text-subtle">“{r.note}”</p>}
                  </li>
                ))}
              </ol>
            )
          ) : !pairView || pairView.revisions.length === 0 ? (
            <p className="mt-2 text-xs text-muted">No pair settings published: this pair follows the global defaults.</p>
          ) : (
            <ol className="mt-2 space-y-3 text-xs">
              {pairView.revisions.map((r) => (
                <li key={r.version} className="border-b border-line pb-2 last:border-0" data-testid="pair-revision">
                  <p className="font-medium text-ink">
                    Version {r.version} · {r.enabled ? 'Customized' : 'Use global defaults'} · {new Date(r.publishedAt).toLocaleString()}
                  </p>
                  <p className="text-muted">
                    By {r.author.name} · {r.scope === 'EXISTING_POSITIONS' ? 'future entries and existing positions of this pair' : 'future entries'}
                  </p>
                  <p className="text-subtle">Changed: {r.changes.length ? r.changes.map((c) => FIELD_LABEL[c.field] ?? c.field).join(', ') : 'nothing'}</p>
                  {r.applyResult && (
                    <p className="text-subtle">
                      Positions: {r.applyResult.filter((a) => a.status === 'APPLIED').length} updated, {r.applyResult.filter((a) => a.status === 'SKIPPED').length} kept
                    </p>
                  )}
                  {r.note && <p className="italic text-subtle">“{r.note}”</p>}
                </li>
              ))}
            </ol>
          )}
        </section>
      </aside>
    </div>
  );
}
