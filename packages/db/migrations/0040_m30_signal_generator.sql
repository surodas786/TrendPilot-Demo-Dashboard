-- Signal generator identity (1 Dec 2026): Supertrend and "Hull Suite by InSilico", additive only.
--
-- * strategy_packages.signal_generator: the TradingView indicator of a lineage. Every existing package
--   becomes SUPERTREND (the column default; the only generator before this release). Fixed after
--   creation (trigger below).
-- * strategy_versions: signal_generator (copied from the package on insert) and the Hull Suite input
--   settings. ATR length/factor become nullable because a Hull version has none; a CHECK keeps every
--   Supertrend row exactly as before (ATR set, Hull columns empty). ADD COLUMN with a constant
--   default and DROP NOT NULL rewrite no row and fire no row trigger, so published versions are not
--   modified and their immutability trigger stays in force.
-- * signal_routes.signal_generator (derived from the package by trigger). The single "one enabled
--   route per source tuple" index is split: Supertrend keeps exactly that rule (its alerts carry no
--   strategy_id, so the tuple must stay unambiguous); every enabled route is also unique per tuple AND
--   package, so a Hull route can share the chart, interval and action with a Supertrend route.
-- * signal_events.signal_generator: snapshotted from the route at intake (history labels). Existing
--   events are SUPERTREND.

ALTER TABLE "strategy_packages" ADD COLUMN "signal_generator" text DEFAULT 'SUPERTREND' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_packages" ADD CONSTRAINT "strategy_packages_signal_generator_valid" CHECK ("signal_generator" IN ('SUPERTREND', 'HULL_SUITE'));--> statement-breakpoint

CREATE OR REPLACE FUNCTION strategy_packages_generator_fixed() RETURNS trigger AS $$
BEGIN
  IF NEW.signal_generator IS DISTINCT FROM OLD.signal_generator THEN
    RAISE EXCEPTION 'the signal generator of strategy package % is fixed at creation', OLD.id USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER strategy_packages_generator_fixed
  BEFORE UPDATE ON strategy_packages
  FOR EACH ROW EXECUTE FUNCTION strategy_packages_generator_fixed();
--> statement-breakpoint

ALTER TABLE "strategy_versions" ADD COLUMN "signal_generator" text DEFAULT 'SUPERTREND' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "hull_variation" text;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "hull_source" text;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "hull_length" integer;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "hull_length_multiplier" numeric(10, 4);--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD COLUMN "hull_use_htf" boolean;--> statement-breakpoint
ALTER TABLE "strategy_versions" ALTER COLUMN "atr_length" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ALTER COLUMN "atr_factor" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_versions" ADD CONSTRAINT "strategy_versions_generator_settings" CHECK (
  ("signal_generator" = 'SUPERTREND'
    AND "atr_length" IS NOT NULL AND "atr_factor" IS NOT NULL
    AND "hull_variation" IS NULL AND "hull_source" IS NULL AND "hull_length" IS NULL AND "hull_length_multiplier" IS NULL AND "hull_use_htf" IS NULL)
  OR
  ("signal_generator" = 'HULL_SUITE'
    AND "atr_length" IS NULL AND "atr_factor" IS NULL
    AND "hull_variation" IN ('HMA', 'THMA', 'EHMA')
    AND "hull_source" IN ('close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4')
    AND "hull_length" >= 2 AND "hull_length_multiplier" > 0
    -- Higher-timeframe Hull is not supported (confirmed chart-bar signals only).
    AND "hull_use_htf" = false)
);--> statement-breakpoint

-- A version always has its package's generator (set on insert; published rows never change).
CREATE OR REPLACE FUNCTION strategy_versions_generator_from_package() RETURNS trigger AS $$
BEGIN
  NEW.signal_generator := (SELECT signal_generator FROM strategy_packages WHERE id = NEW.package_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER strategy_versions_generator_from_package
  BEFORE INSERT ON strategy_versions
  FOR EACH ROW EXECUTE FUNCTION strategy_versions_generator_from_package();
--> statement-breakpoint

ALTER TABLE "signal_routes" ADD COLUMN "signal_generator" text DEFAULT 'SUPERTREND' NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION signal_routes_generator_from_package() RETURNS trigger AS $$
BEGIN
  NEW.signal_generator := (SELECT signal_generator FROM strategy_packages WHERE id = NEW.package_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER signal_routes_generator_from_package
  BEFORE INSERT OR UPDATE OF package_id ON signal_routes
  FOR EACH ROW EXECUTE FUNCTION signal_routes_generator_from_package();
--> statement-breakpoint
DROP INDEX IF EXISTS "signal_routes_tuple_key";--> statement-breakpoint
CREATE UNIQUE INDEX "signal_routes_tuple_key" ON "signal_routes" USING btree ("ingress_id", "source_exchange", "source_symbol", "interval", "action") WHERE "enabled" AND "signal_generator" = 'SUPERTREND';--> statement-breakpoint
CREATE UNIQUE INDEX "signal_routes_package_tuple_key" ON "signal_routes" USING btree ("ingress_id", "source_exchange", "source_symbol", "interval", "action", "package_id") WHERE "enabled";--> statement-breakpoint

ALTER TABLE "signal_events" ADD COLUMN "signal_generator" text DEFAULT 'SUPERTREND' NOT NULL;
