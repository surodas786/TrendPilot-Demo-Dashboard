# TrendPilot: Optional ADX Entry Filter

Implementation instructions for Claude Code

## 1. Task and scope

Implement an optional Average Directional Index (ADX) filter to reduce new entries during weak-trend or sideways conditions. Integrate it with the existing strategy configuration, signal processing, candle services, investor settings and logs. ADX measures trend strength; it does not choose long or short direction or guarantee profitable trades.

This document is the implementation request. Inspect the actual repository before making changes. The current code, schema, service names and deployment architecture have not been inspected when preparing this brief. Reuse existing patterns rather than assuming names or introducing a parallel trading pipeline.

Complete the implementation and relevant checks. Do not stop at a plan. Do not place real trades, enable live trading, change exchange account settings or deploy to production as part of this task.

## 2. Required product behaviour

- ADX must be an explicit, optional setting alongside the existing EMA-200 option.
- ADX and EMA-200 must be independently switchable. Enabling one must not enable the other.
- Existing and newly created strategies default to ADX disabled. Missing configuration must behave as disabled for backward compatibility.
- Thresholds, periods and confirmation count must be editable and persisted. Defaults belong in configuration, not mandatory execution conditions.
- When enabled, ADX gates every new entry under that strategy, including reverse entries and scale-ins where supported.
- ADX never blocks or delays a close, stop-loss, take-profit, trailing exit, liquidation protection or manual risk-reducing action.
- Preserve existing strategy eligibility, trading windows, position sizing, tenant isolation, EMA behaviour, exchange routing and risk controls.
- Apply the feature to every existing strategy type that uses the shared entry pipeline, including Hull and Supertrend. Do not hardcode it to one indicator or exchange.
- Do not add CHOP or unrelated strategy changes in this iteration.

## 3. Repository investigation

Read applicable AGENTS.md files and trace:

1. Strategy creation/editing, validation, API contracts and persistence.
2. EMA-200 configuration and calculation, including any existing hardcoded assumptions.
3. Webhook receipt, strategy matching, investor fan-out and entry/exit processing.
4. Exchange-specific candle ingestion, historical backfill and closed-candle identification.
5. Market data source mapping, particularly when a TradingView signal source differs from the execution exchange.
6. Signal deduplication, pending limit entries, order retries and market fallback.
7. Admin/investor strategy displays and signal/execution logs.

Use EMA-200 as the integration pattern. If EMA-200 is currently hardcoded, do not copy that limitation into ADX. Preserve EMA behaviour and report any wider EMA refactor separately unless a small integration change is necessary.

## 4. Configuration

Use repository naming conventions. The following is a logical contract, not a mandated database layout:

```json
{
  "adxFilter": {
    "enabled": false,
    "diLength": 14,
    "adxSmoothing": 14,
    "activationThreshold": 25,
    "blockingThreshold": 20,
    "confirmationBars": 2,
    "timeframeMode": "STRATEGY"
  }
}
```

| Setting | Requirement |
| --- | --- |
| Enable ADX filter | Boolean switch; default off |
| DI length | Editable positive integer; default 14 |
| ADX smoothing | Editable positive integer; default 14 |
| Activation threshold | Editable number in 0–100; default 25 |
| Blocking threshold | Editable number in 0–100; default 20; strictly below activation threshold |
| Confirmation bars | Editable integer of at least 1; default 2 |
| Timeframe | Follows strategy timeframe for this iteration; display the resolved value |

Validate on both client and server. Reject non-finite numbers, invalid types and contradictory thresholds. Use documented operational limits for lookback sizes to prevent excessive requests. Do not silently replace invalid enabled settings with defaults. A disabled configuration may retain its previously saved valid values.

The initial values are testing defaults, not validated settings for any pair. No cross-timeframe selector is required in this iteration.

| ADX | EMA-200 | Required entry checks |
| --- | --- | --- |
| Off | Off | Existing strategy and risk checks |
| On | Off | Existing checks plus ADX |
| Off | On | Existing checks plus EMA-200 |
| On | On | Existing checks plus both filters |

