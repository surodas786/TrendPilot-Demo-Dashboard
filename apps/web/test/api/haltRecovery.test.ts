// Daily Bitunix trading stops (production 20–27 Nov 2026): the Live guard halted a Bitunix
// connection whenever Bitunix's order detail / position list lagged its acceptance by more than the
// ~2 s confirmation window (UNCERTAIN_ORDER on 20, 22, 24, 27 Nov; PROTECTION_FAILURE on 26 Nov),
// although every one of those orders had filled with its stop. Each halt stayed until an
// administrator resumed it. These regressions run the real entry → submit → reconcile → sync flow
// against a mocked Bitunix exchange (no real order is sent).
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BitunixQuoteWriter,
  evaluateAndReserveEntry,
  ExchangePriceCache,
  haltConnectionEntries,
  installBitunixTestSeam,
  installLiveTestSeam,
  recoverAutomaticHalts,
  requestExit,
  resumeConnectionEntries,
  schema,
  syncBitunixConnection,
  type ConnectionRow
} from '@trendpilot/db';
import { Decimal } from '@trendpilot/domain';
import * as blocks from '@/app/v1/me/order-blocks/route';
import * as resume from '@/app/v1/me/order-blocks/[id]/resume/route';
import * as conn from '@/app/v1/me/exchange-connection/route';
import * as activate from '@/app/v1/me/live/activate/route';
import * as bitunixInstrument from '@/app/v1/admin/instruments/bitunix/route';
import * as approve from '@/app/v1/admin/live/connections/[id]/approve/route';
import * as adminHalt from '@/app/v1/admin/live/connections/[id]/halt/route';
import * as capabilities from '@/app/v1/admin/live/capabilities/route';
import * as contracts from '@/app/v1/admin/live/contracts/[id]/route';
import * as platform from '@/app/v1/admin/live/platform/route';
import { setTestClock } from '@/server/clock';
import { BTC, blockBody, call, direct, teardown, userId, USERS } from '../helpers';
import { MockBitunixExchange } from '../bitunixOrderMock';
import { MockMexc } from '../mexcMock';
import { ALL_DAYS, clock, cookies, deliver, drain, M15, openFromAlert, plus, publishVersion } from '../paperReplay';

const D = (v: Decimal.Value) => new Decimal(v);
const LIMITS = { maxOrderContracts: '1', maxOrderNotionalUsdt: '500', maxLeverage: 10, maxExposureUsdt: '1000' };
const exch: Record<string, MockBitunixExchange> = {};
const mexc = new MockMexc();
let idA: string;
let idB: string;
let bxInstrument: string;
let versionId: string;
const blockOf: Record<string, string> = {};
let bar = new Date('2026-11-08T09:15:00Z');
const cache = new ExchangePriceCache();

const exOf = (ownerId: string) => (exch[ownerId] ??= new MockBitunixExchange());
const connOf = async (ownerId: string, exchange = 'BITUNIX'): Promise<ConnectionRow> =>
  (await direct.db.select().from(schema.exchangeConnections).where(and(eq(schema.exchangeConnections.ownerId, ownerId), eq(schema.exchangeConnections.exchange, exchange))))[0]!;
const intents = async (ownerId: string) => direct.db.select().from(schema.orderIntents).where(eq(schema.orderIntents.ownerId, ownerId)).orderBy(desc(schema.orderIntents.createdAt));
const livePositions = async (ownerId: string) => direct.db.select().from(schema.positions).where(and(eq(schema.positions.ownerId, ownerId), eq(schema.positions.mode, 'LIVE'))).orderBy(desc(schema.positions.createdAt));
const audits = async (action: string, targetId: string) => direct.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, action), eq(schema.auditEvents.targetId, targetId)));
const sync = async (ownerId: string) => expect((await syncBitunixConnection(direct.db, (await connOf(ownerId)).id, exOf(ownerId))).ok).toBe(true);
const recover = () => recoverAutomaticHalts(direct.db, new Date());

