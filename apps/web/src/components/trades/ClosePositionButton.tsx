'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { XCircleIcon } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { api } from '@/lib/api';

type Phase = 'QUEUED' | 'SENT' | 'PARTIAL' | 'UNCERTAIN' | 'REJECTED' | 'FILLED' | 'CONFIRMED_FLAT';
const FINAL: Phase[] = ['REJECTED', 'FILLED', 'CONFIRMED_FLAT'];
/** Follow the command this long after the request; after that its state stays on the trade page. */
const FOLLOW_MS = 180_000;
const POLL_MS = 2_000;

/**
 * EXT-07 manual close: asks for confirmation, then requests a reduce-only market close for the
 * confirmed remaining quantity, and follows the command to its outcome (queued, sent, partly
 * filled, uncertain, rejected, filled, confirmed flat) with its reference. One idempotency key per
 * confirmation, reused on retry, so a double click or a resent request maps to the same command.
 * An uncertain close is never presented as closed, and no automatic retry is made from here.
 */
export function ClosePositionButton({ positionId, symbol, side, contracts, mode = 'PAPER', exchange }: { positionId: string; symbol: string; side: string; contracts: string; mode?: string; exchange?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string; phase?: Phase } | null>(null);
  const [commandId, setCommandId] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const live = mode === 'LIVE';
  const venue = exchange ? exchange.charAt(0) + exchange.slice(1).toLowerCase() : 'the exchange';

  useEffect(() => {
    if (!commandId) return;
    const started = Date.now();
    let stop = false;
    const tick = async () => {
      if (stop) return;
      const r = await api.closeCommand(commandId);
      if (stop) return;
      if (r.ok) {
        const phase = r.data.outcome.phase as Phase;
        setMessage({ tone: phase === 'REJECTED' ? 'err' : phase === 'UNCERTAIN' || phase === 'PARTIAL' ? 'warn' : 'ok', text: r.data.outcome.message, phase });
        if (FINAL.includes(phase)) {
          router.refresh();
          return;
        }
      }
      if (Date.now() - started < FOLLOW_MS) setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      stop = true;
    };
  }, [commandId, router]);

  async function confirm() {
    key.current ??= crypto.randomUUID();
    setBusy(true);
    const r = await api.closePosition(positionId, key.current);
    setBusy(false);
    setOpen(false);
    if (r.ok) {
      key.current = null;
      setMessage({ tone: 'ok', text: `Close queued (reference ${r.data.commandId}).`, phase: 'QUEUED' });
      setCommandId(r.data.commandId);
      router.refresh();
    } else {
      if (r.status !== 0) key.current = null; // network failure: keep the key so a retry replays
      setMessage({ tone: 'err', text: r.message });
    }
  }

  const following = message?.phase && !FINAL.includes(message.phase);
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button size="sm" variant="danger" icon={XCircleIcon} loading={busy} disabled={!!following} onClick={() => setOpen(true)} data-testid="close-position">
        Close at market
      </Button>
      {message && (
        <span role="status" className={message.tone === 'ok' ? 'text-xs text-muted' : message.tone === 'warn' ? 'text-xs text-warn' : 'text-xs text-loss'} data-testid="close-message" data-phase={message.phase}>
          {message.text}
        </span>
      )}
      <ConfirmDialog
        open={open}
        title={`Close ${symbol} ${side === 'LONG' ? 'Long' : 'Short'}?`}
        description={
          live
            ? `A real reduce-only market order is sent to ${venue} for the remaining ${contracts}. It can only reduce this position. You will see whether ${venue} filled, rejected or has not yet confirmed it.`
            : `A simulated reduce-only market order closes the remaining ${contracts} contracts at the current paper price. Paper only — no real exchange order is sent.`
        }
        confirmLabel="Close at market"
        tone="danger"
        onConfirm={confirm}
        onCancel={() => setOpen(false)}
      />
    </span>
  );
}
