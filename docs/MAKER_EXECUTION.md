# Maker-first order execution (fee reduction)

Status (29 Nov 2026): **implemented behind a disabled platform flag, verified against a mocked Bitunix
exchange only.** No live order has been placed with this code. It is off unless `MAKER_EXECUTION=on`
**and** the Bitunix capabilities below are recorded as pilot-verified.

## What changes and what does not

| Exit / entry | Execution |
| --- | --- |
| Entry | Maker-first: Post Only limit at the touch of the **execution exchange's** book, then market fallback for the unfilled remainder only, within a price guard. Or market (existing). |
| Fixed take profit | Resting Post Only closing limit at the target (or existing software trigger + market). |
| Split take profit | One resting Post Only closing limit per target (or existing). |
| Trailing take profit | Market when triggered (unchanged). |
| Stop loss | Exchange-side stop attached to the entry, market when triggered (unchanged). |
| Close on opposite signal, manual close, protection failure | Market (unchanged). |

Not changed: signals, EMA filter, trading days and window, sizing, leverage, the target definitions
(move % from the confirmed average entry, shares of the Take Profit allocation), trailing activation /
retracement / tighten-only level, opposite-signal policy, flip sequencing.

One behavioural difference is deliberate and shown in the editor. A resting limit fills when the price
reaches the target. The software trigger it replaces arms the target on that touch and closes on the
next pullback through it. The target **price** and **share** are the same.

## Settings and ownership

Order block (investor-owned, like the rest of Trade Settings), field `execution`. `null`/absent means
market for both, and every existing block is exactly that: nothing is migrated. The block's settings
are snapshotted with each intent and position, so open positions keep the execution they were opened with.

| Field | Values | Validation |
| --- | --- | --- |
| `entry.mode` | `MARKET` / `MAKER_FIRST` | |
| `entry.makerWaitSeconds` | integer | 5–300 s, required for maker-first |
| `entry.maxAdverseDeviationPct` | decimal % | 0.01–2 %, required for maker-first |
| `entry.repricing.enabled` | boolean | off unless set |
| `entry.repricing.intervalSeconds` | integer | 5–120 s, shorter than the wait |
| `entry.repricing.maxAttempts` | integer | 1–5 |
| `takeProfit.mode` | `MARKET` / `MAKER_LIMIT` | |

The bounds are guard rails, not recommendations. The UI says so and shows no "optimal" value. No fee
rate is hard-coded anywhere: fees and maker/taker come from the exchange's fill records (`roleType`);
anything else is `UNKNOWN`. A LIMIT order is never assumed to be maker.

The admin Common Exit Definition is not involved: it defines targets, not how they are executed.

Saving maker execution on a non-Bitunix pair is refused (`Maker execution is available for Bitunix
contracts only`). It may be saved on Bitunix before the feature is available. Orders then use market
execution and the intent records why (`EXECUTION: maker-first requested, market used (<reason>)`).

## Supported exchanges and account modes

| Exchange | Maker entry | Limit TP | Why |
| --- | --- | --- | --- |
| Bitunix, Hedge mode | Implemented (gated) | Implemented (gated) | Documented `effect: POST_ONLY`, `batch_order` (≤ 5), `cancel_orders`, depth, `roleType` |
| Bitunix, One-Way | No | No | TrendPilot's Bitunix path is Hedge-only and never changes the mode |
| MEXC | No | No | Adapter unchanged; no Post Only / cancel / batch implemented or verified |
| Paper | No | No | Simulator unchanged |

Availability = `MAKER_EXECUTION=on` + Live + Bitunix + connection in HEDGE + capabilities. The
capabilities are recorded VERIFIED (with `bitunix-pilot:<sha256>`) or PILOT_ACCEPTED under Admin → Live Trading:

- maker entry: `BITUNIX_OPEN_WITH_ATTACHED_STOP`, `BITUNIX_POST_ONLY_ENTRY`, `BITUNIX_ORDER_CANCEL`;
- limit TP: `BITUNIX_HEDGE_CLOSE_BY_POSITION`, `BITUNIX_ORDER_CANCEL`, `BITUNIX_LIMIT_TP_COEXISTENCE`.

