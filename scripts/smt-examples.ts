/**
 * Prints the annotated SMT examples of docs/SMT_DIVERGENCE.md from the same hand-made candles the
 * tests use. Pure calculation: no database, no network.
 *
 *   npx tsx scripts/smt-examples.ts
 */
import { advanceSmt, createSmtState, type SmtPivot, type SmtTrace } from '../packages/domain/src/smt';
import { bearishXauBreaks, bothConfirm, bullishXagBreaks, invalidatedLater, SMT_CFG, SMT_T0, unmatchedSwing, type SmtScenario } from '../packages/domain/test/fixtures/smtScenarios';

const MS = Number(SMT_CFG.interval) * 60_000;
const hm = (ms: number | string) => new Date(ms).toISOString().slice(11, 16);
const candle = (ms: number) => `candle ${(ms - SMT_T0) / MS} (${hm(ms)})`;
const name = { a: 'XAG', b: 'XAU' } as const;

function note(t: SmtTrace): string {
  if (t.type === 'PIVOT') return `${name[t.market]} swing ${t.swing.toLowerCase()} ${t.pivot.price} of ${candle(t.pivot.open)} confirmed`;
  if (t.type === 'UNMATCHED') return `${name[t.market]} swing ${t.swing.toLowerCase()} of ${candle(t.pivot.open)} stays unmatched`;
  if (t.type === 'PAIR') {
    const p = (x: SmtPivot) => `${x.price} @ ${hm(x.open)}`;
    return `${t.swing.toLowerCase()} pair final: XAG ${p(t.pair.a)} with XAU ${p(t.pair.b)}`;
  }
  const e = t.event;
  return `**${e.direction} SMT detected** (${e.breaker} ${e.breaker === e.a.symbol ? e.a.changeBps : e.b.changeBps} bps, ${e.nonConfirming} ${e.nonConfirming === e.a.symbol ? e.a.changeBps : e.b.changeBps} bps), expires ${hm(e.expiresAt)}`;
}

function print(s: SmtScenario) {
  console.log(`### ${s.name}\n`);
  console.log('| # | Open | Close | XAU high / low / close | XAG high / low / close | Known at this close |');
  console.log('| --- | --- | --- | --- | --- | --- |');
  let st = createSmtState();
  for (const [k, bar] of s.bars.entries()) {
    const before = st.active;
    const r = advanceSmt(st, [bar], SMT_CFG);
    st = r.state;
    const notes = r.trace.map(note);
    const ended = before && r.changed.find((e) => e.id === before.id && e.status !== 'ACTIVE');
    if (ended) notes.unshift(`**${ended.status}** (${ended.statusReason})`);
    console.log(`| ${k} | ${hm(bar.open)} | ${hm(bar.open + MS)} | ${bar.b.high} / ${bar.b.low} / ${bar.b.close} | ${bar.a.high} / ${bar.a.low} / ${bar.a.close} | ${notes.join('; ')} |`);
  }
  console.log('');
}

for (const s of [bearishXauBreaks(), bullishXagBreaks(), invalidatedLater(), bothConfirm(), unmatchedSwing()]) print(s);
