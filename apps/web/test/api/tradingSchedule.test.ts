// Multiple trading windows (CFG-04, migration 0051): save / reload / isolation, validation in the
// API, end-to-end entry gating across several windows, a reversal whose opening leg falls outside
// the schedule, and the behaviour-preserving migration of single-window and all-day blocks.
// Paper mode, controlled clock. 2026-11-08 is a Sunday; Dhaka is UTC+6.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, schema } from '@trendpilot/db';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as block from '@/app/v1/me/order-blocks/[id]/route';
import { setTestClock } from '@/server/clock';
import { blockBody, call, direct, teardown, userId, USERS } from '../helpers';
import { clock, cookies, deliver, drain, M15, openFromAlert, openPositionOf, plus, positionsOf, publishVersion, reconciled, tick, work } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const W = (id: string, start: string, end: string, enabled = true) => ({ id, start, end, enabled });
const FOUR = { mode: 'WINDOWS', windows: [W('w1', '09:00', '17:30'), W('w2', '19:30', '02:00'), W('w3', '02:00', '03:00'), W('w4', '05:00', '06:00', false)] };
const screenOf = async (email: string) =>
  (await direct.db.select().from(schema.signalDecisions).where(eq(schema.signalDecisions.ownerId, await userId(email)))).find((d) => d.step !== 'ENTRY_V1');
const alertAt = (closeUtc: string, atUtc: string, o: Parameters<typeof openFromAlert>[0] = {}) => openFromAlert({ ...o, bar: new Date(new Date(closeUtc).getTime() - M15), at: new Date(atUtc) });

afterAll(async () => {
  setTestClock(null);
  await teardown();
});

