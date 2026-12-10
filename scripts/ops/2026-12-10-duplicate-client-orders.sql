-- READ-ONLY: the Operations page's DUPLICATE_CLIENT_ORDER alerts (one TrendPilot client order ID on two
-- or more exchange orders), with every exchange order ID, when it was created, its statuses and fills,
-- and the TrendPilot intent behind the client ID. Decides whether the alerts are only the 7 Dec 2026
-- XAG duplicate-entry incident or something newer.
-- READ ONLY transaction, ends with ROLLBACK. Nothing is changed, retried, cancelled or sent to an
-- exchange. No credentials, keys, tokens or email addresses are selected (owners by id only).
--
--   psql "$DATABASE_URL" -f scripts/ops/2026-12-10-duplicate-client-orders.sql
\set ON_ERROR_STOP on
\pset pager off
\x auto
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL TIME ZONE 'UTC';

-- 1. Duplicate groups exactly as the alert computes them (last 7 days), plus when each group was first
--    and last seen. A group whose last_seen is after 2026-12-08 is NOT the 7 Dec incident.
--    (The same CTE is repeated in queries 2–4: a READ ONLY transaction cannot create even a temp view.)
WITH dup AS (
  SELECT ev.connection_id, ev.owner_id, ev.exchange, ev.detail->>'clientId' AS client_id,
         count(DISTINCT ev.exchange_order_id) AS exchange_orders, max(ev.symbol) AS symbol,
         min(ev.created_at) AS first_seen, max(ev.created_at) AS last_seen
  FROM exchange_account_events ev
  WHERE ev.kind = 'ORDER' AND ev.origin = 'TRENDPILOT' AND ev.created_at >= now() - interval '7 days'
  GROUP BY 1, 2, 3, 4
  HAVING count(DISTINCT ev.exchange_order_id) > 1
)
SELECT * FROM dup ORDER BY last_seen DESC;

-- 2. Every exchange order of those client IDs: first seen, exchange create/update time, every status seen,
--    the latest status, ordered and filled quantity, average price, reduce-only and where it was seen.
WITH dup AS (
  SELECT ev.connection_id, ev.owner_id, ev.exchange, ev.detail->>'clientId' AS client_id,
         count(DISTINCT ev.exchange_order_id) AS exchange_orders, max(ev.symbol) AS symbol,
         min(ev.created_at) AS first_seen, max(ev.created_at) AS last_seen
  FROM exchange_account_events ev
  WHERE ev.kind = 'ORDER' AND ev.origin = 'TRENDPILOT' AND ev.created_at >= now() - interval '7 days'
  GROUP BY 1, 2, 3, 4
  HAVING count(DISTINCT ev.exchange_order_id) > 1
)
SELECT d.client_id, ev.exchange_order_id, max(ev.symbol) AS symbol, max(ev.side) AS side,
       min(ev.created_at) AS first_seen_by_trendpilot,
       min(ev.business_time) AS exchange_first_time, max(ev.business_time) AS exchange_last_time,
       array_agg(DISTINCT ev.detail->>'status') AS statuses_seen,
       (array_agg(ev.detail->>'status' ORDER BY coalesce(ev.business_time, ev.created_at) DESC, ev.created_at DESC))[1] AS latest_status,
       max(ev.detail->>'qty') AS order_qty,
       max(coalesce(ev.detail->>'tradeQty', ev.detail->>'dealAmount')) AS filled_qty,
       max(coalesce(ev.detail->>'avgPrice', ev.detail->>'averagePrice')) AS avg_price,
       bool_or((ev.detail->>'reduceOnly')::boolean) AS reduce_only,
       array_agg(DISTINCT ev.source) AS seen_via
FROM dup d
JOIN exchange_account_events ev ON ev.connection_id = d.connection_id AND ev.kind = 'ORDER' AND ev.detail->>'clientId' = d.client_id
GROUP BY d.client_id, ev.exchange_order_id
ORDER BY d.client_id, exchange_first_time;

