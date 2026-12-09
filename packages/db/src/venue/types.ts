import type { Executor } from '../client';
import type { CloseResult, OpeningRequest, SimResult, VenueQuote } from '../paper/simulator';

/**
 * §10.2 exchange interface used by the execution flows (entry submit, exits, reversal). The
 * flows hold durable order intents and call the venue only through this interface:
 *  - PAPER: the paper simulator (`paperVenue`), the only venue reachable in this build;
 *  - LIVE: the MEXC private adapter (`mexcVenue`), behind the closed live gate (Step 12).
 * Every method is idempotent by client order ID, and lookups never create anything.
 */

export interface ProtectionState {
  status: 'ACTIVE' | 'CANCELLED' | 'TRIGGERED' | 'INVALID' | 'FAILED' | string;
  /** Side the stop would trade (the opposite of the position). */
  side: string;
  contracts: string;
  triggerPrice: string | null;
  basis: string | null;
  reduceOnly: boolean;
  /** When the venue's stop expires (ISO), where the venue reports it (Lighter); absent otherwise. */
  expiresAt?: string | null;
}

export interface CloseRequest {
  paperAccountId: string;
  clientOrderId: string;
  instrumentId: string;
  positionSide: 'LONG' | 'SHORT';
  contracts: string;
  contract: { multiplier: string; qtyStep: string; takerFeeRate: string };
  quote: VenueQuote;
  now: Date;
  /** Venue position reference, where the venue needs one (MEXC positionId). */
  positionRef?: string | null;
  marginMode?: 'ISOLATED' | 'CROSS';
}

/** What TrendPilot already knows about an order it sent (never a reason to send it again). */
export interface OrderLookupHint {
  exchangeOrderId?: string | null;
}

export interface ExecutionVenue {
  readonly kind: 'PAPER_SIMULATOR' | 'MEXC_PRIVATE' | 'BITUNIX_PRIVATE' | 'LIGHTER_PRIVATE';
  /** EXE-02: opening market order with its stop loss in the same request. */
  placeOpeningOrderWithStop(r: OpeningRequest): Promise<SimResult>;
  /**
   * EXE-04: what the venue knows about this client order ID (null = no such order). `hint`: the
   * exchange order ID TrendPilot already learned for it (private push, earlier response), used when
   * a by-client-ID read lags.
   */
  lookupOrder(clientOrderId: string, instrumentId: string, hint?: OrderLookupHint): Promise<SimResult | null>;
  inspectProtection(stopOrderId: string, instrumentId: string): Promise<ProtectionState | null>;
  /** Reduce-only market close; never opens exposure in the opposite direction. */
  placeReduceOnlyClose(r: CloseRequest): Promise<CloseResult>;
  lookupCloseOrder(clientOrderId: string, instrumentId: string, hint?: OrderLookupHint): Promise<CloseResult | null>;
  /**
   * false: an OPENING order whose outcome is uncertain is never sent again under its client ID. The
   * venue does not reject a repeated client ID (Bitunix accepted the same clientId three times on
   * 7 Dec 2026), so a resend can only duplicate the entry; the exchange reconciliation settles it.
   * Absent/true: the existing grace-then-resubmit rule applies (the venue refuses duplicates).
   */
  readonly resubmitsUncertainOpen?: boolean;
  /**
   * Resizes the resting stop to `contracts` and returns the stop order ID that now covers the
   * position (a venue may replace the order). Never widens the trigger.
   */
  resizeProtection(stopOrderId: string, contracts: string, instrumentId: string): Promise<string>;
  cancelOrder(orderId: string, instrumentId: string): Promise<void>;
  /**
   * Venue position for the account and contract. With `side`, only that leg (Hedge keeps a Long and
   * a Short separately; One-way reports zero for the other side). Without it, the net position.
   */
  position(paperAccountId: string, instrumentId: string, tx?: Executor, side?: 'LONG' | 'SHORT', positionRef?: string | null): Promise<{ side: string | null; contracts: string }>;
  /** Venue stop order ID for a position's stored stop reference. */
  stopOrderIdFor(stopRef: string, tx?: Executor): Promise<string | null>;
  /** Maker execution operations; absent on venues that do not implement them (MEXC, Lighter, Paper). */
  maker?: MakerVenueOps;
}