All default to PENDING. **Limit TP must stay unavailable until `BITUNIX_LIMIT_TP_COEXISTENCE` is
proven on a pilot.** The Bitunix docs do not say whether resting CLOSE limits reserve position
quantity. They also do not say whether those limits block or shrink the position stop or a market close.

## Entry: how it runs (`entry.maker` job, `entry_executions`, `venue_orders`)

1. `paper.submit` runs the existing checks (window, weekday, feed freshness, slippage vs the signal).
   It then hands the intent to `entry.maker`. The intent stays `SUBMITTING`, so it is the one
   unresolved operation for that account and contract. Other investors and contracts are unaffected.
2. **Book**: `GET /api/v1/futures/market/depth` (15 levels) for the Bitunix symbol, never the
   TradingView source. Empty, crossed, invalid or older than 3 s is rejected. Up to 3 reads, then
   the entry is skipped (`BOOK_UNAVAILABLE`, reservation released). No unpriced market order is sent.
3. **Reference price**, persisted once and never reset: Long = best ask, Short = best bid. The
   **deadline** is also fixed then (reference time + waiting period).
4. **Post Only limit**: Long BUY at the best bid (rounded down to the tick), Short SELL at the best
   ask (rounded up). It never crosses. The stop loss is attached like the market entry, and the Live
   guard re-checks every gate first. The `venue_orders` row (own client ID) is written **before**
   sending. An uncertain answer is looked up by that ID and never resent. After 30 s unseen it
   counts as not at the venue.
5. **Monitoring** every 2 s (sooner on a private `order` push): order status + trade history are
   the source of truth. On a partial fill the leg must be listed with at least the filled size and
   covered by the stop (bounded checks). Otherwise the remainder is cancelled (`PROTECTION_UNVERIFIED`)
   and the filled part follows the existing protection-failure policy. A leg seen and then smaller
   or gone (stop-out, manual close) cancels the remainder (`POSITION_CLOSED_DURING_ENTRY`). It is
   never re-opened.
6. **Post Only rejection** (an API refusal mentioning post only, or accepted then CANCELED with no
   fill and no cancel request): re-placed from a fresh book, at most 3 times and only before the
   deadline. After that it goes to the fallback check.
7. **Deadline / reprice / interruption** → `cancel_orders` by client ID → status read until FINAL
   (re-requested at most 3 times; an unconfirmed cancel keeps waiting and nothing is sent beside it).
   Fills during cancellation count.
8. **Fallback**: remainder = requested − all fills, rounded down. Below the minimum it is skipped.
   The worst level the remainder would reach in a fresh book must be within `maxAdverseDeviationPct`
   of the reference. Long: above is adverse. Short: below is adverse. Insufficient depth or an
   invalid book skips it. This is a pre-submission estimate and the final fill can differ. It is sent
   through the existing guarded market entry path (same gates, settings and margin checks, stop
   attached), at most once per intent (unique index).
9. **Booking**: one `fills` row per exchange order (`bitunix:<orderId>`, the key the position sync
   already treats as opening). The position is priced at the VWAP of every fill, and the stop is
   verified on the leg (existing protection-failure policy if not covered). Fees and maker/taker are
   stored on each child order.

Interruptions checked before every replacement and the fallback, and during the wait:
- an opposite flip or matching close signal (`SUPERSEDED_BY_SIGNAL`; a filled part then follows the
  saved opposite policy, close only);
- the block paused or removed;
- the trading window or weekday;
- the Live gates (platform, connection, approval, activation, halt, limits).

## Take profit: how it runs (`tp.limit` job)

- After the entry is booked, each unfinished target gets one Post Only CLOSE limit (`BUY+CLOSE` /
  `SELL+CLOSE` + positionId), with these rules:
  - its quantity is the target's unfilled share, rounded down;
  - legs are taken nearest target first, and all legs together never exceed the position;
  - a share below the exchange minimum is never inflated (`LEG_BELOW_MINIMUM`, software path);
  - legs are sent in `batch_order` requests of at most 5, and each child's result is handled on its own.