An enabled filter must pass independently; one filter cannot override another failure.

## 5. Candle source and ADX calculation

Use completed OHLC candles for the configured analysis symbol, analysis exchange/feed and strategy timeframe. Execution exchange prices remain the source for order execution as currently designed.

For example, a Bitunix analysis feed must not silently become a MEXC feed because the candle provider defaults to MEXC. When analysis and execution exchanges differ, preserve and expose that mapping. Resolve the source through existing validated configuration. If source resolution is ambiguous, block enabled-filter entries with a clear reason; exits continue.

Use a maintained existing indicator implementation if one is available and compatible. Otherwise implement Wilder ADX with separate DI length and ADX smoothing. Wilder smoothing is not an ordinary EMA or simple rolling average.

For each candle after the first:

```text
upMove   = high[t] - high[t-1]
downMove = low[t-1] - low[t]
+DM = upMove   if upMove > downMove and upMove > 0, else 0
-DM = downMove if downMove > upMove and downMove > 0, else 0
TR = max(high-low, abs(high-prevClose), abs(low-prevClose))

+DI = 100 * WilderRMA(+DM, diLength) / WilderRMA(TR, diLength)
-DI = 100 * WilderRMA(-DM, diLength) / WilderRMA(TR, diLength)
DX  = 100 * abs(+DI - -DI) / (+DI + -DI)
ADX = WilderRMA(DX, adxSmoothing)
```

Seed Wilder RMA with the arithmetic mean of the first full valid period, then update with alpha = 1/period. Explicitly handle zero denominators, flat candles and missing initial values without producing NaN or infinity. Once sufficient valid history exists, a fully flat window should produce zero strength, not an error or an entry pass. Do not treat unavailable warm-up values as zero observations when seeding.

Fetch sufficient warm-up history for both smoothing stages and allow additional initialization history for numerical stability. Do not assume 14 candles are sufficient for ADX(14,14). Establish the exact valid-start boundary for the selected implementation. Verify results against an independent Wilder implementation using identical candles and initialization; document the numerical tolerance and seed differences if any.

ADX alone is the strength gate. Do not add +DI/-DI directional conditions in this iteration. Direction remains the responsibility of the existing signal and optional EMA filter.

## 6. Entry permission state machine

Maintain state for each distinct analysis context and configuration revision. Context includes strategy identity, analysis source, normalized symbol, timeframe, periods, thresholds and confirmation count. Do not key state by symbol alone.

Market data and identical calculations may be cached across investors, but permissions and decisions must use the investor's applicable strategy configuration without exposing another investor's data.

Internal entry permission has two states: BLOCKED and ALLOWED. Keep data readiness separately as WARMING_UP, READY or UNAVAILABLE.

### Initial state

When first enabled, a new context starts BLOCKED with confirmation count zero. The two activation candles must close after enablement or the configuration revision takes effect. Warm-up history initializes the calculation; it does not retroactively activate a new configuration.

### Update once per newly completed candle

```text
if data is invalid, stale, missing, warming up, or has an unresolved gap:
    effective new-entry permission = false
    reset activation counter
    do not process invalid data as a valid ADX observation
else if state == BLOCKED:
    if ADX >= activationThreshold:
        activation counter += 1
        if activation counter >= confirmationBars:
            state = ALLOWED
    else:
        activation counter = 0
else if state == ALLOWED:
    if ADX < blockingThreshold:
        state = BLOCKED
        activation counter = 0
    else:
        state remains ALLOWED
```

After a data interruption, require a fresh activation sequence before allowing entries. Backfill history for calculation continuity, but do not count candles that were unavailable during the interruption as new activation confirmations.

Boundary rules are intentional: activation includes equality (>=25); blocking excludes equality (<20). While already ALLOWED, ADX of exactly 20 remains allowed. While BLOCKED, ADX between 20 and 25 does not activate entries.

Default example:

