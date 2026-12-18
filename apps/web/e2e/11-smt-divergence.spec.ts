// SMT divergence in the browser: an administrator saves, reloads and publishes OBSERVE settings for
// XAU / XAG; a replayed alert of an investor on that version enters as before, and the Signals page and
// the admin panel show the event. Paper simulator and fixture candles only.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { SMT_LONG_DETECT, smtLongSeries } from '../../../packages/domain/test/fixtures/smtScenarios';

test.describe.configure({ mode: 'serial' });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DB_URL = process.env.DATABASE_URL_E2E ?? 'postgres://trendpilot:trendpilot@localhost:5433/trendpilot_e2e';
const PASSWORD = process.env.SEED_PASSWORD ?? 'TrendPilot-dev-only-1';
const CLOCK = '2026-11-08T09:30:03Z'; // the e2e server's fixed signal clock
const SIGNAL_BAR = Date.parse('2026-11-08T09:15:00Z');
const env = { ...process.env, DATABASE_URL: DB_URL, SIGNAL_TEST_CLOCK: CLOCK, LIVE_ORDER_TRANSPORT: 'disabled' };
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (args: string[]) => execFileSync(npm, args, { cwd: ROOT, env, encoding: 'utf8', shell: process.platform === 'win32' });

async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: DB_URL });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
async function signIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
}

test('prepare: gold and silver pairs, and the demo order block', async () => {
  await sql(
    'TRUNCATE signal_decisions, jobs, signal_rejections, signal_events, position_targets, position_exits, sim_positions, ledger_entries, fills, positions, sim_fills, sim_orders, order_intents, paper_accounts, market_quotes, market_candles RESTART IDENTITY CASCADE'
  );
  run(['run', 'demo:paper', '--', '--at', CLOCK]);
  const cols = (await sql<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'instruments' AND column_name NOT IN ('id','symbol','exchange_symbol','base','price_tick','exchange_market_id')")).map((r) => `"${r.c}"`).join(', ');
  for (const base of ['XAU', 'XAG'])
    await sql(`INSERT INTO instruments (symbol, exchange_symbol, base, price_tick, ${cols}) SELECT '${base}USDT', '${base}_USDT', '${base}', 0.01, ${cols} FROM instruments WHERE symbol = 'BTCUSDT' AND exchange = 'MEXC' ON CONFLICT DO NOTHING`);
  // Earlier specs may leave an open draft (one per package).
  await sql('DELETE FROM strategy_version_instruments WHERE version_id IN (SELECT id FROM strategy_versions WHERE published_at IS NULL)');
  await sql('DELETE FROM strategy_versions WHERE published_at IS NULL');
});

test('the administrator turns SMT on (Observe first), saves, reloads and publishes', async ({ browser }, info) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1400 } })).newPage();
  await signIn(page, 'admin@trendpilot.local');
  const [pkg] = await sql<{ name: string }>("SELECT p.name FROM strategy_packages p JOIN signal_routes r ON r.package_id = p.id WHERE r.source_symbol = 'BTCUSDT.P' LIMIT 1");
  await page.goto('/admin/strategies');
  const card = page.locator('section, article, li').filter({ has: page.getByRole('heading', { name: pkg!.name }) }).last();
  await card.getByRole('button', { name: /^Create draft from v/ }).first().click();
  const form = page.getByTestId('draft-form');
  const smt = form.getByTestId('smt-settings');
  await expect(smt.getByRole('radio', { name: 'Off', exact: true })).toBeChecked();
  for (const asset of ['XAU/USDT', 'XAG/USDT']) await form.getByRole('checkbox', { name: new RegExp(`^${asset}`) }).first().click();
  // Enforcing cannot be the first step.
  await expect(smt.getByRole('radio', { name: 'Block opposing' })).toBeDisabled();
  await smt.getByRole('radio', { name: 'Observe' }).click();
  await expect(smt.getByTestId('smt-effect')).toContainText('Orders are not affected');
  await expect(smt.getByTestId('smt-delay')).toContainText('at least 4 closed 15m candles');
  await expect(smt.getByText(/Bearish SMT: one market makes a higher swing high/)).toBeVisible();
  await expect(smt.getByRole('radiogroup', { name: 'Comparison contract' }).getByRole('radio', { checked: true })).toHaveText(/XA[UG]USDT/);
  // An invalid value is refused, never replaced.
  await smt.getByLabel('Pivot left candles').fill('0');
  await form.getByRole('button', { name: 'Save draft' }).click();
  await expect(smt.getByText('Pivot left candles must be at least 1.')).toBeVisible();
  await smt.getByLabel('Pivot left candles').fill('2');
  await form.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('button', { name: /^Edit draft/ })).toBeVisible();
  await page.reload();
  await expect(smt.getByRole('radio', { name: 'Observe' })).toBeChecked();
  await smt.screenshot({ path: info.outputPath('smt-settings.png') });
  await form.getByRole('button', { name: 'Publish' }).click();
  await page.getByRole('dialog').or(page.getByRole('alertdialog')).getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByTestId('version-smt').first()).toContainText('SMT observe vs MEXC:');
  // Every other version, including the one investors use, is still off.
  expect(await sql("SELECT count(*)::int AS n FROM strategy_versions WHERE smt_mode <> 'OFF'")).toEqual([{ n: 1 }]);
  expect(await sql("SELECT count(*)::int AS n FROM order_blocks b JOIN strategy_versions v ON v.id = b.strategy_version_id WHERE v.smt_mode <> 'OFF'")).toEqual([{ n: 0 }]);
});

