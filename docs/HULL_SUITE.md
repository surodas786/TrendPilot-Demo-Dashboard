# Hull Suite by InSilico alongside Supertrend

Status: implemented in 31c56be (1 Dec 2026, migration `0040_m30_signal_generator`). 3 Dec 2026 follow-up: the
webhook page has an **Indicator** selector (Supertrend | Hull Suite by InSilico) with bullish and bearish messages
for both, the route form filters strategies by indicator, and the routes table has an Indicator column. Before
that, Hull messages appeared only after a Hull package had been created, so a portal without one showed only the
two Supertrend messages. Nothing in this change sends orders, alters Live gates, or changes production settings.
EMA 200 candle history and diagnostics: see `docs/EMA_200_CANDLES.md`.

## 1. Audit: where Supertrend was assumed

TradingView evaluates the indicator and sends a directional alert (`BULLISH_FLIP` / `BEARISH_FLIP`).
After intake, no TrendPilot code calculates or reads Supertrend: entry, sizing, EMA 200, stops, take
profit, trailing, close-on-signal, reversal, reservations and reconciliation work on the direction
only. `atr_length` / `atr_factor` were stored and displayed, never used to trade.

Restrictions that did affect Hull:

| Area | File | Finding |
|---|---|---|
| Route uniqueness | `packages/db/src/schema.ts` (`signal_routes_tuple_key`), `signals/routeAdmin.ts` `conflictingRoute` | One enabled route per (webhook, exchange, ticker, interval, action). A Hull route on a chart that already has a Supertrend route was refused. |
| Route resolution | `packages/db/src/signals/intake.ts` | Alerts matched routes by source tuple only; the payload carried no strategy identity. Same chart + direction could not reach two strategies. |
| Ordering / same-bar checks | `intake.ts` (`streamKey`, `OUT_OF_ORDER`, `CONFLICTING_SAME_BAR`) | Stream = chart + interval for the whole webhook. A Hull bearish flip on the bar of a Supertrend bullish flip was rejected as `CONFLICTING_SAME_BAR`. |
| Single webhook | `apps/web/src/app/v1/admin/signal-routes/route.ts` | Routes always attach to the first ingress, so a separate Hull webhook URL is not available. |
| Version schema | `strategy_versions.atr_length/atr_factor NOT NULL`, `strategyVersionDraftSchema` | Every version had to be Supertrend. |
| Reversal opening leg | `packages/db/src/paper/reversal.ts` | Used the block's *current* version. After an investor switched a block from Supertrend to Hull, a Supertrend close-and-reverse could open the new leg under Hull. |

Display-only (labels): `StrategiesAdmin.tsx` (ATR fields), `SignalsAdmin.tsx` ("Supertrend alert…"),
`OrderBlockEditor.tsx` (summary line), `app/admin/strategies/page.tsx` (description), fixtures, docs.
Already strategy-safe: dedup key (`signal_events_dedupe_key` includes `route_id`), dispatch
(blocks filtered by the event's `package_id`), exits (positions filtered by their own version's package).

## 2. Design

- **Generator identity** on the strategy package: `strategy_packages.signal_generator` =
  `SUPERTREND` | `HULL_SUITE`, fixed at creation (DB trigger). Copied to versions, routes (trigger)
  and accepted events (intake). Existing rows default to `SUPERTREND`; no published row is rewritten.
- **Hull version settings** (`strategy_versions.hull_*`): variation (`HMA`/`THMA`/`EHMA`), source,
  length, length multiplier, higher timeframe (always `false`). A CHECK keeps Supertrend rows exactly
  as before. These values describe the configured alert; a webhook does not prove them.
- **Routing**: alerts may carry `strategy_id` (the package UUID) and `signal_generator`.
  - no `strategy_id` → only Supertrend routes (the original message, unchanged);
  - `strategy_id` → only that package's route;
  - `signal_generator: HULL_SUITE` without `strategy_id` → `422 STRATEGY_ID_REQUIRED`;
  - `signal_generator` that differs from the routed package, or a `strategy_id` with no route on this
    chart while other strategies have one → `422 STRATEGY_MISMATCH`; unknown `strategy_id` → `422 ROUTE_NOT_FOUND`.
- **Route uniqueness** (two partial unique indexes): one enabled Supertrend route per tuple (as
  before) and one enabled route per tuple *and package*. Several Hull strategies may share a chart.
- **Streams**: Supertrend keeps `EXCHANGE|TICKER|INTERVAL`; Hull uses `…|HULL_SUITE|<package id>`.
  Duplicate, out-of-order and same-bar protection stay in force within each stream.
- **Execution**: unchanged and shared. No server-side Hull calculation, no separate engine.
- **Reversal guard**: the opening leg is withheld (`REVERSAL_STRATEGY_CHANGED`) when the block now
  uses a different package than the signal's.

## 3. The indicator (verified source)

Source: <https://www.tradingview.com/script/hg92pFwS-Hull-Suite/>, "Hull Suite" by InSilico,
open-source, Pine `//@version=4`, `study("Hull Suite by InSilico", overlay=true)`, updated 9 Nov 2021,
read on 1 Dec 2026 from the page's Source code tab (52 lines).

| Input (dialog label) | Default |
|---|---|
| Source | `close` |
| Hull Variation | `Hma` (options `Hma`, `Thma`, `Ehma`) |
| Length(180-200 for floating S/R , 55 for swing entry) | `55` |
| Length multiplier (Used to view higher timeframes with straight band) | `1.0` |
| Show Hull MA from X timeframe? (good for scalping) | off |
| Higher timeframe | `240` |

