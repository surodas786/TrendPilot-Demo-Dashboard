-- ADX/DI candle recovery: durable refetch budget per signal candle (10 Dec 2026, INVALID_CANDLE review).
-- Additive. Market data bookkeeping only: no investor, account, order or credential data.
--
-- One row per public-API refetch of the candle window behind one signal candle
-- (contract, timeframe, signal candle open). The primary key with attempt 1..4 is the enforced
-- limit: a refetch happens only after its row is inserted (INSERT … ON CONFLICT DO NOTHING), so
-- worker restarts, duplicate dispatch jobs and several worker processes share the same four
-- attempts instead of each getting their own. persistent = the refetch returned the same failing
-- data; the entry is then decided at once (CANDLE_RECOVERY_EXHAUSTED).
-- Rows are deleted with their contract (instruments) only; at most four per affected signal candle.

CREATE TABLE IF NOT EXISTS "market_candle_recovery_fetches" (
  "instrument_id" uuid NOT NULL REFERENCES "instruments"("id"),
  "interval" text NOT NULL,
  "signal_bar_open" timestamp with time zone NOT NULL,
  "attempt" integer NOT NULL,
  "window_bars" integer NOT NULL,
  "claimed_at" timestamp with time zone NOT NULL,
  "claimed_by" text,
  "outcome" text,
  "fetched" integer,
  "written" integer,
  "persistent" boolean DEFAULT false NOT NULL,
  "error" text,
  "cause_before" text,
  "cause_after" text,
  CONSTRAINT "market_candle_recovery_fetches_pk" PRIMARY KEY ("instrument_id", "interval", "signal_bar_open", "attempt"),
  CONSTRAINT "market_candle_recovery_fetches_attempt_range" CHECK ("attempt" BETWEEN 1 AND 4),
  CONSTRAINT "market_candle_recovery_fetches_outcome_valid" CHECK ("outcome" IS NULL OR "outcome" IN ('FETCHED', 'FETCH_FAILED'))
);
