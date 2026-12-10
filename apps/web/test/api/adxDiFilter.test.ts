// Trend strength and direction filter, FIXED / CONDITIONAL modes (migration 0044): settings through
// the admin API, the signal-candle gate on real signals (Paper simulator), reversals, exits that never
// depend on it, the bounded wait for a late signal candle, investor isolation, duplicate protection,
// the optional candidate observation (no exchange mutation) and migration compatibility.
// Real API handlers, database, dispatch and job loop; no exchange is ever called.
import { readFileSync } from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearDmiCache, dmiCacheKey, dmiCacheSize, dmiReadingAt, installLiveTestSeam, schema } from '@trendpilot/db';
import { adxSettingsSchema, computeDmiReading, PAPER_TEMPLATE, dmiWindowBars, evaluateDmiRules, selectDmiWindow, type AdxSettings, type Candle } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as packagesApi from '@/app/v1/admin/strategy-packages/route';
import * as versionsApi from '@/app/v1/admin/strategy-packages/[id]/versions/route';
import * as publishApi from '@/app/v1/admin/strategy-versions/[id]/publish/route';
import * as versionApi from '@/app/v1/admin/strategy-versions/[id]/route';
import * as observationApi from '@/app/v1/admin/strategy-versions/[id]/adx-observation/route';
import * as signalsApi from '@/app/v1/me/signals/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, userId, USERS, VERSION } from '../helpers';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, plus, publishVersion, tick } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const B0 = new Date('2030-02-04T00:00:00Z');
const bar = (k: number) => new Date(B0.getTime() + k * M15);
const closeOf = (b: Date) => new Date(b.getTime() + M15);

const CONDITIONAL = { mode: 'CONDITIONAL', diLength: 14, adxSmoothing: 14, conditionalAdxLower: 20, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 2, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY', timeframeMode: 'STRATEGY' };
const FIXED = { mode: 'FIXED', diLength: 14, adxSmoothing: 14, fixedAdxMinimum: 25, diConfirmationScope: 'OFF', timeframeMode: 'STRATEGY' };
const condSettings = adxSettingsSchema.parse(CONDITIONAL);

/* ───────────── deterministic 15m BTC candles with trending and ranging regimes ───────────── */

const FIRST = -700;
const LAST = 400;
const CANDLES: Candle[] = (() => {
  let x = 424242;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  let close = 60_000;
  const out: Candle[] = [];
  for (let k = FIRST; k <= LAST; k++) {
    const drift = [18, 0, -20, 2][Math.floor((k - FIRST) / 45) % 4]!;
    const open = close;
    close = Math.round((open + drift + (rnd() - 0.5) * 60) * 10) / 10;
    const high = Math.round((Math.max(open, close) + rnd() * 25) * 10) / 10;
    const low = Math.round((Math.min(open, close) - rnd() * 25) * 10) / 10;
    out.push({ openTime: bar(k), open: String(open), high: String(high), low: String(low), close: String(close), closed: true, source: 'FIXTURE' });
  }
  return out;
})();
const candle = (k: number) => CANDLES[k - FIRST]!;
const priceAt = (k: number) => candle(k).close;

/** The filter outcome at bar k, computed independently from the same candles (domain functions). */
function expected(k: number, side: 'LONG' | 'SHORT', s: AdxSettings = condSettings) {
  const w = selectDmiWindow({ candles: CANDLES, signalBarOpen: bar(k), intervalMs: M15, bars: dmiWindowBars(s), now: plus(closeOf(bar(k)), 3) });
  if (!w.ok) throw new Error(`no window at ${k}`);
  const r = computeDmiReading(w.window, s);
  if (!r.ok) throw new Error(`no reading at ${k}`);
  return { reading: r.reading, e: evaluateDmiRules(s, side, r.reading) };
}
/** First bar ≥ from matching a predicate (scenario selection from the deterministic series). */
function findBar(from: number, pred: (k: number) => boolean): number {
  for (let k = from; k < LAST; k++) if (pred(k)) return k;
  throw new Error(`no bar from ${from}`);
}

async function writeCandles(from: number, to: number, skip: number[] = []) {
  const rows = CANDLES.filter((c) => {
    const k = Math.round((c.openTime.getTime() - B0.getTime()) / M15);
    return k >= from && k <= to && !skip.includes(k);
  }).map((c) => ({ instrumentId: BTC, interval: '15', openTime: c.openTime, open: c.open, high: c.high, low: c.low, close: c.close, closed: true, source: 'FIXTURE' }));
  for (let i = 0; i < rows.length; i += 400) await direct.db.insert(schema.marketCandles).values(rows.slice(i, i + 400)).onConflictDoNothing();
}

async function atCloseOf(k: number, s = 3) {
  clock.now = plus(closeOf(bar(k)), s);
  await tick(priceAt(k), { at: clock.now });
}

async function fresh() {
  await resetAndSeed();
  clearDmiCache();
  clock.now = plus(closeOf(bar(-1)), 3);
  setTestClock(() => clock.now);
  cookies.a = await signIn(A);
  cookies.b = await signIn(B);
  cookies.admin = await signIn(USERS.admin.email);
}

async function makeBlock(who: 'a' | 'b', strategyVersionId: string, o: Record<string, unknown> = {}) {
  const defaults = who === 'a' ? { orderCostUsdt: '100', leverage: 10 } : { orderCostUsdt: '50', leverage: 5, stop: { type: 'PERCENT', value: '3', basis: 'LAST' } };
  const c = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body: blockBody({ strategyVersionId, weekdays: ALL_DAYS, ...defaults, ...o }) });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const r = await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: c.body.id }, ifMatch: c.body.revision });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string };
}

