-- Optional ADX entry filter (4 Dec 2026), additive only.
--
-- * strategy_versions.adx_*: the ADX settings of a version, independent of ema_filter. Every existing
--   (and newly created) version is OFF with the testing defaults 14 / 14 / 25 / 20 / 2. ADD COLUMN with
--   constant defaults rewrites no row and fires no row trigger, so published versions are not modified
--   and their immutability trigger stays in force. A published version is a configuration revision:
--   changing any ADX value means a new version.
-- * adx_filter_states: the durable entry-permission state per analysis context (strategy version,
--   execution contract, candle source, timeframe) and configuration (config_hash). Written only by the
--   ADX refresh under a row lock; last_candle_open deduplicates closed-candle updates across workers.
-- Older code ignores both.

ALTER TABLE "strategy_versions" ADD COLUMN "adx_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "adx_di_length" integer DEFAULT 14 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "adx_smoothing" integer DEFAULT 14 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "adx_activation_threshold" numeric(5, 2) DEFAULT 25 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "adx_blocking_threshold" numeric(5, 2) DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "adx_confirmation_bars" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD CONSTRAINT "strategy_versions_adx_settings" CHECK (
  "adx_di_length" BETWEEN 2 AND 30
  AND "adx_smoothing" BETWEEN 2 AND 30
  AND "adx_activation_threshold" BETWEEN 0 AND 100
  AND "adx_blocking_threshold" BETWEEN 0 AND 100
  AND "adx_blocking_threshold" < "adx_activation_threshold"
  AND "adx_confirmation_bars" BETWEEN 1 AND 10
);--> statement-breakpoint

CREATE TABLE "adx_filter_states" (
  "strategy_version_id" uuid NOT NULL REFERENCES "strategy_versions"("id"),
  "instrument_id" uuid NOT NULL REFERENCES "instruments"("id"),
  "interval" text NOT NULL,
  "source" text NOT NULL,
  "config_hash" text NOT NULL,
  "effective_from" timestamp with time zone NOT NULL,
  "permission" text DEFAULT 'BLOCKED' NOT NULL,
  "confirmations" integer DEFAULT 0 NOT NULL,
  "readiness" text DEFAULT 'WARMING_UP' NOT NULL,
  "readiness_cause" text,
  "reason" text DEFAULT 'ADX_BELOW_ACTIVATION' NOT NULL,
  "last_candle_open" timestamp with time zone,
  "last_adx" numeric(12, 6),
  "last_plus_di" numeric(12, 6),
  "last_minus_di" numeric(12, 6),
  "last_transition_at" timestamp with time zone,
  "history" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "adx_filter_states_pkey" PRIMARY KEY ("strategy_version_id", "instrument_id", "interval"),
  CONSTRAINT "adx_filter_states_interval_valid" CHECK ("interval" IN ('5', '15')),
  CONSTRAINT "adx_filter_states_permission_valid" CHECK ("permission" IN ('BLOCKED', 'ALLOWED')),
  CONSTRAINT "adx_filter_states_readiness_valid" CHECK ("readiness" IN ('WARMING_UP', 'READY', 'UNAVAILABLE')),
  CONSTRAINT "adx_filter_states_confirmations" CHECK ("confirmations" >= 0)
);
