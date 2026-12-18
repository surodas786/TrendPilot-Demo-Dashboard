# SMT divergence (XAU / XAG)

Status: 17 Dec 2026. Migration `0050_m40_smt_divergence`. Off for every existing strategy version;
nothing was enabled for any investor and no live order was placed to test it.

SMT compares the swing structure of two positively correlated contracts of the same exchange:

- **Bearish**: one market makes a higher swing high, the other a lower corresponding swing high.
- **Bullish**: one market makes a lower swing low, the other a higher corresponding swing low.

It is extra market context. It never creates an order, never overrides another entry check (EMA 200,
ADX / DI, sizing, exposure, permissions) and is never read by an exit. An event describes the pair. It
does not prove that either market will reverse and does not say which one to trade.

This is the **confirmed-pivot** implementation. Liquidity sweeps and rolling ranges are not used.

## Settings (Admin → Strategies → draft → "SMT divergence")

| Setting | Initial | Allowed |
|---|---|---|
| Mode | OFF (first enabled: OBSERVE) | OFF / OBSERVE / BLOCK_OPPOSING / REQUIRE_SUPPORTING |
| Comparison contract (exchange and symbol) | the other leg of an approved pair | published XAU or XAG contract |
| Analysis timeframe | strategy timeframe | strategy, 5m, 15m (the ingested timeframes) |
| Pivot left / right | 2 / 2 | 1–10 |
| Maximum pivot-pair timing difference | 2 candles | 0–10 |
| Minimum swing difference | 0 bps | 0–1000, 2 decimals |
| Event validity | 3 candles | 1–100 |
| Return-correlation check | off | on / off |
| Correlation lookback / minimum | 50 returns / 0.5 | 10–200 / 0.01–1 |

These are trial values, not optimized trading parameters. They belong to a strategy version, so they
are fixed once the version is published; investors move to a new version themselves.

**Canonical pair.** The comparison contract names the pair. Trading XAUUSDT or XAGUSDT with either leg
configured gives the same sorted pair (`BITUNIX:XAGUSDT~XAUUSDT`). One analysis exists per exchange,
pair, timeframe and parameter set, shared by every version that uses it, so events are not duplicated.
The mode is not part of it.

**Validation on save.** Both contracts must be published in the pair registry on the same exchange. An
enforcing mode must cover every approved pair of the version; OBSERVE must cover at least one.

## Data

Stored closed candles of the contract's own exchange (`market_candles`, the rows EMA 200 and ADX use).
Both contracts must have a valid candle with the same open time and the same source. Nothing is
forward-filled, no other exchange is used, the forming candle is never read. A missing, invalid or
stale candle stops the analysis there and the status is UNAVAILABLE. When the candle arrives the
analysis continues from where it stopped. If a gap stays open and 10 synchronized candles exist behind
it, the analysis starts again after the gap: no swing is compared across it and an event that was still
open ends as EXPIRED, or INVALIDATED with reason DATA_GAP.

## Detection rules

1. **Pivot.** A swing high is a run of one or more consecutive candles with the same high. The `left`
   candles before it have strictly lower highs; none of the `right` candles after it has a higher high.
   It is dated at its first candle and confirmed when the `right`-th candle after its last one closes.
   Swing lows mirror this.
   - Equal highs: a flat top is one pivot. A flat top that then continues upward is none. Of two separate
     equal highs inside the left window only the earlier is a pivot. A flat top over 50 candles is none.
2. **Matching.** Highs with highs, lows with lows, at most the configured number of candles apart.
   Candidates are ranked by smaller time distance, then by the earlier pair. In that order a candidate is
   taken unless one of its pivots is taken or it would cross a taken pair in time.
   A match is final once every candle up to the tolerance after its later pivot is decided in both
   markets, so no later candle can change it. Final matches never change, and each pivot is used once.
   **Delay:** at least `right + tolerance` closed candles after the later pivot (4 with the initial
   values: 20 minutes on 5m, 60 minutes on 15m), longer after flat tops or bottoms.
