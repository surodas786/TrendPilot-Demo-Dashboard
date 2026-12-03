-- Candle sync status per timeframe (3 Dec 2026), additive only.
--
-- market_feed_status.candle_sync: {"5": {lastAttemptAt, lastSuccessAt, lastError, lastErrorAt}, "15": …}
-- written by the closed-candle sync. Used for the EMA 200 readiness view (Admin → Market Data Feed)
-- and to classify EMA_UNAVAILABLE as "Sync failure" only when the sync was actually failing.
-- NULL on existing rows until the next sync; older code ignores the column.

ALTER TABLE "market_feed_status" ADD COLUMN "candle_sync" jsonb;
