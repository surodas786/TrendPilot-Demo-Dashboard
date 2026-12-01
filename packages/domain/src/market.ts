import { Decimal } from './decimal';

/**
 * STR-09 EMA 200 on closed exchange candles, plus deterministic candle/quote fixtures.
 * Pure functions: the same candles always give the same result.
 */

export const EMA_PERIOD = 200;
/** Longest consecutive history used per evaluation (fixed window keeps results reproducible). */
export const EMA_MAX_WINDOW = 1000;

export interface Candle {
  /** Bar open (UTC). */
  openTime: Date;
  open: string;
  high: string;
  low: string;
  close: string;
  /** Only closed candles may feed EMA; a forming candle never does. */
  closed: boolean;
  /** Where the candle came from (FIXTURE or MEXC_PUBLIC). EMA never mixes sources. */
  source?: string;
}

export type EmaResult =
  | { ok: true; ema: string; close: string; candlesUsed: number; seedFrom: string; through: string; source: string | null }
  | {
      ok: false;
      reason: 'EMA_UNAVAILABLE';
      detail: 'NO_ALIGNED_CANDLE' | 'ALIGNED_CANDLE_NOT_CLOSED' | 'INSUFFICIENT_HISTORY';
      candlesAvailable: number;
      /** INSUFFICIENT_HISTORY: open time of the first bar (walking back) that was missing, forming or from another source. */
      brokeAt?: string;
    };

/**
 * EMA through the signal bar. The aligned candle is the one whose open equals the signal bar
 * open; it must be closed. History must be consecutive (no gaps) back from that bar for at least
 * 200 closes. Seed = arithmetic mean of the first 200 closes of the window; then
 * EMA = prev + (2/201) × (close − prev) for each later close, through the signal bar.
 */
export function emaAtSignalBar(candles: Candle[], signalBarOpen: Date, intervalMs: number, period = EMA_PERIOD, maxWindow = EMA_MAX_WINDOW): EmaResult {
  const byOpen = new Map(candles.map((c) => [c.openTime.getTime(), c]));
  const aligned = byOpen.get(signalBarOpen.getTime());
  if (!aligned) return { ok: false, reason: 'EMA_UNAVAILABLE', detail: 'NO_ALIGNED_CANDLE', candlesAvailable: 0 };
  if (!aligned.closed) return { ok: false, reason: 'EMA_UNAVAILABLE', detail: 'ALIGNED_CANDLE_NOT_CLOSED', candlesAvailable: 0 };

  // Walk back over consecutive closed candles from the aligned candle's source, newest first.
  const run: Candle[] = [];
  let brokeAt: number | null = null;
  for (let t = signalBarOpen.getTime(); run.length < maxWindow; t -= intervalMs) {
    const c = byOpen.get(t);
    if (!c || !c.closed || (c.source ?? null) !== (aligned.source ?? null)) {
      brokeAt = t;
      break;
    }
    run.push(c);
  }
  if (run.length < period) return { ok: false, reason: 'EMA_UNAVAILABLE', detail: 'INSUFFICIENT_HISTORY', candlesAvailable: run.length, ...(brokeAt !== null ? { brokeAt: new Date(brokeAt).toISOString() } : {}) };
  run.reverse(); // oldest first

  const D = Decimal.clone({ precision: 50 });
  const k = new D(2).div(period + 1);
  let ema = run.slice(0, period).reduce((s, c) => s.plus(c.close), new D(0)).div(period);
  for (const c of run.slice(period)) ema = ema.plus(k.times(new D(c.close).minus(ema)));

  return {
    ok: true,
    ema: ema.toDecimalPlaces(12).toFixed(),
    close: new D(aligned.close).toFixed(),
    candlesUsed: run.length,
    seedFrom: run[0]!.openTime.toISOString(),
    through: aligned.openTime.toISOString(),
    source: aligned.source ?? null
  };
}

export type EmaFilterResult = { pass: true; detail: Record<string, unknown> } | { pass: false; reason: 'EMA_UNAVAILABLE' | 'EMA_FILTERED'; detail: Record<string, unknown> };

