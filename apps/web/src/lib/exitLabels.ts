export const EXIT_LABEL: Record<string, string> = {
  STOP_LOSS: 'Stop loss',
  TAKE_PROFIT: 'Take profit',
  TRAILING_TAKE_PROFIT: 'Trailing take profit',
  TRAILING_STOP: 'Trailing stop (legacy)',
  SIGNAL_CLOSE: 'Close signal',
  OPPOSITE_SIGNAL_CLOSE: 'Opposite signal',
  REVERSAL_CLOSE: 'Close and reverse',
  MANUAL_CLOSE: 'Manual close',
  PROTECTION_FAILURE: 'Emergency close (stop not confirmed)',
  EXTERNAL_CLOSE: 'Closed on the exchange',
  LIQUIDATION: 'Liquidated'
};

/** "Long take profit · Split" — which side's plan a position saved at entry. */
export function takeProfitPlanLabel(plan: { side: 'LONG' | 'SHORT' | null; mode: string } | null, positionSide: string): string {
  if (!plan) return 'Take profit: not saved with this position';
  const mode = plan.mode === 'FIXED' ? 'Fixed' : plan.mode === 'SPLIT' ? 'Split' : 'Off';
  const side = plan.side ?? (positionSide === 'SHORT' ? 'SHORT' : 'LONG');
  return `${side === 'LONG' ? 'Long' : 'Short'} take profit · ${mode}${plan.side ? '' : ' (shared settings at entry)'} · targets ${side === 'LONG' ? 'above' : 'below'} entry`;
}

export const signedUsdt = (v: string, currency = 'USDT') => `${Number(v) > 0 ? '+' : ''}${Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${currency}`;

/** Settlement currency of a position or account by exchange: legacy Lighter history is USDC; MEXC and Bitunix are USDT. */
export const currencyOfExchange = (exchange: string | null | undefined) => (exchange === 'LIGHTER' ? 'USDC' : 'USDT');

export const TARGET_STATUS_LABEL: Record<string, string> = {
  PENDING: 'Waiting',
  REQUESTED: 'Close sent',
  PARTIAL: 'Partly filled',
  DONE: 'Filled',
  CANCELLED: 'Cancelled'
};

/** "1 of 2 targets filled" style summary. */
export const targetSummary = (targets: { status: string }[]) =>
  targets.length === 0 ? null : `${targets.filter((t) => t.status === 'DONE').length} of ${targets.length} target${targets.length === 1 ? '' : 's'} filled`;

/** Name of a position's trailing exit: Trailing take profit, or the legacy trailing stop kept by older positions. */
export const trailingName = (kind: string) => (kind === 'STOP' ? 'Trailing stop (legacy)' : 'Trailing take profit');

/** Investor-facing trailing state: Waiting for activation, Active, or Done. */
export const TRAILING_STATUS_LABEL: Record<string, string> = {
  WAITING: 'Waiting for activation',
  ACTIVE: 'Active',
  REARM: 'Cycle complete — waiting for a new best price',
  DONE: 'Done'
};
