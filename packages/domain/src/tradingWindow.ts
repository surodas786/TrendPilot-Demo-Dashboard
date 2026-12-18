import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { z } from 'zod';
import { WEEKDAY_SHORT, WEEKDAYS, type Weekday } from './weekdays';

/**
 * CFG-04 trading schedule for new exposure (entries, adds, the opening leg of a reversal).
 *
 * - `ALL_DAY`: entries on every selected weekday, around the clock (no windows).
 * - `WINDOWS`: entries only inside an enabled window, 24-hour HH:mm in the schedule timezone.
 *
 * Every window is start-inclusive and end-exclusive: start <= local time < end. A window whose End
 * is earlier than its Start crosses midnight ("Ends next day") and belongs to the weekday it
 * STARTED on: with Monday selected, Monday 19:30–02:00 runs until Tuesday 01:59:59 even when
 * Tuesday is not selected; Tuesday 19:30 needs Tuesday.
 *
 * Times are compared as local wall-clock time in the schedule's IANA timezone (date-fns-tz), never
 * the server's timezone or a fixed offset. Daylight-saving transitions:
 * - spring forward: local times that do not exist that night (e.g. 02:00–02:59) are never reached;
 *   a window starting inside the gap opens at the first local time after it (03:00);
 * - fall back: the repeated hour occurs twice, and a window covering it is open both times.
 *
 * Trading disabled is the block's own Pause control, not part of the schedule.
 */
export type TradingScheduleMode = 'ALL_DAY' | 'WINDOWS';

export interface TradingWindowEntry {
  /** Stable ID (kept across saves; logged with each decision). */
  id: string;
  start: string;
  end: string;
  enabled: boolean;
}

export interface TradingSchedule {
  mode: TradingScheduleMode;
  /** Empty for ALL_DAY. */
  windows: TradingWindowEntry[];
}

/** Legacy single window (before migration 0051): kept for intent snapshots written earlier. */
export interface TradingWindow {
  start: string;
  end: string;
}

export const ALL_DAY_SCHEDULE: TradingSchedule = { mode: 'ALL_DAY', windows: [] };

/** A generous safety bound (not a product limit): schedules need far fewer. */
export const MAX_TRADING_WINDOWS = 24;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const WINDOW_ID = /^[A-Za-z0-9_-]{1,40}$/;

export const isHhMm = (v: string) => HHMM.test(v);

export const TRADING_WINDOW_HELP =
  'New entries, adds and the opening leg of a reversal are submitted only inside an enabled window. Start is included, End is not. A window that ends earlier than it starts runs past midnight and counts for the day it started (Mon 19:30–02:00 runs until Tue 02:00). Stop loss, take profit, trailing and closes are never limited by the schedule.';

export const OUTSIDE_WINDOW_TEXT = 'Outside trading window';

/** Valid IANA timezone name (rejects offsets such as "+06:00" and unknown names). */
export function isIanaTimeZone(tz: string): boolean {
  if (!tz || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z
  .string({ error: 'Select a timezone.' })
  .trim()
  .refine(isIanaTimeZone, 'Select a valid IANA timezone, such as Asia/Dhaka.');

const hhmm = z
  .string({ error: 'Enter a time as HH:mm.' })
  .trim()
  .refine(isHhMm, 'Enter a 24-hour time as HH:mm, from 00:00 to 23:59.');

export const tradingWindowEntrySchema = z
  .object({
    id: z.string().trim().regex(WINDOW_ID, 'Invalid window ID.'),
    start: hhmm,
    end: hhmm,
    enabled: z.boolean()
  })
  .strict()
  .refine((w) => !isHhMm(w.start) || !isHhMm(w.end) || w.start !== w.end, {
    message: 'Start and End must differ. Choose All day to trade around the clock.',
    path: ['end']
  });

/** Shape and per-window rules. Overlaps depend on the weekdays: see scheduleIssues. */
export const tradingScheduleSchema = z
  .object({
    mode: z.enum(['ALL_DAY', 'WINDOWS']),
    windows: z.array(tradingWindowEntrySchema).max(MAX_TRADING_WINDOWS, `At most ${MAX_TRADING_WINDOWS} windows.`)
  })
  .strict();

const minutesOf = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));

export const crossesMidnight = (w: { start: string; end: string }) => isHhMm(w.start) && isHhMm(w.end) && minutesOf(w.end) < minutesOf(w.start);

export const windowLabel = (index: number) => `Window ${index + 1}`;
const span = (w: { start: string; end: string }) => `${w.start}–${w.end}${crossesMidnight(w) ? ' (ends next day)' : ''}`;