test('an observed entry opens as before; Signals and Market Data show the event', async ({ browser, baseURL }, info) => {
  // Investor A's demo block on XAUUSDT with the new version; the alert route delivers to it.
  const xauId = "(SELECT id FROM instruments WHERE symbol = 'XAUUSDT' AND exchange = 'MEXC')";
  await sql(`UPDATE order_blocks SET instrument_id = ${xauId}, strategy_version_id = (SELECT id FROM strategy_versions WHERE smt_mode = 'OBSERVE') WHERE owner_id = (SELECT id FROM users WHERE email = 'investor.a@trendpilot.local') AND archived_at IS NULL AND instrument_id = (SELECT id FROM instruments WHERE symbol = 'BTCUSDT' AND exchange = 'MEXC')`);
  await sql(`UPDATE signal_routes SET instrument_id = ${xauId} WHERE source_symbol = 'BTCUSDT.P' AND action = 'BULLISH_FLIP'`);
  const series = smtLongSeries();
  for (const [symbol, candles] of [['XAUUSDT', series.xau], ['XAGUSDT', series.xag]] as const)
    for (let k = 0; k <= SMT_LONG_DETECT; k++) {
      const c = candles[k]!;
      await sql("INSERT INTO market_candles (instrument_id, interval, open_time, open, high, low, close, closed, source) SELECT id, '15', $2, $3, $4, $5, $3, true, 'FIXTURE' FROM instruments WHERE symbol = $1 AND exchange = 'MEXC'", [symbol, new Date(SIGNAL_BAR - (SMT_LONG_DETECT - k) * 900_000), c.close, c.high, c.low]);
    }
  const price = series.xau[SMT_LONG_DETECT]!.close;
  await sql(`UPDATE market_quotes SET instrument_id = ${xauId}, bid = $1::numeric - 0.01, ask = $1::numeric + 0.01, mark = $1::numeric, last = $1::numeric`, [price]);
  expect(run(['run', 'replay', '--', '--url', baseURL!, '--price', price])).toMatch(/→ 202/);
  expect(run(['run', 'worker:once'])).toMatch(/entriesApproved=1/);

  const a = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await signIn(a, 'investor.a@trendpilot.local');
  await a.goto('/signals');
  await expect(a.getByTestId('outcome-status').first()).toContainText('Paper Long · filled');
  const line = a.getByTestId('outcome-smt').first();
  await expect(line).toHaveAttribute('data-smt-status', 'ACTIVE');
  for (const text of ['MEXC XAUUSDT vs XAGUSDT 15m', 'Active divergence', 'Bearish SMT', 'XAUUSDT broke its previous high, XAGUSDT did not confirm', 'Detected', 'Age at the decision: 0 min', 'observing only, entry not affected', 'Block opposing: Opposing SMT divergence']) await expect(line).toContainText(text);
  await a.screenshot({ path: info.outputPath('smt-signals.png') });

  const admin = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await signIn(admin, 'admin@trendpilot.local');
  await admin.goto('/admin/market-data');
  const panel = admin.getByTestId('smt-status');
  await expect(panel).toContainText('1 observed entries: Block opposing would skip 1');
  await panel.getByText(/^Recent events/).click();
  await expect(panel.getByTestId('smt-event').first()).toContainText('Bearish SMT');
  await panel.screenshot({ path: info.outputPath('smt-admin.png') });
});
