-- READ-ONLY trace of the 10 Dec 2026 Bitunix XAGUSDT 5m BULLISH_FLIP (signal candle 10:30–10:35 UTC,
-- 16:30–16:35 Asia/Dhaka) whose entries were skipped with INDICATOR_DATA_INVALID / INVALID_CANDLE.
-- READ ONLY transaction, ends with ROLLBACK. Nothing is changed, retried, replayed or sent to Bitunix.
-- No credentials, tokens or account secrets are selected.
--
--   psql "$DATABASE_URL" -f scripts/ops/2026-12-10-xag-invalid-candle-trace.sql
\set ON_ERROR_STOP on
\pset pager off
\x auto
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL TIME ZONE 'UTC';

-- 1. The signal event(s) for that candle and their timing (webhook delay after the close).
SELECT e.id AS event_id, e.action, e.bar_open_at, e.bar_close_at, e.received_at,
       round(extract(epoch FROM e.received_at - e.bar_close_at)::numeric, 1) AS received_s_after_close,
       e.disposition, e.status, e.dispatched_at
FROM signal_events e
WHERE e.bar_open_at = '2026-12-10 10:30:00+00' AND e.action = 'BULLISH_FLIP'
ORDER BY e.received_at;

-- 2. Every entry decision of that event: the stored failing candle, rule values and source.
--    (Decisions before this fix stored the failing candle as dataProblem.candleOpen.)
SELECT d.order_block_id, sv.version AS strategy_version, d.status, d.reason, d.evaluated_at,
       d.detail->'adx'->>'cause' AS cause,
       d.detail->'adx'->'dataProblem' AS data_problem,
       d.detail->'adx'->>'candleSource' AS candle_source,
       d.detail->'adx'->>'analysisSymbol' AS analysis_symbol,
       d.detail->'adx'->>'windowBars' AS window_bars,
       d.detail->'adx'->'settings' AS settings
FROM signal_decisions d
JOIN signal_events e ON e.id = d.event_id
JOIN strategy_versions sv ON sv.id = d.strategy_version_id
WHERE e.bar_open_at = '2026-12-10 10:30:00+00' AND e.action = 'BULLISH_FLIP' AND d.step = 'ENTRY_V1'
ORDER BY d.evaluated_at;

-- 3. Stored Bitunix XAGUSDT 5m candles of the 171-candle window (170 + the candle before it) that the
--    old rule rejected (open outside [low, high]), with the previous candle's close. Expected after the
--    exchange convention: open = previous close on every row (open_is_prev_close = true).
WITH w AS (
  SELECT c.open_time, c.open, c.high, c.low, c.close, c.closed, c.source,
         lag(c.close) OVER (ORDER BY c.open_time) AS prev_close,
         lag(c.open_time) OVER (ORDER BY c.open_time) AS prev_open
  FROM market_candles c
  JOIN instruments i ON i.id = c.instrument_id
  WHERE i.exchange = 'BITUNIX' AND i.symbol = 'XAGUSDT' AND c.interval = '5'
    AND c.open_time BETWEEN '2026-12-09 20:15:00+00' AND '2026-12-10 10:30:00+00'
)
SELECT open_time, open, high, low, close, prev_close, (open = prev_close) AS open_is_prev_close,
       (prev_open = open_time - interval '5 minutes') AS consecutive, closed, source
FROM w
WHERE open_time >= '2026-12-09 20:20:00+00'
  AND (open > high OR open < low OR close > high OR close < low OR high < low OR low <= 0)
ORDER BY open_time;

-- 4. Window completeness: rows, sources and closed flags (170 needed for 14/14/rise 2, plus 1).
SELECT count(*) AS candles, count(*) FILTER (WHERE closed) AS closed, array_agg(DISTINCT source) AS sources,
       min(open_time) AS first_open, max(open_time) AS last_open
FROM market_candles c
JOIN instruments i ON i.id = c.instrument_id
WHERE i.exchange = 'BITUNIX' AND i.symbol = 'XAGUSDT' AND c.interval = '5'
  AND c.open_time BETWEEN '2026-12-09 20:20:00+00' AND '2026-12-10 10:30:00+00';

-- 5. Orders or intents for that event (expected: none, both entries were skipped).
SELECT oi.id, oi.order_block_id, oi.state, oi.created_at
FROM order_intents oi
JOIN signal_decisions d ON d.order_block_id = oi.order_block_id AND d.step = 'ENTRY_V1'
JOIN signal_events e ON e.id = d.event_id
WHERE e.bar_open_at = '2026-12-10 10:30:00+00' AND e.action = 'BULLISH_FLIP'
  AND oi.created_at BETWEEN e.received_at AND e.received_at + interval '10 minutes';

-- 6. The PINNED strategy version of each skipped decision: its stored ADX settings and signal max age
--    (expected for Hull Suite 5 Min v6: CONDITIONAL, 14/14, lower 18, upper 25, rising on, 2 rises,
--    DI scope CONDITIONAL_RANGE_ONLY, minimum DI difference 7, max age 120 s).
SELECT DISTINCT sv.id AS strategy_version_id, sp.name AS package, sv.version, sv.timeframe,
       sv.adx_mode, sv.adx_enabled, sv.adx_di_length, sv.adx_smoothing, sv.adx_conditional_lower,
       sv.adx_conditional_upper, sv.adx_require_rising, sv.adx_rise_count, sv.adx_di_scope,
       sv.adx_min_di_difference, sv.signal_max_age_seconds
FROM signal_decisions d
JOIN signal_events e ON e.id = d.event_id
JOIN strategy_versions sv ON sv.id = d.strategy_version_id
JOIN strategy_packages sp ON sp.id = sv.package_id
WHERE e.bar_open_at = '2026-12-10 10:30:00+00' AND e.action = 'BULLISH_FLIP' AND d.step = 'ENTRY_V1';

-- 7. The full stored window (171 rows: 20:20 … 10:30 UTC) to compare with the public Bitunix candles in
--    packages/domain/test/fixtures/bitunix_xagusdt_5m_20261210.json. Differences = rows to report.
SELECT c.open_time, c.open::text, c.high::text, c.low::text, c.close::text, c.closed, c.source, c.created_at
FROM market_candles c
JOIN instruments i ON i.id = c.instrument_id
WHERE i.exchange = 'BITUNIX' AND i.symbol = 'XAGUSDT' AND c.interval = '5'
  AND c.open_time BETWEEN '2026-12-09 20:20:00+00' AND '2026-12-10 10:30:00+00'
ORDER BY c.open_time;

-- 8. After deploying migration 0047: refetch attempts recorded for this candle (none expected: the
--    incident predates the fix).
SELECT to_regclass('public.market_candle_recovery_fetches') IS NOT NULL AS has_recovery_table \gset
\if :has_recovery_table
SELECT f.* FROM market_candle_recovery_fetches f
JOIN instruments i ON i.id = f.instrument_id
WHERE i.exchange = 'BITUNIX' AND i.symbol = 'XAGUSDT' AND f.signal_bar_open = '2026-12-10 10:30:00+00';
\else
\echo 'market_candle_recovery_fetches does not exist yet (migration 0047 not applied): section 8 skipped.'
\endif

ROLLBACK;