-- 3. Exchange fills (trades) of those client IDs, per exchange order: count, quantity, VWAP, fees, time range.
WITH dup AS (
  SELECT ev.connection_id, ev.owner_id, ev.exchange, ev.detail->>'clientId' AS client_id,
         count(DISTINCT ev.exchange_order_id) AS exchange_orders, max(ev.symbol) AS symbol,
         min(ev.created_at) AS first_seen, max(ev.created_at) AS last_seen
  FROM exchange_account_events ev
  WHERE ev.kind = 'ORDER' AND ev.origin = 'TRENDPILOT' AND ev.created_at >= now() - interval '7 days'
  GROUP BY 1, 2, 3, 4
  HAVING count(DISTINCT ev.exchange_order_id) > 1
)
SELECT d.client_id, ev.exchange_order_id, count(*) AS trades,
       sum((ev.detail->>'qty')::numeric) AS filled_qty,
       round(sum((ev.detail->>'qty')::numeric * (ev.detail->>'price')::numeric) / nullif(sum((ev.detail->>'qty')::numeric), 0), 8) AS vwap,
       sum((ev.detail->>'fee')::numeric) AS fees,
       min(ev.business_time) AS first_trade, max(ev.business_time) AS last_trade
FROM dup d
JOIN exchange_account_events ev ON ev.connection_id = d.connection_id AND ev.kind = 'FILL' AND ev.detail->>'clientId' = d.client_id
GROUP BY d.client_id, ev.exchange_order_id
ORDER BY d.client_id, first_trade;

-- 4. The TrendPilot intent behind each client ID: kind, state, the ONE exchange order ID it recorded, its
--    signal event and decision, and the fills TrendPilot booked for it.
WITH dup AS (
  SELECT ev.connection_id, ev.owner_id, ev.exchange, ev.detail->>'clientId' AS client_id,
         count(DISTINCT ev.exchange_order_id) AS exchange_orders, max(ev.symbol) AS symbol,
         min(ev.created_at) AS first_seen, max(ev.created_at) AS last_seen
  FROM exchange_account_events ev
  WHERE ev.kind = 'ORDER' AND ev.origin = 'TRENDPILOT' AND ev.created_at >= now() - interval '7 days'
  GROUP BY 1, 2, 3, 4
  HAVING count(DISTINCT ev.exchange_order_id) > 1
)
SELECT d.client_id, oi.id AS intent_id, oi.kind, oi.side, oi.exit_reason, oi.state, oi.state_reason,
       oi.exchange_order_id AS intent_exchange_order_id, oi.contracts, oi.filled_contracts,
       oi.created_at, oi.updated_at, oi.event_id, e.bar_open_at AS signal_bar_open, e.action AS signal_action,
       (SELECT count(*) FROM fills f WHERE f.intent_id = oi.id) AS booked_fills,
       (SELECT sum(f.contracts) FROM fills f WHERE f.intent_id = oi.id) AS booked_contracts
FROM dup d
LEFT JOIN order_intents oi ON oi.client_order_id = d.client_id
LEFT JOIN signal_events e ON e.id = oi.event_id
ORDER BY oi.created_at;

-- 5. Did any TrendPilot order on XAG/XAU go out after 10 Dec 00:00 UTC (i.e. after the 10 Dec signal)?
--    Expected for the 10 Dec 10:30 XAG signal: no intent (both entries skipped).
SELECT oi.id, i.exchange, i.symbol, oi.kind, oi.state, oi.client_order_id, oi.exchange_order_id, oi.created_at
FROM order_intents oi
JOIN instruments i ON i.id = oi.instrument_id
WHERE oi.mode = 'LIVE' AND i.symbol IN ('XAGUSDT', 'XAUUSDT') AND oi.created_at >= '2026-12-10 00:00:00+00'
ORDER BY oi.created_at;

ROLLBACK;
