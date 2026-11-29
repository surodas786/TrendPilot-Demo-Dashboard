-- Maker-first order execution (29 Nov 2026), additive only.
-- Existing order blocks keep `execution` NULL = market entry and market take profit (the behaviour
-- before this release); nothing is migrated to the new mode. Existing targets are SOFTWARE (the
-- price-triggered market close). The new tables are written only for intents and positions whose
-- saved settings ask for maker execution while MAKER_EXECUTION=on and the exchange capabilities are
-- verified (see docs/MAKER_EXECUTION.md).

ALTER TABLE "order_blocks" ADD COLUMN "execution" jsonb;--> statement-breakpoint
ALTER TABLE "position_targets" ADD COLUMN "execution" text DEFAULT 'SOFTWARE' NOT NULL;--> statement-breakpoint
ALTER TABLE "position_targets" ADD COLUMN "execution_note" text;--> statement-breakpoint
ALTER TABLE "position_targets" ADD CONSTRAINT "position_targets_execution_valid" CHECK ("execution" IN ('SOFTWARE', 'EXCHANGE_LIMIT'));--> statement-breakpoint

CREATE TABLE "entry_executions" (
	"intent_id" uuid PRIMARY KEY NOT NULL REFERENCES "order_intents"("id"),
	"owner_id" uuid NOT NULL REFERENCES "users"("id"),
	"paper_account_id" uuid NOT NULL REFERENCES "paper_accounts"("id"),
	"instrument_id" uuid NOT NULL REFERENCES "instruments"("id"),
	"side" text NOT NULL,
	"phase" text DEFAULT 'PREPARING' NOT NULL,
	"cancel_purpose" text,
	"settings" jsonb NOT NULL,
	"reference_price" numeric(32, 12),
	"reference_book" jsonb,
	"reference_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"requested_contracts" numeric(28, 12) NOT NULL,
	"limit_filled_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"fallback_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"fallback_filled_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"skipped_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"skip_reason" text,
	"abandon_reason" text,
	"fallback_check" jsonb,
	"post_only_rejections" integer DEFAULT 0 NOT NULL,
	"reprice_attempts" integer DEFAULT 0 NOT NULL,
	"book_attempts" integer DEFAULT 0 NOT NULL,
	"step_seq" integer DEFAULT 0 NOT NULL,
	"monitor" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entry_executions_phase_valid" CHECK ("phase" IN ('PREPARING', 'LIMIT_WORKING', 'CANCEL_PENDING', 'FALLBACK_PENDING', 'FALLBACK_SUBMITTED', 'FINALIZING', 'COMPLETE')),
	CONSTRAINT "entry_executions_cancel_purpose_valid" CHECK ("cancel_purpose" IS NULL OR "cancel_purpose" IN ('REPRICE', 'FALLBACK', 'ABANDON')),
	CONSTRAINT "entry_executions_side_valid" CHECK ("side" IN ('LONG', 'SHORT'))
);--> statement-breakpoint
CREATE INDEX "entry_executions_owner_idx" ON "entry_executions" ("owner_id", "created_at");--> statement-breakpoint

CREATE TABLE "venue_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL REFERENCES "users"("id"),
	"paper_account_id" uuid NOT NULL REFERENCES "paper_accounts"("id"),
	"instrument_id" uuid NOT NULL REFERENCES "instruments"("id"),
	"intent_id" uuid REFERENCES "order_intents"("id"),
	"position_id" uuid REFERENCES "positions"("id"),
	"target_level_id" text,
	"purpose" text NOT NULL,
	"side" text NOT NULL,
	"action" text NOT NULL,
	"order_type" text NOT NULL,
	"post_only" boolean DEFAULT false NOT NULL,
	"client_order_id" text NOT NULL,
	"exchange_order_id" text,
	"price" numeric(32, 12),
	"requested_contracts" numeric(28, 12) NOT NULL,
	"filled_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"avg_fill_price" numeric(32, 12),
	"fee" numeric(28, 8),
	"maker_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"taker_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"unknown_liquidity_contracts" numeric(28, 12) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'PENDING_SUBMIT' NOT NULL,
	"exchange_status" text,
	"reason" text,
	"request" jsonb,
	"response" jsonb,
	"reference" jsonb,
	"cancel_requests" integer DEFAULT 0 NOT NULL,
	"status_checks" integer DEFAULT 0 NOT NULL,
	"submitted_at" timestamp with time zone,
	"cancel_requested_at" timestamp with time zone,
	"final_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "venue_orders_purpose_valid" CHECK ("purpose" IN ('ENTRY_LIMIT', 'ENTRY_MARKET_FALLBACK', 'TP_LIMIT')),
	CONSTRAINT "venue_orders_status_valid" CHECK ("status" IN ('PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING', 'CANCELED', 'FILLED', 'REJECTED', 'NOT_AT_VENUE')),
	CONSTRAINT "venue_orders_kind_valid" CHECK ("side" IN ('LONG', 'SHORT') AND "action" IN ('OPEN', 'CLOSE') AND "order_type" IN ('LIMIT', 'MARKET')),
	CONSTRAINT "venue_orders_links" CHECK (("purpose" LIKE 'ENTRY_%' AND "intent_id" IS NOT NULL) OR ("purpose" = 'TP_LIMIT' AND "position_id" IS NOT NULL AND "target_level_id" IS NOT NULL)),
	CONSTRAINT "venue_orders_quantities" CHECK ("requested_contracts" > 0 AND "filled_contracts" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "venue_orders_client_order_key" ON "venue_orders" ("client_order_id");--> statement-breakpoint
CREATE INDEX "venue_orders_intent_idx" ON "venue_orders" ("intent_id");--> statement-breakpoint
CREATE INDEX "venue_orders_position_idx" ON "venue_orders" ("position_id");--> statement-breakpoint
CREATE UNIQUE INDEX "venue_orders_one_fallback_per_intent" ON "venue_orders" ("intent_id") WHERE "purpose" = 'ENTRY_MARKET_FALLBACK';--> statement-breakpoint
CREATE UNIQUE INDEX "venue_orders_one_live_entry_limit" ON "venue_orders" ("intent_id") WHERE "purpose" = 'ENTRY_LIMIT' AND "status" IN ('PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING');--> statement-breakpoint
CREATE UNIQUE INDEX "venue_orders_one_live_tp_leg" ON "venue_orders" ("position_id", "target_level_id") WHERE "purpose" = 'TP_LIMIT' AND "status" IN ('PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING');
