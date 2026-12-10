/**
 * READ-ONLY trend strength and direction filter trace (ADX / +DI / −DI on a signal candle).
 *
 *   npm run ops:adx-trace -- --exchange BITUNIX --symbol XAUUSDT --interval 5 --at 2026-12-09T06:00:00Z
 *   npm run ops:adx-trace -- --exchange BITUNIX --symbol XAUUSDT --interval 5 --at <bar open> --di 14 --smoothing 14 --rise 2 --lower 20 --upper 25 [--scope ALL_ENTRIES] [--min-di-gap 2.5]
 *   npm run ops:adx-trace -- --event <signal event uuid>
 *
 * --at is the signal candle's OPEN time in UTC (TradingView {{time}} / bar_open_utc). The reading uses
 * that candle and the completed candles before it from the contract's own exchange feed, exactly as
 * the entry gate does (same window, same calculation version), and prints the ADX history used by
 * the rising check, +DI/−DI, and the FIXED / CONDITIONAL outcome for Long and Short.
 * With --event, every entry decision of the event is listed with its STORED filter record next to a
 * recomputation from the candles stored now (a later backfill can differ from what the decision saw).
 * One READ ONLY transaction; no exchange call; nothing is written. Compare with TradingView's DMI
 * (DI Length / ADX Smoothing) on the same exchange chart and timeframe.
 */
import { and, eq } from 'drizzle-orm';
import { adxSettingsSchema, dmiReadable, evaluateDmiRules, fmtIndicator } from '@trendpilot/domain';
import { createDb } from '../client';
import { loadRootEnv, requireEnv } from '../env';
import { dmiReadingAt } from '../market/dmiFilter';
import { adxSettingsOfVersion } from '../repos/catalog';
import { instruments, orderBlocks, signalDecisions, signalEvents, strategyVersions } from '../schema';

loadRootEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const num = (n: string, d: number) => (arg(n) === undefined ? d : Number(arg(n)));
const eventArg = arg('event');
const at = arg('at') ? new Date(arg('at')!) : null;
if (!eventArg && !(arg('exchange') && arg('symbol') && at && !Number.isNaN(at.getTime()))) {
  console.error('usage: npm run ops:adx-trace -- --exchange BITUNIX --symbol XAUUSDT --interval 5 --at <signal candle open, UTC ISO> [--di 14 --smoothing 14 --rise 2 --lower 20 --upper 25 --fixed 25 --scope ALL_ENTRIES --min-di-gap 2.5]\n       npm run ops:adx-trace -- --event <uuid>');
  process.exit(2);
}
const show = (title: string, v: unknown) => console.log(`\n## ${title}\n${JSON.stringify(v, null, 2)}`);

