import React from 'react';
import type { SmtEvent, SmtEventSwing } from '@trendpilot/domain';

const NAME = { BEARISH: 'Bearish', BULLISH: 'Bullish' } as const;
const REASON: Record<string, string> = {
  VALIDITY_ENDED: 'validity ended',
  NON_CONFIRMING_CLOSE: 'the non-confirming market closed beyond its previous swing',
  INVALID_AT_DETECTION: 'already invalid when detected',
  NEWER_EVENT: 'replaced by a newer event',
  DATA_GAP: 'candle gap'
};

/** One SMT event in words: direction, both swings, times and how it ended. Market data only. */
export function SmtEventText({ event, fmt }: { event: SmtEvent; fmt: (iso: string) => string }) {
  const kind = event.swing === 'HIGH' ? 'high' : 'low';
  const swing = (s: SmtEventSwing) => `${s.symbol} swing ${kind} ${s.previous.price} (${fmt(s.previous.time)}) → ${s.current.price} (${fmt(s.current.time)}), ${Number(s.changeBps).toFixed(2)} bps`;
  return (
    <>
      <span className="font-semibold">{NAME[event.direction]} SMT</span>: {swing(event.a)}; {swing(event.b)}. {event.breaker} broke its previous {kind}, {event.nonConfirming} did not confirm. Detected {fmt(event.detectedAt)}
      {event.status === 'ACTIVE' ? `, valid until ${fmt(event.expiresAt)}` : `, ${event.status.toLowerCase()}${event.endedAt ? ` ${fmt(event.endedAt)}` : ''}${event.statusReason ? ` (${REASON[event.statusReason] ?? event.statusReason})` : ''}`}.
    </>
  );
}
