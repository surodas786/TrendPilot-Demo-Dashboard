// Stateful mock of Bitunix maker execution on top of the order mock: a per-symbol order book
// (market/depth), resting Post Only LIMIT orders (open and Hedge close by positionId) that fill only
// when the test says so, batch_order (≤ 5, per-child success / failure), cancel_orders (immediate or
// pending until confirmed, with fills during cancellation), and trade roleType (MAKER for resting
// fills, TAKER for market orders). Faults: Post Only crossing → immediate CANCELED or an API error;
// a missing attached stop on partial fills; batch children refused; uncertain batches.
import { Decimal, type OrderBook } from '@trendpilot/domain';
import { BitunixPrivateError } from '@trendpilot/db';
import { MockBitunixExchange, type MockOrder } from './bitunixOrderMock';

const D = (v: Decimal.Value) => new Decimal(v);

export interface RestingOrder extends MockOrder {
  effect: string;
  cancelRequested?: boolean;
}

export class MockBitunixMakerExchange extends MockBitunixExchange {
  books: Record<string, { bids: [string, string][]; asks: [string, string][] }> = {
    BTCUSDT: {
      bids: [
        ['63999.9', '0.5'],
        ['63999.5', '2']
      ],
      asks: [
        ['64000.1', '0.5'],
        ['64000.5', '2']
      ]
    }
  };
  /** Book reads fail (network) this many times. */
  bookFailures = 0;
  /** How a crossing Post Only order is refused: accepted then CANCELED (default) or an API error. */
  postOnlyMode: 'CANCEL' | 'ERROR' = 'CANCEL';
  /** Cancel requests: final at once, or pending until confirmCancel(). */
  cancelMode: 'IMMEDIATE' | 'PENDING' = 'IMMEDIATE';
  /** Quantity that fills while a cancel is being processed (applied on the next cancel). */
  fillDuringCancel: string | null = null;
  /** The attached stop is not created for a partial fill of a resting limit (only when fully filled). */
  stopOnlyWhenFull = false;
  /** Next batch: client IDs refused, or the whole request times out (children accepted or not). */
  nextBatch: { refuse?: Record<string, { code: number; msg: string }>; timeout?: 'BEFORE_ACCEPT' | 'AFTER_ACCEPT' } = {};
  limitPosts: Record<string, unknown>[] = [];
  batches: Record<string, unknown>[] = [];
  cancels: Record<string, unknown>[] = [];
  resting = new Map<string, RestingOrder>(); // by clientId
  /** While true, get_order_detail by client ID answers "not found" (20007) for resting orders: an order Bitunix accepted but does not show yet. */
  lookupHidden = false;

  override reset(): void {
    super.reset();
    this.bookFailures = 0;
    this.postOnlyMode = 'CANCEL';
    this.cancelMode = 'IMMEDIATE';
    this.fillDuringCancel = null;
    this.stopOnlyWhenFull = false;
    this.nextBatch = {};
    this.limitPosts = [];
    this.batches = [];
    this.cancels = [];
    this.resting.clear();
    this.lookupHidden = false;
  }

  setBook(symbol: string, bids: [string, string][], asks: [string, string][]): void {
    this.books[symbol] = { bids, asks };
  }

  /** The depth function the venue reads (receipt time = the exchange clock). */
  depth = async (symbol: string): Promise<OrderBook> => {
    this.calls.push({ path: '/api/v1/futures/market/depth', params: { symbol } });
    if (this.bookFailures > 0) {
      this.bookFailures -= 1;
      throw new BitunixPrivateError('GET depth: network error', 'NETWORK');
    }
    const b = this.books[symbol];
    if (!b) throw new BitunixPrivateError(`depth ${symbol}: unknown`, 'API', 20015);
    return { exchange: 'BITUNIX', symbol, bids: b.bids.map(([price, qty]) => ({ price, qty })), asks: b.asks.map(([price, qty]) => ({ price, qty })), exchangeTimeMs: null, receivedAtMs: this.nowMs() };
  };

  private crosses(o: { side: string; tradeSide: string; price: string; symbol: string }): boolean {
    const b = this.books[o.symbol];
    if (!b) return false;
    // Hedge mapping: BUY opens a long / closes a long (sells); SELL opens a short / closes a short (buys).
    const buys = (o.side === 'BUY' && o.tradeSide === 'OPEN') || (o.side === 'SELL' && o.tradeSide === 'CLOSE');
    return buys ? D(o.price).gte(b.asks[0]![0]) : D(o.price).lte(b.bids[0]![0]);
  }

