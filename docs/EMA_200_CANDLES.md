# EMA 200: candle history, readiness and EMA_UNAVAILABLE diagnostics

Status: 3 Dec 2026. Code fixes 8c1fb88 (1 Dec) and the 3 Dec follow-up (migration `0042_m32_candle_sync_status`).
EMA 200 stays an optional strategy-version setting (Trend filter: Off / EMA 200) for Supertrend and Hull Suite alike.

## Policy (unchanged)

- Closed candles of the order block's **own** contract and exchange (`market_candles`, source `<EXCHANGE>_PUBLIC`
  or `FIXTURE`). Another exchange's candles are never substituted.
- The signal bar's own closed candle must be stored (open time = alert `bar_open_utc`). A forming candle never counts.
  Candles after the signal bar are never used (no look-ahead).
- At least **200 consecutive** closed candles back from the signal bar; the run may extend to 1,000.
  Seed = mean of the first 200 closes of the run, then `EMA += 2/201 × (close − EMA)` through the signal bar.
- A missing bar inside the window breaks the run (gap policy): nothing is interpolated or invented. The entry is
  skipped `EMA_UNAVAILABLE` until 200 consecutive bars exist again.
- The feed keeps 300 closed bars per contract and timeframe (5m and 15m): every PUBLISHED contract (or one with an
  open position) is backfilled on its first sync, including contracts enabled later, without a restart. Gaps inside
  the window are re-requested on each sync (bounded, idempotent upserts); a bar the exchange never publishes is
  reported once as `GAP_UNRESOLVED`.

## The timing race (cause of the 1 Dec incidents, see below)

TradingView fires a bar-close alert 1–5 s after the close. Bitunix's kline API publishes the closed bar about
0.8–1.5 s after the close (measured read-only on 3 Dec 2026, XAUUSDT/XAGUSDT 5m: 789–1,457 ms). Before 8c1fb88 the
Bitunix candle sync ran every 15 s and the entry was evaluated immediately, so the signal-bar candle was usually
not stored yet → `EMA_UNAVAILABLE`.

Since 8c1fb88:
- candle-only feeds (Bitunix, Lighter) sync every 2 s during the first minute after each 5m boundary;
- the sync mark advances only to the newest bar actually stored;
- an EMA 200 entry whose signal-bar candle is not stored yet, while the previous bar is, is re-dispatched every 3 s
  for at most 45 s and only inside the version's signal max age (job `signal.dispatch:<event>:ema-candle:<slot>`,
  deduplicated). The normal entry checks (freshness, price deviation, Live gates, sizing) run again at that point.
  An expired signal stays expired; one entry decision per block and event (no duplicate orders).

## Diagnostics beneath EMA_UNAVAILABLE

The public reason stays `EMA_UNAVAILABLE`. The decision records `emaDiagnostics` and the investor's Signals page
shows the category and the evidence:

| Category | Specific cause(s) |
|---|---|
| No history | `NO_CANDLE_HISTORY` |
| Insufficient history | `INSUFFICIENT_WARMUP` (fewer than 200 consecutive bars) |
| Missing eligible candle | `SIGNAL_CANDLE_NOT_STORED`, `SIGNAL_CANDLE_FORMING`, `MISSING_REQUIRED_CANDLE` (gap inside the window) |
| Stale history | `STALE_HISTORY` (newest stored bar well before the signal bar) |
| Alignment error | `INVALID_TIMESTAMP_ALIGNMENT` |
| Sync failure | `CANDLE_SYNC_FAILURE`: the contract's candle sync for that timeframe had failed after its last success when the signal was evaluated |

Recorded with each: exchange, instrument, timeframe, required (200) and available consecutive candles, signal
cutoff (signal bar open), latest eligible candle, where the history broke, and the last candle sync
(success/attempt/error times, sanitized error text from the public API).

`market_feed_status.candle_sync` (migration 0042) holds the per-timeframe sync outcome. Rows written before the
migration have none, so "Sync failure" is never claimed without a recorded error.

## Operations

- **Admin → Market Data Feed → EMA 200 candle readiness**: per published contract (or one with an EMA 200 order
  block) and timeframe: Ready / Insufficient history / Stale history / No history / Sync failure, consecutive count
  of 200, newest stored vs expected bar, last successful candle sync and error, number of EMA 200 order blocks.
- Read-only trace of past decisions: `npm run ops:ema-trace -- --source BITUNIX:XAUUSDT.P,BITUNIX:XAGUSDT.P --interval 5 --at 2026-12-01T06:00:00Z`
  (compares `market_candles.created_at` of the signal bar with the decision's `evaluated_at`).