`_hull = Mode(modeSwitch, src, int(length * lengthMult))`,
`HULL = useHtf ? security(syminfo.ticker, htf, _hull) : _hull`, `MHULL = HULL[0]`, `SHULL = HULL[2]`.

| Alert condition (title) | Expression | TrendPilot action |
|---|---|---|
| `Hull trending up.` | `crossover(MHULL, SHULL)` | `BULLISH_FLIP` |
| `Hull trending down.` | `crossover(SHULL, MHULL)` | `BEARISH_FLIP` |

Higher timeframe is **not supported**: with it on, `security()` returns the still-forming
higher-timeframe value when the chart bar closes, so a chart-bar-close alert is not a confirmed Hull
state. TrendPilot refuses `hullUseHigherTimeframe: true` and stores `hull_use_htf = false`.

## 4. Admin steps

1. **Strategy Packages** (`/admin/strategies`): enter a name, choose **Signal generator → Hull Suite by
   InSilico**, **Create package**. The generator cannot be changed later.
2. In the new package's draft: Timeframe (5m/15m), Trend filter (Off/EMA 200), Hull Variation, Source,
   Hull length, Length multiplier, Signal max age, Max price deviation, Permitted directions, Opposite
   signal, Approved pairs. **Publish**.
3. **TradingView Webhook & Routes** (`/admin/signals`): **Add a route** for each action
   (`BULLISH_FLIP`, `BEARISH_FLIP`): source exchange/ticker of the chart, interval, signal contract,
   Strategy lineage = the Hull package (shown as "name (Hull Suite by InSilico) — current vN: 15m").
   Optional Bitunix/Lighter targets work as for Supertrend.
   In the route form choose **Indicator → Hull Suite by InSilico** first; the Strategy lineage list then shows only
   Hull packages (and only Supertrend packages for Supertrend).
4. Under **TradingView alert messages** choose **Indicator → Hull Suite by InSilico** (and the package, when there
   are several) and copy "Hull Suite by InSilico · bullish/bearish alert message" (they contain its strategy ID).
   Without a Hull package the messages are shown with a placeholder and cannot be copied: the webhook would reject them.

## 5. TradingView alert setup (per chart, per direction)

- Chart: the route's source exchange and ticker, time-based, timeframe = the version's timeframe.
- Indicator: "Hull Suite" by InSilico with the same inputs as the published version;
  "Show Hull MA from X timeframe?" **unchecked**.
- Create alert → Condition: `Hull Suite by InSilico` → `Hull trending up.` (bullish) or
  `Hull trending down.` (bearish). Trigger: **Once Per Bar Close**.
- Notifications → Webhook URL: the existing TrendPilot webhook URL (same as Supertrend).
- Message: replace the default text with the copied message, e.g. (bullish):

```json
{
  "action": "BULLISH_FLIP",
  "source_exchange": "{{exchange}}",
  "source_symbol": "{{ticker}}",
  "interval": "{{interval}}",
  "bar_open_utc": "{{time}}",
  "alert_fired_utc": "{{timenow}}",
  "reference_price": "{{close}}",
  "strategy_id": "<this package's ID, printed in the admin page>",
  "signal_generator": "HULL_SUITE"
}
```

Supertrend messages stay exactly as before (no `strategy_id`).

## 6. Investor steps

- **Trade Settings** (`/trade-settings`): the Strategy list shows "name · Hull Suite by InSilico · vN ·
  15m"; the summary below it lists the Hull settings, EMA filter and opposite-signal rule.
- **Signals** (`/signals`): each outcome shows the generator, strategy name and version.
- **My Trades → trade** (`/my-trades/<id>`): "Linked signals" shows the position's strategy and
  each signal's generator.

## 7. Existing positions and strategy switches

- A position keeps the strategy version it was opened under for life (stop loss, take profit,
  trailing, and the opposite-signal rule saved with it).
- After a block moves to another package, only the **old** package's signals reach the open position
  (close / close-and-reverse per its saved rule). A reversal closes it but the opposite leg is withheld
  (`REVERSAL_STRATEGY_CHANGED`). The new package's signals do not close it and cannot open while the
  pair is not flat (`POSITION_NOT_FLAT`).
- A route that still delivers exits to open positions cannot be disabled (existing rule).

## 8. Cutover (per chart)

1. Deploy (section 9). Existing Supertrend alerts keep working unchanged.
2. Create and publish the Hull package; add its routes (they coexist with Supertrend routes).
3. Read-only check: `npm run ops:route-readiness -- --exchange MEXC --symbol BTCUSDT.P --interval 15 --strategy-id <hull package id>`.
4. Create the two Hull alerts in TradingView (section 5).
5. Investors switch blocks to the Hull version when they choose. Open Supertrend positions stay on
   Supertrend (section 7).
6. Keep Supertrend alerts and routes enabled until no open position depends on them (the routes page
   shows "open position(s)"); then pause the Supertrend alerts in TradingView and disable the routes.

## 9. Deploy

```bash
git pull
npm ci
npm run db:migrate      # applies 0040…0042 as needed (all additive)
npm run build
pm2 restart all
```

Rollback: the migration is additive and older code ignores the new columns. But older code matches
routes by chart only, so an enabled Hull route on a Supertrend chart would make that chart's
Supertrend alerts `ROUTE_AMBIGUOUS`, and Hull alerts (with `strategy_id`) would be rejected as
malformed. Before rolling back code: pause the Hull alerts, close Hull positions, disable Hull routes.

## 10. Limitations

- A Hull alert pasted with the *Supertrend* message (no `strategy_id`) on a chart that also has a
  Supertrend route reaches Supertrend: the original format carries no identity. Always copy the
  per-package message.
- Higher-timeframe Hull is unsupported.
- Verified with the Paper simulator and mocked venues only; no Live order was placed.