| Candle | ADX | State after candle | Explanation |
| --- | --- | --- | --- |
| 1 | 18 | Blocked | Weak strength |
| 2 | 26 | Blocked | First qualifying candle |
| 3 | 27 | Allowed | Second consecutive qualifying candle |
| 4 | 23 | Allowed | Retain state between thresholds |
| 5 | 20 | Allowed | Blocking threshold not crossed |
| 6 | 19 | Blocked | Below blocking threshold |
| 7 | 26 | Blocked | New activation sequence starts |
| 8 | 24 | Blocked | Sequence resets |

Use closed-candle timestamps to deduplicate updates. Repeated webhooks, retries, page refreshes or ticks must not increment confirmation count. Update state from the candle service even when no trading signal arrives.

Persist enough state for restarts and multiple workers: context/revision, permission state, confirmation count, last processed candle time and readiness. Use existing durable/atomic patterns to prevent workers counting the same candle twice. Restore only matching, fresh state with continuous candle history. Otherwise return to BLOCKED and require fresh confirmations. Disabling ADX bypasses it immediately; re-enabling or changing its effective configuration resets activation. Do not reuse state from a different revision.

## 7. Signal and order execution

Keep webhook authentication, parsing, strategy matching and deduplication intact. Record received signals even when entries are blocked.

For a signal that can both close and open a position:

1. Determine and execute the configured exit independently of ADX and EMA entry checks.
2. Confirm the close using existing exchange acknowledgement/reconciliation rules before any reverse entry.
3. Evaluate current entry eligibility, including ADX if enabled.
4. Open only when every applicable check passes. Otherwise remain flat and record the skipped entry.

Example: a short is open and a bullish Hull signal arrives. If configured to close on an opposite signal, close the short. If ADX blocks entry, skip the long. If closing fails, do not open the reverse position.

An ADX pass does not generate a trade by itself. A skipped signal expires immediately; do not queue it and open later when ADX improves. A fresh eligible strategy signal is required.

If the closed candle corresponding to an on-close signal has not yet reached the candle service, use the existing bounded reconciliation mechanism before deciding. Do not use an unfinished candle or an arbitrarily older observation to pass the signal. If required data remains unavailable within the normal signal validity window, skip with a data reason.

For an intrabar signal, use the latest completed candle available at the decision time. Never incorporate future candles in a historical decision. Record the signal time, decision time and ADX candle time.

Recheck permission immediately before submitting a new entry, including retries and market fallback. Preserve signal expiry rules. For a resting unfilled entry limit order, cancel its remaining entry quantity if ADX blocks or data becomes unavailable. Reconcile cancellation and fill races before further action. Keep stop-loss and exit orders intact. If the entry partially filled, protect the filled quantity using existing risk rules; do not automatically close it solely because ADX blocked.

## 8. Data failures and performance

- With ADX disabled, do not create an ADX data dependency, ADX failure or ADX API request that delays trading.
- With ADX enabled, missing/stale candles, insufficient history or calculation failures block only new entries.
- Define freshness against expected candle-close timing and the existing ingestion tolerance. An hourly strategy's last closed candle is naturally older than a five-minute strategy's; avoid one arbitrary timeout for all timeframes.
- Validate candle order, timestamps, duplicates and gaps. Repair gaps from the configured source before resuming activation.
- Cache calculations by full analysis context and update per closed candle. Avoid fetching identical history once per investor per signal.
- Keep exit processing and exchange risk monitoring independent of indicator-service availability.

## 9. Interface and observability

Add an ADX section beside EMA-200 in the relevant strategy editor. Show the enable switch and editable periods, thresholds and confirmation count. Show the strategy timeframe and resolved analysis source/symbol. When disabled, disable or hide parameter controls consistently with the existing interface.

Suggested help text: "Allow new entries only when trend strength passes the configured ADX rules. Existing positions continue using their configured exits."

Where strategy status is displayed, expose these distinct conditions:

- Disabled.
- Warming up / data unavailable, with reason.
- Entry blocked, including activation progress such as 1/2.
- Entry allowed.

Avoid labeling every ADX rejection as definite sideways movement. A rejection can mean weak strength, incomplete confirmation or missing data.

For every entry decision, record through existing tenant-scoped logs:

