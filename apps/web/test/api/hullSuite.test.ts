// Hull Suite by InSilico alongside Supertrend (migration 0040): admin configuration, strategy-aware
// routing and deduplication, and the shared execution path (EMA filter, close-on-signal, reversal,
// partial close, strategy switch with an open position). Every alert is the exact message the admin
// copies from Admin → TradingView Webhook & Routes, with TradingView placeholders resolved, posted to the real webhook
// handler; the worker runs the real job loop against the Paper simulator. No Live transport may be
// reached (the Live seam throws) and nothing calls an exchange.
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addLighterInstrument, ExchangePriceCache, installLiveTestSeam, LighterQuoteWriter, schema, writeMarketFixture } from '@trendpilot/db';
import { Decimal, tradingViewAlertTemplate, tvTime, type SignalGenerator } from '@trendpilot/domain';
import * as webhook from '@/app/v1/webhooks/tradingview/[ingressToken]/route';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as blockById from '@/app/v1/me/order-blocks/[id]/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as packagesApi from '@/app/v1/admin/strategy-packages/route';
import * as versionsApi from '@/app/v1/admin/strategy-packages/[id]/versions/route';
import * as publishApi from '@/app/v1/admin/strategy-versions/[id]/publish/route';
import * as routesApi from '@/app/v1/admin/signal-routes/route';
import * as lighterTarget from '@/app/v1/admin/signal-routes/[id]/lighter-target/route';
import * as instrumentPatch from '@/app/v1/admin/instruments/[id]/route';
import * as adminEvents from '@/app/v1/admin/signal-events/route';
import * as signalsApi from '@/app/v1/me/signals/route';
import * as tradeApi from '@/app/v1/me/trades/[id]/route';
import { setTestClock } from '@/server/clock';
import { BTC, ETH, blockBody, call, direct, resetAndSeed, signIn, teardown, TEST_VERSION, userId, USERS, VERSION } from '../helpers';
import { ALL_DAYS, clock, cookies, drain, M15, n, plus, publishVersion, reconciled, stopOf, tick } from '../paperReplay';

const A = USERS.investorA.email;
const B = USERS.investorB.email;
const B1 = new Date('2026-11-08T09:15:00Z');
const barN = (k: number) => new Date(B1.getTime() + k * M15);
const closeOf = (bar: Date) => new Date(bar.getTime() + M15);
type Flip = 'BULLISH_FLIP' | 'BEARISH_FLIP';

/** Common version fields (Supertrend's PAPER_TEMPLATE without ATR). */
const COMMON = { timeframe: '15m', permittedDirections: 'BOTH', emaFilter: 'OFF', oppositePolicy: 'KEEP_OPEN', signalMaxAgeSeconds: 120, maxPriceDeviationPct: '0.5' };
const HULL = { hullVariation: 'HMA', hullSource: 'close', hullLength: 55, hullLengthMultiplier: '1' };

/* ───────────────────────── TradingView: the copied template, placeholders resolved ───────────────────────── */

const fill = (t: string, values: Record<string, string>) => Object.entries(values).reduce((s, [k, v]) => s.split(`{{${k}}}`).join(v), t);

/** What TradingView sends for an alert message from Admin → TradingView Webhook & Routes on a MEXC:<symbol> 15m chart. */
function rendered(action: Flip, bar: Date, strategy: { id: string; signalGenerator: SignalGenerator } | null, o: { symbol?: string; price?: string } = {}) {
  return fill(tradingViewAlertTemplate(action, strategy), {
    exchange: 'MEXC',
    ticker: o.symbol ?? 'BTCUSDT.P',
    interval: '15',
    time: tvTime(bar),
    timenow: tvTime(plus(closeOf(bar), 1)),
    close: o.price ?? '65000.5'
  });
}

