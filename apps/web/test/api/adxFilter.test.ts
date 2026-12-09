// Optional ADX entry filter (migration 0043): admin configuration and validation, the durable
// per-context state updated once per closed candle, the shared entry gate (Supertrend and Hull),
// exits that never depend on it, submission rechecks and tenant-scoped logs. Real API handlers,
// database, dispatch and job loop against the Paper simulator; no exchange is ever called.
//
// Times are in 2030: a version's ADX revision takes effect at its publication (database now()), so
// test candles must close after it.
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adxContextsInUse, installLiveTestSeam, listAdxStatus, refreshAdxContext, refreshAdxContexts, schema } from '@trendpilot/db';
import { PAPER_TEMPLATE, tradingViewAlertTemplate, tvTime } from '@trendpilot/domain';
import * as webhook from '@/app/v1/webhooks/tradingview/[ingressToken]/route';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as packagesApi from '@/app/v1/admin/strategy-packages/route';
import * as versionsApi from '@/app/v1/admin/strategy-packages/[id]/versions/route';
import * as publishApi from '@/app/v1/admin/strategy-versions/[id]/publish/route';
import * as routesApi from '@/app/v1/admin/signal-routes/route';
import * as signalsApi from '@/app/v1/me/signals/route';
import * as adxStatusApi from '@/app/v1/me/adx-status/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, resetAndSeed, signIn, teardown, userId, USERS, VERSION } from '../helpers';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, plus, publishVersion, tick, work } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const B0 = new Date('2030-01-07T09:00:00Z');
const bar = (k: number) => new Date(B0.getTime() + k * M15);
const closeOf = (b: Date) => new Date(b.getTime() + M15);
const ADX_ON = { enabled: true, diLength: 14, adxSmoothing: 14, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2, timeframeMode: 'STRATEGY' };

/** Deterministic closed 15m BTC candles (FIXTURE source). TREND: +10 per bar (ADX ≈ 100); FLAT: constant (ADX → 0). */
const priceAt = (b: Date) => 60_000 + 10 * Math.round((b.getTime() - B0.getTime()) / M15);
async function writeBars(from: Date, to: Date, kind: 'TREND' | 'FLAT' = 'TREND', skip: Date[] = []) {
  const values = [];
  for (let t = from.getTime(); t <= to.getTime(); t += M15) {
    if (skip.some((s) => s.getTime() === t)) continue;
    const close = kind === 'FLAT' ? 60_000 : priceAt(new Date(t));
    const open = kind === 'FLAT' ? close : close - 10;
    values.push({ instrumentId: BTC, interval: '15', openTime: new Date(t), open: String(open), high: String(close + (kind === 'FLAT' ? 0 : 1)), low: String(open - (kind === 'FLAT' ? 0 : 1)), close: String(close), closed: true, source: 'FIXTURE' });
  }
  for (let i = 0; i < values.length; i += 400) await direct.db.insert(schema.marketCandles).values(values.slice(i, i + 400)).onConflictDoNothing();
}

/** Clock at the close of `b` (+3 s) with a fresh quote at the bar's close price. */
async function atCloseOf(b: Date, mid = String(priceAt(b))) {
  clock.now = plus(closeOf(b), 3);
  await tick(mid, { at: clock.now });
}

async function fresh() {
  await resetAndSeed();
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
const entryOf = async (eventId: string, blockId: string) =>
  (await direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.eventId, eventId), eq(schema.signalDecisions.orderBlockId, blockId), eq(schema.signalDecisions.step, 'ENTRY_V1'))))[0];
const exitOf = async (eventId: string, blockId: string) =>
  (await direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.eventId, eventId), eq(schema.signalDecisions.orderBlockId, blockId), eq(schema.signalDecisions.step, 'EXIT_V1'))))[0];
