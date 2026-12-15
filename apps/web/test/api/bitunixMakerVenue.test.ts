// Bitunix maker operations (venue level, mocked exchange): exact Post Only payloads for the four
// Hedge-mode cases, the capability gate, tick checks, Post Only rejection in both forms (immediate
// cancel or API error), batch placement with per-child results (refused, uncertain), cancels by
// TrendPilot's client IDs only, order state / trades with roleType, and leg protection coverage.
import { describe, expect, it } from 'vitest';
import { BITUNIX_ORDER_PATHS, bitunixVenue, buildBitunixCancelOrders, buildBitunixLimitOrder, parseBitunixDepth, type BitunixContractSpec } from '@trendpilot/db';
import { MockBitunixMakerExchange } from '../bitunixMakerMock';

const BTC: BitunixContractSpec = { symbol: 'BTCUSDT', qtyStep: '0.0001', minQty: '0.0001', maxQty: '120', priceTick: '0.1', takerFeeRate: '0.0006' };
const ALL = { BITUNIX_OPEN_WITH_ATTACHED_STOP: 'VERIFIED', BITUNIX_HEDGE_CLOSE_BY_POSITION: 'VERIFIED', BITUNIX_POST_ONLY_ENTRY: 'VERIFIED', BITUNIX_ORDER_CANCEL: 'VERIFIED', BITUNIX_LIMIT_TP_COEXISTENCE: 'VERIFIED' } as const;
let seq = 0;
const cid = () => (++seq).toString(16).padStart(32, '0');

function setup(capabilities: Record<string, 'VERIFIED'> = ALL) {
  const x = new MockBitunixMakerExchange();
  x.usdt.available = '1000';
  x.setSettings('BTCUSDT', { longLeverage: 10, shortLeverage: 10 });
  const v = bitunixVenue({ requester: x, contractFor: async () => BTC, depth: x.depth, capabilities, confirm: { attempts: 3, delayMs: 0 }, sleep: async () => {} });
  const open = (side: 'LONG' | 'SHORT', price: string, contracts = '0.01', clientOrderId = cid()) =>
    v.maker!.placeLimit({ clientOrderId, instrumentId: 'btc', action: 'OPEN', positionSide: side, contracts, price, stop: { price: side === 'LONG' ? '63000' : '65000', basis: 'MARK' }, leverage: 10, marginMode: 'ISOLATED' });
  return { x, v, m: v.maker!, open };
}

describe('payloads (documented Hedge mapping, Post Only)', () => {
  it('builds open and close limits with effect POST_ONLY; close carries the positionId, open carries the stop', () => {
    expect(buildBitunixLimitOrder({ symbol: 'BTCUSDT', action: 'OPEN', positionSide: 'LONG', qty: '0.0100', price: '63999.90', clientId: 'a', stopPrice: '63000', stopType: 'MARK_PRICE' })).toEqual({ symbol: 'BTCUSDT', qty: '0.01', price: '63999.9', side: 'BUY', tradeSide: 'OPEN', orderType: 'LIMIT', effect: 'POST_ONLY', clientId: 'a', slPrice: '63000', slStopType: 'MARK_PRICE', slOrderType: 'MARKET' });
    expect(buildBitunixLimitOrder({ action: 'OPEN', positionSide: 'SHORT', qty: '0.01', price: '64000.1', clientId: 'b', stopPrice: '65000', stopType: 'LAST_PRICE' })).toMatchObject({ side: 'SELL', tradeSide: 'OPEN', effect: 'POST_ONLY' });
    expect(buildBitunixLimitOrder({ action: 'CLOSE', positionSide: 'LONG', qty: '0.01', price: '64640', clientId: 'c', positionId: '77' })).toEqual({ qty: '0.01', price: '64640', side: 'BUY', tradeSide: 'CLOSE', positionId: '77', orderType: 'LIMIT', effect: 'POST_ONLY', clientId: 'c' });
    expect(buildBitunixLimitOrder({ action: 'CLOSE', positionSide: 'SHORT', qty: '0.01', price: '63360', clientId: 'd', positionId: '78' })).toMatchObject({ side: 'SELL', tradeSide: 'CLOSE', positionId: '78' });
    expect(buildBitunixCancelOrders('BTCUSDT', ['a', 'b'])).toEqual({ symbol: 'BTCUSDT', orderList: [{ clientId: 'a' }, { clientId: 'b' }] });
  });

  it('the order transport allowlist adds batch_order and cancel_orders only (never cancel_all_orders)', () => {
    const ok = (p: string) => BITUNIX_ORDER_PATHS.some((r) => r.test(p));
    expect(ok('/api/v1/futures/trade/batch_order')).toBe(true);
    expect(ok('/api/v1/futures/trade/cancel_orders')).toBe(true);
    expect(ok('/api/v1/futures/trade/cancel_all_orders')).toBe(false);
    expect(ok('/api/v1/futures/trade/modify_order')).toBe(false);
    expect(ok('/api/v1/futures/trade/flash_close_position')).toBe(false);
  });

  it('parses the documented depth shape (numbers or strings) best-first; malformed levels fail the whole book', () => {
    const b = parseBitunixDepth({ code: 0, data: { asks: [[64000.5, 2], ['64000.1', '0.5']], bids: [['63999.5', '2'], [63999.9, 0.5], ['63990', '0']] } }, 'BTCUSDT', 5);
    expect(b).toMatchObject({ exchange: 'BITUNIX', receivedAtMs: 5, exchangeTimeMs: null });
    expect(b.bids.map((l) => l.price)).toEqual(['63999.9', '63999.5']);
    expect(b.asks.map((l) => l.price)).toEqual(['64000.1', '64000.5']);
    expect(() => parseBitunixDepth({ code: 0, data: { asks: [['x']], bids: [] } }, 'BTCUSDT', 1)).toThrow();
    expect(() => parseBitunixDepth({ code: 20015, msg: 'no', data: null }, 'BTCUSDT', 1)).toThrow(/code 20015/);
  });
});

