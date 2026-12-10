# Trend strength and direction filter (ADX / DI)

Status: 9 Dec 2026. Migration `0044_m34_adx_di_modes` (on top of `0043_m33_adx_entry_filter`); 10 Dec 2026: `0045_m35_adx_min_di_difference` adds the minimum DI difference.
No existing strategy changed behaviour; nothing was enabled for any investor; no live order was placed
to test it.

The filter gates **new exposure only**: first entries and the opening leg of a reversal. Stop losses,
take profits, trailing exits, manual and emergency closes, configured opposite-signal closes and
position reconciliation never read it. Passing the filter never creates a signal or a trade: every
other enabled entry check still applies, and "filter passed" is recorded separately from "entry
approved" and from the fill.

## Modes

| Mode | Rule |
|---|---|
| `OFF` | The whole ADX/DI filter is bypassed. No candle is read; hidden DI settings never block. Recorded as `FILTER_DISABLED`. |
| `FIXED` | ADX ≥ `fixedAdxMinimum`. With `diConfirmationScope = ALL_ENTRIES` DI must also agree. |
| `CONDITIONAL` | ADX < lower → skip. lower ≤ ADX < upper → optional strictly rising ADX (`adxRiseCount` increases) and, with scope `CONDITIONAL_RANGE_ONLY` or `ALL_ENTRIES`, DI agreement. ADX ≥ upper → strength passes; DI only with `ALL_ENTRIES`. |
| `LEGACY_HYSTERESIS` | The 4 Dec 2026 stateful filter, unchanged (see "Legacy hysteresis" below). Only for versions that had ADX on before 0044. Not offered for new configurations. |

DI agreement: Long needs +DI > −DI, Short needs −DI > +DI. Equal values fail when DI is required
(`DI_EQUAL`). With a minimum DI difference m (`minimumDiDifference`, DI points, migration 0045) the
agreeing side must also lead by at least m: Long +DI − −DI ≥ m, Short −DI − +DI ≥ m. The difference
is directional, never absolute, so a large gap in the wrong direction is still `DI_DIRECTION_MISMATCH`;
an agreeing direction with too small a gap is `DI_DIFFERENCE_BELOW_MINIMUM`. The minimum applies
exactly where DI is required by `diConfirmationScope` (OFF: ignored; CONDITIONAL_RANGE_ONLY: only in
the conditional range; ALL_ENTRIES: every entry where DI is checked) and m = 0 is the plain direction
check. Like every DI rule it gates new entries only (first entries and the opening leg of a reversal);
closes, stops, take profits, trailing and protective exits never read it. Rising: for rise count n, ADX[t] > ADX[t−1] > … > ADX[t−n]; an equal step fails. All
comparisons use full floating-point precision; the UI rounds to 2 decimals for display only (and
shows more digits when 2 decimals would hide which side of a threshold a value is on).

## Settings (Admin → Strategies → version draft → "Trend strength and direction filter")

| Setting | Initial value | Allowed |
|---|---|---|
| `mode` | OFF | OFF / FIXED / CONDITIONAL |
| `diLength`, `adxSmoothing` | 14, 14 | whole numbers 2–20 in FIXED/CONDITIONAL (2–30 legacy) |
| `fixedAdxMinimum` | 25 | 0–100, ≤ 2 decimals |
| `conditionalAdxLower` / `conditionalAdxUpper` | 20 / 25 | 0–100, ≤ 2 decimals, upper > lower |
| `requireAdxRising` | true | boolean |
| `adxRiseCount` | 2 | whole number 1–10 (n rises across n + 1 completed candles) |
| `diConfirmationScope` | OFF; CONDITIONAL_RANGE_ONLY when conditional is explicitly selected | OFF / CONDITIONAL_RANGE_ONLY / ALL_ENTRIES |
| `minimumDiDifference` ("Minimum DI difference") | 0 | DI points (not %), 0–100, ≤ 2 decimals; shown while DI confirmation is on. Column `adx_min_di_difference` (0045); existing rows read 0 |

