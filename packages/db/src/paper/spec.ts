import type { ContractSpec } from '@trendpilot/domain';
import type { instruments } from '../schema';

type InstrumentRow = typeof instruments.$inferSelect;

/** The contract rules sizing uses: quantity limits from the exchange (MEXC, Bitunix; USDT). */
export function instrumentSpec(inst: InstrumentRow): ContractSpec {
  return { contractMultiplier: inst.contractMultiplier, qtyStep: inst.qtyStep, minQty: inst.minQty, maxQty: inst.maxQty, priceTick: inst.priceTick, takerFeeRate: inst.takerFeeRate };
}
