-- Limit take profit: durable per-target state and reconciliation evidence (15 Dec 2026).
-- Additive and nullable; no row is rewritten. Existing targets keep limit_state NULL (= never managed
-- by limit take profit). Rollback: DROP the columns/constraint below (no code before this migration
-- reads them).
--
-- position_targets.limit_state: what the exchange-side target order is doing (see
--   TARGET_LIMIT_STATES in packages/domain/src/makerExecution.ts). Only an exchange-confirmed order is
--   RESTING. limit_state_at: when it last changed.
-- venue_orders.last_reconciled_at: last time TrendPilot read this order from the exchange.
-- venue_orders.config_revision: order-block revision the position was opened with (target
--   configuration version), so a leg can be traced to the settings that produced it.

ALTER TABLE "position_targets" ADD COLUMN IF NOT EXISTS "limit_state" text;--> statement-breakpoint
ALTER TABLE "position_targets" ADD COLUMN IF NOT EXISTS "limit_state_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "position_targets" DROP CONSTRAINT IF EXISTS "position_targets_limit_state_valid";--> statement-breakpoint
ALTER TABLE "position_targets" ADD CONSTRAINT "position_targets_limit_state_valid" CHECK ("limit_state" IS NULL OR "limit_state" IN ('PLACEMENT_PENDING', 'AWAITING_POSITION_LINK', 'SUBMIT_UNCONFIRMED', 'RESTING', 'PARTIALLY_FILLED', 'FILLED', 'CROSSED', 'BELOW_MINIMUM', 'REJECTED', 'CANCELLED', 'RECOVERY_REQUIRED', 'MARKET_FALLBACK', 'UNAVAILABLE'));--> statement-breakpoint
ALTER TABLE "venue_orders" ADD COLUMN IF NOT EXISTS "last_reconciled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "venue_orders" ADD COLUMN IF NOT EXISTS "config_revision" integer;