3. **Comparison.** Two consecutive final pairs of the same kind. Each market is compared only with
   itself: `changeBps = 10000 × (new / previous − 1)`.
   - Bearish: one high rose by more than the minimum and the other fell by more than the minimum.
   - Bullish: one low fell by more than the minimum and the other rose by more than the minimum.
   - The comparison is strict and exact. Equal swings, or a change of exactly the minimum, are neutral.
   - The market that broke its previous extreme and the one that did not confirm are recorded.
4. Fewer than two final pairs: NOT_READY. No swing is invented.

## Event lifecycle

- The ID is built from the configuration, the direction and the four pivot times, so the same swings
  always give the same event.
- `detectedAt` is the close of the candle that finalized the match. `expiresAt` is `detectedAt` plus the
  validity. The event is active while `detectedAt ≤ now < expiresAt`.
- Per candle: expire, then invalidate, then detect.
- Invalidated when the non-confirming market closes beyond its previous swing plus (bearish) or minus
  (bullish) the minimum difference. All closes after that previous swing count, also those before the
  current swing. An event already broken by a candle known at detection is recorded as INVALIDATED and
  never becomes active.
- Any newer valid event marks the active one SUPERSEDED. One event at most is active per analysis.
- Stored events only move from ACTIVE to ended. Reprocessing, restarts and parallel workers never change
  detection or expiry and never revive an event.

## Correlation check (optional)

Pearson correlation of synchronized close-to-close log returns, checked at detection (stored on the
event) and again at the entry. Below the minimum at either time: "SMT interpretation suspended:
correlation insufficient." Too little history or constant returns: UNAVAILABLE.

## Entry decisions

| | OBSERVE | BLOCK_OPPOSING | REQUIRE_SUPPORTING |
|---|---|---|---|
| Active bearish | no effect | skips Long | allows Short, skips Long |
| Active bullish | no effect | skips Short | allows Long, skips Short |
| No active event | no effect | passes | skips |
| NOT_READY, UNAVAILABLE, low correlation | no effect | skips | skips |

NOT_READY looks at the swing type the decision needs: highs for a blocked Long, lows for a blocked Short,
and the reverse for a required event.

Reasons: `SMT_OPPOSING_DIVERGENCE`, `SMT_NO_SUPPORTING_DIVERGENCE`, `SMT_NOT_READY`,
`SMT_DATA_UNAVAILABLE`, `SMT_CORRELATION_INSUFFICIENT`.