const stateRows = () => direct.db.select().from(schema.adxFilterStates);
const stateOf = async (versionId: string) => (await direct.db.select().from(schema.adxFilterStates).where(eq(schema.adxFilterStates.strategyVersionId, versionId)))[0];
const positionsOf = async (email: string) => direct.db.select().from(schema.positions).where(eq(schema.positions.ownerId, await userId(email))).orderBy(schema.positions.openedAt);
const ctxOf = async (versionId: string) => (await adxContextsInUse(direct.db)).find((c) => c.strategyVersionId === versionId)!;

beforeAll(() => {
  installLiveTestSeam({
    requesterFor: () => {
      throw new Error('Live transport reached from an ADX Paper test');
    },
    bitunixRequesterFor: () => {
      throw new Error('Live transport reached from an ADX Paper test');
    },
    transportEnabled: true
  });
});

afterAll(async () => {
  installLiveTestSeam(null);
  setTestClock(null);
  await teardown();
});

/* ═════════════════════════ configuration ═════════════════════════ */

describe('ADX configuration (admin API)', () => {
  beforeAll(fresh, 120_000);

  it('existing versions have no ADX: migration default off with the testing defaults', async () => {
    const [v] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, VERSION));
    expect(v).toMatchObject({ adxEnabled: false, adxDiLength: 14, adxSmoothing: 14, adxConfirmationBars: 2 });
    expect(Number(v!.adxActivationThreshold)).toBe(25);
    expect(Number(v!.adxBlockingThreshold)).toBe(20);
  });

  it('saves and reloads ADX settings independently of EMA; rejects invalid ones on the server', async () => {
    const pkgs = await call(packagesApi.GET, { path: '/x', cookie: cookies.admin });
    const pkgId = pkgs.body.items.find((p: any) => p.versions.some((v: any) => v.id === VERSION)).id;
    const draft = (adxFilter: unknown, extra: Record<string, unknown> = {}) => call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: pkgId }, body: { ...PAPER_TEMPLATE, instrumentIds: [BTC], adxFilter, ...extra } });
    for (const bad of [
      { ...ADX_ON, blockingThreshold: 25 },
      { ...ADX_ON, activationThreshold: '25' },
      { ...ADX_ON, diLength: 0 },
      { ...ADX_ON, confirmationBars: 0 },
      { ...ADX_ON, adxSmoothing: 99 },
      { ...ADX_ON, enabled: false, blockingThreshold: 40 }
    ]) {
      const r = await draft(bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    const ok = await draft({ ...ADX_ON, diLength: 10, adxSmoothing: 20, activationThreshold: 27.5, blockingThreshold: 18, confirmationBars: 3 }, { emaFilter: 'OFF' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    // An older client (enabled only, no mode) keeps the 0043 meaning: the legacy hysteresis filter.
    expect(ok.body.adxFilter).toMatchObject({ mode: 'LEGACY_HYSTERESIS', enabled: true, diLength: 10, adxSmoothing: 20, activationThreshold: 27.5, blockingThreshold: 18, confirmationBars: 3, diConfirmationScope: 'OFF', timeframeMode: 'STRATEGY' });
    expect(ok.body.emaFilter).toBe('OFF'); // enabling ADX never enables EMA
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: ok.body.id }, ifMatch: ok.body.revision });
    expect(pub.status).toBe(200);
    const reloaded = (await call(packagesApi.GET, { path: '/x', cookie: cookies.admin })).body.items.flatMap((p: any) => p.versions).find((v: any) => v.id === pub.body.id);
    expect(reloaded.adxFilter).toMatchObject({ enabled: true, diLength: 10, activationThreshold: 27.5, confirmationBars: 3 });
    // EMA on, ADX off: independent; a disabled ADX keeps its saved values.
    const emaOnly = await draft({ ...ADX_ON, enabled: false, activationThreshold: 30 }, { emaFilter: 'EMA200' });
    expect(emaOnly.status).toBe(201);
    expect(emaOnly.body).toMatchObject({ emaFilter: 'EMA200', adxFilter: { enabled: false, activationThreshold: 30 } });
  });

  it('the database refuses contradictory thresholds even past the API', async () => {
    await expect(direct.db.execute(sql`UPDATE strategy_versions SET adx_blocking_threshold = 30 WHERE published_at IS NULL`)).rejects.toThrow();
  });
});