describe('saving schedules', () => {
  it('saves four windows with a timezone, reloads them unchanged, and keeps them isolated between investors', async () => {
    await openFromAlert({ a: null, b: null });
    const created = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.a, body: blockBody({ tradingSchedule: FOUR, timezone: 'Asia/Dhaka' }) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ tradingSchedule: FOUR, timezone: 'Asia/Dhaka' });
    const reloaded = await call(block.GET, { path: '/x', cookie: cookies.a, params: { id: created.body.id } });
    expect(reloaded.body.tradingSchedule).toEqual(FOUR);
    // B has its own block (default All day, B's own timezone) and cannot see A's.
    const bBlock = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.b, body: blockBody() });
    expect(bBlock.body).toMatchObject({ tradingSchedule: { mode: 'ALL_DAY', windows: [] }, timezone: 'Asia/Dhaka' });
    expect((await call(block.GET, { path: '/x', cookie: cookies.b, params: { id: created.body.id } })).status).toBe(404);
    expect((await call(block.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.b, params: { id: created.body.id }, ifMatch: created.body.revision, body: { tradingSchedule: { mode: 'ALL_DAY', windows: [] } } })).status).toBe(404);
    // Edit: remove a window and change the timezone, atomically with the revision.
    const patch = { tradingSchedule: { mode: 'WINDOWS', windows: FOUR.windows.slice(0, 2) }, timezone: 'America/New_York' };
    const saved = await call(block.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.a, params: { id: created.body.id }, ifMatch: created.body.revision, body: patch });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ ...patch, revision: created.body.revision + 1 });
    // A stale revision is a conflict and changes nothing.
    const stale = await call(block.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.a, params: { id: created.body.id }, ifMatch: created.body.revision, body: { tradingSchedule: FOUR } });
    expect(stale.status).toBe(409);
    expect((await call(block.GET, { path: '/x', cookie: cookies.a, params: { id: created.body.id } })).body).toMatchObject(patch);
    // B's block is untouched; the audit records the schedule change (B's denied attempt is audited as DENIED).
    expect((await call(block.GET, { path: '/x', cookie: cookies.b, params: { id: bBlock.body.id } })).body.tradingSchedule).toEqual({ mode: 'ALL_DAY', windows: [] });
    const [audit] = await direct.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'ORDER_BLOCK_UPDATE'), eq(schema.auditEvents.targetId, created.body.id), eq(schema.auditEvents.result, 'SUCCESS')));
    expect(audit!.after).toMatchObject(patch);
  });

  it('rejects invalid schedules with specific messages and never alters the entered times', async () => {
    await openFromAlert({ a: null, b: null });
    const post = (body: Record<string, unknown>) => call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.a, body: blockBody(body) });
    const issues = async (body: Record<string, unknown>) => {
      const r = await post(body);
      expect(r.status).toBe(400);
      return r.body.issues as { path: string; message: string }[];
    };
    expect(await issues({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '09:00', '17:30'), W('b', '17:00', '18:00')] } })).toContainEqual({ path: 'tradingSchedule.windows.1.start', message: 'Window 2 (17:00–18:00) overlaps Window 1 (09:00–17:30).' });
    expect(await issues({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '19:30', '02:00'), W('b', '01:00', '05:00')] } })).toContainEqual({ path: 'tradingSchedule.windows.1.start', message: 'Window 2 (01:00–05:00) overlaps Window 1 (19:30–02:00 (ends next day)).' });
    expect(await issues({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '09:00', '17:30'), W('b', '09:00', '17:30')] } })).toContainEqual({ path: 'tradingSchedule.windows.1.start', message: 'Window 2 (09:00–17:30) duplicates Window 1.' });
    expect((await issues({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '09:00', '09:00')] } })).map((i) => i.path)).toContain('tradingSchedule.windows.0.end');
    expect((await issues({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '25:00', '09:00')] } })).map((i) => i.path)).toContain('tradingSchedule.windows.0.start');
    expect(await issues({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '09:00', '17:30', false)] } })).toContainEqual({ path: 'tradingSchedule.windows', message: 'Enable at least one time window, or choose All day.' });
    expect((await issues({ timezone: 'Asia/Nowhere' })).map((i) => i.path)).toContain('timezone');
    // Adjacent windows and a selected-day-only spill are fine.
    expect((await post({ tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '09:00', '12:00'), W('b', '12:00', '17:30')] } })).status).toBe(201);
    const monOnly = await call(blocks.POST, {
      method: 'POST',
      path: '/x',
      cookie: cookies.b,
      body: blockBody({ weekdays: ['MON'], tradingSchedule: { mode: 'WINDOWS', windows: [W('a', '19:30', '02:00'), W('b', '01:00', '05:00')] } })
    });
    expect(monOnly.status).toBe(201);
    // Adding Tuesday would make Monday night meet Tuesday 01:00: rejected on save.
    const r = await call(block.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.b, params: { id: monOnly.body.id }, ifMatch: monOnly.body.revision, body: { weekdays: ['MON', 'TUE'] } });
    expect(r.status).toBe(400);
    expect(r.body.issues).toContainEqual({ path: 'tradingSchedule.windows.1.start', message: 'Window 2 (01:00–05:00) overlaps Window 1 (19:30–02:00 (ends next day)) on Tue.' });
  });
});

describe('entries across several windows (execution time decides)', () => {
  const TWO = { mode: 'WINDOWS', windows: [W('day', '09:00', '15:00'), W('night', '19:30', '02:00')] };

  it('Sunday 15:30 Dhaka falls in the gap: skipped with the next session start; B (all day) opens', async () => {
    await alertAt('2026-11-08T09:30:00Z', '2026-11-08T09:30:03Z', { a: { tradingSchedule: TWO }, b: {} });
    expect(await openPositionOf(A)).toBeUndefined();
    expect(await openPositionOf(B)).toBeDefined();
    expect((await screenOf(A))!.detail).toMatchObject({
      reasonText: 'Entry blocked: outside configured trading windows. Timezone: Asia/Dhaka. Next session starts at 19:30.',
      schedule: { result: 'BLOCKED', windowId: null, nextStart: '2026-11-08T13:30:00.000Z' }
    });
  });

  it('Monday 01:00 Dhaka opens in the overnight window started on Sunday (only Sunday selected)', async () => {
    await alertAt('2026-11-08T19:00:00Z', '2026-11-08T19:00:03Z', { a: { tradingSchedule: TWO, weekdays: ['SUN'] }, b: null });
    expect(await openPositionOf(A)).toBeDefined();
    expect((await screenOf(A))!.detail).toMatchObject({ schedule: { result: 'ALLOWED', windowId: 'night', sessionDate: '2026-11-08', timeZone: 'Asia/Dhaka' } });
  });
  // Approved inside a window but submitted after it ends: windowAllocation.test.ts
  // ("rechecked at submission") — cancelled and released, never held for the next window.
});

