/**
 * READ-ONLY re-evaluation of EMA 200 decisions (EMA_UNAVAILABLE investigations).
 *
 *   npm run ops:ema-trace -- --source BITUNIX:XAUUSDT.P,BITUNIX:XAGUSDT.P --interval 5 --at 2026-12-01T06:05:00Z
 *   npm run ops:ema-trace -- --event <signal event uuid>
 *
 * For each matching signal event (bar open within 10 min before --at to 5 min after) and every entry
 * decision of it, the EMA is recomputed with the decision's ORIGINAL cutoff (closed candles at or
 * before the signal bar open; never a later candle) twice:
 *   - AS AVAILABLE THEN: only candles stored before the decision was evaluated (market_candles.created_at
 *     ≤ decision evaluated_at). This is what the original decision could see.
 *   - WITH RECOVERED DATA: every candle stored now at or before the same cutoff (backfilled later).
 * It prints the specific cause, when the signal bar's candle was stored relative to the bar close and
 * to the decision, the feed status and feed events around the signal, and each contract's EMA
 * readiness now. One READ ONLY transaction; no exchange call; nothing is replayed or written.
 */
import { and, asc, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { classifyEmaUnavailable, EMA_CAUSE_TEXT, EMA_PERIOD, emaAtSignalBar, isForeignPublicSource, type Candle } from '@trendpilot/domain';
import { createDb } from '../client';
import { loadRootEnv, requireEnv } from '../env';
import { instruments, marketCandles, marketFeedEvents, marketFeedStatus, orderBlocks, serviceHeartbeats, signalDecisions, signalEvents, strategyPackages, strategyVersions } from '../schema';

loadRootEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const eventArg = arg('event');
const sources = (arg('source') ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const interval = arg('interval') ?? '5';
const at = arg('at') ? new Date(arg('at')!) : null;
if (!eventArg && !(sources.length && at && !Number.isNaN(at.getTime()))) {
  console.error('usage: npm run ops:ema-trace -- --source BITUNIX:XAUUSDT.P[,BITUNIX:XAGUSDT.P] --interval 5 --at <UTC ISO>\n       npm run ops:ema-trace -- --event <uuid>');
  process.exit(2);
}
const tz = 'Asia/Dhaka';
const local = (d: Date | string | null | undefined) => (d ? `${new Date(d).toISOString()} (${new Date(d).toLocaleString('en-GB', { timeZone: tz })} BDT)` : null);
const show = (title: string, v: unknown) => console.log(`\n## ${title}\n${JSON.stringify(v, (_k, x) => (x instanceof Date ? local(x) : x), 2)}`);
const secs = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / 100) / 10;

const h = createDb(requireEnv('DATABASE_URL'), 1);
try {
  await h.db.transaction(
    async (tx) => {
      const events = eventArg
        ? await tx.select().from(signalEvents).where(eq(signalEvents.id, eventArg))
        : await tx
            .select()
            .from(signalEvents)
            .where(
              and(
                or(...sources.map((s) => and(eq(signalEvents.sourceExchange, s.split(':')[0]!), eq(signalEvents.sourceSymbol, s.split(':')[1] ?? '')))),
                eq(signalEvents.interval, interval),
                gte(signalEvents.barOpenAt, new Date(at!.getTime() - 10 * 60_000)),
                lte(signalEvents.barOpenAt, new Date(at!.getTime() + 5 * 60_000))
              )
            )
            .orderBy(asc(signalEvents.barOpenAt));
      if (!events.length) {
        console.log('No matching signal event.');
        return;
      }
      const beats = await tx.select().from(serviceHeartbeats).orderBy(desc(serviceHeartbeats.lastSeenAt)).limit(8);
      show(
        'Services (revision; market-feed Bitunix candle summary)',
        beats.map((b) => ({ service: b.service, instance: b.instance, revision: (b.detail as { revision?: string })?.revision ?? null, lastSeenAt: b.lastSeenAt, stoppedAt: b.stoppedAt, bitunixCandles: (b.detail as { bitunix?: { candles?: unknown } })?.bitunix?.candles ?? undefined }))
      );
      const seen = new Set<string>();
      for (const ev of events) {
        const intervalMs = Number(ev.interval) * 60_000;
        const barClose = new Date(ev.barOpenAt.getTime() + intervalMs);
        const [pkg] = await tx.select({ name: strategyPackages.name, generator: strategyPackages.signalGenerator }).from(strategyPackages).where(eq(strategyPackages.id, ev.packageId));
        show(`Signal event ${ev.id}`, { action: ev.action, source: `${ev.sourceExchange}:${ev.sourceSymbol}`, interval: `${ev.interval}m`, barOpen: ev.barOpenAt, barClose, alertFired: ev.alertFiredAt, received: ev.receivedAt, signalGenerator: ev.signalGenerator, strategy: pkg, routeContract: ev.instrumentId, targets: ev.targetInstrumentIds });
        const decisions = await tx
          .select({ d: signalDecisions, v: strategyVersions, block: { id: orderBlocks.id, mode: orderBlocks.mode, instrumentId: orderBlocks.instrumentId } })
          .from(signalDecisions)
          .innerJoin(strategyVersions, eq(strategyVersions.id, signalDecisions.strategyVersionId))
          .innerJoin(orderBlocks, eq(orderBlocks.id, signalDecisions.orderBlockId))
          .where(and(eq(signalDecisions.eventId, ev.id), eq(signalDecisions.step, 'ENTRY_V1')));
        if (!decisions.length) console.log('(no entry decision for this event)');
        for (const { d, v, block } of decisions) {
          const [inst] = await tx.select().from(instruments).where(eq(instruments.id, block.instrumentId));
          const rows = await tx
            .select()
            .from(marketCandles)
            .where(and(eq(marketCandles.instrumentId, block.instrumentId), eq(marketCandles.interval, ev.interval), lte(marketCandles.openTime, ev.barOpenAt)))
            .orderBy(desc(marketCandles.openTime))
            .limit(1000);
          const own = rows.filter((r) => !isForeignPublicSource(inst!.exchange, r.source)).reverse();
          const asCandle = (r: (typeof rows)[number]): Candle => ({ openTime: r.openTime, open: r.open, high: r.high, low: r.low, close: r.close, closed: r.closed, source: r.source });
          const then = own.filter((r) => r.createdAt.getTime() <= d.evaluatedAt.getTime()).map(asCandle);
          const nowAll = own.map(asCandle);
          const evalOf = (cs: Candle[]) => {
            const e = emaAtSignalBar(cs, ev.barOpenAt, intervalMs);
            return e.ok ? { ok: true, ema: e.ema, close: e.close, candlesUsed: e.candlesUsed, relation: Number(e.close) > Number(e.ema) ? 'ABOVE' : Number(e.close) < Number(e.ema) ? 'BELOW' : 'EQUAL' } : { ok: false, detail: e.detail, available: e.candlesAvailable, brokeAt: e.brokeAt ?? null, cause: classifyEmaUnavailable({ ema: e, candles: cs, signalBarOpen: ev.barOpenAt, intervalMs }), causeText: EMA_CAUSE_TEXT[classifyEmaUnavailable({ ema: e, candles: cs, signalBarOpen: ev.barOpenAt, intervalMs })] };
          };
          const signalRow = own.find((r) => r.openTime.getTime() === ev.barOpenAt.getTime());
          const prevRow = own.find((r) => r.openTime.getTime() === ev.barOpenAt.getTime() - intervalMs);
          show(`Decision ${d.id} · ${inst!.exchange} ${inst!.exchangeSymbol} (${block.mode})`, {
            status: d.status,
            reason: d.reason,
            evaluatedAt: d.evaluatedAt,
            secondsAfterBarClose: secs(d.evaluatedAt, barClose),
            recordedDetail: d.detail,
            strategyVersion: { version: v.version, signalGenerator: v.signalGenerator, emaFilter: v.emaFilter, timeframe: v.timeframe, signalMaxAgeSeconds: v.signalMaxAgeSeconds },
            emaReads: { exchange: inst!.exchange, instrument: inst!.exchangeSymbol, instrumentId: inst!.id, interval: `${ev.interval}m`, cutoffBarOpen: ev.barOpenAt, required: EMA_PERIOD, sources: [...new Set(own.map((r) => r.source))] },
            signalBarCandle: signalRow ? { storedAt: signalRow.createdAt, secondsAfterBarClose: secs(signalRow.createdAt, barClose), storedBeforeDecision: signalRow.createdAt.getTime() <= d.evaluatedAt.getTime(), secondsAfterDecision: secs(signalRow.createdAt, d.evaluatedAt), closed: signalRow.closed, source: signalRow.source } : 'not stored (even now)',
            previousBarCandle: prevRow ? { storedAt: prevRow.createdAt, storedBeforeDecision: prevRow.createdAt.getTime() <= d.evaluatedAt.getTime() } : 'not stored',
            asAvailableThen: { candlesAtOrBeforeCutoff: then.length, ...evalOf(then) },
            withRecoveredData: { candlesAtOrBeforeCutoff: nowAll.length, recoveredAfterDecision: nowAll.length - then.length, ...evalOf(nowAll) }
          });
          if (seen.has(inst!.id)) continue;
          seen.add(inst!.id);
          const [feed] = await tx.select().from(marketFeedStatus).where(eq(marketFeedStatus.instrumentId, inst!.id));
          const feedEvents = await tx
            .select()
            .from(marketFeedEvents)
            .where(and(eq(marketFeedEvents.instrumentId, inst!.id), gte(marketFeedEvents.createdAt, new Date(ev.barOpenAt.getTime() - 60 * 60_000)), lte(marketFeedEvents.createdAt, new Date(d.evaluatedAt.getTime() + 15 * 60_000))))
            .orderBy(asc(marketFeedEvents.createdAt));
          const latest = await tx.select().from(marketCandles).where(and(eq(marketCandles.instrumentId, inst!.id), eq(marketCandles.interval, ev.interval))).orderBy(desc(marketCandles.openTime)).limit(1000);
          const latestOwn = latest.filter((r) => !isForeignPublicSource(inst!.exchange, r.source)).reverse().map(asCandle);
          const newest = latestOwn.at(-1) ?? null;
          const readiness = newest ? emaAtSignalBar(latestOwn, newest.openTime, intervalMs) : null;
          show(`Contract ${inst!.exchange} ${inst!.exchangeSymbol}: registration, feed and readiness NOW`, {
            status: inst!.status,
            feed: feed ? { state: feed.state, stateSince: feed.stateSince, lastCandleOpen: feed.lastCandleOpen, lastError: feed.lastError, updatedAt: feed.updatedAt } : 'no market_feed_status row (never covered by a feed)',
            feedEventsAroundSignal: feedEvents.map((e) => ({ kind: e.kind, message: e.message, at: e.createdAt })),
            storedCandles: latestOwn.length,
            newestStored: newest?.openTime ?? null,
            emaReadyAtNewestBar: readiness ? (readiness.ok ? { ok: true, candlesUsed: readiness.candlesUsed } : { ok: false, detail: readiness.detail, available: readiness.candlesAvailable }) : 'no candles'
          });
        }
      }
      // A working Bitunix pair for comparison: when were other Bitunix contracts' candles for the same bars stored?
      const bars = [...new Set(events.map((e) => e.barOpenAt.getTime()))].map((t) => new Date(t));
      const bitunix = await tx.select().from(instruments).where(eq(instruments.exchange, 'BITUNIX'));
      if (bitunix.length)
        show(
          'Same bars on every Bitunix contract (stored at, seconds after the bar close)',
          await Promise.all(
            bitunix.map(async (i) => {
              const cs = await tx.select().from(marketCandles).where(and(eq(marketCandles.instrumentId, i.id), eq(marketCandles.interval, interval), inArray(marketCandles.openTime, bars)));
              return { contract: i.exchangeSymbol, status: i.status, bars: bars.map((b) => { const c = cs.find((x) => x.openTime.getTime() === b.getTime()); return { barOpen: b.toISOString(), storedSecondsAfterClose: c ? secs(c.createdAt, new Date(b.getTime() + Number(interval) * 60_000)) : null }; }) };
            })
          )
        );
      void sql;
    },
    { accessMode: 'read only' }
  );
} finally {
  await h.close();
}
