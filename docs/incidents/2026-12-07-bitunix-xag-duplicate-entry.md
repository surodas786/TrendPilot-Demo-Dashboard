# 7 Dec 2026: Bitunix XAGUSDT duplicate entries, unclosable positions, missed exchange closes

Status: code fixed (uncommitted on `feature/next-work`), not yet deployed. The two affected production
rows are unchanged; their recovery needs explicit approval (see "Recovery").

## Summary

On 7 Dec 2026 at 10:50Z the TrendPilot strategy opened a SHORT 2.183 XAGUSDT on Bitunix (Hedge mode,
isolated, 20x) for the two investors who trade it Live. Each entry was **sent three times with the same
clientId** and Bitunix **accepted every repeat** (no 30042). Each account therefore held 3 × 2.183 SHORT
while TrendPilot recorded one position of 2.183.

- **Surodas.** The three orders merged into one leg (`5020267834009205040`). TrendPilot closed its own 2.183
  (PROTECTION_FAILURE close, order `2129891818304569344`), but the close confirmation waited for the whole
  leg to reach zero. The other 4.366 kept it above zero, so the position stayed **OPEN with 0 contracts**.
  The investor closed the 4.366 on Bitunix at 13:23Z. TrendPilot treated "0 vs 0" as in sync forever.
- **Shaheen.** Each order became its own SHORT leg (`144345986351418487`, `4610144889090463600`,
  `1331375781756511467`). TrendPilot could not tell which leg was its own, so it stored **no positionId**.
  Every close was refused before sending: the PROTECTION_FAILURE close and four manual closes as
  `CLOSE_POSITION_MISMATCH:AMBIGUOUS`, two more as `REDUCE_ONLY_NO_POSITION` after the legs were gone. The
  investor closed all three legs on Bitunix at 14:05Z. TrendPilot never reconciled the position, because
  the reconciliation only looked at positions with a stored positionId.

No other contract, investor or clientId is affected (checked over all history since 19 Nov). The XAU
positions both investors hold are linked and in sync.

## Root cause

`paper.submit` (entry) job, reconcile step:

1. The first confirmation read said "not final". The job then looked the order up by clientId. Bitunix's
   `get_order_detail?clientId=` stayed empty for about 135 s, even though Bitunix had already accepted,
   filled and **pushed** the order on the private WebSocket. The push stored the exchange order ID on the
   intent.
2. After the 30 s grace period the job treated "not found by clientId" as "never sent" and called
   `placeOpeningOrderWithStop` again with the same clientId. It ignored the order ID it already had.
   Retries at +44 s and +77 s each created a new order.
3. The design assumed the exchange refuses a repeated clientId. Bitunix does not, at least not in this case.

## Fixes

| Area | Change |
| --- | --- |
| Entry resend (root cause) | The reconcile step never resends when there is acceptance evidence: an exchange order ID on the intent, an accepted earlier response, or an ORDER event for the clientId (`live/orderEvidence.ts`). It also never resends on a venue that declares `resubmitsUncertainOpen: false` (Bitunix). It waits with a bounded deferral (`deferJob`, no attempt spent) and re-checks every 10 s for up to 15 min. It then hands the intent to `reconcileBitunixIntents`, which settles it from exchange evidence: FILLED if found, EXPIRED with the reservation released if it is absent from every Bitunix record. |
| Order lookups | Lookups use the known order ID when the read by clientId lags: `lookupOrder`/`lookupCloseOrder` hint, confirmation polling right after a POST, and the intent reconciliation. |
| Close resend | A close the exchange acknowledged is never resent; it gets the same bounded wait. |
| Leg attribution | An entry's leg is proven by that order's own trades (`get_history_trades?positionId=`), not by "the only leg on that side". Candidates come from the mirror, the open legs and Bitunix position history. |
| Close confirmation | It checks **this position's leg**, by positionId, minus other open TrendPilot positions on it. When the confirmed fills closed the whole position, it closes, and any leftover leg quantity is reported (exit notice and quantity-mismatch alert). That leftover is never adopted or closed. |
| Exchange-side closes | A linked position whose leg is closed but whose closing fills are not listed yet is now **Closed with fills pending**: margin released, no price, fee or P&L booked. The fills are backfilled from Bitunix later. This replaces the old fallback that booked the close price with fee 0. A leg that opened and closed between two snapshots is confirmed from Bitunix position history. |
| Unlinked positions | A fresh one (under 60 min, not halted) is linked automatically when trade evidence proves the leg. An older or halted one is reported as an anomaly and left for the operator tool, so deploying does not repair the incident rows on its own. |
| Isolation | clientId-to-intent lookups in the Bitunix sync are scoped to the owner. |
| Close UX | `GET /v1/me/commands/{id}` returns `outcome.phase` (QUEUED, SENT, PARTIAL, UNCERTAIN, REJECTED, FILLED, CONFIRMED_FLAT), a message, `reference` (clientOrderId), `exchangeOrderId`, `sentToExchange` and `retryAllowed`. The Close button follows the command, uses Live wording, and stays disabled while a close is unresolved. The close API answers clearly for zero-quantity rows. Holdings show VERIFIED, STALE, UNLINKED or NOTHING_MANAGED. |
| Monitoring | `assessLiveReconciliation` (read-only) feeds Operations alerts, a worker log line each time an issue appears or clears, and `npm run ops:reconciliation-health` (exit 1 on ERROR). |

