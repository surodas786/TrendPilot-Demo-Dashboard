import React from 'react';

/** Connection halt as sent by the API (connectionDto): null when entries are not halted. */
export interface HaltView {
  origin: string | null;
  kind: string;
  at: string | null;
  ref: string | null;
  recovery: string | null;
  recoveryNote: string | null;
  checkedAt: string | null;
}

export interface LastHaltView {
  origin?: string | null;
  reason?: string | null;
  ref?: string | null;
  haltedAt?: string | null;
  resumedAt?: string | null;
  resumedBy?: string | null;
  note?: string | null;
}

const ORIGIN: Record<string, string> = { OPERATOR: 'Administrator', INVESTOR: 'Investor', SYSTEM: 'Automatic (TrendPilot)' };

/** "29 Nov 06:00 UTC · 12:00 Dhaka": incidents are compared across UTC logs and Bangladesh time. */
export function utcAndDhaka(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const f = (timeZone: string) => new Intl.DateTimeFormat('en-GB', { timeZone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `${f('UTC')} UTC · ${f('Asia/Dhaka')} Dhaka`;
}

/**
 * Why Live entries on one exchange connection are halted (or were last halted): origin, reason,
 * the order it refers to, and whether it recovers automatically. Shown to administrators and to the
 * investor, so the next incident can be diagnosed from the page itself.
 */
export function HaltDiagnosis({ halt, reason, lastHalt, testId = 'halt-diagnosis' }: { halt: HaltView | null | undefined; reason: string | null | undefined; lastHalt?: LastHaltView | null; testId?: string }) {
  if (!halt && !lastHalt) return null;
  return (
    <div className="mt-2 space-y-1 text-xs" data-testid={testId}>
      {halt && (
        <div className={`rounded-md px-3 py-2 ${halt.recovery === 'AUTO' ? 'bg-warn/10 text-warn' : 'bg-loss/10 text-loss'}`} data-recovery={halt.recovery ?? ''} data-origin={halt.origin ?? ''}>
          <span className="font-semibold">Entries halted</span> · {ORIGIN[halt.origin ?? ''] ?? 'Unknown origin'} · {halt.kind} · since {utcAndDhaka(halt.at)}
          {reason && <span className="block">Reason: {reason}</span>}
          {halt.ref && <span className="block">Order: <span className="font-mono">{halt.ref}</span></span>}
          <span className="block">
            {halt.recovery === 'AUTO' ? 'Recovers automatically after reconciliation.' : 'Needs an administrator to resume.'}
            {halt.recoveryNote ? ` ${halt.recoveryNote}` : ''}
            {halt.checkedAt ? ` (checked ${utcAndDhaka(halt.checkedAt)})` : ''}
          </span>
        </div>
      )}
      {lastHalt && (
        <p className="text-subtle" data-testid={`${testId}-last`}>
          Last halt: {lastHalt.reason ?? '—'} ({ORIGIN[lastHalt.origin ?? ''] ?? 'unknown origin'}) from {utcAndDhaka(lastHalt.haltedAt)} to {utcAndDhaka(lastHalt.resumedAt)}, resumed {lastHalt.resumedBy === 'AUTO' ? 'automatically' : 'by an administrator'}
          {lastHalt.note ? ` — ${lastHalt.note}` : ''}.
        </p>
      )}
    </div>
  );
}