/** Long passes above EMA, short below. Equality, missing data or misalignment block. Off bypasses. */
export function applyEmaFilter(filter: 'OFF' | 'EMA200', side: 'LONG' | 'SHORT', ema: EmaResult | null): EmaFilterResult {
  if (filter === 'OFF') return { pass: true, detail: { emaFilter: 'OFF' } };
  if (!ema || !ema.ok) return { pass: false, reason: 'EMA_UNAVAILABLE', detail: { emaFilter: 'EMA200', ...(ema && !ema.ok ? { cause: ema.detail, candlesAvailable: ema.candlesAvailable } : { cause: 'NO_CANDLES' }) } };
  const cmp = new Decimal(ema.close).comparedTo(ema.ema);
  const pass = side === 'LONG' ? cmp > 0 : cmp < 0;
  const detail = { emaFilter: 'EMA200', close: ema.close, ema: ema.ema, candlesUsed: ema.candlesUsed, through: ema.through, source: ema.source, relation: cmp > 0 ? 'ABOVE' : cmp < 0 ? 'BELOW' : 'EQUAL' };
  return pass ? { pass: true, detail } : { pass: false, reason: 'EMA_FILTERED', detail };
}

/* ───────────────────────── EMA_UNAVAILABLE diagnostics ───────────────────────── */

/**
 * The specific reason behind EMA_UNAVAILABLE (the public reason stays EMA_UNAVAILABLE). Derived only
 * from candles at or before the signal cutoff and the feed status as they were at evaluation.
 */
export type EmaUnavailableCause =
  | 'NO_CANDLE_HISTORY'
  | 'SIGNAL_CANDLE_NOT_STORED'
  | 'STALE_HISTORY'
  | 'SIGNAL_CANDLE_FORMING'
  | 'MISSING_REQUIRED_CANDLE'
  | 'INSUFFICIENT_WARMUP'
  | 'INVALID_TIMESTAMP_ALIGNMENT';

export const EMA_CAUSE_TEXT: Record<EmaUnavailableCause, string> = {
  NO_CANDLE_HISTORY: 'No closed candles of this contract were stored for this timeframe.',
  SIGNAL_CANDLE_NOT_STORED: 'The closed candle of the signal bar had not been stored yet when the signal was evaluated (the history before it was present).',
  STALE_HISTORY: 'The stored candles stop well before the signal bar: the candle history was not being updated.',
  SIGNAL_CANDLE_FORMING: 'Only a still-forming candle existed for the signal bar; forming candles never feed EMA 200.',
  MISSING_REQUIRED_CANDLE: 'A closed candle inside the 200-bar window is missing, so the consecutive history is too short.',
  INSUFFICIENT_WARMUP: 'Fewer than 200 consecutive closed candles exist before the signal bar (history not yet backfilled).',
  INVALID_TIMESTAMP_ALIGNMENT: 'Stored candle times are not aligned to the timeframe, so the signal bar cannot be matched.'
};

/** Pure: classify an EMA failure from what was eligible at the cutoff (closed candles ≤ signal bar open). */
export function classifyEmaUnavailable(i: { ema: Extract<EmaResult, { ok: false }>; candles: Pick<Candle, 'openTime' | 'closed'>[]; signalBarOpen: Date; intervalMs: number }): EmaUnavailableCause {
  const eligible = i.candles.filter((c) => c.openTime.getTime() <= i.signalBarOpen.getTime());
  if (!eligible.length) return 'NO_CANDLE_HISTORY';
  if (eligible.some((c) => c.openTime.getTime() % i.intervalMs !== 0)) return 'INVALID_TIMESTAMP_ALIGNMENT';
  if (i.ema.detail === 'ALIGNED_CANDLE_NOT_CLOSED') return 'SIGNAL_CANDLE_FORMING';
  if (i.ema.detail === 'NO_ALIGNED_CANDLE') {
    const newest = Math.max(...eligible.filter((c) => c.closed).map((c) => c.openTime.getTime()), -Infinity);
    // Only the signal bar itself is missing (its predecessor is stored): it had not arrived yet.
    return newest === i.signalBarOpen.getTime() - i.intervalMs ? 'SIGNAL_CANDLE_NOT_STORED' : 'STALE_HISTORY';
  }
  const brokeAt = i.ema.brokeAt ? Date.parse(i.ema.brokeAt) : null;
  return brokeAt !== null && eligible.some((c) => c.openTime.getTime() < brokeAt) ? 'MISSING_REQUIRED_CANDLE' : 'INSUFFICIENT_WARMUP';
}