async function bitunixQuote() {
  const at = clock.now;
  cache.putBook('BITUNIX', 'BTCUSDT', { bid: '63999.9', ask: '64000.1', last: '64000', exchangeTimeMs: at.getTime(), receivedAt: at });
  cache.putMark('BITUNIX', 'BTCUSDT', { mark: '64000', index: '64000', exchangeTimeMs: at.getTime(), receivedAt: at });
  const w = new BitunixQuoteWriter(direct.db, cache, { minIntervalMs: 0 });
  await w.refresh();
  expect(await w.onUpdate('BTCUSDT', at)).toBe('WRITTEN');
}

/** A new alert bar and fresh quote, then the real entry evaluation for each given investor's Bitunix block. */
async function signal(side: 'LONG' | 'SHORT', owners: string[]) {
  bar = new Date(bar.getTime() + M15);
  clock.now = plus(new Date(bar.getTime() + M15), 3);
  setTestClock(() => clock.now);
  expect(await deliver(side === 'LONG' ? 'BULLISH_FLIP' : 'BEARISH_FLIP', bar, '64000.0')).toBe(202);
  await drain(clock.now);
  await bitunixQuote();
  const [event] = await direct.db.select().from(schema.signalEvents).orderBy(desc(schema.signalEvents.receivedAt)).limit(1);
  const [version] = await direct.db.select().from(schema.strategyVersions).where(eq(schema.strategyVersions.id, versionId));
  const out: Record<string, { status: string; reason: string | null }> = {};
  for (const o of owners) {
    const [block] = await direct.db.select().from(schema.orderBlocks).where(eq(schema.orderBlocks.id, blockOf[o]!));
    out[o] = await direct.db.transaction((tx) => evaluateAndReserveEntry(tx, { event: event!, block: block!, version: version!, side, now: clock.now }));
  }
  return { event: event!, out };
}

async function closeAll(ownerId: string) {
  for (const p of (await livePositions(ownerId)).filter((q) => q.status === 'OPEN')) {
    await direct.db.transaction((tx) => requestExit(tx, { position: p, reason: 'MANUAL_CLOSE', now: clock.now }));
    await drain(clock.now);
  }
  expect((await livePositions(ownerId)).filter((q) => q.status === 'OPEN')).toHaveLength(0);
}

/** Retries move the test clock (job backoff runs on it); the exchange answers as configured. */
async function settle(seconds = 120) {
  clock.now = plus(clock.now, seconds);
  setTestClock(() => clock.now);
  await drain(clock.now);
}