const lastEvent = async () => (await direct.db.select().from(schema.signalEvents).orderBy(sql`${schema.signalEvents.receivedAt} DESC`).limit(1))[0]!;
const decisionOf = async (eventId: string, blockId: string, step: 'ENTRY_V1' | 'EXIT_V1') =>
  (await direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.eventId, eventId), eq(schema.signalDecisions.orderBlockId, blockId), eq(schema.signalDecisions.step, step))))[0];
const positionsOf = async (email: string) => direct.db.select().from(schema.positions).where(eq(schema.positions.ownerId, await userId(email))).orderBy(schema.positions.openedAt);
const intents = () => direct.db.select().from(schema.orderIntents);
/** Deletes the package's open draft, if any (one draft per package). */
async function discardDraft() {
  const pkg = (await call(packagesApi.GET, { path: '/x', cookie: cookies.admin })).body.items.find((p: any) => p.versions.some((v: any) => v.id === VERSION));
  for (const v of pkg.versions.filter((x: any) => !x.publishedAt)) {
    const r = await call(versionApi.DELETE, { method: 'DELETE', path: '/x', cookie: cookies.admin, params: { id: v.id }, ifMatch: v.revision });
    expect(r.status, JSON.stringify(r.body)).toBe(204);
  }
}
const pkgIdOf = async () => (await call(packagesApi.GET, { path: '/x', cookie: cookies.admin })).body.items.find((p: any) => p.versions.some((v: any) => v.id === VERSION)).id as string;

beforeAll(() => {
  installLiveTestSeam({
    requesterFor: () => {
      throw new Error('Live transport reached from a trend-filter Paper test');
    },
    bitunixRequesterFor: () => {
      throw new Error('Live transport reached from a trend-filter Paper test');
    },
    transportEnabled: true
  });
});

afterAll(async () => {
  installLiveTestSeam(null);
  setTestClock(null);
  await teardown();
});

/* ═════════════════════════ settings and migration compatibility ═════════════════════════ */

