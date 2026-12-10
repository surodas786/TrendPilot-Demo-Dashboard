-- Common Exit Definition: optional pair-specific overrides per exchange and trading pair (10 Dec 2026).
-- Additive. Nothing existing is rewritten and no exit value is invented.
--
-- * common_exit_pair_overrides: append-only published revisions, one version sequence per
--   (exchange, symbol). The pair key is the platform's unique contract key
--   instruments(exchange, symbol) (enforced by a foreign key), so Bitunix XAUUSDT, Bitunix XAGUSDT
--   and MEXC XAUUSDT are separate keys. The latest revision of a pair decides: enabled = true
--   ("Customize this pair") uses its plan; enabled = false ("Use global defaults") falls back to the
--   global Common Exit Definition, and a stored plan is kept only for review.
-- * No override row exists after this migration, so every pair keeps using the global definition
--   until an administrator explicitly enables an override.
-- * positions.exit_plan_admin_scope / exit_plan_pair_version record which admin definition a
--   position's exit plan came from. Existing rows stay NULL: an ADMIN position opened before this
--   migration came from the global definition (the only one that existed) and reads as GLOBAL.

CREATE TABLE IF NOT EXISTS "common_exit_pair_overrides" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "exchange" text NOT NULL,
  "symbol" text NOT NULL,
  "version" integer NOT NULL,
  "enabled" boolean NOT NULL,
  "plan" jsonb,
  "changes" jsonb NOT NULL,
  "scope" text NOT NULL,
  "note" text,
  "apply_result" jsonb,
  "author_id" uuid NOT NULL REFERENCES "users"("id"),
  "published_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "common_exit_pair_overrides_instrument_fk" FOREIGN KEY ("exchange", "symbol") REFERENCES "instruments"("exchange", "symbol"),
  CONSTRAINT "common_exit_pair_overrides_version_positive" CHECK ("version" > 0),
  CONSTRAINT "common_exit_pair_overrides_scope_valid" CHECK ("scope" IN ('FUTURE_ENTRIES', 'EXISTING_POSITIONS')),
  CONSTRAINT "common_exit_pair_overrides_plan_when_enabled" CHECK (NOT "enabled" OR "plan" IS NOT NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "common_exit_pair_overrides_pair_version_key" ON "common_exit_pair_overrides" ("exchange", "symbol", "version");--> statement-breakpoint

ALTER TABLE "positions" ADD COLUMN IF NOT EXISTS "exit_plan_admin_scope" text;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN IF NOT EXISTS "exit_plan_pair_version" integer;--> statement-breakpoint
ALTER TABLE "positions" DROP CONSTRAINT IF EXISTS "positions_exit_plan_admin_scope_valid";--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_exit_plan_admin_scope_valid" CHECK (
  ("exit_plan_admin_scope" IS NULL OR ("exit_plan_source" = 'ADMIN' AND "exit_plan_admin_scope" IN ('GLOBAL', 'PAIR')))
  AND ((coalesce("exit_plan_admin_scope", '') = 'PAIR') = ("exit_plan_pair_version" IS NOT NULL))
);