beforeAll(async () => {
  await openFromAlert({ a: null, b: null });
  idA = await userId(USERS.investorA.email);
  idB = await userId(USERS.investorB.email);
  mexc.positionMode = 2;
  // The production confirmation budget is 8 × 500 ms per read; 2 reads here make the lag cheap to reproduce.
  installLiveTestSeam({ requesterFor: () => mexc, bitunixRequesterFor: (c) => exOf(c.ownerId), transportEnabled: true, confirm: { attempts: 2, delayMs: 0 } });
  installBitunixTestSeam({ requesterFor: (c) => exOf(c.ownerId) });
  for (const id of [idA, idB]) {
    exOf(id).usdt.available = '1000';
    exOf(id).setSettings('BTCUSDT', { longLeverage: 10, shortLeverage: 10 });
  }
  const added = await call(bitunixInstrument.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { symbol: 'BITUNIX:BTCUSDT.P' } });
  expect(added.status).toBe(200);
  bxInstrument = added.body.instrument.id;
  await direct.db.update(schema.instruments).set({ status: 'PUBLISHED', isFixture: false }).where(eq(schema.instruments.id, bxInstrument));
  versionId = await publishVersion({ instrumentIds: [BTC, bxInstrument] });
  expect((await call(contracts.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: bxInstrument }, body: { allowed: true } })).status).toBe(200);
  for (const c of ['OPEN_WITH_ATTACHED_STOP', 'REDUCE_ONLY_CLOSE', 'STOP_RESIZE_AFTER_PARTIAL_CLOSE', 'CANCEL_STOP', 'BITUNIX_OPEN_WITH_ATTACHED_STOP', 'BITUNIX_HEDGE_CLOSE_BY_POSITION'])
    expect((await call(capabilities.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { capability: c, state: 'PILOT_ACCEPTED', evidence: 'test: mocked exchange' } })).status).toBe(200);
  expect((await call(platform.POST, { method: 'POST', path: '/x', cookie: cookies.admin, body: { enabled: true, note: 'test' } })).status).toBe(200);
  // A also has a MEXC key (its own connection, never approved here).
  expect((await call(conn.PUT, { method: 'PUT', cookie: cookies.a, body: { accountRef: 'uid-1234', apiKey: 'mexc-key-12345678', secretKey: 'mexc-secret-12345678' } })).status).toBe(200);
  // Both investors: Bitunix connected, approved, activated, one ACTIVE Live block.
  for (const [who, id, key] of [['a', idA, 'bitunix-key-A-1111'], ['b', idB, 'bitunix-key-B-2222']] as const) {
    expect((await call(conn.PUT, { method: 'PUT', cookie: cookies[who], body: { exchange: 'BITUNIX', accountRef: `bx-${who}`, apiKey: key, secretKey: `${key}-secret` } })).body.connection).toMatchObject({ status: 'VERIFIED', positionMode: 'HEDGE' });
    expect((await call(approve.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: (await connOf(id)).id }, body: LIMITS })).status).toBe(200);
    expect((await call(activate.POST, { method: 'POST', path: '/v1/me/live/activate?exchange=BITUNIX', cookie: cookies[who] })).status).toBe(200);
    await sync(id);
    const created = await call(blocks.POST, { method: 'POST', path: '/x', cookie: cookies[who], body: blockBody({ instrumentId: bxInstrument, strategyVersionId: versionId, mode: 'LIVE', orderCostUsdt: '20', leverage: 10, weekdays: ALL_DAYS }) });
    expect(created.status).toBe(201);
    blockOf[id] = created.body.id;
    expect((await call(resume.POST, { method: 'POST', path: '/x', cookie: cookies[who], params: { id: created.body.id }, ifMatch: created.body.revision })).status).toBe(200);
  }
});
afterAll(async () => {
  installLiveTestSeam(null);
  installBitunixTestSeam(null);
  setTestClock(null);
  await teardown();
});

describe('root cause: Bitunix read-after-write lag no longer halts the account', () => {
  it('an accepted order reported final only after the confirmation window stays pending on its pair, is booked once, and the account is never halted', async () => {
    const x = exOf(idA);
    expect((await signal('LONG', [idA])).out[idA]).toMatchObject({ status: 'ENTRY_APPROVED' });
    const [intent] = await intents(idA);
    x.next = { detailPendingReads: 3 }; // > the 2 confirmation reads: the production failure
    await drain(clock.now);
    expect((await intents(idA))[0]).toMatchObject({ id: intent!.id, state: 'SUBMITTING' });
    expect(await connOf(idA)).toMatchObject({ entriesHalted: false, haltReason: null });
    expect(await audits('LIVE_ENTRIES_HALT', (await connOf(idA)).id)).toHaveLength(0);
    // Worker restart with the order unresolved: the next run reconciles by clientId, never resends.
    x.detailPending = 0;
    await settle();
    expect((await intents(idA)).find((i) => i.id === intent!.id)).toMatchObject({ state: 'FILLED' });
    expect(x.posts.filter((p) => p.clientId === intent!.clientOrderId)).toHaveLength(1);
    expect((await livePositions(idA))[0]).toMatchObject({ status: 'OPEN', protectionStatus: 'PROTECTED' });
    expect(await connOf(idA)).toMatchObject({ entriesHalted: false });
    await closeAll(idA);
  });

  it('a stop that is listed before its leg (26 Nov PROTECTION_FAILURE) is verified once the leg appears: no emergency close, no halt', async () => {
    const x = exOf(idB);
    expect((await signal('SHORT', [idB])).out[idB]).toMatchObject({ status: 'ENTRY_APPROVED' });
    x.next = { legHiddenReads: 3 };
    await drain(clock.now);
    const [p] = await livePositions(idB);
    expect(p).toMatchObject({ side: 'SHORT', status: 'OPEN', protectionStatus: 'PROTECTED' });
    expect((await intents(idB)).filter((i) => i.kind === 'CLOSE')).toHaveLength(0);
    expect(await connOf(idB)).toMatchObject({ entriesHalted: false });
    await closeAll(idB);
  });
});

