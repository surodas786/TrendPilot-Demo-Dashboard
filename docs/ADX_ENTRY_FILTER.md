# Optional ADX entry filter

Status: 4 Dec 2026. Migration `0043_m33_adx_entry_filter`. Off on every existing and new strategy version
unless an administrator turns it on. Nothing was enabled for any investor by this change.

ADX measures trend **strength**. It never chooses Long or Short, and it does not guarantee a profitable
trade. When on, it gates **new entries only**. Closes, stop losses, take profits, trailing exits,
liquidation protection and manual risk-reducing actions never wait for it.

## Configuration (Admin → Strategies → version draft)

The ADX section sits beside the EMA 200 trend filter. The two filters are independent: turning one on
never turns the other on, and each enabled filter must pass on its own.

| Setting | Default | Allowed |
|---|---|---|
| ADX entry filter | off | on / off |
| DI length | 14 | whole number 2–30 |
| ADX smoothing | 14 | whole number 2–30 |
| Activation threshold | 25 | 0–100, at most 2 decimals |
| Blocking threshold | 20 | 0–100, strictly below activation |
| Confirmation bars | 2 | whole number 1–10 |
| Timeframe | the strategy version's timeframe | fixed in this iteration (shown in the editor) |

The defaults are testing values. They have not been validated for any pair.

Validation happens in the browser and again on the server, with the same schema. The database also has
a CHECK constraint. Invalid values are rejected, even while the filter is off. They are never replaced
by defaults. An API call that sends no `adxFilter` block, such as an older client, gets the filter off.

A published version is immutable, so it is a configuration revision. To change any ADX value, publish a
new version and move the order blocks to it. The new version always starts with a fresh state.

API shape (strategy-version drafts and DTOs):

```json
"adxFilter": { "enabled": false, "diLength": 14, "adxSmoothing": 14, "activationThreshold": 25,
               "blockingThreshold": 20, "confirmationBars": 2, "timeframeMode": "STRATEGY" }
```

## Candle source

ADX uses the closed candles of the order block's **own execution contract** on its own exchange
(`<EXCHANGE>_PUBLIC`, or `FIXTURE` in replays and tests). This is the same rule as EMA 200. A Bitunix
contract never falls back to MEXC candles. A candle from another exchange's feed is ignored, which shows
up as a gap. The TradingView chart that sent the signal (for example `MEXC:XAUUSDT.P`) is recorded next
to the analysis contract (for example `BITUNIX:XAUUSDT 5m`), so a mismatch between the two is visible.
If the contract's exchange has no known public feed, the source is unresolved. ADX entries are then
blocked with `ADX_DATA_UNAVAILABLE` / `SOURCE_UNRESOLVED`.

## Calculation (Wilder)

`packages/domain/src/adx.ts`, `wilderAdx`:

- TR, +DM and −DM start at the second candle.
- Wilder RMA is seeded with the arithmetic mean of the first full period of valid values. After that,
  `rma += (x − rma) / n`. This is not an EMA and not a rolling mean.
- +DI = 100·RMA(+DM)/RMA(TR). DX = 100·|+DI − −DI| / (+DI + −DI).
- ADX = Wilder RMA of DX over the ADX smoothing period, seeded with the mean of the first DX values.
- The first ADX value is at candle index `diLength + adxSmoothing − 1` (27 for 14/14). Nothing before that
  index is a zero placeholder.
- A zero true range (flat candles) gives +DI = −DI = DX = 0, so the strength is zero and the check fails.
  Equal up and down moves count for neither side. Results are always finite.
- **Warm-up:** `diLength + adxSmoothing + 6 × max(diLength, adxSmoothing)` consecutive closed candles.
  That is 112 for 14/14 and at most 240 for 30/30, which fits inside the feed's 300-bar backfill. The six
  extra periods leave about 0.25 % of the seed's influence, so values agree with a long-history chart
  calculation to well under one ADX point.
- **Verification:** `packages/domain/test/adx.test.ts` compares the result with an independently written
  Wilder implementation (running-sum form) on 400 pseudo-random candles, for several period pairs. Both
  use the same candles and the same initialization. The tolerance is 1e-9 ADX points, which allows only
  for the different floating-point arithmetic order. There is no seed difference.

## Entry permission state

There is one row in `adx_filter_states` for each strategy version × contract × timeframe. Its
`config_hash` covers the source, every parameter and the time the revision took effect (the version's
publication). Permission is BLOCKED or ALLOWED. Readiness (WARMING_UP / READY / UNAVAILABLE) is kept
separately.

- A new context starts BLOCKED with 0 confirmations. Only candles that close **after the version was
  published** count. Warm-up history is used for the calculation only.
- On each newly completed candle that is observed on time:
  - While BLOCKED: ADX ≥ activation adds a confirmation. When the count reaches the required number of
    confirmation bars, the state becomes ALLOWED. Any lower value resets the count to 0.
  - While ALLOWED: ADX below the blocking threshold returns the state to BLOCKED with 0 confirmations.
    Otherwise it stays ALLOWED, including at exactly the blocking threshold.
- **On time** means processed within 120 s of the candle's close. The worker refreshes every 5 s and
  again right before each signal dispatch and reversal. A candle processed later than that (feed or
  worker outage, backfill) is used for continuity only. It does not count, and it resets the
  sequence. So after an interruption, fresh confirmations are always required.