/* ═════════════════════════ ADX off ═════════════════════════ */

describe('ADX off: no ADX dependency', () => {
  beforeAll(fresh, 120_000);

  it('an entry is approved with no candles at all; no ADX state is created or read', async () => {
    const blk = await makeBlock('a', VERSION);
    await atCloseOf(bar(0), '65000');
    expect(await deliver('BULLISH_FLIP', bar(0), '65000.5')).toBe(202);
    await drain();
    const e = await entryOf((await lastEvent()).id, blk.id);
    expect(e?.status).toBe('ENTRY_APPROVED');
    // Recorded as FILTER_DISABLED (migration 0044); still no candle read and no state.
    expect((e!.detail as any).checks.adx).toEqual({ adxFilter: 'OFF', mode: 'OFF', filterReason: 'FILTER_DISABLED' });
    expect(await stateRows()).toHaveLength(0);
    expect((await refreshAdxContexts(direct.db, clock.now)).outcomes).toHaveLength(0);
  });
});

/* ═════════════════════════ activation, independence, exits ═════════════════════════ */

describe('ADX on: activation sequence, independent investors, exits bypass ADX', () => {
  let vAdx: string;
  let blkA: { id: string };
  let blkB: { id: string };

  beforeAll(async () => {
    await fresh();
    vAdx = await publishVersion({ adxFilter: ADX_ON, oppositePolicy: 'CLOSE_AND_REVERSE' });
    blkA = await makeBlock('a', vAdx);
    blkB = await makeBlock('b', VERSION); // same strategy lineage, ADX off
    // Warm-up history through bar(-1); written now (late): calculation only, never a confirmation.
    await writeBars(bar(-200), bar(-1));
  }, 120_000);

  it('warm-up history initialises ADX without activating it', async () => {
    const r = await refreshAdxContext(direct.db, await ctxOf(vAdx), clock.now);
    expect(r).toMatchObject({ readiness: 'READY', permission: 'BLOCKED' });
    // bar(-1) closed 3 s ago and after publication: the first qualifying observation.
    expect(r.confirmations).toBe(1);
    expect(Number(r.adx)).toBeGreaterThan(25);
  });

  it('first qualifying candle: blocked 1/2; the ADX-off investor on the same signal is approved', async () => {
    await atCloseOf(bar(-1));
    expect(await deliver('BULLISH_FLIP', bar(-1), String(priceAt(bar(-1))))).toBe(202);
    await drain();
    const ev = await lastEvent();
    const a = await entryOf(ev.id, blkA.id);
    expect(a).toMatchObject({ status: 'SKIPPED', reason: 'ADX_CONFIRMATION_PENDING' });
    const d = (a!.detail as any).adx;
    expect(d).toMatchObject({ adxFilter: 'ON', confirmation: '1/2', permission: 'BLOCKED', readiness: 'READY', analysisExchange: 'MEXC', analysisSource: 'MEXC_PUBLIC', candleSource: 'FIXTURE', timeframe: '15m', signalSource: 'MEXC:BTCUSDT.P', signalDirection: 'LONG' });
    expect(d.adxCandleOpen).toBe(bar(-1).toISOString());
    expect(d.signalBarClose).toBe(closeOf(bar(-1)).toISOString());
    expect(d.decisionAt).toBe(clock.now.toISOString());
    expect(d.params).toMatchObject({ diLength: 14, adxSmoothing: 14, activationThreshold: 25, blockingThreshold: 20, confirmationBars: 2 });
    expect((await entryOf(ev.id, blkB.id))?.status).toBe('ENTRY_APPROVED');
  });

  it('duplicate delivery and repeated refreshes of the same closed candle never add a confirmation', async () => {
    expect(await deliver('BULLISH_FLIP', bar(-1), String(priceAt(bar(-1))))).toBe(200); // duplicate webhook: deduplicated, no new event
    await drain();
    for (let i = 0; i < 3; i++) await refreshAdxContexts(direct.db, plus(clock.now, i));
    expect((await stateOf(vAdx))!.confirmations).toBe(1);
  });

  it('concurrent refreshers count a new candle once', async () => {
    await writeBars(bar(0), bar(0));
    await atCloseOf(bar(0));
    const ctx = await ctxOf(vAdx);
    const [r1, r2] = await Promise.all([refreshAdxContext(direct.db, ctx, clock.now), refreshAdxContext(direct.db, ctx, clock.now)]);
    expect(r1.counted + r2.counted).toBe(1);
    expect((await stateOf(vAdx))!.permission).toBe('ALLOWED');
  });

  it('second consecutive qualifying candle: allowed; the signal opens the position', async () => {
    const status = await listAdxStatus(direct.db, clock.now);
    expect(status.find((s) => s.strategyVersionId === vAdx)).toMatchObject({ status: 'ALLOWED', reason: 'ADX_ENTRY_ALLOWED' });
    // B is still long from bar(-1) (KEEP_OPEN fixture); A is flat.
    expect(await deliver('BULLISH_FLIP', bar(0), String(priceAt(bar(0))))).toBe(202);
    await drain();
    expect((await entryOf((await lastEvent()).id, blkA.id))?.status).toBe('ENTRY_APPROVED');
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(1);
    // Investor's own status endpoint: only their blocks.
    const mine = await call(adxStatusApi.GET, { path: '/x', cookie: cookies.a });
    expect(mine.body.items.map((i: any) => i.orderBlockId)).toEqual([blkA.id]);
    expect(mine.body.items[0]).toMatchObject({ status: 'ALLOWED' });
    const theirs = await call(adxStatusApi.GET, { path: '/x', cookie: cookies.b });
    expect(theirs.body.items[0]).toMatchObject({ orderBlockId: blkB.id, status: 'DISABLED' });
  });

  it('ADX becoming allowed creates no trade by itself; a later candle without a signal opens nothing', async () => {
    const before = (await direct.db.select().from(schema.orderIntents)).length;
    await writeBars(bar(1), bar(1));
    await atCloseOf(bar(1));
    await refreshAdxContexts(direct.db, clock.now);
    await drain();
    expect((await direct.db.select().from(schema.orderIntents)).length).toBe(before);
  });

  it('missed candles (interruption) reset the sequence: fresh confirmations are required', async () => {
    // bar(2) is stored but nobody processes it on time; at bar(3)'s close it is late.
    await writeBars(bar(2), bar(3));
    await atCloseOf(bar(3));
    const r = await refreshAdxContext(direct.db, await ctxOf(vAdx), clock.now);
    expect(r).toMatchObject({ permission: 'BLOCKED', confirmations: 1 });
    const hist = (await stateOf(vAdx))!.history as any[];
    expect(hist.at(-2)).toMatchObject({ candleOpen: bar(2).toISOString(), kind: 'LATE' });
    expect(hist.at(-1)).toMatchObject({ candleOpen: bar(3).toISOString(), kind: 'COUNTED', after: 'BLOCKED 1' });
  });

  it('opposite signal while ADX is blocked: the configured close proceeds; the reverse entry is skipped', async () => {
    // Data stops: an hour without candles → stale → blocked for new entries only.
    clock.now = plus(closeOf(bar(7)), 3);
    await tick(String(priceAt(bar(3))), { at: clock.now });
    const r = await refreshAdxContext(direct.db, await ctxOf(vAdx), clock.now);
    expect(r).toMatchObject({ readiness: 'UNAVAILABLE', cause: 'STALE', permission: 'BLOCKED', confirmations: 0 });
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN')!;
    expect(await deliver('BEARISH_FLIP', bar(7), String(priceAt(bar(3))))).toBe(202);
    await drain();
    for (let i = 0; i < 5; i++) {
      await tick(String(priceAt(bar(3))));
      await drain();
    }
    const ev = await lastEvent();
    const exit = await exitOf(ev.id, blkA.id);
    expect(exit).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE' });
    const [closed] = await direct.db.select().from(schema.positions).where(eq(schema.positions.id, open.id));
    expect(closed!.status).toBe('CLOSED');
    const entry = await entryOf(ev.id, blkA.id);
    expect(entry).toMatchObject({ status: 'SKIPPED', reason: 'ADX_DATA_STALE' });
    expect((entry!.detail as any).reversal).toBe(true);
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(0);
    // The investor's log shows a successful close and a separate skipped entry (not a failed close).
    const out = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === ev.id);
    expect(out.exit).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE', orderState: 'FILLED' });
    expect(out.entry).toMatchObject({ status: 'SKIPPED', reason: 'ADX_DATA_STALE', adx: { reason: 'ADX_DATA_STALE', cause: 'STALE' } });
    // Logs are private: B's outcomes never include A's block.
    const bOut = (await call(signalsApi.GET, { path: '/x', cookie: cookies.b })).body.items;
    expect(bOut.every((o: any) => o.orderBlockId === blkB.id)).toBe(true);
  });
});