describe('automatic recovery of a temporary halt', () => {
  it('a transmission in doubt halts with origin SYSTEM / AUTO; recovery waits for the order and a later sync, then lifts it; skipped signals are not replayed', async () => {
    const x = exOf(idA);
    const c0 = await connOf(idA);
    expect((await signal('LONG', [idA])).out[idA]).toMatchObject({ status: 'ENTRY_APPROVED' });
    const [intent] = await intents(idA);
    x.next = { timeout: 'BEFORE_ACCEPT' };
    await drain(clock.now);
    expect(await connOf(idA)).toMatchObject({ entriesHalted: true, haltReason: `UNCERTAIN_ORDER ${intent!.clientOrderId}`, haltOrigin: 'SYSTEM', haltRef: intent!.clientOrderId, haltRecovery: 'AUTO' });

    // Order unresolved: the halt stays, with the reason recorded for the Admin / Investor views.
    await sync(idA);
    let [r] = await recover();
    expect(r).toMatchObject({ connectionId: c0.id, outcome: 'WAITING', note: expect.stringContaining(intent!.clientOrderId) });
    expect((await connOf(idA)).haltRecoveryNote).toContain('SUBMITTING');

    // A signal during the halt is skipped — the other investor is unaffected. The in-doubt order is
    // still unresolved on this contract (it is never resent, only settled from Bitunix's records), so
    // the skip names that first.
    const during = await signal('SHORT', [idA, idB]);
    expect(during.out[idA]).toMatchObject({ status: 'SKIPPED', reason: 'ORDER_UNCERTAIN' });
    expect(during.out[idB]).toMatchObject({ status: 'ENTRY_APPROVED' });
    await drain(clock.now);
    await closeAll(idB);

    // Bitunix never received it. An entry is never resent on Bitunix (it accepts repeated client IDs,
    // 7 Dec 2026): the job waits (bounded), hands over, and the private sync settles it from Bitunix's
    // records as not at the venue, releasing its reservation once.
    for (let m = 0; m < 17; m++) await settle(60);
    await sync(idA);
    expect((await intents(idA)).find((i) => i.id === intent!.id)).toMatchObject({ state: 'EXPIRED' });
    // Still halted until a sync after the halt confirms the account.
    const synced = (await connOf(idA)).lastSyncOkAt!;
    expect(synced.getTime()).toBeGreaterThan(0);
    await sync(idA);
    [r] = await recover();
    expect(r).toMatchObject({ connectionId: c0.id, outcome: 'RECOVERED' });
    const c1 = await connOf(idA);
    expect(c1).toMatchObject({ entriesHalted: false, haltReason: null, haltOrigin: null, haltRecovery: null });
    expect(c1.lastHalt).toMatchObject({ origin: 'SYSTEM', reason: `UNCERTAIN_ORDER ${intent!.clientOrderId}`, resumedBy: 'AUTO' });
    expect(await audits('LIVE_ENTRIES_AUTO_RESUME', c0.id)).toHaveLength(1);
    expect(x.posts.filter((p) => p.clientId === intent!.clientOrderId)).toHaveLength(1);
    // The signal skipped during the halt is not replayed as a fresh trade.
    const afterIntents = (await intents(idA)).filter((i) => i.eventId === during.event.id);
    expect(afterIntents).toHaveLength(0);
    expect(await recover()).toEqual([]); // idempotent
    // The next signal trades normally.
    expect((await signal('LONG', [idA])).out[idA]).toMatchObject({ status: 'ENTRY_APPROVED' });
    await drain(clock.now);
    await closeAll(idA);
  });

  it('an operator halt is never lifted automatically, and it replaces an AUTO halt that is in place', async () => {
    const c = await connOf(idA);
    await haltConnectionEntries(direct.db, idA, 'UNCERTAIN_ORDER 0123456789abcdef0123456789abcdef', null, 'test', 'BITUNIX');
    expect(await connOf(idA)).toMatchObject({ haltRecovery: 'AUTO', haltOrigin: 'SYSTEM' });
    const halted = await call(adminHalt.POST, { method: 'POST', path: '/x', cookie: cookies.admin, params: { id: c.id }, body: { reason: 'manual review' } });
    expect(halted.status).toBe(200);
    expect(halted.body.connection).toMatchObject({ entriesHalted: true, haltReason: 'OPERATOR manual review', halt: { origin: 'OPERATOR', recovery: 'MANUAL', kind: 'OPERATOR' } });
    await sync(idA);
    expect(await recover()).toEqual([]);
    expect(await connOf(idA)).toMatchObject({ entriesHalted: true, haltOrigin: 'OPERATOR', haltRecovery: 'MANUAL' });
    // The operator resumes with a note; the ended halt stays visible.
    const resumed = await resumeConnectionEntries(direct.db, (await userId(USERS.admin.email)), c.id, 'reviewed');
    expect(resumed).toMatchObject({ entriesHalted: false, haltOrigin: null });
    expect(resumed.lastHalt).toMatchObject({ origin: 'OPERATOR', resumedBy: 'OPERATOR', note: 'reviewed' });
  });

  it('a protection failure with no stop found at the exchange stays MANUAL with its evidence', async () => {
    const x = exOf(idA);
    expect((await signal('LONG', [idA])).out[idA]).toMatchObject({ status: 'ENTRY_APPROVED' });
    x.next = { attachStop: 'NO' };
    await drain(clock.now);
    await settle();
    const c = await connOf(idA);
    expect(c).toMatchObject({ entriesHalted: true, haltOrigin: 'SYSTEM', haltReason: expect.stringMatching(/^PROTECTION_FAILURE /) });
    await sync(idA);
    const [r] = await recover();
    expect(r).toMatchObject({ outcome: 'MANUAL', note: expect.stringContaining('No stop was found at Bitunix') });
    expect(await connOf(idA)).toMatchObject({ entriesHalted: true, haltRecovery: 'MANUAL' });
    await resumeConnectionEntries(direct.db, await userId(USERS.admin.email), c.id, 'stop failure reviewed');
  });
});