async function post(raw: string): Promise<{ status: number; body: any }> {
  const token = process.env.DEV_INGRESS_TOKEN!;
  const res = await webhook.POST(new Request(`http://localhost/v1/webhooks/tradingview/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw }), {
    params: Promise.resolve({ ingressToken: token })
  });
  return { status: res.status, body: await res.json() };
}

const supertrendAlert = (action: Flip, bar: Date, o: { symbol?: string } = {}) => post(rendered(action, bar, null, o));
const hullAlert = (action: Flip, bar: Date, pkgId: string, o: { symbol?: string } = {}) => post(rendered(action, bar, { id: pkgId, signalGenerator: 'HULL_SUITE' }, o));

/* ───────────────────────── Admin and investor setup through the real API ───────────────────────── */

async function fresh(bar = B1) {
  await resetAndSeed();
  clock.now = plus(closeOf(bar), 3);
  setTestClock(() => clock.now);
  cookies.a = await signIn(A);
  cookies.b = await signIn(B);
  cookies.admin = await signIn(USERS.admin.email);
}

/** A Hull Suite package with one published version per spec (the last is the current one). */
async function hullPackage(name: string, specs: Record<string, unknown>[], instrumentIds: string[] = [BTC]) {
  const p = await call(packagesApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { name, signalGenerator: 'HULL_SUITE' } });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const versionIds: string[] = [];
  for (const spec of specs) {
    const d = await call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: p.body.id }, body: { ...COMMON, ...HULL, instrumentIds, ...spec } });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: d.body.id }, ifMatch: d.body.revision });
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    versionIds.push(pub.body.id);
  }
  return { pkgId: p.body.id as string, versionId: versionIds.at(-1)!, versionIds };
}

async function route(packageId: string, action: Flip, o: { symbol?: string; instrumentId?: string } = {}) {
  return call(routesApi.POST, {
    method: 'POST',
    path: '/x',
    cookie: cookies.admin,
    body: { name: `${o.symbol ?? 'BTCUSDT.P'} 15m ${action} ${packageId.slice(0, 6)}`, sourceExchange: 'MEXC', sourceSymbol: o.symbol ?? 'BTCUSDT.P', interval: '15', action, kind: 'ACTIONABLE', instrumentId: o.instrumentId ?? BTC, packageId, maxSignalAgeSeconds: 120, clockToleranceSeconds: 5 }
  });
}
async function flipRoutes(packageId: string) {
  const ids: Record<Flip, string> = { BULLISH_FLIP: '', BEARISH_FLIP: '' };
  for (const a of ['BULLISH_FLIP', 'BEARISH_FLIP'] as const) {
    const r = await route(packageId, a);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    ids[a] = r.body.id;
  }
  return ids;
}

async function makeBlock(who: 'a' | 'b', strategyVersionId: string, o: Record<string, unknown> = {}, instrumentId = BTC) {
  const defaults = who === 'a' ? { orderCostUsdt: '100', leverage: 10 } : { orderCostUsdt: '50', leverage: 5, stop: { type: 'PERCENT', value: '3', basis: 'LAST' } };
  const c = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body: blockBody({ instrumentId, strategyVersionId, weekdays: ALL_DAYS, ...defaults, ...o }) });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const r = await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: c.body.id }, ifMatch: c.body.revision });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; revision: number; strategyVersionId: string };
}

const marketFixture = (bar: Date, trend: 'UP' | 'DOWN' = 'UP') => writeMarketFixture(direct.db, { instrumentId: BTC, interval: '15', endBarOpen: bar, count: 260, endClose: '65000', trend, quoteAt: clock.now });

/** Moves the clock to the close of `bar` (+3 s) with a fresh BTC quote, and lets the tick run. */
async function atCloseOf(bar: Date, o: { mid?: string; liquidity?: string } = {}) {
  clock.now = plus(closeOf(bar), 3);
  await tick(o.mid ?? '65000', { at: clock.now, liquidity: o.liquidity });
  await drain();
}

const decisions = (eventId: string, step: 'ENTRY_SCREEN_V1' | 'ENTRY_V1' | 'EXIT_V1') =>
  direct.db.select().from(schema.signalDecisions).where(and(eq(schema.signalDecisions.eventId, eventId), eq(schema.signalDecisions.step, step)));
const positionsOf = async (email: string, instrumentId = BTC) =>
  direct.db
    .select()
    .from(schema.positions)
    .where(and(eq(schema.positions.ownerId, await userId(email)), eq(schema.positions.instrumentId, instrumentId)))
    .orderBy(schema.positions.openedAt, schema.positions.createdAt);
const eventById = async (id: string) => (await direct.db.select().from(schema.signalEvents).where(eq(schema.signalEvents.id, id)))[0]!;
const rows = async (q: ReturnType<typeof sql>) => Number(((await direct.db.execute(q)).rows[0] as { n: string }).n);

beforeAll(() => {
  installLiveTestSeam({
    requesterFor: () => {
      throw new Error('Live transport reached from a Hull Suite Paper test');
    },
    bitunixRequesterFor: () => {
      throw new Error('Live transport reached from a Hull Suite Paper test');
    },
    transportEnabled: true
  });
});

afterAll(async () => {
  installLiveTestSeam(null);
  setTestClock(null);
  await teardown();
});

/* ═════════════════════════ 1. Admin configuration ═════════════════════════ */

describe('admin: Hull Suite strategy packages and versions', () => {
  let hull: { pkgId: string; versionId: string };

  beforeAll(async () => {
    await fresh();
  }, 120_000);

  it('migration 0040 keeps every existing package, version and route Supertrend, unchanged', async () => {
    const [v] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, VERSION));
    expect(v).toMatchObject({ signalGenerator: 'SUPERTREND', atrLength: 10, hullVariation: null, hullLength: null, hullUseHtf: null });
    expect(Number(v!.atrFactor)).toBe(3);
    expect(v!.publishedAt).not.toBeNull();
    const pkgs = await direct.db.select().from(schema.strategyPackages);
    expect(pkgs.every((p) => p.signalGenerator === 'SUPERTREND')).toBe(true);
    const routes = await direct.db.select().from(schema.signalRoutes);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.every((r) => r.signalGenerator === 'SUPERTREND')).toBe(true);
  });

  it('a package created without a generator is Supertrend (existing API callers unchanged)', async () => {
    const r = await call(packagesApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { name: 'Legacy-call package' } });
    expect(r.status).toBe(201);
    expect(r.body.signalGenerator).toBe('SUPERTREND');
  });

  it('a Hull package refuses Supertrend inputs and higher-timeframe Hull, and records the TradingView settings', async () => {
    const p = await call(packagesApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { name: 'Hull 55 swing', signalGenerator: 'HULL_SUITE' } });
    expect(p.status).toBe(201);
    const draft = (body: Record<string, unknown>) => call(versionsApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: p.body.id }, body });
    const atr = await draft({ ...COMMON, atrLength: 10, atrFactor: '3', instrumentIds: [BTC] });
    expect(atr.status).toBe(400);
    const htf = await draft({ ...COMMON, ...HULL, hullUseHigherTimeframe: true, instrumentIds: [BTC] });
    expect(htf.status).toBe(400);
    expect(JSON.stringify(htf.body)).toMatch(/Higher-timeframe Hull/);
    const tooShort = await draft({ ...COMMON, ...HULL, hullLength: 2, hullLengthMultiplier: '0.5', instrumentIds: [BTC] });
    expect(tooShort.status).toBe(400);

    const ok = await draft({ ...COMMON, hullVariation: 'EHMA', hullSource: 'hl2', hullLength: 55, hullLengthMultiplier: '1.5', instrumentIds: [BTC] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const pub = await call(publishApi.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: ok.body.id }, ifMatch: ok.body.revision });
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({
      signalGenerator: 'HULL_SUITE',
      timeframe: '15m',
      atrLength: null,
      atrFactor: null,
      hull: { variation: 'EHMA', source: 'hl2', length: 55, lengthMultiplier: '1.5', effectiveLength: 82, useHigherTimeframe: false },
      status: 'PUBLISHED'
    });
    hull = { pkgId: p.body.id, versionId: pub.body.id };
    const audit = await direct.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'ADMIN_STRATEGY_PACKAGE_CREATE')).orderBy(desc(schema.auditEvents.createdAt)).limit(1);
    expect(audit[0]!.after).toMatchObject({ signalGenerator: 'HULL_SUITE' });
  });

  it('the generator is fixed and a published Hull version is immutable (database triggers)', async () => {
    await expect(direct.db.update(schema.strategyPackages).set({ signalGenerator: 'SUPERTREND' }).where(eq(schema.strategyPackages.id, hull.pkgId))).rejects.toThrow();
    await expect(direct.db.update(schema.strategyVersions).set({ hullLength: 60 }).where(eq(schema.strategyVersions.id, hull.versionId))).rejects.toThrow();
    // Renaming keeps the generator.
    const [pkg] = await direct.db.select().from(schema.strategyPackages).where(eq(schema.strategyPackages.id, hull.pkgId));
    expect(pkg!.signalGenerator).toBe('HULL_SUITE');
  });

  it('the Supertrend alert message is byte-for-byte the original; the Hull message adds its strategy_id', () => {
    expect(tradingViewAlertTemplate('BULLISH_FLIP')).toBe(`{
  "action": "BULLISH_FLIP",
  "source_exchange": "{{exchange}}",
  "source_symbol": "{{ticker}}",
  "interval": "{{interval}}",
  "bar_open_utc": "{{time}}",
  "alert_fired_utc": "{{timenow}}",
  "reference_price": "{{close}}"
}`);
    const t = tradingViewAlertTemplate('BEARISH_FLIP', { id: hull.pkgId, signalGenerator: 'HULL_SUITE' });
    expect(JSON.parse(fill(t, { exchange: 'MEXC', ticker: 'BTCUSDT.P', interval: '15', time: 'x', timenow: 'y', close: '1' }))).toMatchObject({
      action: 'BEARISH_FLIP',
      strategy_id: hull.pkgId,
      signal_generator: 'HULL_SUITE'
    });
  });

  it('routes: Hull may share a Supertrend chart, interval and action; an ambiguous route is refused', async () => {
    // The fixture Supertrend routes already use MEXC:BTCUSDT.P 15m for every action.
    const bull = await route(hull.pkgId, 'BULLISH_FLIP');
    expect(bull.status, JSON.stringify(bull.body)).toBe(201);
    const again = await route(hull.pkgId, 'BULLISH_FLIP'); // same strategy, same tuple
    expect(again.status).toBe(409);
    // A second Supertrend lineage on the same tuple: its alerts carry no strategy_id, so it is ambiguous.
    const testPkg = (await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, TEST_VERSION)))[0]!.packageId;
    const secondSupertrend = await route(testPkg, 'BULLISH_FLIP');
    expect(secondSupertrend.status).toBe(409);
    expect(secondSupertrend.body.message).toMatch(/unambiguous/);
    const list = (await call(routesApi.GET, { path: '/x', cookie: cookies.admin })).body.items;
    expect(list.find((r: any) => r.id === bull.body.id).package).toMatchObject({ id: hull.pkgId, signalGenerator: 'HULL_SUITE' });
    expect(list.filter((r: any) => r.package.signalGenerator === 'SUPERTREND').length).toBe(4);
  });
});

/* ═════════════════════════ 2. Same chart, two indicators: routing, dedup, rejections ═════════════════════════ */

describe('Supertrend and Hull on the same symbol, timeframe and direction', () => {
  let hull: { pkgId: string; versionId: string };
  let lighterBtc: string;
  const blk: Record<string, { id: string; revision: number }> = {};
  const ev: Record<string, string> = {};
  const cache = new ExchangePriceCache();
  let writer: LighterQuoteWriter;

  /** Lighter BTC (market 1) public quote, so the Lighter Paper block has its own exchange price. */
  async function lighterPrice(mid: string, at = clock.now) {
    const m = new Decimal(mid);
    writer.onStats({ marketId: '1', mark: m.toFixed(), index: m.toFixed(), last: m.toFixed(), exchangeTimeMs: at.getTime(), receivedAt: at, snapshot: false });
    writer.onTicker({ marketId: '1', bid: m.minus('0.5').toFixed(), ask: m.plus('0.5').toFixed(), exchangeTimeMs: at.getTime(), nonce: at.getTime(), receivedAt: at, snapshot: false });
    expect(await writer.onUpdate('1', at)).toBe('WRITTEN');
  }

  beforeAll(async () => {
    await fresh();
    const adminId = await userId(USERS.admin.email);
    lighterBtc = (await addLighterInstrument(direct.db, adminId, 'BTC')).instrument.id;
    const inst = (await direct.db.select().from(schema.instruments).where(eq(schema.instruments.id, lighterBtc)))[0]!;
    expect((await call(instrumentPatch.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.admin, params: { id: lighterBtc }, body: { status: 'PUBLISHED' }, ifMatch: inst.revision })).status).toBe(200);
    hull = await hullPackage('Hull 55 BTC', [{}], [BTC, ETH, lighterBtc]);
    const ids = await flipRoutes(hull.pkgId);
    // Separate execution exchange: the Hull routes also deliver to Lighter BTC (explicit target).
    for (const id of Object.values(ids)) expect((await call(lighterTarget.PUT, { method: 'PUT', path: '/x', cookie: cookies.admin, params: { id }, body: { instrumentId: lighterBtc, enabled: true } })).status).toBe(200);
    // A Hull-only chart (no Supertrend route): MEXC:ETHUSDT.P.
    expect((await route(hull.pkgId, 'BULLISH_FLIP', { symbol: 'ETHUSDT.P', instrumentId: ETH })).status).toBe(201);
    writer = new LighterQuoteWriter(direct.db, cache, { minIntervalMs: 0 });
    await writer.refresh();

    blk.aMexc = await makeBlock('a', VERSION); // Supertrend (fixture), MEXC BTC
    blk.bMexc = await makeBlock('b', hull.versionId); // Hull, MEXC BTC
    blk.aLighter = await makeBlock('a', hull.versionId, {}, lighterBtc); // Hull, Lighter BTC Paper
    blk.bEth = await makeBlock('b', hull.versionId, {}, ETH); // Hull, another contract
    await marketFixture(B1);
    await lighterPrice('65000');
  }, 180_000);

  it('the generated Supertrend and Hull messages for the same bar and direction are separate accepted events', async () => {
    const st = await supertrendAlert('BULLISH_FLIP', B1);
    const hu = await hullAlert('BULLISH_FLIP', B1, hull.pkgId);
    expect(st).toMatchObject({ status: 202, body: { status: 'accepted', disposition: 'DISPATCH' } });
    expect(hu).toMatchObject({ status: 202, body: { status: 'accepted', disposition: 'DISPATCH' } });
    ev.st = st.body.eventId;
    ev.hull = hu.body.eventId;
    const s = await eventById(ev.st!);
    const h = await eventById(ev.hull!);
    expect(s).toMatchObject({ signalGenerator: 'SUPERTREND', streamKey: 'MEXC|BTCUSDT.P|15', instrumentId: BTC, targetInstrumentIds: [] });
    expect(h).toMatchObject({ signalGenerator: 'HULL_SUITE', packageId: hull.pkgId, streamKey: `MEXC|BTCUSDT.P|15|HULL_SUITE|${hull.pkgId}`, instrumentId: BTC, targetInstrumentIds: [lighterBtc] });
    expect(s.routeId).not.toBe(h.routeId);
    expect(s.packageId).not.toBe(h.packageId);
  });

  it('each alert reaches only its own strategy’s order blocks, on each block’s own exchange', async () => {
    await drain();
    const stScreen = await decisions(ev.st!, 'ENTRY_SCREEN_V1');
    expect(stScreen.map((d) => d.orderBlockId)).toEqual([blk.aMexc!.id]);
    const hullScreen = await decisions(ev.hull!, 'ENTRY_SCREEN_V1');
    expect(hullScreen.map((d) => d.orderBlockId).sort()).toEqual([blk.bMexc!.id, blk.aLighter!.id].sort());
    expect(hullScreen.map((d) => d.orderBlockId)).not.toContain(blk.bEth!.id); // ETH block: another contract

    const [aLong] = await positionsOf(A);
    const [bLong] = await positionsOf(B);
    const [aLighterLong] = await positionsOf(A, lighterBtc);
    expect(aLong).toMatchObject({ side: 'LONG', status: 'OPEN', strategyVersionId: VERSION, mode: 'PAPER' });
    expect(bLong).toMatchObject({ side: 'LONG', status: 'OPEN', strategyVersionId: hull.versionId, protectionStatus: 'PROTECTED' });
    expect(aLighterLong).toMatchObject({ side: 'LONG', status: 'OPEN', strategyVersionId: hull.versionId });
    // Separate Paper accounts per exchange: the Lighter position is not in A's MEXC account.
    expect(aLighterLong!.paperAccountId).not.toBe(aLong!.paperAccountId);
    expect(await positionsOf(B, ETH)).toHaveLength(0);
    // The Supertrend position's saved settings name its generator.
    expect((aLong!.settingsSnapshot as any).strategyVersion).toMatchObject({ signalGenerator: 'SUPERTREND' });
    expect((bLong!.settingsSnapshot as any).strategyVersion).toMatchObject({ signalGenerator: 'HULL_SUITE', packageId: hull.pkgId });
    expect(await reconciled()).toBe(true);
  });

  it('a duplicate Hull alert is answered 200 with the same event and creates no job or order', async () => {
    const before = { events: await rows(sql`SELECT count(*) AS n FROM signal_events`), jobs: await rows(sql`SELECT count(*) AS n FROM jobs`), intents: await rows(sql`SELECT count(*) AS n FROM order_intents`) };
    clock.now = plus(clock.now, 20);
    const dup = await hullAlert('BULLISH_FLIP', B1, hull.pkgId);
    expect(dup).toMatchObject({ status: 200, body: { status: 'duplicate', eventId: ev.hull } });
    expect((await supertrendAlert('BULLISH_FLIP', B1)).body).toMatchObject({ status: 'duplicate', eventId: ev.st });
    await drain();
    expect(await rows(sql`SELECT count(*) AS n FROM signal_events`)).toBe(before.events);
    expect(await rows(sql`SELECT count(*) AS n FROM jobs`)).toBe(before.jobs);
    expect(await rows(sql`SELECT count(*) AS n FROM order_intents`)).toBe(before.intents);
  });

  it('opposite flips of different indicators on one bar are both accepted; within one indicator the first wins', async () => {
    const bar = barN(1);
    await atCloseOf(bar);
    await lighterPrice('65000');
    const st = await supertrendAlert('BULLISH_FLIP', bar);
    const hu = await hullAlert('BEARISH_FLIP', bar, hull.pkgId);
    expect(st.status).toBe(202);
    expect(hu.status).toBe(202); // not CONFLICTING_SAME_BAR: another stream
    const conflict = await hullAlert('BULLISH_FLIP', bar, hull.pkgId);
    expect(conflict).toMatchObject({ status: 422, body: { reason: 'CONFLICTING_SAME_BAR' } });
    await drain();
    // KEEP_OPEN on both: the Hull bearish flip is held for the Hull positions and never touches A's Supertrend Long.
    const exits = await decisions(hu.body.eventId, 'EXIT_V1');
    expect(exits.map((d) => d.orderBlockId).sort()).toEqual([blk.bMexc!.id, blk.aLighter!.id].sort());
    expect(exits.every((d) => d.status === 'HELD' && d.reason === 'KEEP_OPEN')).toBe(true);
    expect((await positionsOf(A)).filter((p) => p.status === 'OPEN')).toHaveLength(1);
  });

  it('strategy mismatches and an unaddressed Hull alert are rejected with a reason; nothing is dispatched', async () => {
    const bar = barN(2);
    await atCloseOf(bar);
    const before = await rows(sql`SELECT count(*) AS n FROM signal_events`);
    const raw = (o: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(rendered('BULLISH_FLIP', bar, null)), ...o });

    const noId = await post(raw({ signal_generator: 'HULL_SUITE' }));
    expect(noId).toMatchObject({ status: 422, body: { reason: 'STRATEGY_ID_REQUIRED' } });
    const wrongGenerator = await post(raw({ strategy_id: hull.pkgId, signal_generator: 'SUPERTREND' }));
    expect(wrongGenerator).toMatchObject({ status: 422, body: { reason: 'STRATEGY_MISMATCH' } });
    expect(wrongGenerator.body.message).toMatch(/uses Hull Suite by InSilico/);
    const testPkg = (await direct.db.select().from(schema.strategyPackages).where(sql`${schema.strategyPackages.name} LIKE 'Test package%'`))[0]!.id;
    const otherStrategy = await post(raw({ strategy_id: testPkg }));
    expect(otherStrategy).toMatchObject({ status: 422, body: { reason: 'STRATEGY_MISMATCH' } });
    const unknown = await post(raw({ strategy_id: '00000000-0000-4000-8000-000000000000' }));
    expect(unknown).toMatchObject({ status: 422, body: { reason: 'ROUTE_NOT_FOUND' } });
    const malformed = await post(raw({ strategy_id: 'hull' }));
    expect(malformed).toMatchObject({ status: 400, body: { reason: 'MALFORMED' } });
    // A Hull-only chart: the original (Supertrend) message without strategy_id cannot reach the Hull route.
    const legacyOnHullChart = await supertrendAlert('BULLISH_FLIP', bar, { symbol: 'ETHUSDT.P' });
    expect(legacyOnHullChart).toMatchObject({ status: 422, body: { reason: 'STRATEGY_ID_REQUIRED' } });

    expect(await rows(sql`SELECT count(*) AS n FROM signal_events`)).toBe(before);
    const reasons = (await direct.db.select().from(schema.signalRejections)).map((r) => r.reason);
    expect(reasons).toEqual(expect.arrayContaining(['STRATEGY_ID_REQUIRED', 'STRATEGY_MISMATCH', 'ROUTE_NOT_FOUND']));
  });

  it('investors and operations see the generator and strategy version of each outcome and trade', async () => {
    const bOut = (await call(signalsApi.GET, { path: '/x', cookie: cookies.b })).body.items.find((o: any) => o.signal.eventId === ev.hull);
    expect(bOut).toMatchObject({ strategyVersion: 1, strategy: { packageId: hull.pkgId, name: 'Hull 55 BTC', signalGenerator: 'HULL_SUITE' } });
    const aOut = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === ev.st);
    expect(aOut.strategy).toMatchObject({ signalGenerator: 'SUPERTREND' });
    const [bLong] = await positionsOf(B);
    const t = (await call(tradeApi.GET, { path: '/x', cookie: cookies.b, params: { id: bLong!.id } })).body;
    expect(t.strategy).toMatchObject({ packageId: hull.pkgId, version: 1, signalGenerator: 'HULL_SUITE' });
    expect(t.signals[0]).toMatchObject({ role: 'OPEN', signalGenerator: 'HULL_SUITE' });
    const ops = (await call(adminEvents.GET, { path: '/x', cookie: cookies.admin })).body;
    const items = ops.events;
    expect(items.find((e: any) => e.id === ev.hull).strategy).toMatchObject({ signalGenerator: 'HULL_SUITE', name: 'Hull 55 BTC' });
  });
});

/* ═════════════════════════ 3. Optional EMA 200 filter ═════════════════════════ */

describe('EMA 200 filter on Hull versions', () => {
  it('EMA 200 on: a bullish Hull flip in a down trend is filtered; EMA off: it enters', async () => {
    await fresh();
    const withEma = await hullPackage('Hull EMA on', [{ emaFilter: 'EMA200' }]);
    const noEma = await hullPackage('Hull EMA off', [{ emaFilter: 'OFF' }]);
    await flipRoutes(withEma.pkgId);
    await flipRoutes(noEma.pkgId);
    const a = await makeBlock('a', withEma.versionId);
    const b = await makeBlock('b', noEma.versionId);
    await marketFixture(B1, 'DOWN'); // price below EMA 200
    const on = await hullAlert('BULLISH_FLIP', B1, withEma.pkgId);
    const off = await hullAlert('BULLISH_FLIP', B1, noEma.pkgId);
    expect([on.status, off.status]).toEqual([202, 202]);
    await drain();
    const [aEntry] = await decisions(on.body.eventId, 'ENTRY_V1');
    expect(aEntry).toMatchObject({ orderBlockId: a.id, status: 'SKIPPED', reason: 'EMA_FILTERED' });
    const [bEntry] = await decisions(off.body.eventId, 'ENTRY_V1');
    expect(bEntry).toMatchObject({ orderBlockId: b.id, status: 'ENTRY_APPROVED' });
    expect(await positionsOf(A)).toHaveLength(0);
    expect((await positionsOf(B))[0]).toMatchObject({ side: 'LONG', status: 'OPEN' });
  }, 120_000);
});

/* ═════════════════════════ 4. Close-on-signal, close-and-reverse, partial close ═════════════════════════ */

describe('opposite Hull signal follows the version’s configured behaviour', () => {
  it('CLOSE_AND_REVERSE reverses A; CLOSE_ONLY only closes B; KEEP_OPEN was shown above', async () => {
    await fresh();
    const rev = await hullPackage('Hull reverse', [{ oppositePolicy: 'CLOSE_AND_REVERSE' }]);
    const closeOnly = await hullPackage('Hull close only', [{ oppositePolicy: 'CLOSE_ONLY' }]);
    await flipRoutes(rev.pkgId);
    await flipRoutes(closeOnly.pkgId);
    await makeBlock('a', rev.versionId);
    await makeBlock('b', closeOnly.versionId);
    await marketFixture(B1);
    expect((await hullAlert('BULLISH_FLIP', B1, rev.pkgId)).status).toBe(202);
    expect((await hullAlert('BULLISH_FLIP', B1, closeOnly.pkgId)).status).toBe(202);
    await drain();
    const [aLong] = await positionsOf(A);
    const [bLong] = await positionsOf(B);
    expect([aLong!.side, bLong!.side]).toEqual(['LONG', 'LONG']);

    await atCloseOf(barN(1), { mid: '64900' });
    const ra = await hullAlert('BEARISH_FLIP', barN(1), rev.pkgId);
    const rb = await hullAlert('BEARISH_FLIP', barN(1), closeOnly.pkgId);
    expect([ra.status, rb.status]).toEqual([202, 202]);
    await drain();
    expect((await decisions(ra.body.eventId, 'EXIT_V1'))[0]).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE' });
    expect((await decisions(rb.body.eventId, 'EXIT_V1'))[0]).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'OPPOSITE_SIGNAL_CLOSE' });
    const [aOld, aShort] = await positionsOf(A);
    expect(aOld).toMatchObject({ id: aLong!.id, status: 'CLOSED', closeReason: 'REVERSAL_CLOSE' });
    expect(aShort).toMatchObject({ side: 'SHORT', status: 'OPEN', protectionStatus: 'PROTECTED', strategyVersionId: rev.versionId });
    const bAll = await positionsOf(B);
    expect(bAll).toHaveLength(1);
    expect(bAll[0]).toMatchObject({ status: 'CLOSED', closeReason: 'OPPOSITE_SIGNAL_CLOSE' });
    expect(await reconciled()).toBe(true);
  }, 120_000);

  it('a partial reversal close keeps the remainder protected and withholds the opposite entry', async () => {
    await fresh();
    const rev = await hullPackage('Hull reverse', [{ oppositePolicy: 'CLOSE_AND_REVERSE' }]);
    await flipRoutes(rev.pkgId);
    await makeBlock('a', rev.versionId);
    await marketFixture(B1);
    expect((await hullAlert('BULLISH_FLIP', B1, rev.pkgId)).status).toBe(202);
    await drain();
    await atCloseOf(barN(1), { mid: '64900', liquidity: '100' }); // only 100 contracts available
    expect((await hullAlert('BEARISH_FLIP', barN(1), rev.pkgId)).status).toBe(202);
    const r = await drain();
    expect(r.find((x) => x.close)?.close).toMatchObject({ state: 'EXPIRED', filled: '100', reversalQueued: true });
    expect(r.find((x) => x.reverse)?.reverse).toMatchObject({ outcome: 'WITHHELD', reason: 'REVERSAL_CLOSE_INCOMPLETE' });
    const all = await positionsOf(A);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ side: 'LONG', status: 'OPEN', protectionStatus: 'PROTECTED' });
    expect(n((await stopOf(all[0]!)).contracts)).toBe(n(all[0]!.contracts));
    expect(await reconciled()).toBe(true);
  }, 120_000);
});

/* ═════════════════════════ 5. Investor switches Supertrend → Hull with a position open ═════════════════════════ */

describe('an existing position keeps its strategy when the investor switches the block to Hull', () => {
  let hull: { pkgId: string; versionId: string };
  let stVersion: string;
  let block: { id: string; revision: number };
  let longId: string;

  beforeAll(async () => {
    await fresh();
    stVersion = await publishVersion({ oppositePolicy: 'CLOSE_AND_REVERSE' }); // Supertrend lineage v2
    hull = await hullPackage('Hull after switch', [{ oppositePolicy: 'CLOSE_AND_REVERSE' }]);
    await flipRoutes(hull.pkgId);
    block = await makeBlock('a', stVersion);
    await marketFixture(B1);
    expect((await supertrendAlert('BULLISH_FLIP', B1)).status).toBe(202);
    await drain();
    longId = (await positionsOf(A))[0]!.id;
  }, 120_000);

  it('the block switches to Hull without touching the open Supertrend position', async () => {
    const r = await call(blockById.PATCH, { method: 'PATCH', path: '/x', cookie: cookies.a, params: { id: block.id }, ifMatch: block.revision, body: { strategyVersionId: hull.versionId } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.strategyVersionId).toBe(hull.versionId);
    const [p] = await positionsOf(A);
    expect(p).toMatchObject({ id: longId, status: 'OPEN', strategyVersionId: stVersion });
  });

  it('Hull signals neither close the Supertrend position nor add to it (the pair is not flat)', async () => {
    await atCloseOf(barN(1));
    const bull = await hullAlert('BULLISH_FLIP', barN(1), hull.pkgId);
    expect(bull.status).toBe(202);
    await drain();
    expect((await decisions(bull.body.eventId, 'ENTRY_V1'))[0]).toMatchObject({ orderBlockId: block.id, status: 'SKIPPED', reason: 'POSITION_NOT_FLAT' });
    await atCloseOf(barN(2), { mid: '64950' });
    const bear = await hullAlert('BEARISH_FLIP', barN(2), hull.pkgId);
    expect(bear.status).toBe(202);
    await drain();
    expect(await decisions(bear.body.eventId, 'EXIT_V1')).toHaveLength(0); // not this position's strategy
    expect((await positionsOf(A)).map((p) => [p.id, p.status])).toEqual([[longId, 'OPEN']]);
  });

  it('the old Supertrend signal closes it under its saved policy but never opens a reversal under Hull', async () => {
    await atCloseOf(barN(3), { mid: '64900' });
    const st = await supertrendAlert('BEARISH_FLIP', barN(3));
    expect(st.status).toBe(202);
    const r = await drain();
    expect((await decisions(st.body.eventId, 'EXIT_V1'))[0]).toMatchObject({ status: 'EXIT_REQUESTED', reason: 'REVERSAL_CLOSE' });
    expect(r.find((x) => x.reverse)?.reverse).toMatchObject({ outcome: 'WITHHELD', reason: 'REVERSAL_STRATEGY_CHANGED' });
    const all = await positionsOf(A);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: longId, status: 'CLOSED', closeReason: 'REVERSAL_CLOSE', strategyVersionId: stVersion });
    const outcome = (await call(signalsApi.GET, { path: '/x', cookie: cookies.a })).body.items.find((o: any) => o.signal.eventId === st.body.eventId);
    expect(outcome).toBeUndefined(); // the block is no longer screened by Supertrend; only the exit decision exists
  });

  it('the next Hull flip opens a position under the Hull version', async () => {
    await atCloseOf(barN(4));
    expect((await hullAlert('BULLISH_FLIP', barN(4), hull.pkgId)).status).toBe(202);
    await drain();
    const open = (await positionsOf(A)).find((p) => p.status === 'OPEN');
    expect(open).toMatchObject({ side: 'LONG', strategyVersionId: hull.versionId });
    const t = (await call(tradeApi.GET, { path: '/x', cookie: cookies.a, params: { id: open!.id } })).body;
    expect(t.strategy).toMatchObject({ signalGenerator: 'HULL_SUITE', packageId: hull.pkgId });
    const old = (await call(tradeApi.GET, { path: '/x', cookie: cookies.a, params: { id: longId } })).body;
    expect(old.strategy).toMatchObject({ signalGenerator: 'SUPERTREND', version: 2 });
    expect(await reconciled()).toBe(true);
  });
});