The check applies to first entries and to the opening leg of a reversal. Enforcing modes check again
right before submission and while a maker entry is resting (`SMT_ENTRY_BLOCKED`); a filled part is kept
and protected. Enforcing modes use the existing short wait for the newest closed candle (at most 45
seconds, never past the signal's maximum age). OBSERVE never waits: if the candle is not stored yet, the
entry goes ahead and the observation is completed moments later, as of the original decision time.

## Where to look

- Admin → Market Data Feed → "SMT divergence": status, data problems, recent events and, per version, how
  many observed entries each enforcing mode would have skipped (last 30 days).
- Investor → Signals: comparison, status, event with both swings, detection time, age and the decision.
- Worker log: one `smt …` line per event change. `SMT_REFRESH_MS` (default 5000) sets the refresh loop.
- Tables: `smt_states` and `smt_events` hold market data only; `smt_observations` is per investor and is
  never read by order code.

## Enable OBSERVE for XAU / XAG

1. Deploy, run `npm run db:migrate`, restart web and worker.
2. Admin → Trading Pairs & Defaults: check that Bitunix XAUUSDT and XAGUSDT are both published. Admin → Market Data
   Feed: check that both receive candles.
3. Admin → Strategies: create a draft from the current version. In "SMT divergence" choose **Observe** and
   the Bitunix comparison contract. Publish.
4. An investor selects the new version on their order block. Existing blocks stay on their old version.
5. The analysis starts from the stored history (up to 300 candles). The panel shows "Waiting for confirmed
   and matched pivots" until two matched pairs exist. Compare the observation counts before choosing an
   enforcing mode.

## Known limitations

- Late by design (see the delay above); price may already have moved when an event appears.
- Only XAU / XAG, only 5m and 15m, only contracts of one exchange.
- A candle that the exchange corrects after it was processed is not processed again.
- After a restart of the analysis behind a gap, earlier swings are unknown until new pairs form.
- Observation counts are decisions, not profit or loss.
- There is no AI reviewer in this codebase, so no AI integration was added. The structured event stored
  in `smt_events.event` and in each decision is what one would receive. There is no CHOP filter either.

## Annotated examples

Generated from the test fixtures by `npx tsx scripts/smt-examples.ts` (5m, initial values). "Known at this
close" lists what became available at that candle's close and not before. Times are UTC; a pivot is named
by its candle's open time.

### Bearish SMT: XAU breaks its previous high, XAG does not confirm

| # | Open | Close | XAU high / low / close | XAG high / low / close | Known at this close |
| --- | --- | --- | --- | --- | --- |
| 0 | 08:00 | 08:05 | 4001.00 / 3999.00 / 4000.00 | 50.020 / 49.980 / 50.000 |  |
| 1 | 08:05 | 08:10 | 4007.00 / 4005.00 / 4006.00 | 50.140 / 50.100 / 50.120 |  |
| 2 | 08:10 | 08:15 | 4013.00 / 4011.00 / 4012.00 | 50.260 / 50.220 / 50.240 |  |
| 3 | 08:15 | 08:20 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 4 | 08:20 | 08:25 | 4025.00 / 4023.00 / 4024.00 | 50.500 / 50.460 / 50.480 |  |
| 5 | 08:25 | 08:30 | 4031.00 / 4029.00 / 4030.00 | 50.620 / 50.580 / 50.600 |  |
| 6 | 08:30 | 08:35 | 4027.00 / 4025.00 / 4026.00 | 50.540 / 50.500 / 50.520 |  |
| 7 | 08:35 | 08:40 | 4023.00 / 4021.00 / 4022.00 | 50.460 / 50.420 / 50.440 | XAG swing high 50.62 of candle 5 (08:25) confirmed; XAU swing high 4031 of candle 5 (08:25) confirmed |
| 8 | 08:40 | 08:45 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 9 | 08:45 | 08:50 | 4015.00 / 4013.00 / 4014.00 | 50.300 / 50.260 / 50.280 | high pair final: XAG 50.62 @ 08:25 with XAU 4031 @ 08:25 |
| 10 | 08:50 | 08:55 | 4011.00 / 4009.00 / 4010.00 | 50.220 / 50.180 / 50.200 |  |
| 11 | 08:55 | 09:00 | 4017.00 / 4015.00 / 4016.00 | 50.253 / 50.213 / 50.233 |  |
| 12 | 09:00 | 09:05 | 4023.00 / 4021.00 / 4022.00 | 50.287 / 50.247 / 50.267 | XAG swing low 50.18 of candle 10 (08:50) confirmed; XAU swing low 4009 of candle 10 (08:50) confirmed |
| 13 | 09:05 | 09:10 | 4029.00 / 4027.00 / 4028.00 | 50.320 / 50.280 / 50.300 |  |
| 14 | 09:10 | 09:15 | 4035.00 / 4033.00 / 4034.00 | 50.353 / 50.313 / 50.333 | low pair final: XAG 50.18 @ 08:50 with XAU 4009 @ 08:50 |
| 15 | 09:15 | 09:20 | 4041.00 / 4039.00 / 4040.00 | 50.387 / 50.347 / 50.367 |  |
| 16 | 09:20 | 09:25 | 4036.91 / 4034.91 / 4035.91 | 50.420 / 50.380 / 50.400 |  |
| 17 | 09:25 | 09:30 | 4032.82 / 4030.82 / 4031.82 | 50.380 / 50.340 / 50.360 | XAU swing high 4041 of candle 15 (09:15) confirmed |
| 18 | 09:30 | 09:35 | 4028.73 / 4026.73 / 4027.73 | 50.340 / 50.300 / 50.320 | XAG swing high 50.42 of candle 16 (09:20) confirmed |
| 19 | 09:35 | 09:40 | 4024.64 / 4022.64 / 4023.64 | 50.300 / 50.260 / 50.280 |  |
| 20 | 09:40 | 09:45 | 4020.55 / 4018.55 / 4019.55 | 50.260 / 50.220 / 50.240 | high pair final: XAG 50.42 @ 09:20 with XAU 4041 @ 09:15; **BEARISH SMT detected** (XAUUSDT 24.8077 bps, XAGUSDT -39.5101 bps), expires 10:00 |
| 21 | 09:45 | 09:50 | 4016.45 / 4014.45 / 4015.45 | 50.220 / 50.180 / 50.200 |  |
| 22 | 09:50 | 09:55 | 4012.36 / 4010.36 / 4011.36 | 50.180 / 50.140 / 50.160 |  |
| 23 | 09:55 | 10:00 | 4008.27 / 4006.27 / 4007.27 | 50.140 / 50.100 / 50.120 | **EXPIRED** (VALIDITY_ENDED) |
| 24 | 10:00 | 10:05 | 4004.18 / 4002.18 / 4003.18 | 50.100 / 50.060 / 50.080 |  |
| 25 | 10:05 | 10:10 | 4000.09 / 3998.09 / 3999.09 | 50.060 / 50.020 / 50.040 |  |
| 26 | 10:10 | 10:15 | 3996.00 / 3994.00 / 3995.00 | 50.020 / 49.980 / 50.000 |  |

### Bullish SMT: XAG breaks its previous low, XAU does not confirm

| # | Open | Close | XAU high / low / close | XAG high / low / close | Known at this close |
| --- | --- | --- | --- | --- | --- |
| 0 | 08:00 | 08:05 | 4031.00 / 4029.00 / 4030.00 | 50.620 / 50.580 / 50.600 |  |
| 1 | 08:05 | 08:10 | 4025.00 / 4023.00 / 4024.00 | 50.500 / 50.460 / 50.480 |  |
| 2 | 08:10 | 08:15 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 3 | 08:15 | 08:20 | 4013.00 / 4011.00 / 4012.00 | 50.260 / 50.220 / 50.240 |  |
| 4 | 08:20 | 08:25 | 4007.00 / 4005.00 / 4006.00 | 50.140 / 50.100 / 50.120 |  |
| 5 | 08:25 | 08:30 | 4001.00 / 3999.00 / 4000.00 | 50.020 / 49.980 / 50.000 |  |
| 6 | 08:30 | 08:35 | 4005.00 / 4003.00 / 4004.00 | 50.100 / 50.060 / 50.080 |  |
| 7 | 08:35 | 08:40 | 4009.00 / 4007.00 / 4008.00 | 50.180 / 50.140 / 50.160 | XAG swing low 49.98 of candle 5 (08:25) confirmed; XAU swing low 3999 of candle 5 (08:25) confirmed |
| 8 | 08:40 | 08:45 | 4013.00 / 4011.00 / 4012.00 | 50.260 / 50.220 / 50.240 |  |
| 9 | 08:45 | 08:50 | 4017.00 / 4015.00 / 4016.00 | 50.340 / 50.300 / 50.320 | low pair final: XAG 49.98 @ 08:25 with XAU 3999 @ 08:25 |
| 10 | 08:50 | 08:55 | 4021.00 / 4019.00 / 4020.00 | 50.420 / 50.380 / 50.400 |  |
| 11 | 08:55 | 09:00 | 4018.60 / 4016.60 / 4017.60 | 50.320 / 50.280 / 50.300 |  |
| 12 | 09:00 | 09:05 | 4016.20 / 4014.20 / 4015.20 | 50.220 / 50.180 / 50.200 | XAG swing high 50.42 of candle 10 (08:50) confirmed; XAU swing high 4021 of candle 10 (08:50) confirmed |
| 13 | 09:05 | 09:10 | 4013.80 / 4011.80 / 4012.80 | 50.120 / 50.080 / 50.100 |  |
| 14 | 09:10 | 09:15 | 4011.40 / 4009.40 / 4010.40 | 50.020 / 49.980 / 50.000 | high pair final: XAG 50.42 @ 08:50 with XAU 4021 @ 08:50 |
| 15 | 09:15 | 09:20 | 4009.00 / 4007.00 / 4008.00 | 49.920 / 49.880 / 49.900 |  |
| 16 | 09:20 | 09:25 | 4011.91 / 4009.91 / 4010.91 | 49.820 / 49.780 / 49.800 |  |
| 17 | 09:25 | 09:30 | 4014.82 / 4012.82 / 4013.82 | 49.900 / 49.860 / 49.880 | XAU swing low 4007 of candle 15 (09:15) confirmed |
| 18 | 09:30 | 09:35 | 4017.73 / 4015.73 / 4016.73 | 49.980 / 49.940 / 49.960 | XAG swing low 49.78 of candle 16 (09:20) confirmed |
| 19 | 09:35 | 09:40 | 4020.64 / 4018.64 / 4019.64 | 50.060 / 50.020 / 50.040 |  |
| 20 | 09:40 | 09:45 | 4023.55 / 4021.55 / 4022.55 | 50.140 / 50.100 / 50.120 | low pair final: XAG 49.78 @ 09:20 with XAU 4007 @ 09:15; **BULLISH SMT detected** (XAGUSDT -40.016 bps, XAUUSDT 20.005 bps), expires 10:00 |
| 21 | 09:45 | 09:50 | 4026.45 / 4024.45 / 4025.45 | 50.220 / 50.180 / 50.200 |  |
| 22 | 09:50 | 09:55 | 4029.36 / 4027.36 / 4028.36 | 50.300 / 50.260 / 50.280 |  |
| 23 | 09:55 | 10:00 | 4032.27 / 4030.27 / 4031.27 | 50.380 / 50.340 / 50.360 | **EXPIRED** (VALIDITY_ENDED) |
| 24 | 10:00 | 10:05 | 4035.18 / 4033.18 / 4034.18 | 50.460 / 50.420 / 50.440 |  |
| 25 | 10:05 | 10:10 | 4038.09 / 4036.09 / 4037.09 | 50.540 / 50.500 / 50.520 |  |
| 26 | 10:10 | 10:15 | 4041.00 / 4039.00 / 4040.00 | 50.620 / 50.580 / 50.600 |  |

### Bearish SMT, then XAG closes above its previous high: invalidated

| # | Open | Close | XAU high / low / close | XAG high / low / close | Known at this close |
| --- | --- | --- | --- | --- | --- |
| 0 | 08:00 | 08:05 | 4001.00 / 3999.00 / 4000.00 | 50.020 / 49.980 / 50.000 |  |
| 1 | 08:05 | 08:10 | 4007.00 / 4005.00 / 4006.00 | 50.140 / 50.100 / 50.120 |  |
| 2 | 08:10 | 08:15 | 4013.00 / 4011.00 / 4012.00 | 50.260 / 50.220 / 50.240 |  |
| 3 | 08:15 | 08:20 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 4 | 08:20 | 08:25 | 4025.00 / 4023.00 / 4024.00 | 50.500 / 50.460 / 50.480 |  |
| 5 | 08:25 | 08:30 | 4031.00 / 4029.00 / 4030.00 | 50.620 / 50.580 / 50.600 |  |
| 6 | 08:30 | 08:35 | 4027.00 / 4025.00 / 4026.00 | 50.540 / 50.500 / 50.520 |  |
| 7 | 08:35 | 08:40 | 4023.00 / 4021.00 / 4022.00 | 50.460 / 50.420 / 50.440 | XAG swing high 50.62 of candle 5 (08:25) confirmed; XAU swing high 4031 of candle 5 (08:25) confirmed |
| 8 | 08:40 | 08:45 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 9 | 08:45 | 08:50 | 4015.00 / 4013.00 / 4014.00 | 50.300 / 50.260 / 50.280 | high pair final: XAG 50.62 @ 08:25 with XAU 4031 @ 08:25 |
| 10 | 08:50 | 08:55 | 4011.00 / 4009.00 / 4010.00 | 50.220 / 50.180 / 50.200 |  |
| 11 | 08:55 | 09:00 | 4017.00 / 4015.00 / 4016.00 | 50.253 / 50.213 / 50.233 |  |
| 12 | 09:00 | 09:05 | 4023.00 / 4021.00 / 4022.00 | 50.287 / 50.247 / 50.267 | XAG swing low 50.18 of candle 10 (08:50) confirmed; XAU swing low 4009 of candle 10 (08:50) confirmed |
| 13 | 09:05 | 09:10 | 4029.00 / 4027.00 / 4028.00 | 50.320 / 50.280 / 50.300 |  |
| 14 | 09:10 | 09:15 | 4035.00 / 4033.00 / 4034.00 | 50.353 / 50.313 / 50.333 | low pair final: XAG 50.18 @ 08:50 with XAU 4009 @ 08:50 |
| 15 | 09:15 | 09:20 | 4041.00 / 4039.00 / 4040.00 | 50.387 / 50.347 / 50.367 |  |
| 16 | 09:20 | 09:25 | 4037.00 / 4035.00 / 4036.00 | 50.420 / 50.380 / 50.400 |  |
| 17 | 09:25 | 09:30 | 4033.00 / 4031.00 / 4032.00 | 50.370 / 50.330 / 50.350 | XAU swing high 4041 of candle 15 (09:15) confirmed |
| 18 | 09:30 | 09:35 | 4029.00 / 4027.00 / 4028.00 | 50.320 / 50.280 / 50.300 | XAG swing high 50.42 of candle 16 (09:20) confirmed |
| 19 | 09:35 | 09:40 | 4025.00 / 4023.00 / 4024.00 | 50.270 / 50.230 / 50.250 |  |
| 20 | 09:40 | 09:45 | 4021.00 / 4019.00 / 4020.00 | 50.220 / 50.180 / 50.200 | high pair final: XAG 50.42 @ 09:20 with XAU 4041 @ 09:15; **BEARISH SMT detected** (XAUUSDT 24.8077 bps, XAGUSDT -39.5101 bps), expires 10:00 |
| 21 | 09:45 | 09:50 | 4027.67 / 4025.67 / 4026.67 | 50.620 / 50.580 / 50.600 |  |
| 22 | 09:50 | 09:55 | 4034.33 / 4032.33 / 4033.33 | 51.020 / 50.980 / 51.000 | **INVALIDATED** (NON_CONFIRMING_CLOSE); XAG swing low 50.18 of candle 20 (09:40) confirmed; XAU swing low 4019 of candle 20 (09:40) confirmed |
| 23 | 09:55 | 10:00 | 4041.00 / 4039.00 / 4040.00 | 51.120 / 51.080 / 51.100 |  |
| 24 | 10:00 | 10:05 | 4047.67 / 4045.67 / 4046.67 | 51.220 / 51.180 / 51.200 | low pair final: XAG 50.18 @ 09:40 with XAU 4019 @ 09:40 |
| 25 | 10:05 | 10:10 | 4054.33 / 4052.33 / 4053.33 | 51.320 / 51.280 / 51.300 |  |
| 26 | 10:10 | 10:15 | 4061.00 / 4059.00 / 4060.00 | 51.420 / 51.380 / 51.400 |  |

### Both markets make a higher high: no divergence

| # | Open | Close | XAU high / low / close | XAG high / low / close | Known at this close |
| --- | --- | --- | --- | --- | --- |
| 0 | 08:00 | 08:05 | 4001.00 / 3999.00 / 4000.00 | 50.020 / 49.980 / 50.000 |  |
| 1 | 08:05 | 08:10 | 4007.00 / 4005.00 / 4006.00 | 50.140 / 50.100 / 50.120 |  |
| 2 | 08:10 | 08:15 | 4013.00 / 4011.00 / 4012.00 | 50.260 / 50.220 / 50.240 |  |
| 3 | 08:15 | 08:20 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 4 | 08:20 | 08:25 | 4025.00 / 4023.00 / 4024.00 | 50.500 / 50.460 / 50.480 |  |
| 5 | 08:25 | 08:30 | 4031.00 / 4029.00 / 4030.00 | 50.620 / 50.580 / 50.600 |  |
| 6 | 08:30 | 08:35 | 4027.00 / 4025.00 / 4026.00 | 50.540 / 50.500 / 50.520 |  |
| 7 | 08:35 | 08:40 | 4023.00 / 4021.00 / 4022.00 | 50.460 / 50.420 / 50.440 | XAG swing high 50.62 of candle 5 (08:25) confirmed; XAU swing high 4031 of candle 5 (08:25) confirmed |
| 8 | 08:40 | 08:45 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 9 | 08:45 | 08:50 | 4015.00 / 4013.00 / 4014.00 | 50.300 / 50.260 / 50.280 | high pair final: XAG 50.62 @ 08:25 with XAU 4031 @ 08:25 |
| 10 | 08:50 | 08:55 | 4011.00 / 4009.00 / 4010.00 | 50.220 / 50.180 / 50.200 |  |
| 11 | 08:55 | 09:00 | 4017.00 / 4015.00 / 4016.00 | 50.337 / 50.297 / 50.317 |  |
| 12 | 09:00 | 09:05 | 4023.00 / 4021.00 / 4022.00 | 50.453 / 50.413 / 50.433 | XAG swing low 50.18 of candle 10 (08:50) confirmed; XAU swing low 4009 of candle 10 (08:50) confirmed |
| 13 | 09:05 | 09:10 | 4029.00 / 4027.00 / 4028.00 | 50.570 / 50.530 / 50.550 |  |
| 14 | 09:10 | 09:15 | 4035.00 / 4033.00 / 4034.00 | 50.687 / 50.647 / 50.667 | low pair final: XAG 50.18 @ 08:50 with XAU 4009 @ 08:50 |
| 15 | 09:15 | 09:20 | 4041.00 / 4039.00 / 4040.00 | 50.803 / 50.763 / 50.783 |  |
| 16 | 09:20 | 09:25 | 4036.91 / 4034.91 / 4035.91 | 50.920 / 50.880 / 50.900 |  |
| 17 | 09:25 | 09:30 | 4032.82 / 4030.82 / 4031.82 | 50.830 / 50.790 / 50.810 | XAU swing high 4041 of candle 15 (09:15) confirmed |
| 18 | 09:30 | 09:35 | 4028.73 / 4026.73 / 4027.73 | 50.740 / 50.700 / 50.720 | XAG swing high 50.92 of candle 16 (09:20) confirmed |
| 19 | 09:35 | 09:40 | 4024.64 / 4022.64 / 4023.64 | 50.650 / 50.610 / 50.630 |  |
| 20 | 09:40 | 09:45 | 4020.55 / 4018.55 / 4019.55 | 50.560 / 50.520 / 50.540 | high pair final: XAG 50.92 @ 09:20 with XAU 4041 @ 09:15 |
| 21 | 09:45 | 09:50 | 4016.45 / 4014.45 / 4015.45 | 50.470 / 50.430 / 50.450 |  |
| 22 | 09:50 | 09:55 | 4012.36 / 4010.36 / 4011.36 | 50.380 / 50.340 / 50.360 |  |
| 23 | 09:55 | 10:00 | 4008.27 / 4006.27 / 4007.27 | 50.290 / 50.250 / 50.270 |  |
| 24 | 10:00 | 10:05 | 4004.18 / 4002.18 / 4003.18 | 50.200 / 50.160 / 50.180 |  |
| 25 | 10:05 | 10:10 | 4000.09 / 3998.09 / 3999.09 | 50.110 / 50.070 / 50.090 |  |
| 26 | 10:10 | 10:15 | 3996.00 / 3994.00 / 3995.00 | 50.020 / 49.980 / 50.000 |  |

### The second highs are 5 candles apart: no matched pair, no comparison

| # | Open | Close | XAU high / low / close | XAG high / low / close | Known at this close |
| --- | --- | --- | --- | --- | --- |
| 0 | 08:00 | 08:05 | 4001.00 / 3999.00 / 4000.00 | 50.020 / 49.980 / 50.000 |  |
| 1 | 08:05 | 08:10 | 4007.00 / 4005.00 / 4006.00 | 50.140 / 50.100 / 50.120 |  |
| 2 | 08:10 | 08:15 | 4013.00 / 4011.00 / 4012.00 | 50.260 / 50.220 / 50.240 |  |
| 3 | 08:15 | 08:20 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 4 | 08:20 | 08:25 | 4025.00 / 4023.00 / 4024.00 | 50.500 / 50.460 / 50.480 |  |
| 5 | 08:25 | 08:30 | 4031.00 / 4029.00 / 4030.00 | 50.620 / 50.580 / 50.600 |  |
| 6 | 08:30 | 08:35 | 4027.00 / 4025.00 / 4026.00 | 50.540 / 50.500 / 50.520 |  |
| 7 | 08:35 | 08:40 | 4023.00 / 4021.00 / 4022.00 | 50.460 / 50.420 / 50.440 | XAG swing high 50.62 of candle 5 (08:25) confirmed; XAU swing high 4031 of candle 5 (08:25) confirmed |
| 8 | 08:40 | 08:45 | 4019.00 / 4017.00 / 4018.00 | 50.380 / 50.340 / 50.360 |  |
| 9 | 08:45 | 08:50 | 4015.00 / 4013.00 / 4014.00 | 50.300 / 50.260 / 50.280 | high pair final: XAG 50.62 @ 08:25 with XAU 4031 @ 08:25 |
| 10 | 08:50 | 08:55 | 4011.00 / 4009.00 / 4010.00 | 50.220 / 50.180 / 50.200 |  |
| 11 | 08:55 | 09:00 | 4017.00 / 4015.00 / 4016.00 | 50.240 / 50.200 / 50.220 |  |
| 12 | 09:00 | 09:05 | 4023.00 / 4021.00 / 4022.00 | 50.260 / 50.220 / 50.240 | XAG swing low 50.18 of candle 10 (08:50) confirmed; XAU swing low 4009 of candle 10 (08:50) confirmed |
| 13 | 09:05 | 09:10 | 4029.00 / 4027.00 / 4028.00 | 50.280 / 50.240 / 50.260 |  |
| 14 | 09:10 | 09:15 | 4035.00 / 4033.00 / 4034.00 | 50.300 / 50.260 / 50.280 | low pair final: XAG 50.18 @ 08:50 with XAU 4009 @ 08:50 |
| 15 | 09:15 | 09:20 | 4041.00 / 4039.00 / 4040.00 | 50.320 / 50.280 / 50.300 |  |
| 16 | 09:20 | 09:25 | 4037.67 / 4035.67 / 4036.67 | 50.340 / 50.300 / 50.320 |  |
| 17 | 09:25 | 09:30 | 4034.33 / 4032.33 / 4033.33 | 50.360 / 50.320 / 50.340 | XAU swing high 4041 of candle 15 (09:15) confirmed |
| 18 | 09:30 | 09:35 | 4031.00 / 4029.00 / 4030.00 | 50.380 / 50.340 / 50.360 |  |
| 19 | 09:35 | 09:40 | 4027.67 / 4025.67 / 4026.67 | 50.400 / 50.360 / 50.380 | XAU swing high of candle 15 (09:15) stays unmatched |
| 20 | 09:40 | 09:45 | 4024.33 / 4022.33 / 4023.33 | 50.420 / 50.380 / 50.400 |  |
| 21 | 09:45 | 09:50 | 4021.00 / 4019.00 / 4020.00 | 50.380 / 50.340 / 50.360 |  |
| 22 | 09:50 | 09:55 | 4017.67 / 4015.67 / 4016.67 | 50.340 / 50.300 / 50.320 | XAG swing high 50.42 of candle 20 (09:40) confirmed |
| 23 | 09:55 | 10:00 | 4014.33 / 4012.33 / 4013.33 | 50.300 / 50.260 / 50.280 |  |
| 24 | 10:00 | 10:05 | 4011.00 / 4009.00 / 4010.00 | 50.260 / 50.220 / 50.240 | XAG swing high of candle 20 (09:40) stays unmatched |
| 25 | 10:05 | 10:10 | 4007.67 / 4005.67 / 4006.67 | 50.220 / 50.180 / 50.200 |  |
| 26 | 10:10 | 10:15 | 4004.33 / 4002.33 / 4003.33 | 50.180 / 50.140 / 50.160 |  |
| 27 | 10:15 | 10:20 | 4001.00 / 3999.00 / 4000.00 | 50.140 / 50.100 / 50.120 |  |
| 28 | 10:20 | 10:25 | 3997.67 / 3995.67 / 3996.67 | 50.100 / 50.060 / 50.080 |  |
| 29 | 10:25 | 10:30 | 3994.33 / 3992.33 / 3993.33 | 50.060 / 50.020 / 50.040 |  |
| 30 | 10:30 | 10:35 | 3991.00 / 3989.00 / 3990.00 | 50.020 / 49.980 / 50.000 |  |
