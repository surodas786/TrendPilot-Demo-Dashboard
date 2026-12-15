-- Rollback of the CONFIGURATION changed by migration 0049 (Lighter removal). Run by an operator only
-- after rolling the code back to a revision that still supports Lighter:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/ops/rollback-0049-remove-lighter.sql
-- Restores order-block status, signal-route target enabled flags and instrument status / Live
-- allowlist from legacy_lighter_removal. Lighter CREDENTIALS are not restored: 0049 deleted them by
-- design; an investor must reconnect their Lighter key. Historical records were never changed.
BEGIN;
UPDATE order_blocks b SET status = (r.before->>'status')::block_status, updated_at = now()
  FROM legacy_lighter_removal r WHERE r.kind = 'ORDER_BLOCK' AND r.ref_id = b.id;
UPDATE signal_route_targets t SET enabled = (r.before->>'enabled')::boolean, updated_at = now()
  FROM legacy_lighter_removal r WHERE r.kind = 'ROUTE_TARGET' AND r.ref_id = t.id;
UPDATE instruments i SET status = (r.before->>'status')::instrument_status, live_allowed = (r.before->>'liveAllowed')::boolean, updated_at = now()
  FROM legacy_lighter_removal r WHERE r.kind = 'INSTRUMENT' AND r.ref_id = i.id;
INSERT INTO audit_events (action, target_type, target_id, result, metadata, correlation_id)
VALUES ('EXCHANGE_SUPPORT_REMOVAL_ROLLED_BACK', 'exchange', 'LIGHTER', 'SUCCESS', jsonb_build_object('restoredRows', (SELECT count(*) FROM legacy_lighter_removal WHERE kind <> 'CONNECTION')), 'rollback-0049');
-- To also drop the migration's own objects (after the configuration is restored):
--   DROP TABLE legacy_lighter_removal;
--   DELETE FROM drizzle.__drizzle_migrations WHERE hash = '<hash of 0049>';  -- then deploy pre-0049 code
COMMIT;