## Monitoring thresholds (`RECONCILIATION_THRESHOLDS`)

| Check | Threshold | Why |
| --- | --- | --- |
| SYNC_STALE | warn at 180 s, error at 10 min since the last successful REST sync | 3 missed 60 s syncs |
| SYNC_FAILING | any `last_sync_error` | positions keep their last confirmed state |
| STREAM_DOWN / STREAM_SILENT | stream not OPEN+AUTHENTICATED / no message for 15 min | REST still reconciles every 60 s |
| UNRESOLVED_INTENT | over 5 min | normal Bitunix lag 2–5 s, worst seen 135 s |
| UNLINKED_POSITION | Bitunix position without positionId after 5 min | late link window is 60 min |
| ZERO_CONTRACTS_OPEN | any | nothing left to manage |
| QUANTITY_MISMATCH | exchange legs ≠ TrendPilot open quantity per symbol/side | fresh sync only, nothing in flight |
| REPEATED_CLOSE_FAILURE | 2 or more rejected closes in 24 h on a still-open position | |
| DUPLICATE_CLIENT_ORDER | one TrendPilot clientId on 2 or more exchange orders (7 days) | this incident |
| FILLS_PENDING_STALE | over 30 min | |
| DEAD_LIVE_JOB | DEAD `paper.submit`/`paper.close` for a Live intent (24 h) | |

The holdings view marks an open Live position STALE when no exchange sync confirmed it for 180 s.

## Recovery (operator, approval required)

`npm run ops:position-recovery -- --account <paperAccountId>` is account-scoped and a dry run by
default. It is read-only and calls no order endpoint. `--apply --yes` re-plans from fresh data, applies
only unblocked actions, is idempotent, and is audited as `POSITION_RECOVERY`.

Expected plan (from production evidence read on 9 Dec 2026):

- **Surodas, position `4a4e74c3-0dd2-4b61-af9a-4376465abea9`.** `FINALIZE_ZERO_QUANTITY`. Status becomes
  CLOSED with reason PROTECTION_FAILURE, closed at 2026-12-07 10:52:35Z (the booked exit
  `bitunix:2129891818304569344`, 2.183 @ 45.80, fee 0.02499535). Realized −0.02183 and fees 0.04998524
  stay unchanged. No ledger entry: margin is already 0. Four PENDING targets are cancelled.
- **Shaheen, position `cc264e2c-9012-4b5e-92fc-db44205a741f`.** `LINK_LEG 144345986351418487`: the opening
  order `2129891252014809088` is in that leg's trades. Then `BOOK_EXCHANGE_CLOSE` for Bitunix order
  `2129940444909219840`: BUY 2.183 @ 45.09, fee 0, realized 1.5281, EXTERNAL_CLOSE, filled 14:05:49Z. This
  releases margin 4.99797850 and closes the position. The exit halt becomes moot.
- **Reported only.** Legs `4610144889090463600` and `1331375781756511467` (Shaheen) and the extra 4.366 on
  Surodas's leg were exposure opened by the duplicated TrendPilot orders. All are already closed on
  Bitunix by the investors. Their P&L and fees are already in each wallet through the Bitunix balance
  sync. Nothing is fabricated for them.

