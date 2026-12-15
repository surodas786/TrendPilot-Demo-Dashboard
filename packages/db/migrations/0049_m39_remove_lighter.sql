-- Remove Lighter as an active exchange (15 Dec 2026). Historical records are kept unchanged:
-- trades, fills, positions, ledger entries, fees, P&L, audit events, lighter_txs and the 'LIGHTER'
-- values allowed by the existing CHECK constraints (so old rows stay valid and reportable).
-- Only ACTIVE configuration changes, and it is copied to legacy_lighter_removal first.
--
-- Safe and repeatable:
--  1. Guard: if any Lighter position is OPEN, any Lighter order intent is unresolved, or any Lighter
--     send is unconfirmed, the migration raises and NOTHING changes (monitoring and credentials are
--     still needed to manage that exposure). Positions are never closed here.
--  2. Counts of the configuration about to change are written to audit_events (and RAISE NOTICE).
--  3. Reversible configuration is backed up (no secret is copied): order-block status, signal-route
--     target enabled flag, instrument status / live_allowed, connection status flags.
--  4. Changes: Lighter connections are revoked with the same fields the application's revoke clears
--     (sealed API key and secret blanked: the credentials are deleted, not hidden); order blocks on
--     Lighter contracts are PAUSED; Lighter signal-route targets are disabled; Lighter contracts are
--     DISABLED and removed from the Live allowlist. An investor whose only exchange was Lighter is
--     left with no active exchange and no running block. Nothing is switched to MEXC or Bitunix.
-- Every statement only touches rows still in their active state, so running it again changes nothing.
-- Rollback of the configuration: scripts/ops/rollback-0049-remove-lighter.sql (credentials cannot be
-- restored by design; the investor would have to reconnect).

DO $$
DECLARE
  open_positions integer;
  unresolved_intents integer;
  unconfirmed_sends integer := 0;
BEGIN
  SELECT count(*) INTO open_positions
    FROM positions p
    JOIN paper_accounts a ON a.id = p.paper_account_id
    JOIN instruments i ON i.id = p.instrument_id
   WHERE p.status = 'OPEN' AND (a.exchange = 'LIGHTER' OR i.exchange = 'LIGHTER');
  SELECT count(*) INTO unresolved_intents
    FROM order_intents o
    JOIN paper_accounts a ON a.id = o.paper_account_id
    JOIN instruments i ON i.id = o.instrument_id
   WHERE o.state IN ('INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN') AND (a.exchange = 'LIGHTER' OR i.exchange = 'LIGHTER');
  IF to_regclass('public.lighter_txs') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM lighter_txs WHERE state IN (''SENDING'', ''UNKNOWN'')' INTO unconfirmed_sends;
  END IF;
  IF open_positions > 0 OR unresolved_intents > 0 OR unconfirmed_sends > 0 THEN
    RAISE EXCEPTION 'LIGHTER_EXPOSURE: % open Lighter position(s), % unresolved Lighter order intent(s), % unconfirmed Lighter send(s). Lighter removal aborted; nothing was changed. Resolve them first (npm run ops:lighter-exposure lists them).', open_positions, unresolved_intents, unconfirmed_sends;
  END IF;
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "legacy_lighter_removal" (
  "id" bigserial PRIMARY KEY,
  "removed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "kind" text NOT NULL,
  "ref_id" uuid NOT NULL,
  "before" jsonb NOT NULL,
  CONSTRAINT "legacy_lighter_removal_kind_valid" CHECK ("kind" IN ('CONNECTION', 'ORDER_BLOCK', 'ROUTE_TARGET', 'INSTRUMENT'))
);--> statement-breakpoint