describe('settings: save, reload, publish, assign; migration compatibility', () => {
  beforeAll(fresh, 120_000);

  it('existing versions keep their behaviour: no stored mode → derived (OFF here); DI scope OFF', async () => {
    const [v] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, VERSION));
    expect(v).toMatchObject({ adxMode: null, adxEnabled: false, adxDiScope: 'OFF', adxRiseCount: 2, adxRequireRising: true });
    const dto = (await call(packagesApi.GET, { path: '/x', cookie: cookies.admin })).body.items.flatMap((p: any) => p.versions).find((x: any) => x.id === VERSION);
    expect(dto.adxFilter).toMatchObject({ mode: 'OFF', enabled: false, diConfirmationScope: 'OFF' });
  });

  it('a version that had ADX on before 0044 (no stored mode) stays on the legacy hysteresis filter, unmodified', async () => {
    const pkgId = await pkgIdOf();
    // An older client: enabled only. The row it creates has an explicit mode; simulate a pre-0044 row.
    const d = await call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter: { enabled: true, diLength: 14, adxSmoothing: 14, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2 } } });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    await direct.db.execute(sql`UPDATE strategy_versions SET adx_mode = NULL WHERE id = ${d.body.id}`); // still a draft: allowed
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision });
    expect(pub.status).toBe(200);
    expect(pub.body.adxFilter).toMatchObject({ mode: 'LEGACY_HYSTERESIS', enabled: true, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2, diConfirmationScope: 'OFF' });
    // Published = immutable: the migration never rewrote such rows and nothing can now.
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_mode = 'FIXED' WHERE id = ${d.body.id}`)).rejects.toThrow();
  });

  it('the migration is additive and safe to re-run', async () => {
    const file = readFileSync(new URL('../../../../packages/db/migrations/0044_m34_adx_di_modes.sql', import.meta.url), 'utf8');
    for (let i = 0; i < 2; i++) for (const stmt of file.split('--> statement-breakpoint')) if (stmt.replace(/--.*$/gm, '').trim()) await direct.db.execute(sql.raw(stmt));
    const [v] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, VERSION));
    expect(v!.adxMode).toBeNull();
  });

  it('saves and reloads a Conditional configuration; publishing and assignment keep it; investors see it', async () => {
    const pkgId = await pkgIdOf();
    const d = await call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter: { ...CONDITIONAL, conditionalAdxLower: 18.5, adxRiseCount: 3 } } });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(d.body.adxFilter).toMatchObject({ mode: 'CONDITIONAL', enabled: true, conditionalAdxLower: 18.5, conditionalAdxUpper: 25, requireAdxRising: true, adxRiseCount: 3, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY' });
    const [row] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, d.body.id));
    expect(row).toMatchObject({ adxMode: 'CONDITIONAL', adxEnabled: true, adxDiScope: 'CONDITIONAL_RANGE_ONLY', adxRiseCount: 3 });
    expect(Number(row!.adxConditionalLower)).toBe(18.5);
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision });
    expect(pub.body.adxFilter).toEqual(d.body.adxFilter);
    const blk = await makeBlock('a', pub.body.id);
    const mine = await call(blocks.GET, { path: '/x', cookie: cookies.a });
    expect(JSON.stringify(mine.body)).toContain(blk.id);
  });

  it('rejects invalid or incompatible settings in the API (and in the database past the API)', async () => {
    const pkgId = await pkgIdOf();
    const draft = (adxFilter: unknown) => call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter } });
    for (const bad of [
      { ...FIXED, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY' },
      { ...CONDITIONAL, conditionalAdxLower: 25 },
      { ...CONDITIONAL, adxRiseCount: 0 },
      { ...CONDITIONAL, adxRiseCount: 11 },
      { ...FIXED, fixedAdxMinimum: 101 },
      { ...FIXED, diLength: 25 },
      { ...FIXED, enabled: false },
      { ...CONDITIONAL, mode: 'SOMETIMES' }
    ]) {
      const r = await draft(bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    const ok = await draft(FIXED); // an open draft to try direct writes on
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_mode = 'FIXED', adx_enabled = true, adx_di_scope = 'CONDITIONAL_RANGE_ONLY' WHERE id = ${ok.body.id}`)).rejects.toThrow();
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_conditional_lower = 30 WHERE id = ${ok.body.id}`)).rejects.toThrow();
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_mode = 'OFF' WHERE id = ${ok.body.id}`)).rejects.toThrow(); // adx_enabled must match
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_smoothing = 30 WHERE id = ${ok.body.id}`)).rejects.toThrow(); // > 20 in FIXED
  });

  it('minimum DI difference: existing rows migrate to 0; save, edit, reload and publish keep the value', async () => {
    const [v] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, VERSION));
    expect(Number(v!.adxMinDiDifference)).toBe(0);
    const dto = (await call(packagesApi.GET, { path: '/x', cookie: cookies.admin })).body.items.flatMap((p: any) => p.versions).find((x: any) => x.id === VERSION);
    expect(dto.adxFilter.minimumDiDifference).toBe(0);
    // Re-running 0045 is a no-op (constant default, constraint replaced).
    const file = readFileSync(new URL('../../../../packages/db/migrations/0045_m35_adx_min_di_difference.sql', import.meta.url), 'utf8');
    for (let i = 0; i < 2; i++) for (const stmt of file.split('--> statement-breakpoint')) if (stmt.replace(/--.*$/gm, '').trim()) await direct.db.execute(sql.raw(stmt));

    const pkgId = await pkgIdOf();
    await discardDraft();
    // An older client that does not send the field gets 0 (unchanged behaviour).
    const old = await call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter: CONDITIONAL } });
    expect(old.status, JSON.stringify(old.body)).toBe(201);
    expect(old.body.adxFilter.minimumDiDifference).toBe(0);
    await discardDraft();

    const d = await call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter: { ...CONDITIONAL, diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 2.75 } } });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(d.body.adxFilter).toMatchObject({ diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 2.75 });
    const [row] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, d.body.id));
    expect(Number(row!.adxMinDiDifference)).toBe(2.75);
    // Edit the draft, then reload it from the list.
    const e = await call(versionApi.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter: { ...FIXED, diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 0.5 } } });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    const reloaded = (await call(packagesApi.GET, { path: '/x', cookie: cookies.admin })).body.items.flatMap((p: any) => p.versions).find((x: any) => x.id === d.body.id);
    expect(reloaded.adxFilter).toMatchObject({ mode: 'FIXED', diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: 0.5 });
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: e.body.revision });
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.adxFilter.minimumDiDifference).toBe(0.5);
    // Published = immutable, including this column.
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_min_di_difference = 1 WHERE id = ${d.body.id}`)).rejects.toThrow();
  });

  it('minimum DI difference: invalid values are rejected by the API and the database', async () => {
    const pkgId = await pkgIdOf();
    const draft = (adxFilter: unknown) => call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter } });
    for (const bad of [-1, -0.01, 100.01, 1.234, '3', null, true]) {
      const r = await draft({ ...CONDITIONAL, minimumDiDifference: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(JSON.stringify(r.body), JSON.stringify(bad)).toContain('minimumDiDifference');
    }
    await discardDraft();
    const ok = await draft({ ...CONDITIONAL, minimumDiDifference: 100 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_min_di_difference = 100.01 WHERE id = ${ok.body.id}`)).rejects.toThrow();
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_min_di_difference = -1 WHERE id = ${ok.body.id}`)).rejects.toThrow();
  });

  it('investors can never edit strategy or observation settings (admin only)', async () => {
    const pkgId = await pkgIdOf();
    const r = await call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.a, params: { id: pkgId }, body: {} });
    expect(r.status).toBe(403);
    const o = await call(observationApi.PUT, { method: 'PUT', path: '/x', cookie: cookies.a, params: { id: VERSION }, body: { enabled: true, candidate: CONDITIONAL } });
    expect(o.status).toBe(403);
    const g = await call(observationApi.GET, { path: '/x', cookie: cookies.b, params: { id: VERSION } });
    expect(g.status).toBe(403);
  });
});

