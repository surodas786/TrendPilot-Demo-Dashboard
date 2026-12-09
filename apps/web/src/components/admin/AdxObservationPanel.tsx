'use client';

import React, { useState } from 'react';
import { EyeIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { ObservationConfigDto, ObservationSummaryDto } from '@trendpilot/db';
import { ADX_DEFAULTS, CONDITIONAL_DEFAULT_DI_SCOPE } from '@trendpilot/domain';
import { issueMap, request } from '@/lib/api';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';
import { adxBodyOf, adxClientErrors, adxFormFrom, AdxFields, type AdxFormValues } from './AdxFields';

type Payload = { config: ObservationConfigDto; summary: ObservationSummaryDto };

/**
 * Optional observation of a candidate Fixed/Conditional configuration beside a published version's
 * active filter. Off by default. The active configuration alone controls real orders; the candidate
 * only records which signals it would accept or reject (no P&L comparison is available).
 */
export function AdxObservationPanel({ versionId, timeframe }: { versionId: string; timeframe: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Payload | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [form, setForm] = useState<AdxFormValues>(() => adxFormFrom({ ...ADX_DEFAULTS, mode: 'CONDITIONAL', enabled: true, diConfirmationScope: CONDITIONAL_DEFAULT_DI_SCOPE }));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const r = await request<Payload>('GET', `/v1/admin/strategy-versions/${versionId}/adx-observation`);
    if (!r.ok) return toast.error(r.message);
    setData(r.data);
    setEnabled(r.data.config.enabled);
    if (r.data.config.candidate) setForm(adxFormFrom(r.data.config.candidate));
  };
  const toggle = async () => {
    if (!open && !data) await load();
    setOpen(!open);
  };
  const save = async () => {
    const local = adxClientErrors(form, 'candidate');
    if (Object.keys(local).length) return setErrors(local);
    setBusy(true);
    const r = await request<Payload>('PUT', `/v1/admin/strategy-versions/${versionId}/adx-observation`, { body: { enabled, candidate: adxBodyOf(form) }, revision: data?.config.revision });
    setBusy(false);
    if (!r.ok) {
      setErrors(issueMap(r.issues));
      return toast.error(r.message, { duration: 10_000 });
    }
    setErrors({});
    setData(r.data);
    toast.success(enabled ? 'Observation saved. It never affects orders.' : 'Observation turned off.');
  };

  const c = data?.summary.counts;
  return (
    <div className="w-full" data-testid={`adx-observation-${versionId}`}>
      <Button size="sm" variant="ghost" icon={EyeIcon} onClick={toggle} aria-expanded={open}>
        {open ? 'Hide candidate observation' : 'Observe a candidate trend filter'}
      </Button>
      {open && (
        <div className="mt-2 space-y-3 rounded-lg border border-dashed border-line p-3">
          <p className="text-xs text-muted">
            Observation evaluates a candidate configuration beside this version&apos;s active filter on every evaluated entry. Only the active configuration controls real orders; the candidate never submits,
            cancels or modifies an order. It records filter decisions only; no profitability comparison is available.
          </p>
          <Switch label="Record candidate decisions" checked={enabled} onChange={setEnabled} />
          <AdxFields value={form} onChange={setForm} errors={errors} prefix="candidate" timeframe={timeframe} modes={['FIXED', 'CONDITIONAL']} testId="adx-candidate-settings" />
          <Button size="sm" onClick={save} disabled={busy}>
            Save observation
          </Button>
          {c && (
            <div className="text-xs text-muted" data-testid="adx-observation-summary">
              <p className="font-semibold text-ink">
                Decisions compared: {c.total} · both pass {c.bothPass} · only active passes {c.activeOnly} · only candidate would pass {c.candidateOnly} · both reject {c.bothReject}
                {c.activeNotEvaluated ? ` · active filter not reached ${c.activeNotEvaluated}` : ''}
                {c.candidateDataProblems ? ` · candidate data problems ${c.candidateDataProblems}` : ''}
              </p>
              <p className="text-subtle">{data!.summary.note}</p>
              <ul className="mt-1 space-y-0.5">
                {data!.summary.recent.map((r) => (
                  <li key={`${r.eventId}-${r.evaluatedAt}`}>
                    {r.signalBarOpen ? new Date(r.signalBarOpen).toISOString().replace('T', ' ').slice(0, 16) : '—'} UTC · {r.side} · active filter {r.activeFilter} · {r.activeEntry} · candidate {r.candidateFilter}
                    {r.candidateReadable ? ` · ${r.candidateReadable}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
