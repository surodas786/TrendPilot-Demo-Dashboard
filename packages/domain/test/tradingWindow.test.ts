import { describe, expect, it } from 'vitest';
import {
  ALL_DAY_SCHEDULE,
  ALL_WEEKDAYS,
  crossesMidnight,
  entryGate,
  evaluateBlockForSignal,
  evaluateSchedule,
  isIanaTimeZone,
  liftLegacyTradingWindow,
  scheduleBlockedMessage,
  scheduleIssues,
  scheduleOfSnapshot,
  tradingScheduleSummary,
  tradingWindowSummary,
  type TradingSchedule,
  type Weekday
} from '../src';

const DHAKA = 'Asia/Dhaka'; // UTC+6, no DST
/** Local Dhaka wall-clock time → instant. 2026-11-09 is a Monday. */
const dhaka = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+06:00`);
const SUN = '2026-11-08';
const MON = '2026-11-09';
const TUE = '2026-11-10';

let n = 0;
/** WINDOWS schedule from "HH:mm-HH:mm" strings (prefix "!" = disabled). */
const sched = (...spans: string[]): TradingSchedule => ({
  mode: 'WINDOWS',
  windows: spans.map((s) => {
    const off = s.startsWith('!');
    const [start, end] = s.replace('!', '').split('-') as [string, string];
    return { id: `w${++n}`, start, end, enabled: !off };
  })
});
/** One legacy window as a schedule. */
const one = (start: string, end: string) => sched(`${start}-${end}`);

describe('trading schedule evaluation (CFG-04)', () => {
  it('All day only checks the local weekday', () => {
    expect(entryGate(['MON'], ALL_DAY_SCHEDULE, dhaka(MON, '00:00'), DHAKA)).toMatchObject({ ok: true, sessionDay: 'MON' });
    expect(entryGate(['MON'], null, dhaka(MON, '23:59'), DHAKA)).toMatchObject({ ok: true });
    expect(entryGate(['MON'], ALL_DAY_SCHEDULE, dhaka(TUE, '00:00'), DHAKA)).toMatchObject({ ok: false, reason: 'DAY_DISABLED' });
    expect(evaluateSchedule(['MON'], ALL_DAY_SCHEDULE, dhaka(MON, '10:00'), DHAKA)).toMatchObject({ windowId: 'ALL_DAY', sessionDate: MON });
  });

  it('one window: Start inclusive, End exclusive (seconds count)', () => {
    const w = one('09:00', '17:30');
    const at = (t: string) => entryGate(ALL_WEEKDAYS, w, dhaka(MON, t), DHAKA);
    expect(at('08:59')).toMatchObject({ ok: false, reason: 'OUTSIDE_TRADING_WINDOW' });
    expect(at('09:00')).toMatchObject({ ok: true, sessionDay: 'MON' });
    expect(at('17:29')).toMatchObject({ ok: true });
    expect(at('17:30')).toMatchObject({ ok: false, reason: 'OUTSIDE_TRADING_WINDOW' });
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-11-09T17:29:59+06:00'), DHAKA).ok).toBe(true);
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-11-09T08:59:59+06:00'), DHAKA).ok).toBe(false);
  });

  it('the example schedule: 09:00–17:30 and 19:30–02:00 next day', () => {
    const s = sched('09:00-17:30', '19:30-02:00');
    const [day, night] = s.windows;
    const at = (d: string, t: string) => evaluateSchedule(ALL_WEEKDAYS, s, dhaka(d, t), DHAKA);
    expect(at(MON, '09:00')).toMatchObject({ ok: true, windowId: day!.id, sessionDate: MON });
    expect(at(MON, '17:29')).toMatchObject({ ok: true, windowId: day!.id });
    expect(at(MON, '17:30')).toMatchObject({ ok: false, reason: 'OUTSIDE_TRADING_WINDOW' }); // gap
    expect(at(MON, '19:29')).toMatchObject({ ok: false });
    expect(at(MON, '19:30')).toMatchObject({ ok: true, windowId: night!.id, sessionDate: MON });
    expect(at(TUE, '01:59')).toMatchObject({ ok: true, windowId: night!.id, sessionDate: MON, sessionDay: 'MON' });
    expect(at(TUE, '02:00')).toMatchObject({ ok: false, reason: 'OUTSIDE_TRADING_WINDOW' });
    expect(at(TUE, '08:59')).toMatchObject({ ok: false });
    // Next eligible start and the readable message.
    const blocked = at(MON, '18:00');
    expect(blocked.nextStart).toBe(dhaka(MON, '19:30').toISOString());
    expect(blocked).toMatchObject({ timeZone: DHAKA, atUtc: dhaka(MON, '18:00').toISOString(), atLocal: 'Mon 2026-11-09 18:00:00', nextStartLocal: 'Mon 2026-11-09 19:30' });
    expect(scheduleBlockedMessage(blocked)).toBe('Entry blocked: outside configured trading windows. Timezone: Asia/Dhaka. Next session starts at 19:30.');
    expect(scheduleBlockedMessage(at(TUE, '03:00'))).toBe('Entry blocked: outside configured trading windows. Timezone: Asia/Dhaka. Next session starts at 09:00.');
  });

  it('three and four windows, adjacent windows and disabled rows', () => {
    const three = sched('06:00-08:00', '12:00-13:00', '20:00-22:00');
    const four = sched('00:00-03:00', '09:00-12:00', '12:00-17:30', '!18:00-19:00');
    const ok = (s: TradingSchedule, t: string) => evaluateSchedule(ALL_WEEKDAYS, s, dhaka(MON, t), DHAKA).ok;
    expect(['06:00', '07:59', '12:00', '20:00', '21:59'].map((t) => ok(three, t))).toEqual([true, true, true, true, true]);
    expect(['05:59', '08:00', '13:00', '22:00'].map((t) => ok(three, t))).toEqual([false, false, false, false]);
    // 12:00 is covered by the second adjacent window: no gap at the seam.
    expect(evaluateSchedule(ALL_WEEKDAYS, four, dhaka(MON, '11:59'), DHAKA).windowId).toBe(four.windows[1]!.id);
    expect(evaluateSchedule(ALL_WEEKDAYS, four, dhaka(MON, '12:00'), DHAKA).windowId).toBe(four.windows[2]!.id);
    expect(ok(four, '18:30')).toBe(false); // disabled window never allows
    expect(ok(four, '02:59')).toBe(true);
    expect(ok(four, '03:00')).toBe(false);
  });

  it('an overnight window belongs to the weekday it started; the previous local date is checked', () => {
    const w = one('19:30', '02:00');
    expect(crossesMidnight(w.windows[0]!)).toBe(true);
    const mondayOnly: Weekday[] = ['MON'];
    const at = (d: string, t: string) => entryGate(mondayOnly, w, dhaka(d, t), DHAKA);
    expect(at(MON, '19:29')).toMatchObject({ ok: false, reason: 'OUTSIDE_TRADING_WINDOW' });
    expect(at(MON, '19:30')).toMatchObject({ ok: true, sessionDay: 'MON' });
    expect(at(TUE, '00:00')).toMatchObject({ ok: true, sessionDay: 'MON' }); // Tuesday not selected: still Monday's session
    expect(at(TUE, '01:59')).toMatchObject({ ok: true, sessionDay: 'MON' });
    expect(at(TUE, '02:00')).toMatchObject({ ok: false, reason: 'OUTSIDE_TRADING_WINDOW' });
    expect(at(TUE, '19:30')).toMatchObject({ ok: false, reason: 'DAY_DISABLED', sessionDay: 'TUE' }); // Tuesday's own session needs Tuesday
    expect(at(MON, '00:30')).toMatchObject({ ok: false, reason: 'DAY_DISABLED', sessionDay: 'SUN' }); // Sunday night's session
    expect(entryGate(['SUN'], w, dhaka(MON, '00:30'), DHAKA)).toMatchObject({ ok: true, sessionDay: 'SUN' });
  });

  it('Sunday/Monday and Saturday/Sunday week boundaries', () => {
    const w = one('22:00', '02:00');
    expect(entryGate(['SAT'], w, dhaka(SUN, '01:00'), DHAKA)).toMatchObject({ ok: true, sessionDay: 'SAT' }); // week wraps SUN → SAT
    expect(entryGate(['SUN'], w, dhaka(SUN, '01:00'), DHAKA)).toMatchObject({ ok: false, reason: 'DAY_DISABLED', sessionDay: 'SAT' });
    expect(entryGate(['SUN'], w, dhaka(MON, '01:00'), DHAKA)).toMatchObject({ ok: true, sessionDay: 'SUN' });
    expect(evaluateSchedule(['SUN'], w, dhaka(MON, '01:00'), DHAKA).sessionDate).toBe(SUN);
    // Next start skips unselected days: Monday 03:00 with only Sunday selected → next Sunday 22:00.
    expect(evaluateSchedule(['SUN'], w, dhaka(MON, '03:00'), DHAKA).nextStart).toBe(dhaka('2026-11-15', '22:00').toISOString());
  });

  it('uses the schedule timezone, not UTC or the server zone', () => {
    const w = one('09:00', '10:00');
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-11-09T03:30:00Z'), DHAKA).ok).toBe(true); // 09:30 Dhaka
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-11-09T09:30:00Z'), DHAKA).ok).toBe(false); // 15:30 Dhaka
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-11-09T14:30:00Z'), 'America/New_York').ok).toBe(true); // 09:30 EST
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-11-09T09:30:00Z'), 'Europe/London').ok).toBe(true); // 09:30 GMT
  });

  it('daylight saving: wall-clock evaluation across spring-forward and fall-back (America/New_York)', () => {
    const NY = 'America/New_York';
    const w = one('09:00', '17:30');
    // 2026-03-08 springs forward at 02:00. 09:00 EDT = 13:00Z (was 14:00Z the day before).
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-03-07T14:00:00Z'), NY).ok).toBe(true);
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-03-08T13:00:00Z'), NY).ok).toBe(true);
    expect(entryGate(ALL_WEEKDAYS, w, new Date('2026-03-08T12:59:00Z'), NY).ok).toBe(false);
    // A window starting in the gap (02:30) opens at 03:00 local that night.
    const gap = one('02:30', '04:00');
    expect(entryGate(ALL_WEEKDAYS, gap, new Date('2026-03-08T06:59:00Z'), NY).ok).toBe(false); // 01:59 EST
    expect(entryGate(ALL_WEEKDAYS, gap, new Date('2026-03-08T07:00:00Z'), NY).ok).toBe(true); // 03:00 EDT
    // 2026-11-01 falls back at 02:00: 01:30 happens twice and a window covering it is open both times.
    const rep = one('01:00', '02:00');
    expect(entryGate(ALL_WEEKDAYS, rep, new Date('2026-11-01T05:30:00Z'), NY).ok).toBe(true); // 01:30 EDT
    expect(entryGate(ALL_WEEKDAYS, rep, new Date('2026-11-01T06:30:00Z'), NY).ok).toBe(true); // 01:30 EST
    expect(entryGate(ALL_WEEKDAYS, rep, new Date('2026-11-01T07:00:00Z'), NY).ok).toBe(false); // 02:00 EST
    // Overnight window over the fall-back night: the session started on Saturday 31 Oct.
    const night = one('22:00', '06:00');
    expect(evaluateSchedule(['SAT'], night, new Date('2026-11-01T10:59:00Z'), NY)).toMatchObject({ ok: true, sessionDate: '2026-10-31' }); // 05:59 EST
    expect(evaluateSchedule(['SAT'], night, new Date('2026-11-01T11:00:00Z'), NY).ok).toBe(false); // 06:00 EST
    // Next start computed in local time across the change.
    expect(evaluateSchedule(ALL_WEEKDAYS, w, new Date('2026-03-08T05:00:00Z'), NY).nextStart).toBe('2026-03-08T13:00:00.000Z');
  });

  it('controlled time advancement across Dhaka and UTC midnight: no daily gap', () => {
    const start = dhaka(MON, '12:00').getTime();
    const minutes = Array.from({ length: 48 * 60 }, (_, i) => new Date(start + i * 60_000));
    const local = (at: Date) => at.toLocaleTimeString('en-GB', { timeZone: DHAKA, hour: '2-digit', minute: '2-digit', hour12: false });
    expect(minutes.filter((at) => !entryGate(ALL_WEEKDAYS, ALL_DAY_SCHEDULE, at, DHAKA).ok)).toEqual([]);
    const s = sched('09:00-17:30', '19:30-02:00');
    for (const at of minutes) {
      const t = local(at);
      expect([entryGate(ALL_WEEKDAYS, s, at, DHAKA).ok, t]).toEqual([(t >= '09:00' && t < '17:30') || t >= '19:30' || t < '02:00', t]);
    }
    const evening = one('18:00', '00:00');
    for (const at of minutes) {
      const t = local(at);
      expect([entryGate(ALL_WEEKDAYS, evening, at, DHAKA).ok, t]).toEqual([t >= '18:00', t]);
    }
   }, 60_000);

  it('the signal screen skips entries outside every window; close signals are never gated; records the decision', () => {
    const base = { interval: '15' as const, user: { status: 'ACTIVE' as const }, version: { timeframe: '15m' as const, permittedDirections: 'BOTH' as const, signalMaxAgeSeconds: 600 } };
    const block = { status: 'ACTIVE' as const, mode: 'PAPER' as const, direction: 'BOTH' as const, weekdays: [...ALL_WEEKDAYS], timezone: DHAKA, tradingSchedule: sched('09:00-11:00', '22:00-02:00') };
    const now = dhaka(MON, '12:00');
    const flip = evaluateBlockForSignal({ ...base, action: 'BULLISH_FLIP', barCloseAt: now, evaluatedAt: now, block });
    expect(flip).toMatchObject({ status: 'SKIPPED', reason: 'OUTSIDE_TRADING_WINDOW', schedule: { ok: false, nextStartLocal: 'Mon 2026-11-09 22:00' } });
    const inside = dhaka(TUE, '01:00');
    expect(evaluateBlockForSignal({ ...base, action: 'BEARISH_FLIP', barCloseAt: inside, evaluatedAt: inside, block })).toMatchObject({ status: 'READY_FOR_EVALUATION', schedule: { windowId: block.tradingSchedule.windows[1]!.id, sessionDate: MON } });
    expect(evaluateBlockForSignal({ ...base, action: 'CLOSE_LONG', barCloseAt: now, evaluatedAt: now, block }).failed).not.toContain('OUTSIDE_TRADING_WINDOW');
    // Execution time decides, not the signal time: a bar closed inside the window but evaluated after it is skipped.
    const late = evaluateBlockForSignal({ ...base, action: 'BULLISH_FLIP', barCloseAt: dhaka(MON, '10:59'), evaluatedAt: dhaka(MON, '11:00'), block });
    expect(late).toMatchObject({ status: 'SKIPPED', reason: 'OUTSIDE_TRADING_WINDOW' });
  });

  it('legacy snapshots (single tradingWindow) evaluate as one window', () => {
    expect(scheduleOfSnapshot({ tradingWindow: { start: '22:00', end: '02:00' } })).toEqual({ mode: 'WINDOWS', windows: [{ id: 'w1', start: '22:00', end: '02:00', enabled: true }] });
    expect(scheduleOfSnapshot({ tradingWindow: null })).toEqual(ALL_DAY_SCHEDULE);
    expect(scheduleOfSnapshot({})).toEqual(ALL_DAY_SCHEDULE);
    const block = { status: 'ACTIVE' as const, mode: 'PAPER' as const, direction: 'BOTH' as const, weekdays: [...ALL_WEEKDAYS], timezone: DHAKA, tradingWindow: { start: '22:00', end: '02:00' } };
    const now = dhaka(MON, '12:00');
    expect(evaluateBlockForSignal({ interval: '15', user: { status: 'ACTIVE' }, version: { timeframe: '15m', permittedDirections: 'BOTH', signalMaxAgeSeconds: 600 }, action: 'BULLISH_FLIP', barCloseAt: now, evaluatedAt: now, block })).toMatchObject({ reason: 'OUTSIDE_TRADING_WINDOW' });
    expect(liftLegacyTradingWindow({ weekdays: [], tradingWindow: { start: '09:00', end: '17:30' } })).toEqual({ weekdays: [], tradingSchedule: { mode: 'WINDOWS', windows: [{ id: 'w1', start: '09:00', end: '17:30', enabled: true }] } });
    expect(liftLegacyTradingWindow({ tradingWindow: null })).toEqual({ tradingSchedule: ALL_DAY_SCHEDULE });
  });

  it('summaries and timezone names', () => {
    expect(tradingScheduleSummary(ALL_DAY_SCHEDULE)).toBe('All day');
    expect(tradingScheduleSummary(sched('09:00-17:30', '19:30-02:00', '!03:00-04:00'))).toBe('09:00–17:30, 19:30–02:00 (next day)');
    expect(tradingWindowSummary({ start: '22:00', end: '02:00' })).toBe('22:00–02:00 (next day)');
    expect(isIanaTimeZone('Asia/Dhaka')).toBe(true);
    expect(isIanaTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isIanaTimeZone('UTC')).toBe(true);
    expect(isIanaTimeZone('+06:00')).toBe(false);
    expect(isIanaTimeZone('Mars/Olympus')).toBe(false);
    expect(isIanaTimeZone('')).toBe(false);
  });
});

describe('schedule validation', () => {
  const msgs = (s: TradingSchedule, days: Weekday[] = [...ALL_WEEKDAYS]) => scheduleIssues(s, days).map((i) => i.message);

  it('accepts one to four (and more) non-overlapping windows, adjacent windows included', () => {
    expect(msgs(sched('09:00-17:30'))).toEqual([]);
    expect(msgs(sched('09:00-17:30', '19:30-02:00'))).toEqual([]);
    expect(msgs(sched('09:00-12:00', '12:00-17:30', '19:30-02:00'))).toEqual([]);
    expect(msgs(sched('02:00-09:00', '09:00-12:00', '12:00-17:30', '19:30-02:00'))).toEqual([]);
    expect(msgs(sched('00:00-01:00', '02:00-03:00', '04:00-05:00', '06:00-07:00', '08:00-09:00', '10:00-11:00'))).toEqual([]);
  });

  it('needs an enabled window in WINDOWS mode; All day takes none', () => {
    expect(msgs({ mode: 'WINDOWS', windows: [] })).toEqual(['Enable at least one time window, or choose All day.']);
    expect(msgs(sched('!09:00-17:30'))).toEqual(['Enable at least one time window, or choose All day.']);
    expect(msgs(ALL_DAY_SCHEDULE)).toEqual([]);
    expect(msgs({ mode: 'ALL_DAY', windows: sched('09:00-10:00').windows })).toEqual(['All day trading takes no time windows.']);
  });

  it('rejects duplicates and overlaps with a message naming both windows; disabled windows are ignored', () => {
    expect(msgs(sched('09:00-17:30', '09:00-17:30'))).toEqual(['Window 2 (09:00–17:30) duplicates Window 1.']);
    expect(msgs(sched('09:00-17:30', '17:00-18:00'))).toEqual(['Window 2 (17:00–18:00) overlaps Window 1 (09:00–17:30).']);
    expect(msgs(sched('09:00-17:30', '!17:00-18:00'))).toEqual([]);
    expect(scheduleIssues(sched('09:00-17:30', '10:00-11:00'), [...ALL_WEEKDAYS])[0]!.path).toEqual(['tradingSchedule', 'windows', 1, 'start']);
  });

  it('detects overlaps across midnight and weekday boundaries, using the selected starting days', () => {
    // 19:30–02:00 spills into 01:00–05:00 of the next day when both days are selected.
    expect(msgs(sched('19:30-02:00', '01:00-05:00'))).toEqual(['Window 2 (01:00–05:00) overlaps Window 1 (19:30–02:00 (ends next day)).']);
    // Only Monday selected: Monday night's spill (Tue 00:00–02:00) never meets Monday 01:00–05:00.
    expect(msgs(sched('19:30-02:00', '01:00-05:00'), ['MON'])).toEqual([]);
    // Monday + Tuesday selected: Monday night meets Tuesday 01:00.
    expect(msgs(sched('19:30-02:00', '01:00-05:00'), ['MON', 'TUE'])).toEqual(['Window 2 (01:00–05:00) overlaps Window 1 (19:30–02:00 (ends next day)) on Tue.']);
    // Saturday night spills into Sunday morning (week wrap).
    expect(msgs(sched('22:00-03:00', '02:00-04:00'), ['SAT', 'SUN'])).toEqual(['Window 2 (02:00–04:00) overlaps Window 1 (22:00–03:00 (ends next day)) on Sun.']);
    expect(msgs(sched('22:00-03:00', '02:00-04:00'), ['SAT'])).toEqual([]);
    // Two overnight windows.
    expect(msgs(sched('20:00-02:00', '23:00-01:00'))).toHaveLength(1);
    // No day selected: every day is checked so clock overlaps are still reported.
    expect(msgs(sched('19:30-02:00', '01:00-05:00'), [])).toHaveLength(1);
  });

  it('never changes the entered windows', () => {
    const s = sched('09:00-17:30', '17:00-18:00');
    const copy = JSON.parse(JSON.stringify(s));
    scheduleIssues(s, [...ALL_WEEKDAYS]);
    expect(s).toEqual(copy);
  });
});
