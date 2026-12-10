/**
 * In-process bookkeeping of the bounded candle-data recovery for one signal candle (see
 * dmiRecovery.ts). Market data only: the key is (contract, timeframe, signal candle); no investor,
 * account or credential data. Per worker process, so with several workers the counts are per process
 * (each process stays within the same bounds).
 */

export interface DmiRecoveryState {
  waits: number;
  fetches: number;
  lastFetchAtMs: number | null;
  persistent: boolean;
  lastFetchError: string | null;
  /** cause|failing candle of the last failing reading, to detect "the refetch changed nothing". */
  lastSignature: string | null;
}

const MAX = 1024;
const states = new Map<string, DmiRecoveryState>();

export const dmiRecoveryKey = (i: { instrumentId: string; interval: string; signalBarOpen: Date }) => `${i.instrumentId}|${i.interval}m|${i.signalBarOpen.toISOString()}`;

export function dmiRecoveryStateOf(key: string): DmiRecoveryState | null {
  return states.get(key) ?? null;
}

export function updateDmiRecoveryState(key: string, patch: (s: DmiRecoveryState) => void): DmiRecoveryState {
  const s = states.get(key) ?? { waits: 0, fetches: 0, lastFetchAtMs: null, persistent: false, lastFetchError: null, lastSignature: null };
  patch(s);
  states.delete(key);
  states.set(key, s);
  while (states.size > MAX) states.delete(states.keys().next().value!);
  return s;
}

/** Test seam. */
export const clearDmiRecoveryState = () => states.clear();