  private acceptLimit(body: Record<string, unknown>, symbol: string): { orderId: string; clientId: string } {
    const clientId = String(body.clientId);
    if (this.orders.has(clientId)) throw new BitunixPrivateError('Client ID duplicate (code 30042)', 'API', 30042);
    const side = body.side as 'BUY' | 'SELL';
    const tradeSide = body.tradeSide as 'OPEN' | 'CLOSE';
    if (body.effect !== 'POST_ONLY') throw new BitunixPrivateError('mock: maker orders must be POST_ONLY', 'API', 10002);
    const legSide: 'LONG' | 'SHORT' = side === 'BUY' ? 'LONG' : 'SHORT';
    if (tradeSide === 'CLOSE') {
      const pos = this.positions.get(String(body.positionId));
      if (!pos || pos.side !== legSide) throw new BitunixPrivateError('Position not exist (code 30004)', 'API', 30004);
    }
    const crossing = this.crosses({ side, tradeSide, price: String(body.price), symbol });
    if (crossing && this.postOnlyMode === 'ERROR') throw new BitunixPrivateError('Post only order would immediately match (code 30099)', 'API', 30099);
    const now = this.nowMs();
    const order: RestingOrder = { orderId: String(910_000_000_000 + this.resting.size + this.orders.size), clientId, symbol, side, tradeSide, orderType: 'LIMIT', effect: 'POST_ONLY', qty: String(body.qty), tradeQty: '0', price: String(body.price), status: crossing ? 'CANCELED' : 'NEW', ctime: now, mtime: now, ...(tradeSide === 'CLOSE' ? { positionId: String(body.positionId) } : {}), ...(body.slPrice ? { slPrice: String(body.slPrice), slStopType: String(body.slStopType) } : {}) };
    this.orders.set(clientId, order);
    this.resting.set(clientId, order);
    return { orderId: order.orderId, clientId };
  }

  /** A resting order fills `qty` at its own price as MAKER (partial or full). */
  fillResting(clientId: string, qty: string, role: 'MAKER' | 'TAKER' = 'MAKER'): void {
    const o = this.resting.get(clientId)!;
    if (!o || ['FILLED', 'CANCELED', 'PART_FILLED_CANCELED'].includes(o.status)) throw new Error(`mock: ${clientId} is not resting`);
    const take = Decimal.min(qty, D(o.qty).minus(o.tradeQty));
    if (take.lte(0)) return;
    const now = this.nowMs();
    o.tradeQty = D(o.tradeQty).plus(take).toFixed();
    o.status = D(o.tradeQty).gte(o.qty) ? 'FILLED' : 'PART_FILLED';
    o.mtime = now;
    const legSide: 'LONG' | 'SHORT' = o.side === 'BUY' ? 'LONG' : 'SHORT';
    let realized = '0';
    if (o.tradeSide === 'OPEN') {
      let pos = this.legOf(o.symbol, legSide);
      if (!pos) {
        pos = { positionId: String(720_000_000_000 + this.positions.size + this.trades.length), symbol: o.symbol, side: legSide, qty: '0', avgOpenPrice: o.price, ctime: now, mtime: now };
        this.positions.set(pos.positionId, pos);
      }
      pos.qty = D(pos.qty).plus(take).toFixed();
      pos.mtime = now;
      o.positionId = pos.positionId;
      // The attached stop: a whole-leg TP/SL (no slQty) once per leg; optionally only after the full fill.
      if (o.slPrice && this.next.attachStop !== 'NO' && (!this.stopOnlyWhenFull || o.status === 'FILLED') && !this.tpsl.some((t) => t.positionId === pos!.positionId && t.slPrice))
        this.tpsl.push({ id: String(530_000_000_000 + this.tpsl.length + this.trades.length), positionId: pos.positionId, symbol: o.symbol, base: o.symbol.replace('USDT', ''), quote: 'USDT', slPrice: o.slPrice, slStopType: o.slStopType, slOrderType: 'MARKET' });
    } else {
      const pos = this.positions.get(o.positionId!)!;
      realized = D(o.price).minus(pos.avgOpenPrice ?? o.price).times(take).times(legSide === 'LONG' ? 1 : -1).toFixed();
      pos.qty = D(pos.qty).minus(take).toFixed();
      pos.mtime = now;
      if (D(pos.qty).isZero()) {
        this.closeOnExchange(pos.positionId, { closePrice: o.price, mtime: now });
        this.tpsl = this.tpsl.filter((t) => t.positionId !== o.positionId);
      }
    }
    this.trades.push({ tradeId: String(820_000_000_000 + this.trades.length), orderId: o.orderId, positionId: o.positionId, symbol: o.symbol, side: o.side, qty: take.toFixed(), price: o.price, fee: take.times(o.price).times(role === 'MAKER' ? '0.0002' : '0.0006').toFixed(), realizedPNL: realized === '0' && o.tradeSide === 'CLOSE' ? '0.0000001' : realized, reduceOnly: false, clientId, roleType: role, ctime: now });
  }

