// Read-only evidence script (public market-data APIs, no credentials): node scripts/ops/candle-open-convention.mjs
// Public kline APIs only (no credentials). For each exchange/contract: 5m candles, how many have the
// open outside [low, high], how many of those equal the previous consecutive close, and how often
// open == previous close in general (the "open is previous close" convention).
const now = Date.now();
const ms = 300_000;
const end = Math.floor(now / ms) * ms; // forming candle excluded below

const stats = (name, rows) => {
  rows.sort((a, b) => a.t - b.t);
  let outside = 0, outsidePrev = 0, eqPrev = 0, pairs = 0;
  const examples = [];
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    const p = k > 0 && rows[k - 1].t === r.t - ms ? rows[k - 1] : null;
    if (p) {
      pairs++;
      if (Number(r.o) === Number(p.c)) eqPrev++;
    }
    if (Number(r.o) > Number(r.h) || Number(r.o) < Number(r.l)) {
      outside++;
      if (p && Number(r.o) === Number(p.c)) outsidePrev++;
      else if (examples.length < 3) examples.push({ t: new Date(r.t).toISOString(), o: r.o, h: r.h, l: r.l, c: r.c, prevClose: p?.c ?? null });
    }
  }
  console.log(JSON.stringify({ name, candles: rows.length, from: rows[0] && new Date(rows[0].t).toISOString(), to: rows.at(-1) && new Date(rows.at(-1).t).toISOString(), openOutsideRange: outside, ofWhichOpenEqualsPrevClose: outsidePrev, consecutivePairs: pairs, openEqualsPrevCloseAll: eqPrev, examplesNotPrevClose: examples }));
};

async function bitunix(sym) {
  const out = [];
  let endTime = end;
  for (let i = 0; i < 5; i++) {
    const u = `https://fapi.bitunix.com/api/v1/futures/market/kline?symbol=${sym}&interval=5m&endTime=${endTime}&limit=200`;
    const b = await (await fetch(u)).json();
    const rows = b.data.map((k) => ({ t: Number(k.time), o: k.open, h: k.high, l: k.low, c: k.close }));
    out.push(...rows);
    endTime = Math.min(...rows.map((r) => r.t));
    await new Promise((r) => setTimeout(r, 300));
  }
  return [...new Map(out.map((r) => [r.t, r])).values()].filter((r) => r.t + ms <= now);
}
async function mexc(sym) {
  const start = Math.floor((end - 1000 * ms) / 1000);
  const u = `https://contract.mexc.com/api/v1/contract/kline/${sym}?interval=Min5&start=${start}&end=${Math.floor(end / 1000)}`;
  const b = await (await fetch(u)).json();
  const d = b.data;
  return d.time.map((t, i) => ({ t: t * 1000, o: String(d.open[i]), h: String(d.high[i]), l: String(d.low[i]), c: String(d.close[i]) })).filter((r) => r.t + ms <= now);
}
async function lighter(id) {
  const u = `https://mainnet.zklighter.elliot.ai/api/v1/candles?market_id=${id}&resolution=5m&start_timestamp=${end - 500 * ms}&end_timestamp=${end}&count_back=500`;
  const b = await (await fetch(u)).json();
  return (b.c ?? []).map((k) => ({ t: k.t, o: String(k.o), h: String(k.h), l: String(k.l), c: String(k.c) })).filter((r) => r.t + ms <= now);
}

for (const s of ['XAGUSDT', 'XAUUSDT', 'BTCUSDT']) stats(`BITUNIX ${s}`, await bitunix(s));
for (const s of ['BTC_USDT', 'ETH_USDT', 'SILVER_USDT', 'XAUT_USDT']) {
  try { stats(`MEXC ${s}`, await mexc(s)); } catch (e) { console.log(`MEXC ${s} failed: ${e.message}`); }
}
for (const id of [0, 1]) {
  try { stats(`LIGHTER market ${id}`, await lighter(id)); } catch (e) { console.log(`LIGHTER ${id} failed: ${e.message}`); }
}