- An owned target is `EXCHANGE_LIMIT`, and the software trigger skips it. See the 15 Dec section for
  maker-only handling of refused, crossed and below-minimum targets.
- Fills are booked per trade (`bitunix-trade:<tradeId>`) through the existing exit recording: the
  target advances, the stop follows the remainder, and P&L and fees are as reported. The position
  sync books the same trades under the same keys, so each is booked once.
- A position change (partial exit, average price change, external reduction) cancels and replaces
  legs that are too large or at a stale price. One live leg per target is enforced by a unique index.
- **Urgent full closes** (signal, opposite, manual, protection failure, a trailing close of the whole
  remainder) first cancel this position's legs and confirm them final (bounded). They book any fill
  that raced the cancel, then close what is left at market. The close is capped at the leg, and a
  Hedge CLOSE cannot open the other side.
- **Position closed** (any reason): legs are cancelled by client ID and confirmed, and failures are
  retried. `cancel_all_orders` is never called, so manual or other orders are never touched.

## 15 Dec 2026: fixed / split take profit as resting maker limits (migration 0048)

Why it never rested on Bitunix before: on production the feature was never on (no `MAKER_EXECUTION`,
the three TP capabilities PENDING, no block opted in), so every target used the software trigger
(arm, then market close). The code had six defects on top of that, each fixed here:

1. When Bitunix had not yet listed the leg at booking time, `exchangePositionRef` was missing. The
   first placement then got `REDUCE_ONLY_NO_POSITION`, was treated as permanent ("not resent"), and
   nothing woke the job again once the position sync linked the ref. Now the target waits in
   `AWAITING_POSITION_LINK`. The sync wakes `tp.limit` as soon as it links the position, and after
   10 min the target goes to `RECOVERY_REQUIRED`.
2. An already-executable target closed at market (taker), and refused, below-minimum and
   retry-exhausted targets fell back to the software market close without saying so. Now the
   default is **maker only**:
   - crossed → `CROSSED` (checked every 5 s; placed when the book allows; never sent as GTC);
   - below minimum → `BELOW_MINIMUM`;
   - refused → `REJECTED` with Bitunix's code and message.
   A market fallback exists only as a separate per-block option
   (`execution.takeProfit.marketFallback`, labelled "taker fees" in the editor).
3. Targets were created `SOFTWARE`, so the software trigger could race the first placement. They are
   now created `EXCHANGE_LIMIT` / `PLACEMENT_PENDING` when the entry is booked.
4. The worker revives open positions with owned targets on restart, not only those with live legs.
5. A leg not visible at the venue is looked up again by clientId before any replacement, so late
   visibility never produces a duplicate.
6. Any close larger than the free quantity (not only a full close) clears this position's resting
   legs first. A cancel error never blocks the close: it is recorded as `TP_LEG_CANCEL_FAILED` and
   the TP sync is re-run.

Flag: `LIMIT_TAKE_PROFIT=on` enables only the take-profit limits (`MAKER_EXECUTION=on` covers both).
The capabilities `BITUNIX_HEDGE_CLOSE_BY_POSITION`, `BITUNIX_ORDER_CANCEL` and
`BITUNIX_LIMIT_TP_COEXISTENCE` must still be recorded first.

Per-target state (`position_targets.limit_state`, shown on My Trades / holding detail):

| State | Meaning |
|---|---|
| `PLACEMENT_PENDING` | Entry fill confirmed; Post Only limit being placed |
| `AWAITING_POSITION_LINK` | Waiting for Bitunix to list the position (positionId) |
| `SUBMIT_UNCONFIRMED` | Sent; waiting for Bitunix to confirm (looked up by clientId) |
| `RESTING` | Accepted by Bitunix (shown only after acceptance) |
| `PARTIALLY_FILLED` / `FILLED` | From Bitunix trades (`roleType` and fees as reported) |
| `CROSSED` / `BELOW_MINIMUM` / `REJECTED` / `CANCELLED` | Unplaceable or ended, with reason |
| `RECOVERY_REQUIRED` | Unconfirmed after the wait or an unconfirmed cancel; operator check |
| `MARKET_FALLBACK` | Closed at market by the opt-in fallback (taker) |
| `UNAVAILABLE` | Feature off for this block or account; software trigger |