  /** A pending cancel becomes final now. */
  confirmCancel(clientId: string): void {
    const o = this.resting.get(clientId)!;
    if (o.status === 'FILLED') return;
    o.status = D(o.tradeQty).gt(0) ? 'PART_FILLED_CANCELED' : 'CANCELED';
    o.mtime = this.nowMs();
  }

  override async get<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
    if (path === '/api/v1/futures/trade/get_order_detail' && params.clientId && this.resting.has(String(params.clientId))) {
      this.calls.push({ path, params });
      if (this.lookupHidden) throw new BitunixPrivateError('GET get_order_detail: Order not found, please try it later (code 20007)', 'API', 20007);
      const o = this.resting.get(String(params.clientId))!;
      const { tradeSide: _t, positionId: _p, cancelRequested: _c, ...rest } = o;
      return { ...rest, positionMode: this.mode, marginMode: 'ISOLATION', leverage: 10, reduceOnly: false, fee: '0' } as T;
    }
    if (path === '/api/v1/futures/trade/get_pending_orders') {
      // Bitunix lists open (NEW / PART_FILLED) orders here, the resting maker orders included.
      this.calls.push({ path, params });
      const open = [...this.resting.values()]
        .filter((o) => (o.status === 'NEW' || o.status === 'PART_FILLED') && (!params.symbol || o.symbol === params.symbol))
        .map(({ cancelRequested: _c, ...o }) => ({ ...o, positionMode: this.mode, marginMode: 'ISOLATION', leverage: 10, reduceOnly: false, fee: '0' }));
      const all = [...this.pendingOrders, ...open];
      return { orderList: all, total: all.length } as T;
    }
    return super.get<T>(path, params);
  }

  override async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    if (path === '/api/v1/futures/trade/place_order' && body.orderType === 'LIMIT') {
      this.posts.push(body);
      this.limitPosts.push(body);
      const n = this.next;
      this.next = {};
      if (n.timeout === 'BEFORE_ACCEPT') throw new BitunixPrivateError('POST place_order: timed out', 'TIMEOUT');
      if (n.rejectCode) throw new BitunixPrivateError(`POST place_order: rejected (code ${n.rejectCode})`, 'API', n.rejectCode);
      const r = this.acceptLimit(body, String(body.symbol));
      if (n.timeout === 'AFTER_ACCEPT') throw new BitunixPrivateError('POST place_order: timed out', 'TIMEOUT');
      return r as T;
    }
    if (path === '/api/v1/futures/trade/batch_order') {
      this.batches.push(body);
      const list = body.orderList as Record<string, unknown>[];
      if (list.length > 5) throw new BitunixPrivateError('Batch order exceeded the max size (code 20016)', 'API', 20016);
      const nb = this.nextBatch;
      this.nextBatch = {};
      if (nb.timeout === 'BEFORE_ACCEPT') throw new BitunixPrivateError('POST batch_order: timed out', 'TIMEOUT');
      const successList: { id: string; clientId: string }[] = [];
      const failureList: { clientId: string; errorMsg: string; errorCode: number }[] = [];
      for (const child of list) {
        const refuse = nb.refuse?.[String(child.clientId)];
        if (refuse) {
          failureList.push({ clientId: String(child.clientId), errorMsg: refuse.msg, errorCode: refuse.code });
          continue;
        }
        try {
          const r = this.acceptLimit(child, String(body.symbol));
          successList.push({ id: r.orderId, clientId: r.clientId });
        } catch (e) {
          failureList.push({ clientId: String(child.clientId), errorMsg: (e as Error).message, errorCode: (e as BitunixPrivateError).code ?? 10002 });
        }
      }
      if (nb.timeout === 'AFTER_ACCEPT') throw new BitunixPrivateError('POST batch_order: timed out', 'TIMEOUT');
      return { successList, failureList } as T;
    }
    if (path === '/api/v1/futures/trade/cancel_orders') {
      this.cancels.push(body);
      const successList: { orderId: string; clientId: string }[] = [];
      const failureList: { clientId: string; errorMsg: string; errorCode: number }[] = [];
      for (const { clientId } of body.orderList as { clientId: string }[]) {
        const o = this.resting.get(clientId);
        if (!o || ['FILLED', 'CANCELED', 'PART_FILLED_CANCELED'].includes(o.status)) {
          failureList.push({ clientId, errorMsg: 'Order not found, please try it later', errorCode: 20007 });
          continue;
        }
        o.cancelRequested = true;
        if (this.fillDuringCancel) {
          this.fillResting(clientId, this.fillDuringCancel);
          this.fillDuringCancel = null;
        }
        if (this.cancelMode === 'IMMEDIATE') this.confirmCancel(clientId);
        successList.push({ orderId: o.orderId, clientId });
      }
      return { successList, failureList } as T;
    }
    const r = await super.post<T>(path, body);
    // Market orders take liquidity.
    for (const t of this.trades) if (t.roleType === undefined) t.roleType = 'TAKER';
    return r;
  }
}
