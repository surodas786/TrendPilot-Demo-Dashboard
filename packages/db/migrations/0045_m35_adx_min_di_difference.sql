-- Minimum DI difference for DI confirmation (10 Dec 2026). Additive and safe to re-run.
--
-- * strategy_versions.adx_min_di_difference: DI points (not a percentage), 0–100, 2 decimals.
--   Where DI confirmation is required (adx_di_scope), Long needs +DI > -DI AND (+DI - -DI) >= minimum,
--   Short needs -DI > +DI AND (-DI - +DI) >= minimum. Ignored when adx_di_scope = 'OFF'.
-- * ADD COLUMN with a constant default (0) rewrites no row and fires no row trigger, so published
--   (immutable) versions are untouched and every existing configuration keeps its exact behaviour:
--   with 0 the check is the plain direction check of migration 0044.
-- * Observation candidates (adx_observation_configs.candidate, jsonb) without the key read as 0.
-- * Older code ignores the column.

ALTER TABLE "strategy_versions" ADD COLUMN IF NOT EXISTS "adx_min_di_difference" numeric(5, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" DROP CONSTRAINT IF EXISTS "strategy_versions_adx_min_di_difference";--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD CONSTRAINT "strategy_versions_adx_min_di_difference" CHECK ("adx_min_di_difference" BETWEEN 0 AND 100);