/* ═════════════════════════ signal entries ═════════════════════════ */

describe('Conditional filter on real signals: skip, pass, isolation, duplicates, observation', () => {
  let vCond: string;
  let blkA: { id: string };
  let blkB: { id: string };
  let kSkip: number;
  let kPass: number;

  beforeAll(async () => {
    await fresh();
    vCond = await publishVersion({ adxFilter: CONDITIONAL, oppositePolicy: 'KEEP_OPEN' });
    blkA = await makeBlock('a', vCond);
    blkB = await makeBlock('b', VERSION); // same lineage, filter OFF
    await writeCandles(FIRST, LAST);
    // Scenario bars from the deterministic series: a LONG skipped in the conditional range, then a LONG pass.
    kSkip = findBar(0, (k) => {
      const x = expected(k, 'LONG');
      return x.e.range === 'CONDITIONAL_RANGE' && x.e.failed.includes('ADX_NOT_RISING');
    });
    kPass = findBar(kSkip + 1, (k) => expected(k, 'LONG').e.pass);
  }, 180_000);

  it('a Long in the conditional range whose ADX did not rise is skipped; the OFF investor on the same signal is approved', async () => {
    await atCloseOf(kSkip);
    expect(await deliver('BULLISH_FLIP', bar(kSkip), priceAt(kSkip))).toBe(202);
    await drain();
    const ev = await lastEvent();
    const x = expected(kSkip, 'LONG');
    const a = await decisionOf(ev.id, blkA.id, 'ENTRY_V1');
    expect(a).toMatchObject({ status: 'SKIPPED', reason: x.e.reason });
    const d = (a!.detail as any).adx;
    expect(d).toMatchObject({
      adxFilter: 'ON',
      mode: 'CONDITIONAL',
      calcVersion: 'WILDER_DMI_V1',
      filterReason: x.e.reason,
      failedConditions: x.e.failed,
      filterPassed: false,
      range: 'CONDITIONAL_RANGE',
      risingRequired: true,
      risingPassed: false,
      diRequired: true,
      analysisExchange: 'MEXC',
      analysisSymbol: 'BTC_USDT',
      analysisSource: 'MEXC_PUBLIC',
      candleSource: 'FIXTURE',
      timeframe: '15m',
      signalDirection: 'LONG',
      signalSource: 'MEXC:BTCUSDT.P',
      signalEventId: ev.id,
      strategyVersionId: vCond,
      orderBlockId: blkA.id,
      signalBarOpen: bar(kSkip).toISOString(),
      signalBarClose: closeOf(bar(kSkip)).toISOString(),
      settings: { mode: 'CONDITIONAL', conditionalAdxLower: 20, conditionalAdxUpper: 25, adxRiseCount: 2, diConfirmationScope: 'CONDITIONAL_RANGE_ONLY' }
    });
    // Full precision values, the history behind the rising check, and a readable explanation.
    expect(d.adx).toBeCloseTo(x.reading.adx, 9);
    expect(d.plusDi).toBeCloseTo(x.reading.plusDi, 9);
    expect(d.minusDi).toBeCloseTo(x.reading.minusDi, 9);
    expect(d.adxHistory.map((h: any) => h.candleOpen)).toEqual([bar(kSkip - 2), bar(kSkip - 1), bar(kSkip)].map((b) => b.toISOString()));
    expect(d.readable).toMatch(/^Long entry skipped: ADX \d+\.\d+ is in the conditional range\. ADX did not rise for two consecutive candles\./);
    expect(d.accountRef).toBeUndefined(); // no account data in the filter record
    expect((await decisionOf(ev.id, blkB.id, 'ENTRY_V1'))?.status).toBe('ENTRY_APPROVED');
    expect((await decisionOf(ev.id, blkB.id, 'ENTRY_V1'))!.detail).toMatchObject({ checks: { adx: { filterReason: 'FILTER_DISABLED' } } });
  });

  it("the investor's Signals log shows the readable reason; another investor never sees it", async () => {
    const ev = await lastEvent();
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === ev.id);
    expect(out.entry).toMatchObject({ status: 'SKIPPED', adx: { mode: 'CONDITIONAL', filterPassed: false, risingPassed: false } });
    expect(out.entry.adx.readable).toContain('ADX did not rise for two consecutive candles');
    const bOut = (await call(signalsApi.GET, { path: '/x', cookie: cookies.b })).body.items;
    expect(bOut.every((o: any) => o.orderBlockId === blkB.id)).toBe(true);
    expect(JSON.stringify(bOut)).not.toContain(blkA.id);
  });

  it('observation: a candidate is recorded beside the active decision and never creates or changes an order', async () => {
    const put = await call(observationApi.PUT, { method: 'PUT', path: '/x', cookie: cookies.admin, params: { id: vCond }, body: { enabled: true, candidate: { ...CONDITIONAL, requireAdxRising: false, diConfirmationScope: 'OFF' } } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.config).toMatchObject({ enabled: true, revision: 1, candidate: { mode: 'CONDITIONAL', requireAdxRising: false } });
    const intentsBefore = (await intents()).length;

    await atCloseOf(kPass);
    expect(await deliver('BULLISH_FLIP', bar(kPass), priceAt(kPass))).toBe(202);
    await drain();
    const ev = await lastEvent();
    const a = await decisionOf(ev.id, blkA.id, 'ENTRY_V1');
    expect(a?.status).toBe('ENTRY_APPROVED');
    expect((a!.detail as any).checks.adx).toMatchObject({ filterReason: 'FILTER_PASSED', filterPassed: true });
    expect((a!.detail as any).checks.adx.readable).toMatch(/^Long entry passed filter: /);
    // The only new order intent is A's active approval (B is already long: POSITION_NOT_FLAT). The candidate added nothing.
    const after = await intents();
    expect(after.length - intentsBefore).toBe(1);
    expect(after.filter((i) => i.eventId === ev.id).map((i) => i.orderBlockId)).toEqual([blkA.id]);
    expect((await decisionOf(ev.id, blkB.id, 'ENTRY_V1'))?.reason).toBe('POSITION_NOT_FLAT');
    const obs = await direct.db.select().from(schema.adxObservationDecisions).where(eq(schema.adxObservationDecisions.eventId, ev.id));
    expect(obs).toHaveLength(1); // only the version with observation on
    expect(obs[0]).toMatchObject({ orderBlockId: blkA.id, side: 'LONG', activePass: true, activeReason: 'FILTER_PASSED', activeEntryStatus: 'ENTRY_APPROVED', candidatePass: true });
    const summary = await call(observationApi.GET, { path: '/x', cookie: cookies.admin, params: { id: vCond } });
    expect(summary.body.summary.counts).toMatchObject({ total: 1, bothPass: 1 });
    expect(summary.body.summary.note).toContain('no P&L comparison');
  });

  it('duplicate delivery never creates a second decision, order or observation', async () => {
    const ev = await lastEvent();
    const before = (await intents()).length;
    expect(await deliver('BULLISH_FLIP', bar(kPass), priceAt(kPass))).toBe(200);
    await drain();
    expect((await intents()).length).toBe(before);
    expect(await direct.db.select().from(schema.adxObservationDecisions).where(eq(schema.adxObservationDecisions.eventId, ev.id))).toHaveLength(1);
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(1);
  });

  it('a broken candidate never disturbs the active entry', async () => {
    await direct.db.update(schema.adxObservationConfigs).set({ candidate: { mode: 'CONDITIONAL', diLength: 'x' } }).where(eq(schema.adxObservationConfigs.strategyVersionId, vCond));
    // A is long (KEEP_OPEN): close A's position by its stop so the next signal is evaluated as a fresh entry.
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN')!;
    await tick(String(Number(open.stopPrice) * 0.98));
    await drain();
    for (let i = 0; i < 3; i++) {
      await tick(String(Number(open.stopPrice) * 0.98));
      await drain();
    }
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(0);
    const kNext = findBar(kPass + 1, (k) => expected(k, 'LONG').e.pass);
    await atCloseOf(kNext);
    expect(await deliver('BULLISH_FLIP', bar(kNext), priceAt(kNext))).toBe(202);
    await drain();
    expect((await decisionOf((await lastEvent()).id, blkA.id, 'ENTRY_V1'))?.status).toBe('ENTRY_APPROVED');
    expect(await direct.db.select().from(schema.adxObservationDecisions).where(eq(schema.adxObservationDecisions.eventId, (await lastEvent()).id))).toHaveLength(0);
  });
});