These are editable starting values, not optimized parameters or guaranteed improvements. The browser
and the server validate with the same schema (`adxSettingsSchema`), and a database CHECK
(`strategy_versions_adx_modes`) repeats the rules. FIXED with `CONDITIONAL_RANGE_ONLY` is rejected (the
option is disabled in the UI with the reason), never reinterpreted. Every value is validated whatever
the mode; nothing invalid is replaced by a default. An older client that sends only `enabled` keeps
the 0043 meaning (true → legacy hysteresis, false → OFF).

API (`adxFilter` in strategy-version drafts and DTOs), example saved Conditional configuration:

```json
"adxFilter": { "mode": "CONDITIONAL", "enabled": true, "diLength": 14, "adxSmoothing": 14,
  "fixedAdxMinimum": 25, "conditionalAdxLower": 20, "conditionalAdxUpper": 25,
  "requireAdxRising": true, "adxRiseCount": 2, "diConfirmationScope": "CONDITIONAL_RANGE_ONLY",
  "minimumDiDifference": 0, "activationThreshold": 25, "blockingThreshold": 20, "confirmationBars": 2, "timeframeMode": "STRATEGY" }
```

The editor shows a rule preview generated from the current values, for example:

> Below ADX 20: skip entry. From ADX 20 to below 25: require two consecutive ADX rises and DI
> agreement. At ADX 25 or above: pass the strength check. Other enabled entry checks still apply.

Settings live on the immutable strategy version (a published version is a configuration revision).
Investors pick a version for an order block; they cannot edit filter settings (admin-only routes).
Each decision reads ONE validated snapshot of the block's pinned version (`adxSettingsOfVersion`),
so a concurrent edit cannot mix thresholds of two versions.

## Candles and timestamps

- Source: the order block's **own execution contract** on its own exchange (`<EXCHANGE>_PUBLIC`), the
  same rule as EMA 200. Bitunix XAUUSDT 5m uses Bitunix XAUUSDT 5-minute candles. TradingView only sends
  the signal; its chart (for example `MEXC:XAUUSDT.P`) is recorded beside the analysis contract. A
  candle from another exchange's feed is dropped (shows as missing data), never substituted.
- Timestamps: the alert's `bar_open_utc` (TradingView `{{time}}`) is the signal candle's **open** in
  UTC; its close is open + timeframe. `market_candles.open_time` is the candle open in UTC. Both are
  logged (`signalBarOpen`, `signalBarClose`, `adxCandleOpen`, `adxCandleClose`).