/* ═════════════════════════ data problems, recheck, revisions ═════════════════════════ */

describe('ADX on: data problems, submission recheck, revisions', () => {
  let vAdx: string;
  let blkA: { id: string };

  beforeAll(async () => {
    await fresh();
    vAdx = await publishVersion({ adxFilter: ADX_ON });
    blkA = await makeBlock('a', vAdx);
  }, 120_000);

  it('insufficient history: warming up, entry blocked with ADX_WARMING_UP', async () => {
    await writeBars(bar(-60), bar(-1));
    await atCloseOf(bar(-1));
    expect(await deliver('BULLISH_FLIP', bar(-1), String(priceAt(bar(-1))))).toBe(202);
    await drain();
    expect(await entryOf((await lastEvent()).id, blkA.id)).toMatchObject({ status: 'SKIPPED', reason: 'ADX_WARMING_UP' });
    expect((await stateOf(vAdx))).toMatchObject({ readiness: 'WARMING_UP', readinessCause: 'INSUFFICIENT_HISTORY' });
  });

  it('a gap inside the window blocks with ADX_DATA_UNAVAILABLE (never interpolated)', async () => {
    await writeBars(bar(-200), bar(-61));
    await writeBars(bar(0), bar(0), 'TREND', []);
    await direct.db.delete(schema.marketCandles).where(and(eq(schema.marketCandles.instrumentId, BTC), eq(schema.marketCandles.openTime, bar(-30))));
    await atCloseOf(bar(0));
    expect(await deliver('BULLISH_FLIP', bar(0), String(priceAt(bar(0))))).toBe(202);
    await drain();
    expect(await entryOf((await lastEvent()).id, blkA.id)).toMatchObject({ status: 'SKIPPED', reason: 'ADX_DATA_UNAVAILABLE' });
    expect(await stateOf(vAdx)).toMatchObject({ readiness: 'UNAVAILABLE', readinessCause: 'GAP', permission: 'BLOCKED', confirmations: 0 });
  });

  it('the gap repaired: fresh confirmations from on-time candles only', async () => {
    await writeBars(bar(-30), bar(-30));
    await writeBars(bar(1), bar(1));
    await atCloseOf(bar(1));
    const r = await refreshAdxContext(direct.db, await ctxOf(vAdx), clock.now);
    expect(r).toMatchObject({ readiness: 'READY', permission: 'BLOCKED', confirmations: 1 });
    await writeBars(bar(2), bar(2));
    await atCloseOf(bar(2));
    expect(await refreshAdxContext(direct.db, await ctxOf(vAdx), clock.now)).toMatchObject({ permission: 'ALLOWED' });
  });

  it('permission is rechecked right before submission: blocked in between → the entry is cancelled', async () => {
    await drain(); // nothing else queued ahead of the dispatch
    expect(await deliver('BULLISH_FLIP', bar(2), String(priceAt(bar(2))))).toBe(202);
    const dispatched = await work(); // dispatch only: the decision is approved, the submit job waits
    expect(dispatched.summary?.entriesApproved).toBe(1);
    // A new candle arrives and blocks entries before the submit job runs (state as the refresh would write it).
    await direct.db.update(schema.adxFilterStates).set({ permission: 'BLOCKED', confirmations: 0, reason: 'ADX_BELOW_BLOCKING_THRESHOLD', lastAdx: '15' }).where(eq(schema.adxFilterStates.strategyVersionId, vAdx));
    await drain();
    const [intent] = await direct.db.select().from(schema.orderIntents).where(eq(schema.orderIntents.orderBlockId, blkA.id));
    expect(intent).toMatchObject({ state: 'CANCELLED', stateReason: 'ADX_BELOW_BLOCKING_THRESHOLD at submission' });
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(0);
  });

  it('a changed configuration is a new revision with its own state; nothing is reused', async () => {
    const v2 = await publishVersion({ adxFilter: { ...ADX_ON, confirmationBars: 3 } });
    await makeBlock('b', v2);
    await atCloseOf(bar(2));
    await refreshAdxContexts(direct.db, plus(clock.now, 1));
    const s1 = (await stateOf(vAdx))!;
    const s2 = (await stateOf(v2))!;
    expect(s2.configHash).not.toBe(s1.configHash);
    expect(s2).toMatchObject({ permission: 'BLOCKED', confirmations: 1 });
  });
});