/* ───────────────────────── Maker execution (optional per venue) ───────────────────────── */

/** Exchange order status, normalized: still resting/working, or final with its filled quantity. */
export interface VenueOrderState {
  orderId: string;
  clientOrderId: string;
  status: string;
  final: boolean;
  requestedContracts: string;
  filledContracts: string;
  price: string | null;
}

export interface VenueTrade {
  tradeId: string;
  orderId: string;
  qty: string;
  price: string;
  fee: string | null;
  roleType: string | null;
  realizedPnl: string | null;
  filledAt: Date;
}

export type LimitPlacement =
  | { status: 'ACCEPTED'; orderId: string | null; diagnostics?: import('../paper/simulator').VenueDiagnostics }
  /** postOnly: the exchange refused (or immediately cancelled) the order because it would take liquidity. */
  | { status: 'REJECTED'; reason: string; postOnly: boolean; diagnostics?: import('../paper/simulator').VenueDiagnostics }
  /** Outcome unknown (timeout, network, 5xx) and the order is not visible yet: reconcile by client ID, never resend. */
  | { status: 'UNCERTAIN'; reason: string; diagnostics?: import('../paper/simulator').VenueDiagnostics };

export interface LimitOrderRequest {
  clientOrderId: string;
  instrumentId: string;
  action: 'OPEN' | 'CLOSE';
  positionSide: 'LONG' | 'SHORT';
  contracts: string;
  price: string;
  /** OPEN: the stop loss attached to the entry order. */
  stop?: { price: string; basis: string };
  /** CLOSE: the exchange leg (Bitunix positionId). */
  positionRef?: string | null;
  leverage?: number;
  marginMode?: 'ISOLATED' | 'CROSS';
}

export interface LegProtection {
  positionRef: string | null;
  legContracts: string;
  /** Stop coverage on the leg: a whole-leg stop counts as the leg's quantity. */
  stopContracts: string;
  stopRef: string | null;
  triggerPrice: string | null;
  basis: string | null;
}

/**
 * Maker operations a venue implements only when its exchange behaviour has been checked against the
 * official documentation (Bitunix only in this release). Every order-changing call is idempotent by
 * client order ID: an uncertain outcome throws UncertainSubmissionError and is looked up, never resent.
 */
export interface MakerVenueOps {
  /** A fresh order book of the EXECUTION exchange for this contract. */
  orderBook(instrumentId: string): Promise<import('@trendpilot/domain').OrderBook>;
  placeLimit(r: LimitOrderRequest): Promise<LimitPlacement>;
  /** Up to the exchange batch size; each child succeeds or fails independently. */
  placeLimitBatch(instrumentId: string, orders: LimitOrderRequest[]): Promise<{ clientOrderId: string; result: LimitPlacement }[]>;
  /** Requests cancellation of TrendPilot's own orders by client ID. Acknowledgement ≠ cancelled: confirm with orderState. */
  cancelOrders(instrumentId: string, clientOrderIds: string[]): Promise<{ clientOrderId: string; accepted: boolean; reason?: string }[]>;
  /** Null = the exchange does not know this client ID. */
  orderState(clientOrderId: string, instrumentId: string): Promise<VenueOrderState | null>;
  orderTrades(orderId: string, instrumentId: string): Promise<VenueTrade[]>;
  /** The leg on one side and the stop-loss quantity covering it now. Null leg = no position on that side. */
  legProtection(instrumentId: string, side: 'LONG' | 'SHORT', positionRef?: string | null): Promise<LegProtection | null>;
  /** Exchange batch limit for placeLimitBatch. */
  readonly batchLimit: number;
}