describe('investor and exchange isolation', () => {
  it('a MEXC drift halt (DRIFT UNKNOWN_EXPOSURE XAU_USDT) touches only the MEXC connection: the same investor’s Bitunix block stays eligible', async () => {
    await haltConnectionEntries(direct.db, idA, 'DRIFT UNKNOWN_EXPOSURE XAU_USDT', null, 'live-sync', 'MEXC');
    expect(await connOf(idA, 'MEXC')).toMatchObject({ entriesHalted: true, haltOrigin: 'SYSTEM', haltRecovery: 'AUTO' });
    expect(await connOf(idA)).toMatchObject({ entriesHalted: false });
    const { out } = await signal('SHORT', [idA, idB]);
    expect(out[idA]).toMatchObject({ status: 'ENTRY_APPROVED' });
    expect(out[idB]).toMatchObject({ status: 'ENTRY_APPROVED' });
    await drain(clock.now);
    expect((await livePositions(idA)).filter((p) => p.status === 'OPEN')).toHaveLength(1);
    await closeAll(idA);
    await closeAll(idB);
    // The Bitunix recovery check never looks at, or lifts, the MEXC halt (no MEXC sync after it).
    for (const r of await recover()) expect(r.exchange).toBe('MEXC');
    expect(await connOf(idA, 'MEXC')).toMatchObject({ entriesHalted: true });
  });

  it('an investor whose session expired keeps trading: the worker never depends on a login', async () => {
    await direct.db.update(schema.sessions).set({ expiresAt: new Date('2000-01-01T00:00:00Z'), revokedAt: new Date() }).where(eq(schema.sessions.userId, idB));
    const { out } = await signal('LONG', [idB]);
    expect(out[idB]).toMatchObject({ status: 'ENTRY_APPROVED' });
    await drain(clock.now);
    expect((await livePositions(idB))[0]).toMatchObject({ status: 'OPEN', protectionStatus: 'PROTECTED' });
    await closeAll(idB);
    expect(D((await connOf(idB)).revision).gt(0)).toBe(true);
  });
});