/* ═════════════════════════ Hull Suite: the same gate ═════════════════════════ */

describe('Hull Suite uses the same ADX gate', () => {
  it('a Hull ADX version blocks its entry with the same reason as Supertrend', async () => {
    await fresh();
    const p = await call(packagesApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { name: 'Hull ADX', signalGenerator: 'HULL_SUITE' } });
    expect(p.status).toBe(201);
    const d = await call(versionsApi.POST, {
      method: 'POST',
      path: '/x',
      cookie: cookies.admin,
      params: { id: p.body.id },
      body: { timeframe: '15m', permittedDirections: 'BOTH', emaFilter: 'OFF', oppositePolicy: 'KEEP_OPEN', signalMaxAgeSeconds: 120, maxPriceDeviationPct: '0.5', hullVariation: 'HMA', hullSource: 'close', hullLength: 55, hullLengthMultiplier: '1', instrumentIds: [BTC], adxFilter: ADX_ON }
    });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision });
    expect(pub.status).toBe(200);
    const r = await call(routesApi.POST, {
      method: 'POST',
      path: '/x',
      cookie: cookies.admin,
      body: { name: 'BTC 15m Hull bull', sourceExchange: 'MEXC', sourceSymbol: 'BTCUSDT.P', interval: '15', action: 'BULLISH_FLIP', kind: 'ACTIONABLE', instrumentId: BTC, packageId: p.body.id, maxSignalAgeSeconds: 120, clockToleranceSeconds: 5 }
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const blk = await makeBlock('a', pub.body.id);
    await writeBars(bar(-200), bar(-1), 'FLAT');
    await atCloseOf(bar(-1), '60000');
    const raw = tradingViewAlertTemplate('BULLISH_FLIP', { id: p.body.id, signalGenerator: 'HULL_SUITE' })
      .split('{{exchange}}').join('MEXC')
      .split('{{ticker}}').join('BTCUSDT.P')
      .split('{{interval}}').join('15')
      .split('{{time}}').join(tvTime(bar(-1)))
      .split('{{timenow}}').join(tvTime(plus(closeOf(bar(-1)), 1)))
      .split('{{close}}').join('60000');
    const token = process.env.DEV_INGRESS_TOKEN!;
    const res = await webhook.POST(new Request(`http://localhost/v1/webhooks/tradingview/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw }), { params: Promise.resolve({ ingressToken: token }) });
    expect(res.status).toBe(202);
    await drain();
    const ev = await lastEvent();
    expect(ev.signalGenerator).toBe('HULL_SUITE');
    // A flat market: ADX 0 < activation (weak strength, not "sideways" by assertion).
    expect(await entryOf(ev.id, blk.id)).toMatchObject({ status: 'SKIPPED', reason: 'ADX_BELOW_ACTIVATION' });
    expect(Number((await stateOf(pub.body.id))!.lastAdx)).toBe(0);
  });
});
