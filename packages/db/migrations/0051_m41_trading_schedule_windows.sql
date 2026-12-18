-- Multiple trading windows per order block (18 Dec 2026). Behaviour-preserving.
--
-- * order_blocks.trading_schedule replaces trading_window_start / trading_window_end:
--     both NULL (All day)       -> {"mode":"ALL_DAY","windows":[]}
--     start/end set (one window)-> {"mode":"WINDOWS","windows":[{"id":"w1","start":..,"end":..,"enabled":true}]}
--   weekdays, timezone, status, revision and updated_at are NOT changed, so no investor's
--   eligibility, open edit (revision) or assignment changes. No trigger exists on order_blocks.
-- * Intents already queued keep their settings snapshot; the worker reads the legacy
--   snapshot field (tradingWindow) as one window.
-- * Re-runnable: the backfill only runs while the legacy columns still exist.
-- Rollback: scripts/ops/rollback-0051-trading-schedule.sql (only for blocks with at most one
-- enabled window; it refuses otherwise).

ALTER TABLE "order_blocks" ADD COLUMN IF NOT EXISTS "trading_schedule" jsonb;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'order_blocks' AND column_name = 'trading_window_start') THEN
    UPDATE "order_blocks"
       SET "trading_schedule" = CASE
             WHEN "trading_window_start" IS NULL OR "trading_window_end" IS NULL THEN '{"mode":"ALL_DAY","windows":[]}'::jsonb
             ELSE jsonb_build_object('mode', 'WINDOWS', 'windows', jsonb_build_array(jsonb_build_object('id', 'w1', 'start', "trading_window_start", 'end', "trading_window_end", 'enabled', true)))
           END
     WHERE "trading_schedule" IS NULL;
  END IF;
END $$;--> statement-breakpoint
UPDATE "order_blocks" SET "trading_schedule" = '{"mode":"ALL_DAY","windows":[]}'::jsonb WHERE "trading_schedule" IS NULL;--> statement-breakpoint
ALTER TABLE "order_blocks" ALTER COLUMN "trading_schedule" SET DEFAULT '{"mode":"ALL_DAY","windows":[]}'::jsonb;--> statement-breakpoint
ALTER TABLE "order_blocks" ALTER COLUMN "trading_schedule" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "order_blocks" DROP CONSTRAINT IF EXISTS "order_blocks_trading_schedule_shape";--> statement-breakpoint
ALTER TABLE "order_blocks" ADD CONSTRAINT "order_blocks_trading_schedule_shape" CHECK (jsonb_typeof("order_blocks"."trading_schedule") = 'object' AND "order_blocks"."trading_schedule"->>'mode' IN ('ALL_DAY', 'WINDOWS') AND jsonb_typeof("order_blocks"."trading_schedule"->'windows') = 'array');--> statement-breakpoint
ALTER TABLE "order_blocks" DROP CONSTRAINT IF EXISTS "order_blocks_trading_window_valid";--> statement-breakpoint
ALTER TABLE "order_blocks" DROP COLUMN IF EXISTS "trading_window_start";--> statement-breakpoint
ALTER TABLE "order_blocks" DROP COLUMN IF EXISTS "trading_window_end";