- Missing, stale or gapped data, insufficient history, or misaligned timestamps all do the same thing:
  permission BLOCKED, count 0, and none of that data is processed as an ADX observation.
- Each closed candle counts once. The refresh runs in its own short transaction under a row lock, and
  only processes candles newer than `last_candle_open`. Repeated webhooks, retries, page refreshes and
  several workers cannot add a confirmation twice. Trading transactions only read the state.
- The market data and the calculation are shared by every block on the same version and contract.
  Decisions and logs stay per investor.
- Turning ADX off (a version with ADX off) bypasses it at once. No candle is read and no state is used.

Freshness at decision time: the state must have processed the signal bar's own candle. For rechecks, it
must have processed the newest closed bar, or the one before it while the newest is inside its 120 s
publication grace. This scales with the timeframe (5m or 15m).

## Where the gate applies

- **Signal entries.** These go through `assessEntry` → `evaluatePaperEntry`, which is shared by Paper,
  Live, Supertrend and Hull Suite. The gate runs after the EMA check. Both results are recorded on the
  decision.
- **Reversal opening leg** (`paper.reverse`). The close is requested and confirmed first. ADX is checked
  only for the new entry. If ADX blocks, the position stays flat and the skipped entry is recorded. If
  the close fails, no reverse entry is opened (existing rule).
- **Submission recheck** (`paper.submit`, before an order is sent). If ADX now blocks, the entry is
  cancelled with `<REASON> at submission`. A skipped signal is never queued for later. A new eligible
  signal is required.
- **Resting maker entries** (Bitunix Post Only). Each step checks ADX. If it blocks, the remaining entry
  quantity is cancelled (`ADX_ENTRY_BLOCKED`), with no market fallback. Fills that race the cancel are
  reconciled, and the filled part is booked with its stop loss and exits. It is never closed just
  because ADX blocked.
- **Signal-bar candle not stored yet.** Entries use the existing bounded wait (re-dispatch every 3 s for
  up to 45 s, inside the signal max age), as for EMA 200. If the candle is still missing after that, the
  entry is skipped with a data reason. Exits never wait.

Reasons (machine-readable, recorded in `signal_decisions.reason` and `detail.adx`):

`ADX_WARMING_UP`, `ADX_DATA_UNAVAILABLE`, `ADX_DATA_STALE`, `ADX_BELOW_ACTIVATION`,
`ADX_CONFIRMATION_PENDING`, `ADX_BELOW_BLOCKING_THRESHOLD` (skips); `ADX_ENTRY_ALLOWED` and
`ADX_DISABLED` (passes).

A state that is ALLOWED with ADX at 23 is logged as allowed. A block can mean weak strength, an
incomplete confirmation sequence or missing data. It does not always mean sideways movement.

`detail.adx` records:

- the signal event, the account reference and the strategy version
- the signal direction and signal source
- the analysis exchange, symbol, source and timeframe
- the parameters, the ADX / +DI / −DI values and the ADX candle open and close
- the signal bar close and the decision time
- the permission, readiness and confirmation progress (for example `1/2`)

The EMA result is recorded separately (`checks.ema`, or `emaCheck` on an ADX skip). The exit decision is
a separate `EXIT_V1` row, so a successful close followed by a skipped reverse entry never shows as a
failed close.

## Status and logs

- **Admin → Market Data Feed → ADX entry filter:** every ADX version in use, per contract, showing
  Disabled / Warming up / Data unavailable (with the cause) / Entry blocked (with progress such as 1/2) /
  Entry allowed, the ADX/+DI/−DI values, the last processed candle and the recent observations.
- **Investor → Signals:** an "ADX filter" line under each entry decision.
- **Investor → Trade Settings:** the strategy summary shows whether the ADX entry filter is on, with its
  parameters.
- `GET /v1/me/adx-status`: the investor's own order blocks only.
- Worker log: `adx <version> <contract> <tf>m: READY BLOCKED 1 adx=… candle=… counted=1` for each
  processed candle. A refresh failure is logged once per distinct error. It never stops jobs, exits or
  risk monitoring.

## Evaluating in Paper (Pilot) before Live

1. Publish a **new** version of the strategy with ADX on. Keep the existing ADX-off version unchanged.
2. Point one Paper order block per pair at the ADX version. Keep a twin Paper block on the ADX-off version
   with the same size, exits, pair and window.
3. Watch Admin → Market Data Feed → ADX entry filter until the context is Ready. This takes at least the
   warm-up, then the confirmation bars after publication.
4. After enough signals, compare the two blocks on: net P&L **after fees and slippage**, maximum
   drawdown, number of trades and flips (reversals), and the entries ADX skipped that would have been
   profitable. Use the twin's trades on the same signals for that last one. A lower trade count alone is
   not an improvement.
5. Only then, and separately, move Live blocks to the ADX version. Nothing in this change enables ADX on
   any existing investor strategy.

## Limitations

- The timeframe always follows the strategy (no cross-timeframe ADX).
- Contexts are kept per version and contract, not per order block. An order block moved onto an ADX
  version that other blocks already use gets that version's current state. A version nobody used for a
  while starts again from BLOCKED, because its candles were not observed on time.
- The test environment uses fixture candles. Behaviour against live exchange candles (publication lag,
  revisions) is covered by the existing feed tests and the on-time grace, but has not been observed in
  production.
- **Deploy:** run the migration (`npm run db:migrate`) before starting the new web and worker processes.
  Older code ignores the new columns and table.
