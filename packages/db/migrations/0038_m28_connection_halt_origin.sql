-- Halt origin and recovery per exchange connection (29 Nov 2026).
-- Production 20–27 Nov 2026: the Live guard halted Bitunix connections on orders Bitunix had already
-- accepted and filled (UNCERTAIN_ORDER / PROTECTION_FAILURE after a short confirmation window), and
-- each halt stayed until an administrator resumed it. A halt now records who set it, what caused it
-- and whether the worker may lift it after a reconciliation confirms recovery (AUTO) or only an
-- administrator may (MANUAL). The last ended halt is kept for diagnosis.

ALTER TABLE "exchange_connections" ADD COLUMN "halt_origin" text;--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD COLUMN "halt_ref" text;--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD COLUMN "halt_recovery" text;--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD COLUMN "halt_recovery_note" text;--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD COLUMN "halt_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD COLUMN "last_halt" jsonb NOT NULL DEFAULT '{}'::jsonb;--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD CONSTRAINT "exchange_connections_halt_origin_valid" CHECK ("halt_origin" IS NULL OR "halt_origin" IN ('OPERATOR', 'INVESTOR', 'SYSTEM'));--> statement-breakpoint
ALTER TABLE "exchange_connections" ADD CONSTRAINT "exchange_connections_halt_recovery_valid" CHECK ("halt_recovery" IS NULL OR "halt_recovery" IN ('AUTO', 'MANUAL'));--> statement-breakpoint

-- Halts in place before this release: origin from the reason text written by each path. They are all
-- MANUAL: they predate the recovery rules, and lifting one could restart Live entries that were off
-- for days. An administrator reviews and resumes them as before.
UPDATE "exchange_connections"
SET "halt_origin" = CASE
      WHEN "halt_reason" LIKE 'OPERATOR %' THEN 'OPERATOR'
      WHEN "halt_reason" LIKE 'INVESTOR %' THEN 'INVESTOR'
      ELSE 'SYSTEM'
    END,
    "halt_ref" = CASE
      WHEN "halt_reason" ~ '^(UNCERTAIN_ORDER|PROTECTION_FAILURE) [0-9a-f]{32}$' THEN split_part("halt_reason", ' ', 2)
      ELSE NULL
    END,
    "halt_recovery" = 'MANUAL',
    "halt_recovery_note" = 'Halted before automatic recovery existed (migration 0038): an administrator reviews and resumes it.'
WHERE "entries_halted";