/**
 * Cross-field schedule rules (need the weekdays). Issues use paths under `tradingSchedule`.
 * - WINDOWS needs at least one enabled window; ALL_DAY takes none.
 * - Window IDs are unique.
 * - Enabled windows may not duplicate or overlap each other on any selected starting day,
 *   including overnight windows spilling into the next day and Saturday night into Sunday.
 *   Adjacent windows (09:00–12:00 and 12:00–17:30) are allowed. With no weekday selected
 *   (entries blocked) every day is checked, so clock overlaps are still reported.
 * Never merges or changes the entered times.
 */
export function scheduleIssues(schedule: TradingSchedule, weekdays: readonly Weekday[]): { path: (string | number)[]; message: string }[] {
  const out: { path: (string | number)[]; message: string }[] = [];
  if (schedule.mode === 'ALL_DAY') {
    if (schedule.windows.length) out.push({ path: ['tradingSchedule', 'windows'], message: 'All day trading takes no time windows.' });
    return out;
  }
  const seen = new Map<string, number>();
  schedule.windows.forEach((w, i) => {
    const prev = seen.get(w.id);
    if (prev !== undefined) out.push({ path: ['tradingSchedule', 'windows', i, 'id'], message: `${windowLabel(i)} has the same ID as ${windowLabel(prev)}.` });
    else seen.set(w.id, i);
  });
  const enabled = schedule.windows.map((w, i) => ({ w, i })).filter(({ w }) => w.enabled && isHhMm(w.start) && isHhMm(w.end) && w.start !== w.end);
  if (!schedule.windows.some((w) => w.enabled)) {
    out.push({ path: ['tradingSchedule', 'windows'], message: 'Enable at least one time window, or choose All day.' });
    return out;
  }
  const days = weekdays.length ? weekdays : WEEKDAYS;
  const WEEK = 7 * 1440;
  const intervals = (w: TradingWindowEntry) =>
    days.map((d) => {
      const s = WEEKDAYS.indexOf(d) * 1440 + minutesOf(w.start);
      const len = (minutesOf(w.end) - minutesOf(w.start) + 1440) % 1440;
      return { day: d, s, e: s + len };
    });
  for (let b = 1; b < enabled.length; b++) {
    for (let a = 0; a < b; a++) {
      const A = enabled[a]!;
      const B = enabled[b]!;
      if (A.w.start === B.w.start && A.w.end === B.w.end) {
        out.push({ path: ['tradingSchedule', 'windows', B.i, 'start'], message: `${windowLabel(B.i)} (${span(B.w)}) duplicates ${windowLabel(A.i)}.` });
        continue;
      }
      // Local weekdays on which the two windows are open at the same time.
      const clash = new Set<Weekday>();
      for (const x of intervals(A.w)) {
        for (const y of intervals(B.w)) {
          for (const shift of [-WEEK, 0, WEEK]) {
            const lo = Math.max(x.s, y.s + shift);
            const hi = Math.min(x.e, y.e + shift);
            if (lo < hi) clash.add(WEEKDAYS[Math.floor((((lo % WEEK) + WEEK) % WEEK) / 1440)]!);
          }
        }
      }
      if (clash.size) {
        const when = clash.size >= days.length ? '' : ` on ${WEEKDAYS.filter((d) => clash.has(d)).map((d) => WEEKDAY_SHORT[d]).join(', ')}`;
        out.push({ path: ['tradingSchedule', 'windows', B.i, 'start'], message: `${windowLabel(B.i)} (${span(B.w)}) overlaps ${windowLabel(A.i)} (${span(A.w)})${when}.` });
      }
    }
  }
  return out;
}

/**
 * Accepts the legacy single `tradingWindow` field (null = All day) from older clients and turns it
 * into a schedule with one window. A request that sends `tradingSchedule` itself wins.
 */
export function liftLegacyTradingWindow(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('tradingWindow' in raw)) return raw;
  const { tradingWindow, ...rest } = raw as Record<string, unknown>;
  if ('tradingSchedule' in rest) return rest;
  if (tradingWindow === undefined) return rest;
  if (tradingWindow === null) return { ...rest, tradingSchedule: ALL_DAY_SCHEDULE };
  const w = tradingWindow as { start?: unknown; end?: unknown };
  return { ...rest, tradingSchedule: { mode: 'WINDOWS', windows: [{ id: 'w1', start: w.start, end: w.end, enabled: true }] } };
}