/* ═════════════════════════ exits and reversals ═════════════════════════ */

describe('exits never depend on the filter; reversal opening leg is evaluated independently', () => {
  let vRev: string;
  let blkA: { id: string };
  let kOpen: number;
  let kRev: number;

  beforeAll(async () => {
    await fresh();
    vRev = await publishVersion({ adxFilter: CONDITIONAL, oppositePolicy: 'CLOSE_AND_REVERSE' });
    blkA = await makeBlock('a', vRev);
    await writeCandles(FIRST, LAST);
    kOpen = findBar(0, (k) => expected(k, 'LONG').e.pass);
    kRev = findBar(kOpen + 1, (k) => !expected(k, 'SHORT').e.pass);
  }, 180_000);

  it('Long opens when the filter passes', async () => {
    await atCloseOf(kOpen);
    expect(await deliver('BULLISH_FLIP', bar(kOpen), priceAt(kOpen))).toBe(202);
    await drain();
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN' && p.side === 'LONG')).toHaveLength(1);
  });

  it('opposite signal: the close is requested and confirmed; the Short opening leg is rejected; the account stays flat', async () => {
    await atCloseOf(kRev);
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN')!;
    expect(await deliver('BEARISH_FLIP', bar(kRev), priceAt(kRev))).toBe(202);
    await drain();
    for (let i = 0; i < 5; i++) {
      await tick(priceAt(kRev));
      await drain();
    }
    const ev = await lastEvent();
    expect(await decisionOf(ev.id, blkA.id, 'EXIT_V1')).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE' });
    const [closed] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, open.id));
    expect(closed!.status).toBe('CLOSED');
    const x = expected(kRev, 'SHORT');
    const entry = await decisionOf(ev.id, blkA.id, 'ENTRY_V1');
    expect(entry).toMatchObject({ status: 'SKIPPED', reason: x.e.reason });
    expect((entry!.detail as any).reversal).toBe(true);
    expect((entry!.detail as any).adx).toMatchObject({ signalDirection: 'SHORT', failedConditions: x.e.failed });
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(0);
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === ev.id);
    expect(out.exit).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE', orderState: 'FILLED' });
    expect(out.entry).toMatchObject({ status: 'SKIPPED' });
  });

  it('a stop loss executes while indicator data is unavailable (exits never read candles)', async () => {
    // Re-open via a passing Long, then remove every candle: new entries would be rejected, the stop still works.
    const kLong = findBar(kRev + 1, (k) => expected(k, 'LONG').e.pass);
    await atCloseOf(kLong);
    expect(await deliver('BULLISH_FLIP', bar(kLong), priceAt(kLong))).toBe(202);
    await drain();
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN');
    expect(open, 'the Long re-opened').toBeTruthy();
    await direct.db.delete(schema.marketCandles).where(eq(schema.marketCandles.instrumentId, BTC));
    for (let i = 0; i < 4; i++) {
      await tick(String(Number(open!.stopPrice) * 0.98));
      await drain();
    }
    const [p] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, open!.id));
    expect(p!.status).toBe('CLOSED');
  });
});