describe('reversal outside the schedule', () => {
  it('the closing leg runs, the opening leg is blocked and the position stays flat', async () => {
    const S = { mode: 'WINDOWS', windows: [W('w', '15:00', '15:45')] };
    // Long opened Sunday 15:30:03 Dhaka inside the window; the bearish flip arrives at 15:45:03 (outside).
    await openFromAlert({ version: () => publishVersion({ oppositePolicy: 'CLOSE_AND_REVERSE' }), a: { tradingSchedule: S }, b: null });
    const long = (await openPositionOf(A))!;
    expect(long).toMatchObject({ side: 'LONG' });
    const next = new Date(new Date('2026-11-08T09:15:00Z').getTime() + M15);
    clock.now = plus(new Date(next.getTime() + M15), 3);
    await tick('64900', { at: clock.now });
    expect((await work()).tick).toBeTruthy();
    expect(await deliver('BEARISH_FLIP', next)).toBe(202);
    await drain();
    const all = await positionsOf(A);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: long.id, status: 'CLOSED', closeReason: 'REVERSAL_CLOSE' });
    const entries = (await direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.ownerId, await userId(A)), eq(schema.signalDecisions.step, 'ENTRY_V1')))).sort((x, y) => +x.evaluatedAt - +y.evaluatedAt);
    expect(entries.at(-1)).toMatchObject({ status: 'SKIPPED', reason: 'OUTSIDE_TRADING_WINDOW' });
    expect((entries.at(-1)!.detail as { reasonText: string }).reasonText).toMatch(/^Entry blocked: outside configured trading windows\. Timezone: Asia\/Dhaka\. Next session starts at .*15:00\. The close was done; the opposite entry was not opened\.$/);
    expect(await reconciled()).toBe(true);
  });
});

describe('migration 0051', () => {
  it('converts a single window and an all-day block without touching revision, weekdays, timezone, status or other investors', async () => {
    await openFromAlert({ a: null, b: null });
    const a = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.a, body: blockBody({ weekdays: ['MON', 'TUE'] }) });
    const b = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies.b, body: blockBody() });
    // Recreate the pre-0051 shape: legacy columns, A with 22:00–02:00, B all day, no schedule yet.
    await direct.pool.query(`ALTER TABLE order_blocks ADD COLUMN trading_window_start text, ADD COLUMN trading_window_end text`);
    await direct.pool.query(`ALTER TABLE order_blocks DROP CONSTRAINT order_blocks_trading_schedule_shape, ALTER COLUMN trading_schedule DROP NOT NULL`);
    await direct.pool.query(`UPDATE order_blocks SET trading_schedule = NULL`);
    await direct.pool.query(`UPDATE order_blocks SET trading_window_start = '22:00', trading_window_end = '02:00' WHERE id = $1`, [a.body.id]);
    await direct.pool.query(`UPDATE order_blocks SET status = 'ACTIVE' WHERE id = $1`, [b.body.id]);
    const before = (await direct.pool.query(`SELECT id, revision, weekdays, timezone, status, updated_at FROM order_blocks ORDER BY id`)).rows;
    const sql = readFileSync(path.join(MIGRATIONS_DIR, '0051_m41_trading_schedule_windows.sql'), 'utf8');
    for (const st of sql.split('--> statement-breakpoint').map((x) => x.trim()).filter(Boolean)) await direct.pool.query(st);
    // Re-running is harmless.
    for (const st of sql.split('--> statement-breakpoint').map((x) => x.trim()).filter(Boolean)) await direct.pool.query(st);
    expect((await direct.pool.query(`SELECT id, revision, weekdays, timezone, status, updated_at FROM order_blocks ORDER BY id`)).rows).toEqual(before);
    const got = async (cookie: string, id: string) => (await call(block.GET, { path: '/x', cookie, params: { id } })).body;
    expect((await got(cookies.a, a.body.id)).tradingSchedule).toEqual({ mode: 'WINDOWS', windows: [{ id: 'w1', start: '22:00', end: '02:00', enabled: true }] });
    expect((await got(cookies.b, b.body.id)).tradingSchedule).toEqual({ mode: 'ALL_DAY', windows: [] });
    const cols = await direct.pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'order_blocks' AND column_name LIKE 'trading_window%'`);
    expect(cols.rows).toEqual([]);
  });
});
