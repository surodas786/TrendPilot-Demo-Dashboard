// Stateful mock of Bitunix order placement (Step 3) on top of the read mock: Hedge-mode legs (one
// Long and one Short position per symbol), place_order with the documented side/tradeSide/positionId
// mapping, attached position TP/SL, fills in trade history, get_order_detail by clientId, and
// trading_settings. Faults are injected per test: partial fills, missing or late protection,
// timeouts before or after acceptance, duplicate client IDs, rejection codes.
import { Decimal } from '@trendpilot/domain';
import { BitunixPrivateError, type BitunixOrderRequester } from '@trendpilot/db';
import { MockBitunix } from './bitunixMock';

const D = (v: Decimal.Value) => new Decimal(v);

export interface MockOrder {
  orderId: string;
  clientId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  tradeSide: 'OPEN' | 'CLOSE';
  orderType: string;
  qty: string;
  tradeQty: string;
  price: string;
  status: string;
  positionId?: string;
  slPrice?: string;
  slStopType?: string;
  ctime: number;
  mtime: number;
}

export class MockBitunixExchange extends MockBitunix implements BitunixOrderRequester {
  orders = new Map<string, MockOrder>(); // by clientId (the first order with it)
  /** Every accepted order, including repeats of a clientId (production Bitunix, 7 Dec 2026). */
  allOrders: MockOrder[] = [];
  /** true: a repeated clientId is ACCEPTED as a new order (no 30042), as Bitunix did on 7 Dec 2026. */
  acceptsDuplicateClientIds = false;
  /** Remaining get_order_detail reads BY CLIENT ID that answer "not found" although the order exists (by orderId it is found). */
  clientLookupLag = 0;
  /** true: every opening order gets its own Hedge leg (seen on production: three SHORT legs for three orders). */
  separateLegs = false;
  posts: Record<string, unknown>[] = [];
  settings: Record<string, { marginMode: string; longLeverage: number; shortLeverage: number }> = {};
  fillPrice: Record<string, string> = { BTCUSDT: '64000', XAUUSDT: '3866.2' };
  /** Next placement: fill fraction (1 = full, 0 = none), TP/SL attach (NO / LATE n reads), outcome. */
  next: {
    fillFraction?: string;
    attachStop?: 'YES' | 'NO';
    stopVisibleAfterReads?: number;
    timeout?: 'BEFORE_ACCEPT' | 'AFTER_ACCEPT';
    rejectCode?: number;
    duplicate?: boolean;
    lookupsFailAfterAccept?: number;
    /** Read-after-write lag (production 20–27 Nov 2026): the next N order-detail reads still say NEW, unfilled. */
    detailPendingReads?: number;
    /** The next N pending-position reads do not list the leg this order opened yet. */
    legHiddenReads?: number;
  } = {};
  /** Remaining lagging reads (set from `next` when an order is placed; tests may change them). */
  detailPending = 0;
  legHidden = 0;
  private hiddenLeg: string | null = null;
  /** The next N get_order_detail reads fail with a network error (lookups unavailable). */
  detailFailures = 0;
  /** Exchange clock (tests set it to their own clock). */
  nowMs: () => number = Date.now;
  private seq = 1;
  private tpslReads = 0;
  private hiddenTpsl: Record<string, unknown>[] = [];

  override reset(): void {
    super.reset();
    this.orders.clear();
    this.allOrders = [];
    this.acceptsDuplicateClientIds = false;
    this.clientLookupLag = 0;
    this.separateLegs = false;
    this.posts = [];
    this.settings = {};
    this.next = {};
    this.tpslReads = 0;
    this.hiddenTpsl = [];
    this.modifies = [];
    this.modifyOutcome = 'APPLY';
    this.detailFailures = 0;
    this.detailPending = 0;
    this.legHidden = 0;
    this.hiddenLeg = null;
  }

  setSettings(symbol: string, s: { marginMode?: string; longLeverage?: number; shortLeverage?: number } = {}): void {
    this.settings[symbol] = { marginMode: s.marginMode ?? 'ISOLATION', longLeverage: s.longLeverage ?? 10, shortLeverage: s.shortLeverage ?? 10 };
  }

