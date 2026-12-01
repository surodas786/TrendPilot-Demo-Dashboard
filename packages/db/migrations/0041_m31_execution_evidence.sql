-- Execution evidence (1 Dec 2026), additive only. Nothing existing is rewritten.
--
-- * fills.fee_source: where a booked fee came from. EXCHANGE_TRADES = summed from the exchange's
--   trade records (authoritative); EXCHANGE_ORDER_SUMMARY = the order's own fee field (trades not
--   listed yet); SIMULATED = the Paper simulator. NULL = recorded before this column existed
--   (unknown; the UI says so instead of guessing).
-- * fills.maker/taker/unknown_liquidity_contracts: the exchange's own maker/taker labels for the
--   fill's trades (Bitunix roleType). NULL = not reported / recorded before this column.
-- * order_intents.execution_decision: the execution the entry actually used and why, written once
--   at submission (the free-text reconcile note is overwritten by later steps, so it is not evidence).

ALTER TABLE "fills" ADD COLUMN "fee_source" text;--> statement-breakpoint
ALTER TABLE "fills" ADD CONSTRAINT "fills_fee_source_valid" CHECK ("fee_source" IS NULL OR "fee_source" IN ('EXCHANGE_TRADES', 'EXCHANGE_ORDER_SUMMARY', 'SIMULATED'));--> statement-breakpoint
ALTER TABLE "fills" ADD COLUMN "maker_contracts" numeric(28, 12);--> statement-breakpoint
ALTER TABLE "fills" ADD COLUMN "taker_contracts" numeric(28, 12);--> statement-breakpoint
ALTER TABLE "fills" ADD COLUMN "unknown_liquidity_contracts" numeric(28, 12);--> statement-breakpoint
ALTER TABLE "order_intents" ADD COLUMN "execution_decision" jsonb;
