-- Rollback of 0051_m41_trading_schedule_windows: restores trading_window_start / trading_window_end.
-- Run ONLY together with a rollback of the application code to a revision before 0051.
-- Refuses (and changes nothing) when a block uses more than one enabled window, because the old
-- single-window model cannot represent it. Disabled windows are dropped.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/ops/rollback-0051-trading-schedule.sql
BEGIN;

DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM order_blocks
   WHERE trading_schedule->>'mode' = 'WINDOWS'
     AND (SELECT count(*) FROM jsonb_array_elements(trading_schedule->'windows') w WHERE (w->>'enabled')::boolean) <> 1;
  IF n > 0 THEN
    RAISE EXCEPTION 'ROLLBACK_0051_REFUSED: % block(s) use zero or several enabled windows', n;
  END IF;
END $$;

ALTER TABLE order_blocks ADD COLUMN IF NOT EXISTS trading_window_start text;
ALTER TABLE order_blocks ADD COLUMN IF NOT EXISTS trading_window_end text;

UPDATE order_blocks b
   SET trading_window_start = w->>'start', trading_window_end = w->>'end'
  FROM LATERAL (SELECT w FROM jsonb_array_elements(b.trading_schedule->'windows') w WHERE (w->>'enabled')::boolean LIMIT 1) x
 WHERE b.trading_schedule->>'mode' = 'WINDOWS';

ALTER TABLE order_blocks ADD CONSTRAINT order_blocks_trading_window_valid CHECK ((trading_window_start IS NULL AND trading_window_end IS NULL) OR (trading_window_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND trading_window_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND trading_window_start <> trading_window_end));
ALTER TABLE order_blocks DROP CONSTRAINT IF EXISTS order_blocks_trading_schedule_shape;
ALTER TABLE order_blocks DROP COLUMN trading_schedule;
-- Forget 0051 so a later deploy re-applies it (created_at = the journal's "when").
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797033600000;

COMMIT;