  legsOf(symbol: string, side: 'LONG' | 'SHORT') {
    return [...this.positions.values()].filter((p) => p.symbol === symbol && p.side === side);
  }

  /**
   * The investor closes a leg on the Bitunix website (not via TrendPilot): a reduce-only market order
   * with its own (non-TrendPilot) clientId, its trade in history, and the leg moved to history when flat.
   * `listTrades: false` = Bitunix has not listed the trade yet (flat snapshot only).
   */
  closeLegManually(positionId: string, o: { qty?: string; price: string; fee?: string; listTrades?: boolean }): MockOrder {
    const pos = this.positions.get(positionId)!;
    const qty = D(o.qty ?? pos.qty);
    const now = this.nowMs();
    const side = pos.side === 'LONG' ? 'SELL' : 'BUY';
    const order: MockOrder = { orderId: String(900_000_000_000 + this.seq++), clientId: `web-${this.seq}`, symbol: pos.symbol, side, tradeSide: 'CLOSE', orderType: 'MARKET', qty: qty.toFixed(), tradeQty: qty.toFixed(), price: o.price, status: 'FILLED', positionId, ctime: now, mtime: now };
    this.allOrders.push(order);
    const pnl = D(o.price).minus(pos.avgOpenPrice ?? o.price).times(qty).times(pos.side === 'LONG' ? 1 : -1);
    if (o.listTrades !== false)
      this.trades.push({ tradeId: String(800_000_000_000 + this.seq++), orderId: order.orderId, positionId, symbol: pos.symbol, side, qty: qty.toFixed(), price: o.price, fee: o.fee ?? qty.times(o.price).times('0.0006').toFixed(), realizedPNL: pnl.isZero() ? '0.0000001' : pnl.toFixed(), reduceOnly: true, clientId: order.clientId, ctime: now });
    pos.qty = D(pos.qty).minus(qty).toFixed();
    pos.mtime = now;
    if (D(pos.qty).isZero()) {
      this.closeOnExchange(positionId, { closePrice: o.price, mtime: now });
      this.tpsl = this.tpsl.filter((t) => t.positionId !== positionId);
    }
    return order;
  }

  legOf(symbol: string, side: 'LONG' | 'SHORT') {
    return [...this.positions.values()].find((p) => p.symbol === symbol && p.side === side);
  }

