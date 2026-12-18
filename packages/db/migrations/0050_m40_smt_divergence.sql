-- Optional SMT divergence analysis (17 Dec 2026). Additive and safe to re-run.
--
-- * strategy_versions.smt_*: settings of a version. ADD COLUMN with constant defaults rewrites no row
--   and fires no row trigger, so published (immutable) versions are untouched and stay OFF. Nothing is
--   enabled by this migration and no order block or investor setting changes.
-- * smt_states / smt_events: shared MARKET data only, one state per analysis configuration (exchange,
--   canonical pair, timeframe, parameters). No investor, account or strategy identifier.
-- * smt_observations: per-investor record of OBSERVE decisions (never read by order code).
-- Older code ignores all of this. Rollback: drop the three tables, then the smt_* columns.

ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_mode" text DEFAULT 'OFF' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_comparison_exchange" text;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_comparison_symbol" text;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_timeframe" text DEFAULT 'STRATEGY' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_pivot_left" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_pivot_right" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_pair_tolerance" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_min_swing_bps" numeric(6, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_validity" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_correlation_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_correlation_lookback" integer DEFAULT 50 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "smt_min_correlation" numeric(3, 2) DEFAULT 0.5 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" DROP CONSTRAINT IF EXISTS "strategy_versions_smt_settings";--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD CONSTRAINT "strategy_versions_smt_settings" CHECK (
  "smt_mode" IN ('OFF', 'OBSERVE', 'BLOCK_OPPOSING', 'REQUIRE_SUPPORTING')
  AND ("smt_mode" = 'OFF' OR ("smt_comparison_exchange" IS NOT NULL AND "smt_comparison_symbol" IS NOT NULL))
  AND "smt_timeframe" IN ('STRATEGY', '5m', '15m')
  AND "smt_pivot_left" BETWEEN 1 AND 10
  AND "smt_pivot_right" BETWEEN 1 AND 10
  AND "smt_pair_tolerance" BETWEEN 0 AND 10
  AND "smt_min_swing_bps" BETWEEN 0 AND 1000
  AND "smt_validity" BETWEEN 1 AND 100
  AND "smt_correlation_lookback" BETWEEN 10 AND 200
  AND "smt_min_correlation" > 0 AND "smt_min_correlation" <= 1
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "smt_states" (
  "config_key" text PRIMARY KEY NOT NULL,
  "config" jsonb NOT NULL,
  "instrument_a_id" uuid NOT NULL REFERENCES "instruments"("id"),
  "instrument_b_id" uuid NOT NULL REFERENCES "instruments"("id"),
  "state" jsonb,
  "source" text,
  "last_candle_open" timestamp with time zone,
  "cause" text,
  "cause_symbol" text,
  "blocked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "smt_events" (
  "id" text PRIMARY KEY NOT NULL,
  "config_key" text NOT NULL REFERENCES "smt_states"("config_key"),
  "direction" text NOT NULL,
  "status" text NOT NULL,
  "status_reason" text,
  "detected_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "ended_at" timestamp with time zone,
  "event" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "smt_events_valid" CHECK ("direction" IN ('BEARISH', 'BULLISH') AND "status" IN ('ACTIVE', 'EXPIRED', 'INVALIDATED', 'SUPERSEDED') AND ("status" = 'ACTIVE') = ("ended_at" IS NULL))
);--> statement-breakpoint
-- At most one active event per analysis configuration.
CREATE UNIQUE INDEX IF NOT EXISTS "smt_events_one_active" ON "smt_events" ("config_key") WHERE "status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "smt_events_config_idx" ON "smt_events" ("config_key", "detected_at");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "smt_observations" (
  "event_id" uuid NOT NULL REFERENCES "signal_events"("id"),
  "order_block_id" uuid NOT NULL REFERENCES "order_blocks"("id"),
  "owner_id" uuid NOT NULL REFERENCES "users"("id"),
  "strategy_version_id" uuid NOT NULL REFERENCES "strategy_versions"("id"),
  "side" text NOT NULL,
  "detail" jsonb NOT NULL,
  "evaluated_at" timestamp with time zone NOT NULL,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "smt_observations_pk" PRIMARY KEY ("event_id", "order_block_id"),
  CONSTRAINT "smt_observations_side_valid" CHECK ("side" IN ('LONG', 'SHORT'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "smt_observations_pending_idx" ON "smt_observations" ("evaluated_at") WHERE "completed_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "smt_observations_version_idx" ON "smt_observations" ("strategy_version_id", "evaluated_at");