const h = createDb(requireEnv('DATABASE_URL'), 1);
try {
  await h.db.transaction(
    async (tx) => {
      const trace = async (inst: { id: string; exchange: string; exchangeSymbol: string }, interval: string, open: Date, settingsList: { label: string; raw: unknown }[]) => {
        for (const { label, raw } of settingsList) {
          const s = adxSettingsSchema.parse(raw);
          const res = await dmiReadingAt(tx, { instrument: inst, interval, settings: s, signalBarOpen: open, now: new Date() });
          const close = new Date(open.getTime() + Number(interval) * 60_000);
          if (!res.ok || !res.reading) {
            show(`${label}: ${inst.exchange} ${inst.exchangeSymbol} ${interval}m candle ${open.toISOString()}–${close.toISOString()}`, { source: res.source, candleSource: res.candleSource, problem: res.problem });
            continue;
          }
          const r = res.reading;
          const out: Record<string, unknown> = {
            source: res.source,
            candleSource: res.candleSource,
            calcVersion: r.calcVersion,
            window: `${r.bars} completed candles ${r.windowStart} … ${r.windowEnd} (opens)`,
            adx: r.adx,
            plusDi: r.plusDi,
            minusDi: r.minusDi,
            adxHistory: r.adxSeries.map((v, k) => ({ candleOpen: r.adxOpens[k], adx: v, display: fmtIndicator(v) }))
          };
          for (const mode of ['FIXED', 'CONDITIONAL'] as const) {
            const ms = { ...s, mode, diConfirmationScope: mode === 'FIXED' && s.diConfirmationScope === 'CONDITIONAL_RANGE_ONLY' ? ('OFF' as const) : s.diConfirmationScope };
            for (const side of ['LONG', 'SHORT'] as const) {
              const e = evaluateDmiRules(ms, side, r);
              out[`${mode} ${side}`] = { pass: e.pass, failed: e.failed, diResult: e.diResult, diDifference: e.diDifference, minimumDiDifference: e.minimumDiDifference, text: dmiReadable({ side, settings: ms, reading: r, evaluation: e }) };
            }
          }
          show(`${label}: ${inst.exchange} ${inst.exchangeSymbol} ${interval}m candle ${open.toISOString()}–${close.toISOString()}`, out);
        }
      };

      if (eventArg) {
        const [ev] = await tx.select().from(signalEvents).where(eq(signalEvents.id, eventArg));
        if (!ev) return console.log('No such signal event.');
        show(`Signal event ${ev.id}`, { action: ev.action, source: `${ev.sourceExchange}:${ev.sourceSymbol}`, interval: `${ev.interval}m`, barOpen: ev.barOpenAt.toISOString(), barClose: ev.barCloseAt.toISOString(), received: ev.receivedAt.toISOString() });
        const ds = await tx
          .select({ d: signalDecisions, v: strategyVersions })
          .from(signalDecisions)
          .innerJoin(strategyVersions, eq(strategyVersions.id, signalDecisions.strategyVersionId))
          .where(and(eq(signalDecisions.eventId, ev.id), eq(signalDecisions.step, 'ENTRY_V1')));
        if (!ds.length) console.log('(no entry decision for this event)');
        for (const { d, v } of ds) {
          const detail = d.detail as { adx?: Record<string, unknown>; checks?: { adx?: Record<string, unknown> } };
          const stored = detail.checks?.adx ?? detail.adx ?? null;
          show(`Decision ${d.id} (block ${d.orderBlockId}, version ${v.version})`, { status: d.status, reason: d.reason, evaluatedAt: d.evaluatedAt.toISOString(), storedFilterRecord: stored });
          const s = adxSettingsOfVersion(v);
          if (s.mode !== 'FIXED' && s.mode !== 'CONDITIONAL') {
            console.log(`(version filter mode ${s.mode}: no signal-candle recomputation)`);
            continue;
          }
          // The block's own execution contract (the gate's candle source), not the TradingView chart.
          const [inst] = await tx
            .select({ id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol })
            .from(orderBlocks)
            .innerJoin(instruments, eq(instruments.id, orderBlocks.instrumentId))
            .where(eq(orderBlocks.id, d.orderBlockId));
          if (inst) await trace(inst, ev.interval, ev.barOpenAt, [{ label: 'Recomputed now (version settings)', raw: s }]);
        }
        return;
      }

      const [inst] = await tx
        .select({ id: instruments.id, exchange: instruments.exchange, exchangeSymbol: instruments.exchangeSymbol })
        .from(instruments)
        .where(and(eq(instruments.exchange, arg('exchange')!.toUpperCase() as never), eq(instruments.exchangeSymbol, arg('symbol')!.toUpperCase())));
      if (!inst) return console.log(`No ${arg('exchange')} contract ${arg('symbol')}.`);
      const raw = { mode: 'CONDITIONAL', diLength: num('di', 14), adxSmoothing: num('smoothing', 14), adxRiseCount: num('rise', 2), conditionalAdxLower: num('lower', 20), conditionalAdxUpper: num('upper', 25), fixedAdxMinimum: num('fixed', 25), diConfirmationScope: (arg('scope') ?? 'CONDITIONAL_RANGE_ONLY').toUpperCase(), minimumDiDifference: num('min-di-gap', 0) };
      await trace(inst, arg('interval') ?? '5', at!, [{ label: 'Reading', raw }]);
    },
    { accessMode: 'read only' }
  );
} finally {
  await h.close();
}