  override async get<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
    switch (path) {
      case '/api/v1/futures/account/trading_settings': {
        this.calls.push({ path, params });
        const syms = String(params.symbols ?? '').split(',').filter(Boolean);
        return syms.filter((s) => this.settings[s]).map((s) => ({ symbol: s, marginCoin: 'USDT', leverage: this.settings[s]!.longLeverage, ...this.settings[s] })) as T;
      }
      case '/api/v1/futures/trade/get_order_detail': {
        this.calls.push({ path, params });
        if (this.detailFailures > 0) {
          this.detailFailures -= 1;
          throw new BitunixPrivateError('GET get_order_detail: network error', 'NETWORK');
        }
        if (params.clientId && this.clientLookupLag > 0) {
          this.clientLookupLag -= 1;
          throw new BitunixPrivateError('GET get_order_detail: Order not found, please try it later (code 20007)', 'API', 20007);
        }
        const o = params.clientId ? this.orders.get(String(params.clientId)) : (this.allOrders.find((x) => x.orderId === params.orderId) ?? [...this.orders.values()].find((x) => x.orderId === params.orderId));
        if (!o) throw new BitunixPrivateError('GET get_order_detail: Order not found, please try it later (code 20007)', 'API', 20007);
        const { tradeSide: _t, positionId: _p, ...rest } = o;
        if (this.detailPending > 0) {
          this.detailPending -= 1;
          return { ...rest, status: 'NEW', tradeQty: '0', positionMode: this.mode, marginMode: 'ISOLATION', leverage: 10, effect: 'GTC', reduceOnly: false, fee: '0' } as T;
        }
        return { ...rest, positionMode: this.mode, marginMode: 'ISOLATION', leverage: 10, effect: 'GTC', reduceOnly: false, fee: '0.01' } as T;
      }
      case '/api/v1/futures/trade/get_history_trades':
        if (params.orderId) {
          this.calls.push({ path, params });
          const rows = this.trades.filter((t) => t.orderId === params.orderId);
          return { tradeList: rows, total: rows.length } as T;
        }
        return super.get<T>(path, params);
      case '/api/v1/futures/position/get_pending_positions':
        if (this.hiddenLeg && this.legHidden > 0) {
          this.legHidden -= 1;
          const rows = await super.get<Record<string, unknown>[]>(path, params);
          return rows.filter((p) => p.positionId !== this.hiddenLeg) as T;
        }
        return super.get<T>(path, params);
      case '/api/v1/futures/tpsl/get_pending_orders':
        // Late protection: the attached TP/SL becomes visible only after N reads.
        if (this.hiddenTpsl.length && ++this.tpslReads >= (this.next.stopVisibleAfterReads ?? 0)) {
          this.tpsl.push(...this.hiddenTpsl);
          this.hiddenTpsl = [];
        }
        return super.get<T>(path, params);
      default:
        return super.get<T>(path, params);
    }
  }

  /** tpsl/modify_order calls (Step 5 resize); `modifyOutcome` injects a fault for the next one. */
  modifies: Record<string, unknown>[] = [];
  modifyOutcome: 'APPLY' | 'IGNORE' | 'TIMEOUT_APPLIED' = 'APPLY';

  async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    if (path === '/api/v1/futures/tpsl/modify_order') {
      this.modifies.push(body);
      const outcome = this.modifyOutcome;
      this.modifyOutcome = 'APPLY';
      const t = this.tpsl.find((x) => x.id === body.orderId);
      if (!t) throw new BitunixPrivateError('POST tpsl/modify_order: order not exist (code 20007)', 'API', 20007);
      if (outcome !== 'IGNORE') Object.assign(t, { slPrice: String(body.slPrice), slStopType: String(body.slStopType), slQty: String(body.slQty) });
      if (outcome === 'TIMEOUT_APPLIED') throw new BitunixPrivateError('POST tpsl/modify_order: timed out', 'TIMEOUT');
      return { orderId: t.id } as T;
    }
    if (path !== '/api/v1/futures/trade/place_order') throw new BitunixPrivateError(`mock: unexpected POST ${path}`, 'REFUSED');
    this.posts.push(body);
    const n = this.next;
    this.next = {};
    if (n.timeout === 'BEFORE_ACCEPT') throw new BitunixPrivateError('POST place_order: timed out', 'TIMEOUT');
    if (n.rejectCode) throw new BitunixPrivateError(`POST place_order: rejected (code ${n.rejectCode})`, 'API', n.rejectCode);
    const clientId = String(body.clientId);
    if (this.orders.has(clientId) && !this.acceptsDuplicateClientIds) throw new BitunixPrivateError('POST place_order: Client ID duplicate (code 30042)', 'API', 30042);
    const symbol = String(body.symbol);
    const side = body.side as 'BUY' | 'SELL';
    const tradeSide = body.tradeSide as 'OPEN' | 'CLOSE';
    if (this.mode === 'HEDGE' && tradeSide !== 'OPEN' && tradeSide !== 'CLOSE') throw new BitunixPrivateError('tradeSide required (code 10002)', 'API', 10002);
    const now = this.nowMs();
    const price = this.fillPrice[symbol] ?? '1';
    const order: MockOrder = { orderId: String(900_000_000_000 + this.seq++), clientId, symbol, side, tradeSide, orderType: String(body.orderType), qty: String(body.qty), tradeQty: '0', price, status: 'NEW', ctime: now, mtime: now };
    // Documented hedge mapping: open long BUY+OPEN, open short SELL+OPEN, close long BUY+CLOSE, close short SELL+CLOSE.
    const legSide: 'LONG' | 'SHORT' = side === 'BUY' ? 'LONG' : 'SHORT';
    if (tradeSide === 'CLOSE') {
      const pos = this.positions.get(String(body.positionId));
      if (!pos || pos.side !== legSide) throw new BitunixPrivateError('POST place_order: Position not exist (code 30004)', 'API', 30004);
      order.positionId = pos.positionId;
    }
    const fraction = D(n.fillFraction ?? '1');
    // Fills come in the contract's quantity step (4 decimals here, as BTCUSDT).
    const filled = D(order.qty).times(fraction).toDecimalPlaces(4, Decimal.ROUND_DOWN);
    order.tradeQty = filled.toFixed();
    order.status = fraction.eq(1) ? 'FILLED' : fraction.isZero() ? 'CANCELED' : 'PART_FILLED_CANCELED';
    if (body.slPrice) {
      order.slPrice = String(body.slPrice);
      order.slStopType = String(body.slStopType);
    }
    if (!this.orders.has(clientId)) this.orders.set(clientId, order);
    this.allOrders.push(order);
    if (filled.gt(0)) {
      let pos = tradeSide === 'OPEN' ? (this.separateLegs ? undefined : this.legOf(symbol, legSide)) : this.positions.get(order.positionId!);
      if (tradeSide === 'OPEN') {
        if (!pos) {
          pos = { positionId: String(700_000_000_000 + this.seq++), symbol, side: legSide, qty: '0', avgOpenPrice: price, ctime: now, mtime: now };
          this.positions.set(pos.positionId, pos);
        }
        pos.qty = D(pos.qty).plus(filled).toFixed();
        pos.mtime = now;
        order.positionId = pos.positionId;
        if (body.slPrice && n.attachStop !== 'NO') {
          const t = { id: String(500_000_000_000 + this.seq++), positionId: pos.positionId, symbol, base: symbol.replace('USDT', ''), quote: 'USDT', slPrice: String(body.slPrice), slStopType: String(body.slStopType), slOrderType: 'MARKET' };
          if (n.stopVisibleAfterReads) {
            this.tpslReads = 0;
            this.hiddenTpsl.push(t);
          } else this.tpsl.push(t);
        }
      } else {
        pos!.qty = D(pos!.qty).minus(filled).toFixed();
        pos!.mtime = now;
        if (D(pos!.qty).isZero()) {
          this.closeOnExchange(pos!.positionId, { closePrice: price, mtime: now });
          this.tpsl = this.tpsl.filter((t) => t.positionId !== order.positionId);
        }
      }
      const entry = tradeSide === 'CLOSE' ? D(this.positions.get(order.positionId!)?.avgOpenPrice ?? price) : D(price);
      const realizedPNL = tradeSide === 'CLOSE' ? D(price).minus(entry).times(filled).times(legSide === 'LONG' ? 1 : -1).toFixed() : '0';
      this.trades.push({ tradeId: String(800_000_000_000 + this.seq++), orderId: order.orderId, positionId: order.positionId, symbol, side, qty: filled.toFixed(), price, fee: D(filled).times(price).times('0.0006').toFixed(), realizedPNL: realizedPNL === '0' && tradeSide === 'CLOSE' ? '0.0000001' : realizedPNL, reduceOnly: false, clientId, ctime: now });
    }
    if (n.lookupsFailAfterAccept) this.detailFailures = n.lookupsFailAfterAccept;
    this.detailPending = n.detailPendingReads ?? 0;
    this.legHidden = n.legHiddenReads ?? 0;
    this.hiddenLeg = n.legHiddenReads && tradeSide === 'OPEN' ? (order.positionId ?? null) : null;
    if (n.timeout === 'AFTER_ACCEPT') throw new BitunixPrivateError('POST place_order: timed out', 'TIMEOUT');
    if (n.duplicate) throw new BitunixPrivateError('POST place_order: Client ID duplicate (code 30042)', 'API', 30042);
    return { orderId: order.orderId, clientId } as T;
  }
}