/** The schedule saved with an intent; snapshots written before migration 0051 hold `tradingWindow`. */
export function scheduleOfSnapshot(block: { tradingSchedule?: TradingSchedule | null; tradingWindow?: TradingWindow | null }): TradingSchedule {
  if (block.tradingSchedule) return block.tradingSchedule;
  if (block.tradingWindow) return { mode: 'WINDOWS', windows: [{ id: 'w1', start: block.tradingWindow.start, end: block.tradingWindow.end, enabled: true }] };
  return ALL_DAY_SCHEDULE;
}

/* ───────────────────────── evaluation ───────────────────────── */

export type ScheduleBlockReason = 'DAY_DISABLED' | 'OUTSIDE_TRADING_WINDOW';

export interface ScheduleDecision {
  ok: boolean;
  reason: ScheduleBlockReason | null;
  /** Weekday the matched session started on (null when no window covers the time). */
  sessionDay: Weekday | null;
  /** Local calendar date (yyyy-MM-dd) the matched session started on. */
  sessionDate: string | null;
  /** Matched window ID; 'ALL_DAY' for an all-day schedule; null when none. */
  windowId: string | null;
  timeZone: string;
  /** Decision instant in UTC (ISO) and as local time in the schedule timezone. */
  atUtc: string;
  atLocal: string;
  /** Next instant a selected session starts (blocked decisions only; null if none within 8 days). */
  nextStart: string | null;
  nextStartLocal: string | null;
}

/** Shifts a yyyy-MM-dd calendar date by whole days (calendar arithmetic, independent of DST). */
function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const weekdayOfDate = (date: string): Weekday => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]!;

/** Next start of a selected session after `at` (start of a selected day for ALL_DAY). */
function nextSessionStart(days: readonly Weekday[], schedule: TradingSchedule, at: Date, timeZone: string): Date | null {
  const today = formatInTimeZone(at, timeZone, 'yyyy-MM-dd');
  let best: Date | null = null;
  for (let k = 0; k <= 8; k++) {
    const date = addDays(today, k);
    if (!days.includes(weekdayOfDate(date))) continue;
    const starts = schedule.mode === 'ALL_DAY' ? ['00:00'] : schedule.windows.filter((w) => w.enabled).map((w) => w.start);
    for (const s of starts) {
      const t = fromZonedTime(`${date}T${s}:00`, timeZone);
      if (t.getTime() > at.getTime() && (!best || t < best)) best = t;
    }
    if (best) return best;
  }
  return best;
}

/**
 * CFG-04, the one shared evaluator: may new exposure be submitted at `at`? Checks the enabled
 * windows (against the current local date and, for overnight windows, the previous local date)
 * and the weekday the matched session started on. Exits are never gated by this check.
 */
export function evaluateSchedule(days: readonly Weekday[], schedule: TradingSchedule | null | undefined, at: Date, timeZone: string): ScheduleDecision {
  const s = schedule ?? ALL_DAY_SCHEDULE;
  const atLocal = formatInTimeZone(at, timeZone, 'EEE yyyy-MM-dd HH:mm:ss'); // one timezone conversion
  const today = atLocal.slice(4, 14);
  const yesterday = addDays(today, -1);
  const now = minutesOf(atLocal.slice(15, 20));
  const base = { timeZone, atUtc: at.toISOString(), atLocal };
  const blocked = (reason: ScheduleBlockReason, sessionDate: string | null, windowId: string | null): ScheduleDecision => {
    const next = nextSessionStart(days, s, at, timeZone);
    return {
      ok: false,
      reason,
      sessionDay: sessionDate ? weekdayOfDate(sessionDate) : null,
      sessionDate,
      windowId,
      ...base,
      nextStart: next ? next.toISOString() : null,
      nextStartLocal: next ? formatInTimeZone(next, timeZone, 'EEE yyyy-MM-dd HH:mm') : null
    };
  };
  const allowed = (sessionDate: string, windowId: string): ScheduleDecision => ({ ok: true, reason: null, sessionDay: weekdayOfDate(sessionDate), sessionDate, windowId, ...base, nextStart: null, nextStartLocal: null });

  if (s.mode === 'ALL_DAY') return days.includes(weekdayOfDate(today)) ? allowed(today, 'ALL_DAY') : blocked('DAY_DISABLED', today, 'ALL_DAY');

  // Every enabled window covering this local time, with the date its session started.
  const matches: { id: string; date: string }[] = [];
  for (const w of s.windows) {
    if (!w.enabled || !isHhMm(w.start) || !isHhMm(w.end) || w.start === w.end) continue;
    const start = minutesOf(w.start);
    const end = minutesOf(w.end);
    if (start < end) {
      if (now >= start && now < end) matches.push({ id: w.id, date: today });
    } else {
      if (now >= start) matches.push({ id: w.id, date: today }); // evening part: started today
      if (now < end) matches.push({ id: w.id, date: yesterday }); // after midnight: started yesterday
    }
  }
  const hit = matches.find((m) => days.includes(weekdayOfDate(m.date)));
  if (hit) return allowed(hit.date, hit.id);
  if (matches.length) return blocked('DAY_DISABLED', matches[0]!.date, matches[0]!.id);
  return blocked('OUTSIDE_TRADING_WINDOW', null, null);
}

