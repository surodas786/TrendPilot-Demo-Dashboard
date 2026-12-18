# Trading schedule: multiple time windows

Status: 18 Dec 2026. Migration `0051_m41_trading_schedule_windows`. Behaviour-preserving.

## Model

Each order block has one schedule (`order_blocks.trading_schedule`, jsonb):

| Mode | Meaning |
| --- | --- |
| `ALL_DAY` | Unrestricted: new entries at any time on the selected weekdays. No windows. |
| `WINDOWS` | Scheduled: new entries only inside an **enabled** window that started on a selected weekday. |

Each window has a stable `id`, `start` and `end` (24-hour `HH:mm`) and `enabled`. Any number of windows up
to a safety bound of 24 is allowed (4 is not a limit). The block's IANA `timezone` applies to the windows
and the weekdays. It keeps the investor's existing value and can be changed in the editor; Asia/Dhaka is
always offered. **Trading disabled** is still the block's Pause control. It is separate from the schedule
and blocks entries whatever the schedule says.

## Evaluation (one shared evaluator: `evaluateSchedule` in `packages/domain/src/tradingWindow.ts`)

- Intervals are start-inclusive and end-exclusive: `start <= local time < end`.
- If `end < start`, the window crosses midnight ("Ends next day").
- **Weekdays are the session's STARTING day.** With Monday selected, Monday 19:30–02:00 is open until
  Tuesday 01:59:59 even if Tuesday is not selected. Tuesday 19:30 needs Tuesday. Overnight windows are
  matched against both the current and the previous local date. Saturday night carries into Sunday.
- Time is local wall-clock time in the schedule timezone (date-fns-tz). It is never the server's
  timezone or a fixed offset.
- **Daylight saving**:
  - Spring forward: local times that don't exist that night are never reached. A window starting inside
    the gap opens at the first local time after it (for example, 02:30 opens at 03:00).
  - Fall back: the repeated hour happens twice, and a window that covers it is open both times. The
    window's real length therefore changes by ±1 h on those nights.
- An identical start and end time is rejected. Use **All day** for 24-hour trading.

## Validation (UI and API, same schema)

- Times must be valid `HH:mm` and the timezone a valid IANA name.
- `WINDOWS` needs at least one enabled window.
- Window IDs must be unique.
- No two enabled windows may duplicate or overlap. This is checked on every selected starting day,
  including spill past midnight and over the week boundary. With no weekday selected, all days are
  checked.
- Adjacent windows (09:00–12:00 and 12:00–17:30) are allowed.
- Errors name the windows, for example: `Window 2 (01:00–05:00) overlaps Window 1 (19:30–02:00 (ends next day)) on Tue.`
- Times are never merged or changed.
- Saving uses the block's existing revision (If-Match) and returns 409 on a stale revision. The audit
  log records `tradingSchedule` / `timezone` diffs.

## Where entries are checked

| Point | Code | Outcome when outside |
| --- | --- | --- |
| Initial signal evaluation | `evaluateBlockForSignal` (dispatch) | `SKIPPED` `OUTSIDE_TRADING_WINDOW` / `DAY_DISABLED`; not held for later |
| Immediately before submit | `processPaperSubmit` (Paper and Live market) | intent `CANCELLED`, reservation released |
| Maker entry reprice / fallback / each poll | `interruption()` in `live/makerEntry.ts` | remainder cancelled; no reprice, no market fallback |
| Reversal opening leg | `paper/reversal.ts` | close done, opposite entry `SKIPPED` |

The decision uses the **execution time**, not the signal time. A signal received inside a window but
processed after it ends does not open a position.

**Resting entry order at the boundary.** The worker asks the exchange to cancel the unfilled remainder
and waits for the final status. Fills that race the cancel are booked, protected by the stop and kept
with the position. They are recorded as `BOUNDARY_FILL_RACE` in `entry_executions.note`. A resting order
can still fill after the boundary until the exchange confirms the cancel.

**Never gated by the schedule:** stop loss, take profit (including resting limit closes), trailing exits,
signal / manual / emergency closes, and exchange position and order reconciliation. When a window ends,
open positions are not closed. No close-at-session-end setting exists.

## Logging

- `signal_decisions.detail.schedule` holds: result, reason, UTC time, local time, timezone, block
  (schedule) revision, matched window ID, session start date, next start (UTC and local), and the
  readable message. `reasonText` holds the message, for example:
  `Entry blocked: outside configured trading windows. Timezone: Asia/Dhaka. Next session starts at 19:30.`
- A submission-time cancel is written to `order_intents.state_reason`, for example:
  `OUTSIDE_TRADING_WINDOW at submission (Mon 2026-11-09 01:50:00 Asia/Dhaka; 2026-11-08T19:50:00.000Z; rev 3; next session starts Sun 2026-11-15 22:00)`.
- For a maker entry, `entry_executions.note` holds the schedule decision and any boundary fill race.

All records belong to the investor's own block. No other investor's configuration appears in them.

## Migration 0051

- No window (both legacy columns NULL) → `{"mode":"ALL_DAY","windows":[]}`.
- One window → `{"mode":"WINDOWS","windows":[{"id":"w1","start":…,"end":…,"enabled":true}]}`.
- Weekdays, timezone, status, revision and `updated_at` are not changed, so no investor's eligibility or
  open edit changes.
- It drops `trading_window_start` / `trading_window_end` and is safe to re-run.
- Intents already queued keep their snapshot, and the worker reads the legacy `tradingWindow` snapshot
  field as one window.
- Older API clients that send `tradingWindow` are still accepted, and the value is lifted into one window.
- Rollback: `scripts/ops/rollback-0051-trading-schedule.sql`, together with pre-0051 code. It refuses if
  any block uses zero or several enabled windows.

## Deploy

```sh
git pull && npm ci && npm run db:migrate && npm run build && pm2 restart all
```