## Order history (Bitunix, read-only)

| Investor | Orders (clientId repeated) | Legs |
| --- | --- | --- |
| Surodas | 2129891226505007104 @45.79, 2129891411457052672 @45.78, 2129891547809665024 @45.78 (clientId adf7b302…) | merged into 5020267834009205040 |
| Shaheen | 2129891252014809088 @45.79, 2129891436794843136 @45.80, 2129891575135600640 @45.78 (clientId 69f4287a…) | 144345986351418487, 4610144889090463600, 1331375781756511467 |

There are no leftover XAG orders: no pending orders, and all XAG TP/SL are SYSTEM_CANCELED on both accounts.

## Follow-up 9 Dec 2026: "0 of 2.183 · Nothing left open · being reconciled"

After `79c40f9` was deployed, Surodas's position `4a4e74c3` showed 0 of 2.183, still counted as open,
with margin and liquidation figures from Bitunix's closed leg.

**Blocker.** It was not a missing fill, a dead job, a pending order or allocation. Bitunix flatness was
confirmed by successful read-only responses: no XAG leg in `get_pending_positions`, leg
`5020267834009205040` CLOSED in position history, no pending orders, no TP/SL. The whole 2.183 is
accounted for by the real booked fill `bitunix:2129891818304569344`. The release deliberately left an OPEN
zero-quantity row for the operator tool and did not finalize it. Holdings also showed the closed mirror
leg's last margin and liquidation figures as if they were current. Shaheen's `cc264e2c` was blocked the
same way: unlinked, older than 1 h and exit-halted, so it too was left for the operator.

**Fix.**
- **Exposure is separate from accounting.** `venueSync.exposure` is OPEN, FLAT_CONFIRMED, UNCONFIRMED
  or CLOSED; `venueSync.accounting` is COMPLETE or PENDING.
- **What counts as confirmed flat.** FLAT_CONFIRMED needs the exchange's own confirmation: FILLS_PENDING
  with 0 held, or `exchange_flat_at` with 0 held. `exchange_flat_at` is set by the Bitunix sync only when
  position history confirms the leg closed. A local zero alone is never enough, and neither is a failed read.
- **What a flat row shows.** Such a row is not counted as open, has no notional, unrealized P&L or
  liquidation, and shows "Flat on Bitunix · accounting pending" with no Close button.
- **Closed legs.** A closed Bitunix leg is shown as "position closed <time> · no exposure". Its last
  reported margin and liquidation are not shown as current. Closed positions label their entry-time
  figures as historical.
- **Automatic finalization of a 0-quantity row.** `finalizeFlatZeroQuantity` runs in the scheduled sync
  only when Bitunix confirms the leg closed and the booked exits cover the whole position. It requires no
  unresolved order. It releases any margin still reserved once (ledger key `finalize:<id>`) and is
  audited as `POSITION_FINALIZE_EXCHANGE_FLAT`.
- **Old or halted unlinked positions.** These are now linked automatically, but only to a leg proven by
  trades and confirmed CLOSED by Bitunix. The leg's real closing fill is then booked. A proven leg that
  is still open stays an operator case.
- **Fills-pending checks.** Every sync for 30 min after flat, then every 10 min. Each check records its
  diagnostics in `exchange_pending_reason`; a failed read is never taken as evidence. New alert
  FINALIZATION_PENDING (flat but still OPEN after 5 min), alongside FILLS_PENDING_STALE (30 min).
- **Idempotency.** Exits are keyed per Bitunix order and ledger entries per (account, kind, reference).
  The Live wallet's EXCHANGE_BALANCE_SYNC re-aligns once after a booking.

**Expected effect of the first sync after deploying this revision** (it matches the dry run taken on prod
9 Dec 08:29Z):
- Surodas `4a4e74c3`: FINALIZED. Closed as PROTECTION_FAILURE at 2026-12-07 10:52:35Z. Realized
  −0.02183, fees 0.04998524, no ledger entry.
- Shaheen `cc264e2c`: LINKED to `144345986351418487`. Bitunix order `2129940444909219840` is booked: 2.183
  @ 45.09, fee 0, realized 1.5281, EXTERNAL_CLOSE. Margin 4.99797850 is released and the position closes,
  accounting complete.