export type EntryGate = { ok: true; sessionDay: Weekday; decision: ScheduleDecision } | { ok: false; reason: ScheduleBlockReason; sessionDay: Weekday | null; decision: ScheduleDecision };

/** Compatibility wrapper around evaluateSchedule (the shape the entry paths use). */
export function entryGate(days: readonly Weekday[], schedule: TradingSchedule | null | undefined, at: Date, timeZone: string): EntryGate {
  const d = evaluateSchedule(days, schedule, at, timeZone);
  return d.ok ? { ok: true, sessionDay: d.sessionDay!, decision: d } : { ok: false, reason: d.reason!, sessionDay: d.sessionDay, decision: d };
}

/**
 * One-line log/state text for a decision (no parentheses inside, so it can sit in "(…)"), e.g.
 * "Thu 2026-12-17 18:00:00 Asia/Dhaka; 2026-12-17T12:00:00.000Z; rev 3; next session starts Thu 2026-12-17 19:30".
 */
export function scheduleDecisionText(d: ScheduleDecision, revision?: number | null): string {
  const parts = [`${d.atLocal} ${d.timeZone}`, d.atUtc];
  if (revision != null) parts.push(`rev ${revision}`);
  if (d.windowId) parts.push(`window ${d.windowId} session ${d.sessionDate}`);
  if (!d.ok && d.nextStartLocal) parts.push(`next session starts ${d.nextStartLocal}`);
  return parts.join('; ');
}

/** Structured record of a decision for logs and decision details. */
export const scheduleDecisionLog = (d: ScheduleDecision, revision?: number | null) => ({
  result: d.ok ? 'ALLOWED' : 'BLOCKED',
  reason: d.reason,
  atUtc: d.atUtc,
  atLocal: d.atLocal,
  timeZone: d.timeZone,
  scheduleRevision: revision ?? null,
  windowId: d.windowId,
  sessionDate: d.sessionDate,
  nextStart: d.nextStart,
  nextStartLocal: d.nextStartLocal,
  ...(d.ok ? {} : { message: scheduleBlockedMessage(d) })
});

/** Readable message, e.g. "Entry blocked: outside configured trading windows. Timezone: Asia/Dhaka. Next session starts at 19:30." */
export function scheduleBlockedMessage(d: ScheduleDecision): string {
  const head = d.reason === 'DAY_DISABLED' ? 'Entry blocked: this session’s starting day is not selected.' : 'Entry blocked: outside configured trading windows.';
  let next = '';
  if (d.nextStart) {
    const at = new Date(d.nextStart);
    const sameDay = formatInTimeZone(at, d.timeZone, 'yyyy-MM-dd') === formatInTimeZone(new Date(d.atUtc), d.timeZone, 'yyyy-MM-dd');
    next = ` Next session starts at ${formatInTimeZone(at, d.timeZone, sameDay ? 'HH:mm' : 'EEE HH:mm')}.`;
  }
  return `${head} Timezone: ${d.timeZone}.${next}`;
}

/** Compact label, e.g. "All day" or "09:00–17:30, 19:30–02:00 (next day)". */
export function tradingScheduleSummary(s: TradingSchedule | null | undefined): string {
  if (!s || s.mode === 'ALL_DAY') return 'All day';
  const on = s.windows.filter((w) => w.enabled);
  if (!on.length) return 'No enabled window — entries blocked';
  return on.map((w) => `${w.start}–${w.end}${crossesMidnight(w) ? ' (next day)' : ''}`).join(', ');
}

/** Legacy single-window label, kept for older callers. */
export function tradingWindowSummary(w: TradingWindow | null | undefined): string {
  if (!w) return 'All day';
  return `${w.start}–${w.end}${crossesMidnight(w) ? ' (next day)' : ''}`;
}

/** Local time of an instant, for messages. */
export const localTime = (at: Date, timeZone: string) => formatInTimeZone(at, timeZone, 'EEE HH:mm');