`venue_orders` also stores `last_reconciled_at` and `config_revision`.

One-way mode: TrendPilot's Bitunix entries require Hedge mode (`POSITION_MODE_MISMATCH`), so no
one-way closing mapping is used. Bitunix documents `tradeSide` as "only required in hedge-mode" and
does not document `reduceOnly` semantics for limit orders. This stays unverified.

## 15 Dec 2026 (later): independent feature gating, exchange-aware labels

- `makerSupportFor` judges each feature on its own switch and capabilities. Limit take profit no longer
  reports `MAKER_EXECUTION_OFF`; when blocked it reports `LIMIT_TAKE_PROFIT_OFF` or
  `CAPABILITY_UNVERIFIED:<id>` for its own capabilities (BITUNIX_HEDGE_CLOSE_BY_POSITION,
  BITUNIX_ORDER_CANCEL, BITUNIX_LIMIT_TP_COEXISTENCE). Market entry never depends on either.
- Trade Settings → Order execution lists Market entry, Maker-first entry, Limit take profit, Market
  fallback and Stop loss, each Active / Blocked with the reason. MEXC and Paper blocks show a
  MEXC/Paper description and no Bitunix controls.
- Admin → Live Trading → Live readiness shows the same features per exchange at platform level.
- `MODE_LABELS.LIVE` is now plain "Live"; `modeLabel(mode, exchange)` gives "Live (Bitunix)" /
  "Live (MEXC)" (the editor header used to say "Live (MEXC)" for every block).
- Evidence test: `makerExecution.test.ts` "evidence chain …" (run with `TP_EVIDENCE_OUT=<file>` to
  write the sanitized chain). The mock now lists resting orders in `trade/get_pending_orders`.

## UI and audit

- Trade Settings → **Order execution**: shown for Bitunix Live pairs, with live availability and the reason when unavailable.
- `GET /v1/me/maker-executions`: entry progress labels, the reference book and price, deadline,
  child orders with prices, fills, average prices, fees and maker/taker/unknown quantities, Post Only
  rejections, repricing attempts, the fallback check and skip reasons.
- `GET /v1/me/positions/:id/take-profit-legs`: targets with "Fixed TP pending / partial / filled"
  labels and their legs.
- `GET /v1/me/order-blocks/execution-support?instrumentId=&mode=` gives availability.
- Evidence stored: the sanitized request body and the exchange code/message. Keys, signatures and nonces are never stored or logged.

## Verification

| What | How | Result |
| --- | --- | --- |
| Settings bounds, book validation, side/tick selection, reference, depth guard, deviation signs, leg allocation, residue, minimums, executable targets, maker/taker | `packages/domain/test/makerExecution.test.ts` | Pass (18) |
| Payloads (4 Hedge cases, POST_ONLY), allowlist, depth parsing, Post Only rejection (both forms), uncertain placement, batch per-child results, cancel semantics, leg protection | `apps/web/test/api/bitunixMakerVenue.test.ts` (mock) | Pass (11) |
| Full fill, short side, no fill → fallback, partial → remainder only, fill during cancel, guard blocks (with and without fills), moving-book Post Only, uncertain placement, opposite signal, stop-out during entry, unconfirmed protection, duplicate nudges, two investors, flag off = market unchanged, split legs, partial/full leg fills once, refused batch child, already-executable target, urgent close with racing fill, cleanup | `apps/web/test/api/makerExecution.test.ts` (DB + mock) | Pass (21) |
| Real Bitunix behaviour | — | **Not verified** (see below) |

## Unresolved exchange behaviour (pilot needed before enabling)

1. Post Only refusal form: no error code is documented. TrendPilot treats either refusal form as Post Only.
2. Attached `slPrice` on a resting limit: is a TP/SL created on a **partial** fill? A second
   (fallback) order with `slPrice` may add a second TP/SL or extend the first. Coverage is checked,
   never assumed, but the real listing decides whether positions end PROTECTED.