describe('placement', () => {
  it('a resting entry limit is accepted, sent once with the stop; a repeat with the same client ID is looked up, not resent', async () => {
    const { x, open } = setup();
    const id = cid();
    expect(await open('LONG', '63999.9', '0.01', id)).toMatchObject({ status: 'ACCEPTED' });
    expect(x.limitPosts).toHaveLength(1);
    expect(x.limitPosts[0]).toMatchObject({ side: 'BUY', tradeSide: 'OPEN', orderType: 'LIMIT', effect: 'POST_ONLY', price: '63999.9', slPrice: '63000' });
    expect(await open('LONG', '63999.9', '0.01', id)).toMatchObject({ status: 'ACCEPTED' });
    expect(x.limitPosts).toHaveLength(1);
  });

  it('nothing is sent without the capabilities, off-tick, or with a stop on the wrong side of the limit', async () => {
    let t = setup({ BITUNIX_OPEN_WITH_ATTACHED_STOP: 'VERIFIED' });
    expect(await t.open('LONG', '63999.9')).toMatchObject({ status: 'REJECTED', reason: 'CAPABILITY_UNVERIFIED:BITUNIX_POST_ONLY_ENTRY' });
    t = setup();
    expect(await t.open('LONG', '63999.95')).toMatchObject({ status: 'REJECTED', reason: expect.stringMatching(/^PRICE_NOT_ON_TICK/) });
    expect(await t.m.placeLimit({ clientOrderId: cid(), instrumentId: 'btc', action: 'OPEN', positionSide: 'LONG', contracts: '0.01', price: '62000', stop: { price: '63000', basis: 'MARK' }, leverage: 10 })).toMatchObject({ status: 'REJECTED', reason: expect.stringMatching(/^STOP_PRICE_INVALID/) });
    t.x.mode = 'ONE_WAY';
    expect(await t.open('LONG', '63999.9')).toMatchObject({ status: 'REJECTED', reason: 'POSITION_MODE_MISMATCH:ONE_WAY' });
    expect(t.x.limitPosts).toHaveLength(0);
  });

  it('a Post Only order that would take liquidity is reported as a Post Only rejection in both forms', async () => {
    const { x, open } = setup();
    expect(await open('LONG', '64000.1')).toMatchObject({ status: 'REJECTED', reason: 'POST_ONLY_CANCELED', postOnly: true }); // accepted, cancelled at once
    x.postOnlyMode = 'ERROR';
    expect(await open('SHORT', '63999.9')).toMatchObject({ status: 'REJECTED', postOnly: true, reason: 'BITUNIX_30099' });
    expect(await open('LONG', '63999.9', '0.01')).toMatchObject({ status: 'ACCEPTED' }); // passive: fine
  });

  it('a timeout before acceptance is UNCERTAIN (never resent); after acceptance it is found by client ID', async () => {
    const { x, open } = setup();
    x.next = { timeout: 'BEFORE_ACCEPT' };
    expect(await open('LONG', '63999.9')).toMatchObject({ status: 'UNCERTAIN' });
    x.next = { timeout: 'AFTER_ACCEPT' };
    expect(await open('LONG', '63999.9')).toMatchObject({ status: 'ACCEPTED' });
    expect(x.limitPosts).toHaveLength(2);
  });
});

