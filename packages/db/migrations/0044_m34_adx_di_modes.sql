-- Trend strength and direction filter: OFF / FIXED / CONDITIONAL with DI confirmation (9 Dec 2026).
-- Additive and safe to re-run (IF NOT EXISTS everywhere; constraints added only when missing).
--
-- * strategy_versions.adx_mode is NULLABLE and is NOT backfilled. Published versions are immutable
--   (trigger strategy_versions_no_change_after_publish), and no existing row is rewritten. A NULL mode
--   is derived on read: adx_enabled = true  -> LEGACY_HYSTERESIS (exactly the 0043 behaviour:
--   activation ADX >= threshold on N on-time candles, blocked again below the blocking threshold);
--   adx_enabled = false -> OFF. Conditional filtering is never enabled for an existing version.
-- * The other new columns get constant defaults (ADD COLUMN with a constant default rewrites no row and
--   fires no row trigger). DI confirmation defaults to OFF, so no existing version gains a DI check.
-- * New drafts always store adx_mode; adx_enabled is kept equal to (adx_mode <> 'OFF').
-- * adx_observation_configs / adx_observation_decisions: optional candidate observation, off by default,
--   kept apart from signal_decisions. Older code ignores all of this.

ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_mode" text;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_fixed_minimum" numeric(5, 2) DEFAULT 25 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_conditional_lower" numeric(5, 2) DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_conditional_upper" numeric(5, 2) DEFAULT 25 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_require_rising" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_rise_count" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_di_scope" text DEFAULT 'OFF' NOT NULL;--> statement-breakpoint
-- Dropped and re-added so a re-run always ends with exactly this definition (validated against every row).
ALTER TABLE "strategy_versions" DROP CONSTRAINT IF EXISTS "strategy_versions_adx_modes";--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD CONSTRAINT "strategy_versions_adx_modes" CHECK (
  ("adx_mode" IS NULL OR "adx_mode" IN ('OFF', 'FIXED', 'CONDITIONAL', 'LEGACY_HYSTERESIS'))
  AND ("adx_mode" IS NULL OR "adx_enabled" = ("adx_mode" <> 'OFF'))
  AND "adx_di_scope" IN ('OFF', 'CONDITIONAL_RANGE_ONLY', 'ALL_ENTRIES')
  AND "adx_fixed_minimum" BETWEEN 0 AND 100
  AND "adx_conditional_lower" BETWEEN 0 AND 100
  AND "adx_conditional_upper" BETWEEN 0 AND 100
  AND "adx_conditional_lower" < "adx_conditional_upper"
  AND "adx_rise_count" BETWEEN 1 AND 10
  AND NOT ("adx_mode" = 'FIXED' AND "adx_di_scope" = 'CONDITIONAL_RANGE_ONLY')
  AND NOT ("adx_mode" IN ('FIXED', 'CONDITIONAL') AND ("adx_di_length" > 20 OR "adx_smoothing" > 20))
  AND NOT (coalesce("adx_mode", CASE WHEN "adx_enabled" THEN 'LEGACY_HYSTERESIS' ELSE 'OFF' END) = 'LEGACY_HYSTERESIS' AND "adx_di_scope" <> 'OFF')
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "adx_observation_configs" (
  "strategy_version_id" uuid PRIMARY KEY NOT NULL REFERENCES "strategy_versions"("id"),
  "enabled" boolean DEFAULT false NOT NULL,
  "candidate" jsonb NOT NULL,
  "updated_by" uuid,
  "revision" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "adx_observation_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_id" uuid NOT NULL REFERENCES "signal_events"("id"),
  "owner_id" uuid NOT NULL REFERENCES "users"("id"),
  "order_block_id" uuid NOT NULL REFERENCES "order_blocks"("id"),
  "strategy_version_id" uuid NOT NULL REFERENCES "strategy_versions"("id"),
  "side" text NOT NULL,
  "active_pass" boolean,
  "active_reason" text,
  "active_entry_status" text,
  "active_entry_reason" text,
  "candidate_pass" boolean,
  "candidate_reason" text NOT NULL,
  "detail" jsonb NOT NULL,
  "evaluated_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "adx_observation_decisions_side_valid" CHECK ("side" IN ('LONG', 'SHORT'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "adx_observation_decisions_unique" ON "adx_observation_decisions" ("event_id", "order_block_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "adx_observation_decisions_version_idx" ON "adx_observation_decisions" ("strategy_version_id", "evaluated_at");