INSERT INTO "audit_events" ("action", "target_type", "target_id", "result", "metadata", "correlation_id")
SELECT 'EXCHANGE_SUPPORT_REMOVED', 'exchange', 'LIGHTER', 'SUCCESS',
  jsonb_build_object(
    'connectionsToRevoke', (SELECT count(*) FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED'),
    'investorsWithLighterConnection', (SELECT count(DISTINCT owner_id) FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED'),
    'investorsLeftWithoutActiveExchange', (SELECT count(DISTINCT c.owner_id) FROM exchange_connections c WHERE c.exchange = 'LIGHTER' AND c.status <> 'REVOKED'
        AND NOT EXISTS (SELECT 1 FROM exchange_connections o WHERE o.owner_id = c.owner_id AND o.exchange <> 'LIGHTER' AND o.status <> 'REVOKED')),
    'orderBlocksToPause', (SELECT count(*) FROM order_blocks b JOIN instruments i ON i.id = b.instrument_id WHERE i.exchange = 'LIGHTER' AND b.status = 'ACTIVE'),
    'orderBlocksOnLighter', (SELECT count(*) FROM order_blocks b JOIN instruments i ON i.id = b.instrument_id WHERE i.exchange = 'LIGHTER'),
    'routeTargetsToDisable', (SELECT count(*) FROM signal_route_targets WHERE exchange = 'LIGHTER' AND enabled),
    'instrumentsToDisable', (SELECT count(*) FROM instruments WHERE exchange = 'LIGHTER' AND (status = 'PUBLISHED' OR live_allowed)),
    'lighterAccountsKept', (SELECT count(*) FROM paper_accounts WHERE exchange = 'LIGHTER'),
    'lighterPositionsKept', (SELECT count(*) FROM positions p JOIN paper_accounts a ON a.id = p.paper_account_id WHERE a.exchange = 'LIGHTER')
  ),
  'migration-0049-remove-lighter'
WHERE EXISTS (SELECT 1 FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED')
   OR EXISTS (SELECT 1 FROM order_blocks b JOIN instruments i ON i.id = b.instrument_id WHERE i.exchange = 'LIGHTER' AND b.status = 'ACTIVE')
   OR EXISTS (SELECT 1 FROM signal_route_targets WHERE exchange = 'LIGHTER' AND enabled)
   OR EXISTS (SELECT 1 FROM instruments WHERE exchange = 'LIGHTER' AND (status = 'PUBLISHED' OR live_allowed));--> statement-breakpoint

-- Backups (no secret is copied).
INSERT INTO "legacy_lighter_removal" ("kind", "ref_id", "before")
SELECT 'CONNECTION', id, jsonb_build_object('ownerId', owner_id, 'status', status, 'liveEnabled', live_enabled, 'activatedAt', activated_at, 'approvedAt', approved_at, 'approvedBy', approved_by, 'accountRef', account_ref, 'keyFingerprint', key_fingerprint)
  FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED';--> statement-breakpoint
INSERT INTO "legacy_lighter_removal" ("kind", "ref_id", "before")
SELECT 'ORDER_BLOCK', b.id, jsonb_build_object('ownerId', b.owner_id, 'status', b.status, 'instrumentId', b.instrument_id)
  FROM order_blocks b JOIN instruments i ON i.id = b.instrument_id WHERE i.exchange = 'LIGHTER' AND b.status = 'ACTIVE';--> statement-breakpoint
INSERT INTO "legacy_lighter_removal" ("kind", "ref_id", "before")
SELECT 'ROUTE_TARGET', id, jsonb_build_object('routeId', route_id, 'instrumentId', instrument_id, 'enabled', enabled)
  FROM signal_route_targets WHERE exchange = 'LIGHTER' AND enabled;--> statement-breakpoint
INSERT INTO "legacy_lighter_removal" ("kind", "ref_id", "before")
SELECT 'INSTRUMENT', id, jsonb_build_object('status', status, 'liveAllowed', live_allowed)
  FROM instruments WHERE exchange = 'LIGHTER' AND (status = 'PUBLISHED' OR live_allowed);--> statement-breakpoint

-- One audit row per deleted credential, the same shape the application's revoke writes.
INSERT INTO "audit_events" ("action", "target_type", "target_id", "result", "metadata", "correlation_id")
SELECT 'LIVE_CONNECTION_REVOKE', 'exchange_connection', id::text, 'SUCCESS', jsonb_build_object('exchange', 'LIGHTER', 'reason', 'EXCHANGE_SUPPORT_REMOVED'), 'migration-0049-remove-lighter'
  FROM exchange_connections WHERE exchange = 'LIGHTER' AND status <> 'REVOKED';--> statement-breakpoint
-- Credentials: the same fields revokeConnection clears (sealed key and secret blanked).
UPDATE "exchange_connections"
   SET status = 'REVOKED', api_key_sealed = '', secret_sealed = '', live_enabled = false, activated_at = NULL, approved_at = NULL, approved_by = NULL, position_mode = NULL, revision = revision + 1, updated_at = now()
 WHERE exchange = 'LIGHTER' AND status <> 'REVOKED';--> statement-breakpoint
UPDATE "order_blocks" b SET status = 'PAUSED', updated_at = now()
  FROM instruments i WHERE i.id = b.instrument_id AND i.exchange = 'LIGHTER' AND b.status = 'ACTIVE';--> statement-breakpoint
UPDATE "signal_route_targets" SET enabled = false, updated_at = now() WHERE exchange = 'LIGHTER' AND enabled;--> statement-breakpoint
UPDATE "instruments" SET status = 'DISABLED', live_allowed = false, updated_at = now() WHERE exchange = 'LIGHTER' AND (status = 'PUBLISHED' OR live_allowed);