/**
 * Bounded wait for the signal bar's own closed candle (EMA 200 only): an alert arrives a few
 * seconds after the bar closes, before the exchange's kline API and the candle sync have it. The
 * entry is re-evaluated shortly after instead of skipped, while the bar closed at most
 * EMA_CANDLE_WAIT_SECONDS ago AND the next try is still inside the version's signal max age. No
 * check is relaxed: after the wait the normal evaluation (and EMA_UNAVAILABLE) applies.
 */
export const EMA_CANDLE_WAIT_SECONDS = 45;
export const EMA_CANDLE_RETRY_MS = 3_000;
export function emaCandleWaitAllowed(i: { barCloseAt: Date; now: Date; signalMaxAgeSeconds: number }): boolean {
  const ageMs = i.now.getTime() - i.barCloseAt.getTime();
  return ageMs >= 0 && ageMs < EMA_CANDLE_WAIT_SECONDS * 1000 && ageMs + EMA_CANDLE_RETRY_MS < i.signalMaxAgeSeconds * 1000;
}

/* ───────────────────────── Deterministic fixtures ───────────────────────── */

export type FixtureTrend = 'UP' | 'DOWN' | 'FLAT';

/**
 * `count` closed candles ending at `endBarOpen` (inclusive). The last close equals `endClose`.
 * UP/DOWN move `step` per bar with a small deterministic wiggle; FLAT is constant, so the
 * close equals EMA exactly. No randomness: the same arguments always give the same candles.
 */
export function fixtureCandles(o: { endBarOpen: Date; intervalMs: number; count: number; endClose: string; trend: FixtureTrend; step?: string; tick?: string }): Candle[] {
  const step = new Decimal(o.step ?? '10');
  const tick = new Decimal(o.tick ?? '0.1');
  const out: Candle[] = [];
  for (let i = 0; i < o.count; i++) {
    const barsFromEnd = o.count - 1 - i;
    const drift = o.trend === 'UP' ? step.times(-barsFromEnd) : o.trend === 'DOWN' ? step.times(barsFromEnd) : new Decimal(0);
    const wiggle = o.trend === 'FLAT' || barsFromEnd === 0 ? new Decimal(0) : new Decimal(((i * 7919) % 13) - 6).times(tick);
    const close = new Decimal(o.endClose).plus(drift).plus(wiggle);
    const open = o.trend === 'FLAT' ? close : close.minus(o.trend === 'UP' ? step : step.neg());
    const high = Decimal.max(open, close).plus(o.trend === 'FLAT' ? 0 : tick.times(5));
    const low = Decimal.min(open, close).minus(o.trend === 'FLAT' ? 0 : tick.times(5));
    out.push({ openTime: new Date(o.endBarOpen.getTime() - barsFromEnd * o.intervalMs), open: open.toFixed(), high: high.toFixed(), low: low.toFixed(), close: close.toFixed(), closed: true });
  }
  return out;
}

/** A quote centred on `mid` with a fixed half-spread, as of `asOf`. */
export function syntheticQuote(mid: string, asOf: Date, halfSpread = '0.5') {
  const m = new Decimal(mid);
  return { bid: m.minus(halfSpread).toFixed(), ask: m.plus(halfSpread).toFixed(), mark: m.toFixed(), last: m.toFixed(), asOf };
}
