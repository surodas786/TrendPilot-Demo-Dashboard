# Common Exit Definition — pair-specific overrides

Status: 10 Dec 2026. Migration `0046_m36_common_exit_pair_overrides` (on top of `0037` Common Exit Definition).

The global Common Exit Definition stays the default. An administrator may additionally customise the
exit settings of **one exchange + trading pair** (for example Bitunix XAUUSDT, Bitunix XAGUSDT). Each
pair is either "Use global defaults" or "Customize this pair" with its own complete exit configuration.

## Pair identity

A pair is the instrument's unique contract key `instruments(exchange, symbol)` — the canonical platform
symbol (`XAUUSDT`, not the exchange ticker `XAU_USDT`), already normalised by the instrument import. The
override table references it with a foreign key. Pairs are never matched by text (no
`symbol.contains("XAU")`), so:

- Bitunix XAUUSDT, Bitunix XAGUSDT and MEXC XAUUSDT are three independent keys.
- An override of one never affects another pair, or the same asset on another exchange.

## What an override contains (ownership)

Exactly the fields the Common Exit Definition already owns, with the same schema and validation
(`commonExitDefinitionSchema` → `refineExitPlan`):

| Field | Units |
|---|---|
| Long / Short take profit: Off / Fixed / Split (up to 5 targets), target move, share of TP, overall TP allocation | % price move from the confirmed average entry; % shares |
| Long / Short trailing take profit: activation, retracement, close on each trigger, target close (move, share) | % price move; % of the trailing pool |
| Trailing trigger price source (basis) | Mark / Last |

Not part of the Common Exit Definition, so **no pair control was added** for them (no duplicate or
conflicting owner):

- **Stop loss** (type, value, trigger basis): owned by each investor's order block. It is also the
  protective exchange order; moving it under an admin rule would silently change live protection.
- **Opposite-signal behaviour** (`oppositePolicy`): owned by the strategy version (published versions are
  immutable).
- Order cost, leverage, margin mode, risk limits, adds, trading window, execution: order block.

## Precedence (what an entry uses)

For a new entry of an order block (`effectiveExitFor` → `resolveAdminExit`):

1. **Sync Admin Setting off** → the block's own exit plan (`CUSTOM`). The investor's choice is unchanged
   and always wins over any admin rule.
2. Sync on, and the block's exchange + pair has an **enabled** override → that pair's plan
   (`ADMIN` / `PAIR`, pair version).
3. Sync on otherwise → the global Common Exit Definition (`ADMIN` / `GLOBAL`, global version).
4. Sync on and neither exists → the block's own plan, flagged `adminUnavailable` (unchanged).

Turning Sync Admin Setting on requires an admin definition for the block's pair (global, or an enabled
override of that pair).

## Positions

- The entry snapshots the resolved plan (`settingsSnapshot.exitPlan = { source, adminScope, adminVersion,
  pairVersion, pair }`) and the position records `exit_plan_source`, `exit_plan_admin_scope`,
  `exit_plan_admin_version` (global) or `exit_plan_pair_version` (pair). A CHECK keeps them consistent.
- Exits (split targets, partial trailing cycles, target close, stop resize after a partial exit) read
  only the position's persisted rows and snapshot. Nothing is re-resolved from the current admin rule,
  so a worker restart or reconciliation continues with the position's own settings.
- Publishing for **future entries** (default) never changes an open position or an exchange order.
- **Apply to existing positions** is the existing, separate workflow (preview → acknowledge → publish). A
  pair publish applies only to linked open positions of that pair; a global publish applies only to
  linked open positions whose pair is not customised. Switching a pair to "Use global defaults" with
  this scope re-applies the global plan to that pair's positions (refused when no global definition is
  published). Take profit and trailing are app-managed exits; the apply updates their database state
  only, and never touches the exchange stop loss, so there is no exchange order to reconcile. Completed
  targets, in-flight quantities and trailing cycle history are preserved as before.

## Migration and compatibility

- `common_exit_pair_overrides` starts empty: every pair keeps using the global definition until an
  administrator explicitly enables an override. No exit value is invented or changed.
- New position columns are nullable; existing rows are not rewritten. An `ADMIN` position without a
  recorded scope was opened under the global definition (the only one that existed) and reads as
  `GLOBAL`.
- The migration is additive and safe to re-run. Deploy: `npm run db:migrate` before the new web and
  worker.

## API

- `GET /v1/admin/common-exit-definition` — global rule and history, plus `pairs[]`: every exchange + pair,
  its latest override (if any) and what it resolves to (`effective.scope`).
- `GET /v1/admin/common-exit-definition/pairs?exchange=BITUNIX&symbol=XAUUSDT` — one pair: override
  history, the effective definition, the global fallback, linked blocks and open positions of that pair.
- `POST /v1/admin/common-exit-definition/pairs` — `{ exchange, symbol, enabled, plan?, scope,
  expectedVersion, note? }`. Per-pair version check (409 on a stale version), 404 for an unknown pair,
  400 with field paths for an invalid plan or a missing plan when customising.
- `POST /v1/admin/common-exit-definition/preview` — `{ plan }` (global) or `{ exchange, symbol, enabled,
  plan? }` (one pair). Dry run; writes nothing.
- Audit actions: `common_exit_definition.publish`, `common_exit_definition.pair_publish`.
- Investor DTOs: `effectiveExit` and trade `exitPlan` carry `adminScope`, `adminVersion`, `pairVersion`,
  `pair` and a readable `label`.

## Admin screen

Admin → Common Exit Definition: "Settings to edit" = Global defaults / One exchange and trading pair;
exchange and pair selectors; the title shows exactly what is being edited ("Editing: BITUNIX XAUUSDT ·
pair version 1 → publishes version 2"); Use global defaults (global plan shown read-only) / Customize
this pair; units beside each numeric field; preview, publish, per-pair revision history. A side panel
lists every exchange + pair with its effective source, so XAU and XAG can be reviewed independently.