3. Do resting CLOSE limits reserve quantity? Does the position stop still close the whole leg, and
   is a market CLOSE refused, while legs rest? (`BITUNIX_LIMIT_TP_COEXISTENCE`)
4. Does Bitunix auto-cancel CLOSE limits when the position closes? TrendPilot does not rely on it.
5. `cancel_orders` per-request maximum (TrendPilot sends ≤ 5). Read-after-write delay of a cancel.
6. `roleType` labelling: the docs label both values "maker". TrendPilot uses the value verbatim.
7. Rate limits: per UID, place 20/s, batch 2/s, cancel 10/s, order detail 10/s. Depth is 10/s per
   IP, shared by every investor on the worker. Many simultaneous maker entries on one worker share
   the depth budget; there is no global throttle yet.

Suggested pilot (smallest size, supervised, after `ops:bitunix-pilot` passes): one maker entry with a
manual partial fill, one with no fill (fallback), one split TP with two legs, then a manual close while
legs rest. Record evidence and only then set the capabilities.

## 1 Dec 2026: execution evidence and fixes (migration 0041)

Prompted by a Live Bitunix XAGUSDT Long (30 Nov 2026) whose split targets showed "arms when
reached / Waiting". Code-level findings:

- With the platform flag off, or any limit-TP capability not pilot-verified (they default to
  PENDING), targets **by design** stay on the software trigger (arm, then market close). No closing
  limit is sent. The trade page could not show this: it printed "arms when reached" for every target,
  and nothing on the page said whether a limit existed at Bitunix.
- **Bug fixed**: a TP leg refused by Bitunix for any reason other than Post Only was re-sent on every
  `tp.limit` run (every 5 s), indefinitely. Only Post Only rejections were counted toward the retry
  bound. A non-Post-Only refusal is now not resent (target stays software, reason shown); every
  failure kind counts toward the retry bound.
- **Evidence now stored**: `fills.fee_source` (exchange trades / order summary / simulated) and the
  maker/taker split exactly as Bitunix labels each trade (`roleType`). Also
  `order_intents.execution_decision`: what the entry used and why, plus limit-TP availability at
  entry. This is written once; the old free-text note was overwritten by later steps.
- The worker heartbeat reports its own `MAKER_EXECUTION` and transport flags (a PM2 process can
  differ from `.env`).
- **Display**: trade detail and holding detail show the entry outcome. That is: maker limit fill /
  market fallback / mixed / market (with the reason) / unknown, the fee with its source, and maker /
  taker as reported. Each target shows its exchange state. "Limit close pending · order <id>" appears
  only after Bitunix accepted the leg. "Submitted — waiting for the exchange to confirm" covers an
  unconfirmed placement. Refusals show their reason. Software targets say so.
- `npm run ops:execution-trace` (read-only) traces one position: settings resolved and saved, the
  decision, capabilities, worker revision and flags, TrendPilot order records, and Bitunix's own
  orders, trades, open orders and TP/SL (GET only).

## Enable / roll back

Enable (after the pilot): set `MAKER_EXECUTION=on` (or only `LIMIT_TAKE_PROFIT=on` for the take-profit
limits) in the worker's and web's `.env`, restart both, and record the capabilities. Investors then
opt in per block.

Roll back:
- Set `MAKER_EXECUTION=off` (or remove it) and restart. New intents use market. Running maker
  entries finish their state machine. The TP job cancels resting legs on its next run and returns
  their targets to the software path.
- Alternatively set `BITUNIX_POST_ONLY_ENTRY` or `BITUNIX_LIMIT_TP_COEXISTENCE` back to PENDING.
  That is per feature and needs no restart. Cancels of TrendPilot's own maker orders are never
  capability-gated, so cleanup always works; only `LIVE_ORDER_TRANSPORT` gates them.
- The migration is additive: rolling back the code leaves unused columns and tables. Before deploying
  older code, cancel live legs: no `venue_orders` row may be in an active status.

Existing positions are not affected by deployment. Their snapshots carry no execution setting, so they stay on the software take-profit path.
