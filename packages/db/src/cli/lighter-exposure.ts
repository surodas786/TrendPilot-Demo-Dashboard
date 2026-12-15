/**
 * Read-only: Lighter exposure and remaining active Lighter configuration (Lighter support removed,
 * migration 0049). Run BEFORE migrating; exit code 2 means exposure exists and the removal must wait.
 * Prints IDs, symbols and counts only — never credentials (the sealed columns are not read).
 *   npm run ops:lighter-exposure
 */
import { createDb } from '../client';
import { lighterExposure } from '../live/lighterLegacy';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const h = createDb(url, 1);
  try {
    const x = await lighterExposure(h.db);
    console.log(JSON.stringify(x, null, 2));
    console.log(x.blocking ? `\nBLOCKING: ${x.summary}. Do not deploy the Lighter removal; nothing in it monitors Lighter.` : '\nOK: no Lighter exposure. The removal (migration 0049) can run.');
    process.exitCode = x.blocking ? 2 : 0;
  } finally {
    await h.close();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