/* ═════════════════════════ minimum DI difference on real signals ═════════════════════════ */

describe('minimum DI difference on real signals: insufficient gap vs direction mismatch; exits unaffected', () => {
  const MIN = 5;
  // FIXED minimum 0: the strength check always passes, so only DI decides.
  const GAP = { mode: 'FIXED', diLength: 14, adxSmoothing: 14, fixedAdxMinimum: 0, diConfirmationScope: 'ALL_ENTRIES', minimumDiDifference: MIN, timeframeMode: 'STRATEGY' };
  const gapSettings = adxSettingsSchema.parse(GAP);
  const x = (k: number, side: 'LONG' | 'SHORT') => expected(k, side, gapSettings);
  let v: string;
  let blkA: { id: string };
  let kOpen: number;
  let kGap: number;
  let kMis: number;

  beforeAll(async () => {
    await fresh();
    v = await publishVersion({ adxFilter: GAP, oppositePolicy: 'CLOSE_AND_REVERSE' });
    blkA = await makeBlock('a', v);
    await writeCandles(FIRST, LAST);
    kOpen = findBar(0, (k) => x(k, 'LONG').e.pass);
    // Short agrees with DI but by less than MIN.
    kGap = findBar(kOpen + 1, (k) => x(k, 'SHORT').e.diResult === 'INSUFFICIENT_GAP');
    kMis = findBar(kGap + 1, (k) => x(k, 'LONG').e.diResult === 'DIRECTION_MISMATCH');
  }, 180_000);

  it('a Long whose DI gap reaches the minimum opens; the record carries +DI, −DI, the directional difference and the minimum', async () => {
    await atCloseOf(kOpen);
    expect(await deliver('BULLISH_FLIP', bar(kOpen), priceAt(kOpen))).toBe(202);
    await drain();
    const ev = await lastEvent();
    const d = (await decisionOf(ev.id, blkA.id, 'ENTRY_V1'))!;
    expect(d.status).toBe('ENTRY_APPROVED');
    const adx = (d.detail as any).checks.adx;
    const e = x(kOpen, 'LONG');
    expect(adx).toMatchObject({ filterReason: 'FILTER_PASSED', diRequired: true, diPassed: true, diResult: 'PASSED', minimumDiDifference: MIN, settings: { minimumDiDifference: MIN, diConfirmationScope: 'ALL_ENTRIES' } });
    expect(adx.diDifference).toBeCloseTo(e.reading.plusDi - e.reading.minusDi, 9);
    expect(adx.diDifference).toBeGreaterThanOrEqual(MIN);
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN' && p.side === 'LONG')).toHaveLength(1);
  });

  it('opposite signal with an insufficient DI gap: the close still happens; only the Short opening leg is skipped (DI_DIFFERENCE_BELOW_MINIMUM)', async () => {
    await atCloseOf(kGap);
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN')!;
    expect(await deliver('BEARISH_FLIP', bar(kGap), priceAt(kGap))).toBe(202);
    await drain();
    for (let i = 0; i < 5; i++) {
      await tick(priceAt(kGap));
      await drain();
    }
    const ev = await lastEvent();
    expect(await decisionOf(ev.id, blkA.id, 'EXIT_V1')).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE' });
    const [closed] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, open.id));
    expect(closed!.status).toBe('CLOSED');
    const entry = (await decisionOf(ev.id, blkA.id, 'ENTRY_V1'))!;
    expect(entry).toMatchObject({ status: 'SKIPPED', reason: 'DI_DIFFERENCE_BELOW_MINIMUM' });
    const adx = (entry.detail as any).adx;
    const e = x(kGap, 'SHORT');
    expect(adx).toMatchObject({ signalDirection: 'SHORT', diResult: 'INSUFFICIENT_GAP', diAgreement: 'AGREES', minimumDiDifference: MIN, failedConditions: ['DI_DIFFERENCE_BELOW_MINIMUM'] });
    expect(adx.plusDi).toBeCloseTo(e.reading.plusDi, 9);
    expect(adx.minusDi).toBeCloseTo(e.reading.minusDi, 9);
    expect(adx.diDifference).toBeCloseTo(e.reading.minusDi - e.reading.plusDi, 9);
    expect(adx.diDifference).toBeGreaterThan(0);
    expect(adx.diDifference).toBeLessThan(MIN);
    expect(adx.readable).toMatch(/agrees with Short, but the DI difference \d+\.\d+ is below the minimum 5/);
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(0);
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === ev.id);
    expect(out.entry).toMatchObject({ status: 'SKIPPED' });
  });

  it('a Long against DI is skipped as a direction mismatch (not as an insufficient gap), with a negative directional difference', async () => {
    await atCloseOf(kMis);
    expect(await deliver('BULLISH_FLIP', bar(kMis), priceAt(kMis))).toBe(202);
    await drain();
    const ev = await lastEvent();
    const entry = (await decisionOf(ev.id, blkA.id, 'ENTRY_V1'))!;
    expect(entry).toMatchObject({ status: 'SKIPPED', reason: 'DI_DIRECTION_MISMATCH' });
    const adx = (entry.detail as any).adx;
    expect(adx).toMatchObject({ diResult: 'DIRECTION_MISMATCH', diAgreement: 'MISMATCH', minimumDiDifference: MIN });
    expect(adx.diDifference).toBeLessThan(0);
  });
});