describe('batches, cancels, state, protection', () => {
  async function withLong() {
    const t = setup();
    const id = cid();
    await t.open('LONG', '63999.9', '0.05', id);
    t.x.fillResting(id, '0.05');
    return { ...t, leg: t.x.legOf('BTCUSDT', 'LONG')! };
  }

  it('batch: ≤ 5 per request; each child accepted, refused or uncertain on its own', async () => {
    const { x, m, leg } = await withLong();
    const ids = [cid(), cid(), cid(), cid()];
    x.nextBatch = { refuse: { [ids[1]!]: { code: 30013, msg: 'Exceeded the maximum order quantity' } } };
    const reqs = ids.map((clientOrderId, i) => ({ clientOrderId, instrumentId: 'btc', action: 'CLOSE' as const, positionSide: 'LONG' as const, contracts: '0.01', price: i === 2 ? '63999.9' : String(64500 + i * 100), positionRef: leg.positionId }));
    const res = await m.placeLimitBatch('btc', reqs);
    expect(res.map((r) => [r.clientOrderId === ids[0], r.result.status, 'reason' in r.result ? r.result.reason : null])).toEqual([
      [true, 'ACCEPTED', null],
      [false, 'REJECTED', 'BITUNIX_30013: Exceeded the maximum order quantity'],
      [false, 'REJECTED', 'POST_ONLY_CANCELED'], // at the bid: would take liquidity
      [false, 'ACCEPTED', null]
    ]);
    expect(x.batches).toHaveLength(1);
    expect((x.batches[0]!.orderList as unknown[]).length).toBe(4);
    expect(x.batches[0]!.orderList).toContainEqual(expect.objectContaining({ side: 'BUY', tradeSide: 'CLOSE', positionId: leg.positionId, effect: 'POST_ONLY' }));
    await expect(m.placeLimitBatch('btc', [...reqs, ...reqs].slice(0, 6))).rejects.toThrow(/exceeds 5/);
  });

  it('batch in doubt: accepted children are found by client ID, others stay UNCERTAIN', async () => {
    const { x, m, leg } = await withLong();
    const a = cid();
    x.nextBatch = { timeout: 'AFTER_ACCEPT' };
    const res = await m.placeLimitBatch('btc', [{ clientOrderId: a, instrumentId: 'btc', action: 'CLOSE', positionSide: 'LONG', contracts: '0.01', price: '64600', positionRef: leg.positionId }]);
    expect(res[0]!.result.status).toBe('ACCEPTED');
    x.nextBatch = { timeout: 'BEFORE_ACCEPT' };
    const res2 = await m.placeLimitBatch('btc', [{ clientOrderId: cid(), instrumentId: 'btc', action: 'CLOSE', positionSide: 'LONG', contracts: '0.01', price: '64700', positionRef: leg.positionId }]);
    expect(res2[0]!.result.status).toBe('UNCERTAIN');
  });

  it('cancel by client ID; the acknowledgement is not the outcome (state read decides); fills during cancel count', async () => {
    const { x, m, open } = setup();
    const id = cid();
    await open('LONG', '63999.9', '0.05', id);
    x.cancelMode = 'PENDING';
    x.fillDuringCancel = '0.02';
    expect(await m.cancelOrders('btc', [id])).toEqual([{ clientOrderId: id, accepted: true }]);
    expect(x.cancels[0]).toEqual({ symbol: 'BTCUSDT', orderList: [{ clientId: id }] });
    expect(await m.orderState(id, 'btc')).toMatchObject({ final: false, filledContracts: '0.02' });
    x.confirmCancel(id);
    const st = await m.orderState(id, 'btc');
    expect(st).toMatchObject({ final: true, status: 'PART_FILLED_CANCELED', filledContracts: '0.02' });
    const trades = await m.orderTrades(st!.orderId, 'btc');
    expect(trades).toMatchObject([{ qty: '0.02', price: '63999.9', roleType: 'MAKER' }]);
    expect(await m.cancelOrders('btc', [id])).toMatchObject([{ accepted: false, reason: expect.stringMatching(/20007/) }]);
  });

  it('leg protection: a whole-leg stop covers the leg; none (or not yet) covers nothing', async () => {
    const { x, m, open } = setup();
    x.stopOnlyWhenFull = true;
    const id = cid();
    await open('LONG', '63999.9', '0.05', id);
    expect(await m.legProtection('btc', 'LONG')).toBeNull();
    x.fillResting(id, '0.02');
    expect(await m.legProtection('btc', 'LONG')).toMatchObject({ legContracts: '0.02', stopContracts: '0', stopRef: null });
    x.fillResting(id, '0.03');
    expect(await m.legProtection('btc', 'LONG')).toMatchObject({ legContracts: '0.05', stopContracts: '0.05', triggerPrice: '63000', basis: 'MARK' });
  });
});