- Signal ID, investor/account reference and strategy/configuration revision.
- Signal direction, analysis source, symbol and timeframe.
- ADX enabled flag, parameters, value and candle-close timestamp.
- State before/after update where relevant and confirmation progress.
- Signal timestamp and entry decision timestamp.
- EMA result separately when enabled, final entry decision and machine-readable reason.
- Exit outcome separately from entry outcome, so a successful close plus skipped reverse is not shown as a failed close.

Suggested reason names, adapted to repository conventions: ADX_DISABLED, ADX_WARMING_UP, ADX_DATA_UNAVAILABLE, ADX_DATA_STALE, ADX_BELOW_ACTIVATION, ADX_CONFIRMATION_PENDING, ADX_BELOW_BLOCKING_THRESHOLD and ADX_ENTRY_ALLOWED. An allowed state with ADX 23 must not be logged as blocked merely because it is below the activation threshold.

Use existing log retention and secret-redaction rules. Never log exchange credentials or webhook secrets.

## 10. Acceptance checks

Use focused unit/integration tests for trading behaviour and the existing project checks. Mock exchange submissions; no real orders.

| Case | Expected result |
| --- | --- |
| Old strategy has no ADX settings | Existing behaviour preserved; ADX treated as off |
| ADX off; candle service unavailable | ADX does not block entry |
| All four ADX/EMA combinations | Filters remain independent |
| First ADX >=25 after enablement | Blocked; confirmation 1/2 |
| Second consecutive ADX >=25 | Allowed |
| Duplicate delivery of same closed candle | No extra confirmation |
| ADX drops below 25 before activation completes | Confirmation resets |
| Allowed, then ADX 23 or exactly 20 | Still allowed |
| Allowed, then ADX below 20 | Blocked |
| Periods, thresholds or confirmation count edited | New revision and reset; saved values used |
| Strategy timeframe/source/symbol changes | No previous context state reused |
| Missing, stale, gapped or insufficient data | Entries blocked; exits remain operational |
| Data recovers after interruption | Fresh confirmations required |
| Opposite signal while ADX blocked | Configured close proceeds; reverse entry skipped |
| Close fails | No reverse entry |
| ADX becomes allowed with no fresh signal | No automatic trade |
| Pending entry and ADX becomes blocked | Remaining entry cancelled; exits preserved |
| Partial fill during cancel | Filled quantity reconciled and protected |
| Retry/market fallback after permission changes | Current permission and signal validity rechecked |
| Two investors or strategies have different settings | Correct independent decisions and private logs |
| Concurrent workers/restart | No double counting or stale permission reuse |
| Flat price history and equal directional moves | Finite deterministic calculation; no invalid division |
| Independent Wilder ADX fixture | Values match within documented tolerance |
| UI save/reload and API validation | Values persist; invalid settings rejected |

Also check that Hull and Supertrend use the same shared gate, configured exchange feeds are respected, and existing entry/exit tests still pass.

## 11. Completion requirements

Deliver the code, configuration/database migration if needed, API/UI changes, focused tests and short operator documentation in the actual repository. Run applicable checks and report their outcomes accurately.

Report:

1. Files changed and how the ADX option is configured.
2. Candle source resolution, Wilder calculation method, warm-up/freshness policy and state persistence approach.
3. Evidence that exits bypass ADX and existing strategies remain unchanged with ADX off.
4. Tests run, results and any unresolved limitations or infrastructure dependencies.
5. How to evaluate in existing Pilot mode before separately enabling the option for live strategies.

Do not describe unrun tests as passed. Do not enable ADX on existing investor strategies automatically. Compare Pilot results against the same strategy with ADX off, including fees/slippage, drawdown, flip frequency and missed profitable entries. A lower trade count alone does not establish an improvement.

## 12. Background reference

TradingView's ADX explanation provides background on trend-strength interpretation and conventional 20/25 levels: https://www.tradingview.com/support/solutions/43000589099-average-directional-index-adx/

The state machine, two-candle activation and order-handling behaviour above are TrendPilot requirements, not rules prescribed by that reference.