/* ═════════════════════════ late signal candle and missing data ═════════════════════════ */

describe('the signal candle published after the alert: bounded wait, never the unfinished candle', () => {
  let vFix: string;
  let blkA: { id: string };
  let k: number;

  beforeAll(async () => {
    await fresh();
    vFix = await publishVersion({ adxFilter: FIXED });
    blkA = await makeBlock('a', vFix);
    k = findBar(0, (j) => expected(j, 'LONG', adxSettingsSchema.parse(FIXED)).e.pass);
    await writeCandles(FIRST, k - 1); // history current; the signal candle itself not yet stored
  }, 180_000);

  it('the entry waits (bounded) instead of using another candle; then evaluates on the signal candle', async () => {
    await atCloseOf(k, 1);
    expect(await deliver('BULLISH_FLIP', bar(k), priceAt(k))).toBe(202);
    const first = await drain();
    expect(first.some((r) => r.summary?.entriesWaitingForCandle === 1)).toBe(true);
    expect(await decisionOf((await lastEvent()).id, blkA.id, 'ENTRY_V1')).toBeUndefined();
    await writeCandles(k, k); // the exchange publishes the closed candle
    await atCloseOf(k, 5);
    await drain();
    const d = await decisionOf((await lastEvent()).id, blkA.id, 'ENTRY_V1');
    expect(d?.status).toBe('ENTRY_APPROVED');
    expect((d!.detail as any).checks.adx).toMatchObject({ mode: 'FIXED', filterReason: 'FILTER_PASSED', adxCandleOpen: bar(k).toISOString() });
  });

  it('if the candle never arrives within the wait, the entry is skipped with an explicit data reason', async () => {
    // Close A's position first (stop), then a new signal whose candle never arrives.
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN')!;
    for (let i = 0; i < 4; i++) {
      await tick(String(Number(open.stopPrice) * 0.98));
      await drain();
    }
    const k2 = k + 8;
    await writeCandles(k + 1, k2 - 1);
    await atCloseOf(k2, 1);
    expect(await deliver('BULLISH_FLIP', bar(k2), priceAt(k2))).toBe(202);
    await drain();
    await atCloseOf(k2, 50); // past the 45 s wait, inside the signal max age (120 s)
    await drain();
    const d = await decisionOf((await lastEvent()).id, blkA.id, 'ENTRY_V1');
    expect(d).toMatchObject({ status: 'SKIPPED', reason: 'INDICATOR_DATA_UNAVAILABLE' });
    expect((d!.detail as any).adx).toMatchObject({ cause: 'SIGNAL_CANDLE_NOT_AVAILABLE', dataProblem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_NOT_AVAILABLE' } });
  });

  it('a stale alert is never evaluated as an entry, whatever its candle says (existing signal-age limits)', async () => {
    const k3 = k + 12;
    await writeCandles(k + 8, k3);
    clock.now = plus(closeOf(bar(k3)), 600); // 10 minutes late: beyond the 120 s signal max age
    await tick(priceAt(k3), { at: clock.now });
    await deliver('BULLISH_FLIP', bar(k3), priceAt(k3));
    await drain();
    const evs = await direct.db.select().from(schema.signalEvents).where(eq(schema.signalEvents.barOpenAt, bar(k3)));
    for (const ev of evs) expect(await decisionOf(ev.id, blkA.id, 'ENTRY_V1')).toBeUndefined();
  });
});

/* ═════════════════════════ shared market cache ═════════════════════════ */

describe('market indicator cache: market data only, keyed by source/contract/timeframe/periods/candle/version', () => {
  beforeAll(fresh, 120_000);

  it('caches a public-feed reading; the key holds no investor or account data; another exchange is never substituted', async () => {
    const rows = CANDLES.slice(0, 260).map((c) => ({ instrumentId: BTC, interval: '15', openTime: c.openTime, open: c.open, high: c.high, low: c.low, close: c.close, closed: true, source: 'MEXC_PUBLIC' }));
    await direct.db.insert(schema.marketCandles).values(rows).onConflictDoNothing();
    const sig = rows.at(-1)!.openTime;
    const inst = { id: BTC, exchange: 'MEXC' };
    const s = { diLength: 14, adxSmoothing: 14, adxRiseCount: 2 };
    const now = new Date(sig.getTime() + M15 + 2000);
    const r1 = await dmiReadingAt(direct.db, { instrument: inst, interval: '15', settings: s, signalBarOpen: sig, now });
    expect(r1).toMatchObject({ ok: true, cached: false, candleSource: 'MEXC_PUBLIC' });
    const r2 = await dmiReadingAt(direct.db, { instrument: inst, interval: '15', settings: s, signalBarOpen: sig, now });
    expect(r2).toMatchObject({ ok: true, cached: true });
    expect(r2.reading).toEqual(r1.reading);
    expect(dmiCacheSize()).toBe(1);
    const key = dmiCacheKey({ source: 'MEXC_PUBLIC', instrumentId: BTC, interval: '15', settings: s, signalBarOpen: sig });
    expect(key).toBe(`WILDER_DMI_V1|MEXC_PUBLIC|${BTC}|15m|14|14|2|${sig.toISOString()}`);
    // A Bitunix candle stored for a MEXC contract is foreign: dropped, which shows as missing data.
    const nextOpen = new Date(sig.getTime() + M15);
    await direct.db.insert(schema.marketCandles).values({ instrumentId: BTC, interval: '15', openTime: nextOpen, open: '1', high: '2', low: '1', close: '2', closed: true, source: 'BITUNIX_PUBLIC' });
    const r3 = await dmiReadingAt(direct.db, { instrument: inst, interval: '15', settings: s, signalBarOpen: nextOpen, now: new Date(nextOpen.getTime() + M15 + 2000) });
    expect(r3).toMatchObject({ ok: false, problem: { reason: 'INDICATOR_DATA_UNAVAILABLE', cause: 'SIGNAL_CANDLE_NOT_AVAILABLE' } });
    // An unresolved source (unknown exchange) is never guessed.
    const r4 = await dmiReadingAt(direct.db, { instrument: { id: BTC, exchange: 'NOPE' }, interval: '15', settings: s, signalBarOpen: sig, now });
    expect(r4).toMatchObject({ ok: false, problem: { cause: 'SOURCE_UNRESOLVED' } });
  });
});