- Window: the signal candle and the completed candles before it, `dmiWindowBars` =
  `diLength + adxSmoothing + 10 × max(diLength, adxSmoothing) + adxRiseCount` (170 for 14/14/2; at most
  250, inside the feed's 300-candle backfill). Never the newest candle at decision time: a delayed alert
  is judged on its own candle. A fixed window makes readings reproducible across workers and retries.
- The signal candle must be stored and closed, and its close must not be after the decision time;
  an unfinished candle is never used. Candles opening after the signal candle (later or forming
  candles) are ignored, whatever order they arrive in.
- Signal-age limits are unchanged and run first (routing screen): a stale signal is never evaluated,
  whatever its historical indicator values.
- Missing or invalid data rejects the new entry with a precise cause (below); it never blocks an exit.

### Candle validation (10 Dec 2026)

Every window candle (`checkCandleOhlc`) must have finite, positive OHLC, high ≥ low and the close
inside [low, high] (compared as exact decimals). The open must be inside [low, high] too. One
exception applies, and only to **Bitunix** candles (source `BITUNIX_PUBLIC`,
`candleOpenConventionFor`):

- **Bitunix convention:** Bitunix Futures klines set each candle's open to the previous candle's
  close, while high and low cover only the trades inside the candle. After a jump between candles the
  open lies outside [low, high].
- **When it is accepted:** only when the open equals the previous consecutive candle's close exactly.
  - The comparison is exact decimal (`sameDecimal`, decimal.js), so "47.1" equals the stored
    "47.100000000000", but two prices that only a 64-bit float would round together do not match.
  - The candle exactly one interval earlier is used, including the one loaded before the window for
    the window's first candle. A candle after a gap has no previous close and is rejected.
- **What changes:** nothing. Nothing is widened, clamped or invented. The accepted candles are listed in
  the decision (`openIsPreviousClose`).
- **Every other case** is still `CANDLE_OHLC_INVALID` / `OPEN_OUTSIDE_RANGE`, with
  `openConvention: STRICT` in the record. This covers MEXC, Lighter and FIXTURE candles, and any other
  out-of-range open.

Evidence for limiting it to Bitunix, from the public APIs, 1,000 5m candles each (500 for Lighter),
10 Dec 2026 (`node scripts/ops/candle-open-convention.mjs`):

| Exchange | Open outside [low, high] | …of which open = previous close |
|---|---|---|
| Bitunix XAGUSDT / XAUUSDT / BTCUSDT | 30 / 35 / 21 | all |
| MEXC BTC_USDT / ETH_USDT / SILVER_USDT / XAUT_USDT | 0 / 0 / 0 / 0 (open = previous close, but high/low include it) | – |
| Lighter markets 0 / 1 | 0 / 0 (open = first trade) | – |

Wilder ADX/DI never reads the open. The true range is max(H − L, |H − previous C|, |L − previous C|),
so the jump between candles still counts. Example from the incident: on 09 Dec 22:25 (open = previous
close 47.1, high 47.09, low 47.03) TR is 0.07, not H − L = 0.06.

Ordering and timestamps: input order does not matter; identical duplicates collapse, conflicting
duplicates (same open time, different values) are `CANDLE_TIMESTAMP_INVALID` / `CONFLICTING_DUPLICATE`.
Open times before the year 2000 (seconds read as milliseconds) are `IMPLAUSIBLE_TIME_UNITS`, and
open times not on the timeframe grid are `NOT_ALIGNED_TO_TIMEFRAME`.

Zero denominators: a flat candle is valid. RMA(TR) = 0 over the DI smoothing window makes +DI/−DI
0/0, which is reported as `INDICATOR_ZERO_RANGE`. +DI + −DI = 0 with a range gives DX 0 (as in
TradingView's `ta.dmi`), which is no strength and below any lower bound. Neither can produce a
qualifying trend.

### Data causes (`cause`; the reason stays `INDICATOR_DATA_UNAVAILABLE` / `INDICATOR_DATA_INVALID`)

| Cause | Reason | Recoverable |
|---|---|---|
| `SIGNAL_CANDLE_MISSING` (old: `SIGNAL_CANDLE_NOT_AVAILABLE`) | unavailable | yes |
| `SIGNAL_CANDLE_UNFINISHED` | unavailable | yes |
| `CANDLE_HISTORY_GAP` (old: `GAP`) | unavailable | yes |
| `INDICATOR_WARMUP_INSUFFICIENT` (old: `INSUFFICIENT_HISTORY`) | unavailable | yes |
| `NO_CANDLES` | unavailable | yes |
| `SOURCE_UNRESOLVED` | unavailable | no |
| `CANDLE_OHLC_INVALID` (old: `INVALID_CANDLE`), with `rule` NON_FINITE / NON_POSITIVE / HIGH_BELOW_LOW / CLOSE_OUTSIDE_RANGE / OPEN_OUTSIDE_RANGE | invalid | one refetch |
| `CANDLE_TIMESTAMP_INVALID` (old: `MISALIGNED_TIMESTAMP`) | invalid | no |
| `CANDLE_SOURCE_CHANGED` (old: `SOURCE_CHANGED`) | invalid | no |
| `INDICATOR_NON_FINITE` (old: `NON_FINITE_INDICATOR`) | invalid | no |
| `INDICATOR_ZERO_RANGE` (old: `ZERO_RANGE`) | invalid | no |

Each data failure records `dataProblem` (cause, `failingCandleOpen`, rule and the candle's values),
`adx`/`plusDi`/`minusDi` = null (no value is shown when it was not calculated from valid data) and
`dataOutcome` / `recovery`.

### Bounded recovery (`packages/db/src/market/dmiRecovery.ts`)

Recovery extends the existing candle wait and adds no new retry loop. The dispatcher re-dispatches
every 3 s, for at most 45 s after the close, and only while `age + 3 s` is less than the version's
signal max age. While a FIXED/CONDITIONAL entry's window has a recoverable cause, the entry stays
pending and no decision is recorded.

Before each dispatch run, outside the dispatch transaction, the worker refetches the window from the
contract's own exchange public kline API:
- At most 4 refetches per signal candle, with backoff 3 s / 6 s / 12 s and at least 150 ms between
  requests to one exchange.
- Each fetched candle is validated: aligned, inside the range, closed at `now`, and sane OHLC.
- Only new or changed candles are written, as `<EXCHANGE>_PUBLIC`. Invalid candles are never written,
  and nothing is invented.
- If a refetch returns the same failing data, the problem is treated as persistent and the entry is
  decided at once.

Only the original signal candle is evaluated, and recovery writes market data only. The
(event, block, step) key still decides each entry exactly once, so duplicate jobs or retries cannot
create a second intent.

**Limits that are enforced, across worker restarts, duplicate jobs and several workers.** All three
are stored in the database:
- **The wait:** measured from the event's stored close time (`emaCandleWaitAllowed`).
- **Four refetch attempts per (contract, timeframe, signal candle):** table
  `market_candle_recovery_fetches` (migration 0047), primary key with attempt 1–4. A request is sent
  only by the run whose `INSERT … ON CONFLICT DO NOTHING` created the attempt row. A concurrent run, or
  a restarted worker, sees the row and the backoff and sends nothing.
- **The persistent flag:** set when the exchange returned the same failing data.

**Process-local and diagnostic only:** the `waits` count shown in the record (it limits nothing; it
restarts from 0 after a worker restart) and the 150 ms spacing between one process's requests.

**Freshness at approval:**
- A retry run reuses the routing screen recorded by the first run, so the signal age is checked again
  right before the entry is evaluated. If the signal has passed the version's max age (for example, the
  retry ran late), the entry is skipped with `SIGNAL_STALE` and no order is placed.
- After a refetch, the decision is taken at the time after the request (the request time is added to
  the run's clock), not the time before it.

| `recovery.outcome` | Meaning |
|---|---|
| `NOT_NEEDED` | The first reading was valid. |
| `RECOVERED` | The data became valid after waiting or refetching. |
| `NOT_RECOVERABLE` | The cause is never retried. |
| `CANDLE_RECOVERY_EXHAUSTED` | The same bad data came back, or the 45 s wait ended. |
| `SIGNAL_EXPIRED_DURING_RECOVERY` | Another wait would pass the signal max age. |

`fetches` is durable (all processes); `waits` is per worker process. Configuration: `DMI_CANDLE_RECOVERY=on|off` on the
worker (default on; Bitunix and MEXC public klines, `BITUNIX_PUBLIC_BASE_URL` / `MEXC_PUBLIC_BASE_URL`).
Lighter is not registered, so its entries rely on the feed's candle sync during the wait. Exits,
stops, take profit, trailing and opposite-signal closes never wait.

## Calculation and verification

One Wilder DMI (`packages/domain/src/adx.ts`, `wilderAdx`) gives +DI, −DI and ADX together: TR/±DM from
the second candle, Wilder RMA seeded with the mean of the first full period, ADX = RMA of DX seeded
with the mean of the first `adxSmoothing` DX values. Unchanged from 0043, so legacy versions are
unaffected; the reading adds `trRma` only. Calculation version `WILDER_DMI_V1` is recorded with every
decision and is part of the cache key.

Reference fixture: `packages/domain/test/fixtures/dmi_reference_talib.json`, 600 documented,
deterministic 5m candles (generator `generate_dmi_reference.py`) and TA-Lib 0.8.4 `PLUS_DI`,
`MINUS_DI`, `ADX` for periods 14 and 10 (TA-Lib uses one period for DI and ADX). Results
(`packages/domain/test/dmiFilter.test.ts`):

| Check | Result |
|---|---|
| Long history, candles ≥ 200, (14,14) and (10,10) | max difference < 1e-4 (measured ≈ 2e-6) |
| Signal-candle window (170 / 122 candles) vs TA-Lib with full history, candles 300–599 | max 0.0036 (14) / 0.0039 (10) ADX/DI points; test bound 0.01 |
| The 0043 warm-up of 6 periods (114 candles) as a fixed window | up to **0.17** ADX points off → not adequate, hence 10 periods |

TA-Lib seeds Wilder's sums slightly differently, so the first ≈ 100 values differ by design (up to
0.8 points); that is why "14 candles" is not a usable warm-up.

Independent check on the exact incident window: an independent Wilder DMI, written separately in the
textbook sum form (in `dmiFilter.test.ts`, and once more in Python), uses the same 170 Bitunix XAGUSDT
candles (09 Dec 20:25 → 10 Dec 10:30 UTC) and the same initialization. It agrees with `wilderAdx` to
better than 1e-9 on every point: ADX 20.4538289429 / 21.3848533467 / 22.2493760074 (10:20 / 10:25 /
10:30), +DI 27.6304880817, −DI 13.7671697905.

**Minimum history: 170 completed candles for 14/14 with 2 rises.**
- TR and ±DM need the previous close, so the first values come from the second candle.
- **DI seed:** the mean of the first 14 values, so the first +DI/−DI is on candle index 14 (the 15th
  candle).
- **ADX seed:** the mean of the first 14 DX, so the first ADX is on index 27 (the 28th candle).
- **Two rising comparisons:** these need ADX on the signal candle and the two candles before it
  (indices 167–169).
- **Warm-up:** the oldest of those (index 167) has 140 = 10 × 14 smoothing steps after the ADX seed,
  which is the warm-up measured against TA-Lib above.
- **Total:** 14 + 14 + 10 × 14 + 2 = 170 (`dmiWindowBars`).
- One more candle before the window is loaded only to check the first candle's open (Bitunix
  convention). It is not used in the calculation.

## Cache

`packages/db/src/market/dmiFilter.ts`: an in-process cache of readings keyed by calculation version,
source, contract, timeframe, DI length, ADX smoothing, rise count and signal candle open. Market data
only: no investor, account or credential data in keys or values. Only valid readings are cached;
FIXTURE (test) readings are not.

## Exits and reversals

- Signal entries: `assessEntry` → `evaluatePaperEntry` (Paper and Live, Supertrend and Hull Suite).
- Close-and-reverse: the closing leg is an `EXIT_V1` decision, processed by the existing exit rules and
  reconciliation. It never waits for candle data. Only after the close is confirmed does
  `paper.reverse` evaluate the opening leg (`ENTRY_V1`, `reversal: true`) on the same signal candle.
  - Every entry rule is rechecked at that moment: the routing screen (including `SIGNAL_STALE`), then
    the same `assessEntry` path, including this filter.
  - A rejected opening leg stays flat. The two decisions are logged separately, so a successful close
    is never shown as a failed one.
  - Data recovery for the opening leg is one bounded recovery step before the evaluation, under the
    same durable attempt limit. The leg does not wait or re-run for data. If the window is still
    missing or invalid, the leg is skipped with `INDICATOR_DATA_UNAVAILABLE` /
    `INDICATOR_DATA_INVALID`, with no ADX/DI values, and the account stays flat. Missing data never
    lets an entry through.
- FIXED / CONDITIONAL decide on the signal candle, which cannot change, so there is no recheck at
  submission and no cancellation of resting maker entries. Those rechecks remain for legacy versions.
- Duplicate-signal protection (unique event/block/step) and account/symbol locks are unchanged.

## Decision records and display

`signal_decisions.reason` holds the first failed condition for a skip; `detail.adx` (skip) or
`detail.checks.adx` (approval) holds the full record:

`mode`, `calcVersion`, `settings` (effective snapshot), `signalEventId`, `strategyVersionId`,
`orderBlockId`, `signalDirection`, `signalSource`, `analysisExchange`/`analysisSymbol`/`analysisSource`/
`candleSource`, `timeframe`, signal candle open/close, `decisionAt`, `adx`, `adxHistory` (the values of
the rising check), `plusDi`, `minusDi`, `range`, `risingRequired`/`risingPassed`, `diRequired`/
`diPassed`/`diAgreement`, `diDifference` (directional: Long +DI − −DI, Short −DI − +DI; negative when DI
disagrees), `minimumDiDifference`, `diResult` (`NOT_REQUIRED` / `PASSED` / `DIRECTION_MISMATCH` / `EQUAL` /
`INSUFFICIENT_GAP`), `filterReason`, `failedConditions` (every failed condition), `filterPassed`,
`dataProblem` (cause and detail), `windowStart`/`windowEnd`, `readable`. No account reference.

Reason codes: `FILTER_DISABLED`, `FILTER_PASSED`, `ADX_BELOW_FIXED_MINIMUM`,
`ADX_BELOW_CONDITIONAL_LOWER`, `ADX_NOT_RISING`, `DI_DIRECTION_MISMATCH`, `DI_EQUAL`, `DI_DIFFERENCE_BELOW_MINIMUM`,
`INDICATOR_DATA_UNAVAILABLE`, `INDICATOR_DATA_INVALID`.

Example (skip; illustrative values, not from a real incident):

```json
{ "status": "SKIPPED", "reason": "ADX_NOT_RISING",
  "detail": { "adx": { "mode": "CONDITIONAL", "filterReason": "ADX_NOT_RISING", "failedConditions": ["ADX_NOT_RISING"],
    "adx": 22.0612, "adxHistory": [{ "candleOpen": "…T05:50:00Z", "adx": 22.51 }, { "candleOpen": "…T05:55:00Z", "adx": 22.3 }, { "candleOpen": "…T06:00:00Z", "adx": 22.0612 }],
    "plusDi": 32.78, "minusDi": 14.33, "range": "CONDITIONAL_RANGE", "risingRequired": true, "risingPassed": false,
    "diRequired": true, "diPassed": true, "analysisExchange": "BITUNIX", "analysisSymbol": "XAUUSDT", "timeframe": "5m",
    "signalBarOpen": "…T06:00:00Z", "signalBarClose": "…T06:05:00Z",
    "readable": "Long entry skipped: ADX 22.06 is in the conditional range. ADX did not rise for two consecutive candles. +DI 32.78 > -DI 14.33." } } }
```

The investor's Signals page shows the readable sentence, the failed conditions, ±DI and the candle
times. Logs are tenant-scoped (an investor sees only their own blocks).

## Observation (candidate configuration)

Admin → Strategies → a published version → "Observe a candidate trend filter". Off by default. The
candidate (Fixed or Conditional) is evaluated after each active entry decision of that version, on the
same signal candle, inside a savepoint whose errors are swallowed. Results go to
`adx_observation_decisions` (never `signal_decisions`, never an order intent, never a venue call). The
admin view compares decisions only (both pass / only active / only candidate / both reject). There is
no isolated shadow-position replay in TrendPilot, so **no P&L comparison is produced** and decision
counts must not be read as profitability.

## Migration 0044 and compatibility

- Additive and safe to re-run (`IF NOT EXISTS`; the CHECK constraint is dropped and re-added).
- Published versions are immutable (trigger) and are **not rewritten**. `adx_mode` stays NULL on
  existing rows and is derived on read: `adx_enabled = false` → OFF, `adx_enabled = true` →
  LEGACY_HYSTERESIS.
- Why not FIXED for previously enabled versions: the 0043 filter is not `ADX ≥ 25`. It allows entries
  only after ADX ≥ activation (inclusive, `>=`) on N consecutive on-time candles after publication, and
  then keeps allowing them until ADX < blocking threshold (strict). Mapping it to FIXED would change
  live behaviour, so it is preserved as an explicit compatibility mode. To move such a strategy to
  FIXED or CONDITIONAL, publish a new version (a deliberate change).
- DI confirmation is OFF on every existing row; conditional filtering is never enabled automatically;
  EMA 200 settings are untouched.
- 0045 (10 Dec 2026) adds `adx_min_di_difference numeric(5,2) DEFAULT 0 NOT NULL` with CHECK 0–100. A
  constant default rewrites no row, so every existing version (published or draft) reads 0 and keeps
  its exact DI behaviour. Stored observation candidates without the key also read 0. Safe to re-run.

## Enabling Conditional mode for one strategy (Paper first)

1. Admin → Strategies → the package → "Create draft from this version".
2. Trend strength and direction filter → Mode: Conditional. Review the values and the rule preview → Save → Publish.
3. Move ONE Paper order block (or one investor's block) to the new version in Trade Settings. Other
   blocks stay on the old version.
4. Optional: on the old version, turn on "Observe a candidate trend filter" with the same values to
   compare decisions on the other blocks without affecting their orders.
5. Watch the investor's Signals log and, if needed, run the read-only trace below.

## Read-only trace

```
npm run ops:adx-trace -- --exchange BITUNIX --symbol XAUUSDT --interval 5 --at 2026-12-09T06:00:00Z
npm run ops:adx-trace -- --event <signal event uuid>
```

`--at` is the signal candle **open** (UTC). Prints the window, ADX history, ±DI and the FIXED /
CONDITIONAL outcome for Long and Short. With `--event`, each entry decision's stored record is shown
next to a recomputation from the candles stored now. Compare with TradingView's DMI (same exchange
chart, same timeframe, DI Length / ADX Smoothing).

## Code map

| Concern | Path |
|---|---|
| Settings schema, legacy Wilder ADX, legacy state machine | `packages/domain/src/adx.ts` |
| Signal-candle window, reading, rules, reason codes, readable text | `packages/domain/src/dmiFilter.ts` |
| Version columns ↔ settings | `packages/db/src/repos/catalog.ts` (`adxSettingsOfVersion`) |
| Candle loading, cache, gate record | `packages/db/src/market/dmiFilter.ts` |
| Legacy state refresh and gate | `packages/db/src/market/adx.ts` |
| Entry integration and observation hook | `packages/db/src/paper/entry.ts` (`assessEntry`, `evaluateAndReserveEntry`) |
| Bounded wait for the signal candle | `packages/db/src/signals/dispatch.ts`, `packages/db/src/paper/market.ts` (`signalCandlePending`) |
| Reversal opening leg | `packages/db/src/paper/reversal.ts` |
| Observation | `packages/db/src/market/adxObservation.ts`, `apps/web/src/app/v1/admin/strategy-versions/[id]/adx-observation/route.ts` |
| Editor UI | `apps/web/src/components/admin/AdxFields.tsx`, `AdxObservationPanel.tsx`, `StrategiesAdmin.tsx` |
| Investor display | `apps/web/src/app/(investor)/signals/page.tsx` |
| Migration | `packages/db/migrations/0044_m34_adx_di_modes.sql`, `0045_m35_adx_min_di_difference.sql` |
| Tests | `packages/domain/test/dmiFilter.test.ts`, `apps/web/test/api/adxDiFilter.test.ts`, legacy `adx.test.ts` / `adxFilter.test.ts` |

## Limitations

- The timeframe always follows the strategy (no cross-timeframe ADX).
- A closed candle that the exchange revises after a reading was cached keeps the cached reading for
  that signal candle in that process (revisions of closed candles are rare; restart clears it).
- Observation compares decisions only (no P&L).
- The 10 Dec 2026 XAG incident was reproduced from Bitunix's PUBLIC candles (fixture), not from
  production's stored rows. Run `scripts/ops/2026-12-10-xag-invalid-candle-trace.sql` and
  `npm run ops:adx-trace` on production before treating the cause as confirmed there.
- Lighter has no recovery source. A Lighter entry relies on the feed's candle sync during the wait.
- The reversal opening leg gets one recovery step and no wait.
- The feed stores candles without OHLC validation. Validation happens when the filter reads them, so
  an invalid stored candle is reported, and refetched, at decision time.
- The 150 ms spacing between recovery requests is per worker process. The four-attempt limit per
  signal candle is global (database).

---

# Legacy hysteresis (0043, `LEGACY_HYSTERESIS`)

The section below documents the 4 Dec 2026 filter. It still applies, unchanged, to versions that had
ADX on before migration 0044.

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
