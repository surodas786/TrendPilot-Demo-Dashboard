import Link from 'next/link';
import { cn } from '@/lib/cn';

export type ViewMode = 'PAPER' | 'LIVE';

/** Paper and Live results are always shown separately: ?mode=live selects Live, anything else Paper. */
export const viewModeOf = (v: string | undefined): ViewMode => (v?.toLowerCase() === 'live' ? 'LIVE' : 'PAPER');

/**
 * Reporting views per exchange account. 'LIGHTER' is a read-only HISTORY view: Lighter support was
 * removed, but an investor who traded there keeps their Lighter trades, fills, fees and P&L.
 */
export type ViewExchange = 'MEXC' | 'BITUNIX' | 'LIGHTER';

/** Live is reported per exchange account: ?exchange=bitunix (USDT) or ?exchange=lighter (legacy history, USDC); anything else MEXC (USDT). */
export const viewExchangeOf = (v: string | undefined): ViewExchange => (v?.toLowerCase() === 'bitunix' ? 'BITUNIX' : v?.toLowerCase() === 'lighter' ? 'LIGHTER' : 'MEXC');

/** Live exchange accounts an investor can view: MEXC, Bitunix once connected, Lighter only when they have Lighter history. */
export const liveViewExchanges = (c: { bitunix?: { status: string } | null; lighterHistory?: boolean }): ViewExchange[] => [
  'MEXC',
  ...(c.bitunix && c.bitunix.status !== 'REVOKED' ? (['BITUNIX'] as const) : []),
  ...(c.lighterHistory ? (['LIGHTER'] as const) : [])
];

/** Paper is reported per simulator account: ?exchange=lighter selects the legacy Lighter (USDC) history, anything else MEXC (USDT). */
export const paperExchangeOf = (v: string | undefined): ViewExchange => (v?.toLowerCase() === 'lighter' ? 'LIGHTER' : 'MEXC');

/** Settlement currency of a reporting view. */
export const viewCurrency = (x: ViewExchange): 'USDT' | 'USDC' => (x === 'LIGHTER' ? 'USDC' : 'USDT');

/** Display name of a reporting view. */
export const viewExchangeLabel = (x: ViewExchange, mode: ViewMode = 'LIVE'): string => (x === 'BITUNIX' ? 'Bitunix' : x === 'LIGHTER' ? 'Lighter (removed · history)' : mode === 'LIVE' ? 'MEXC' : 'MEXC (USDT)');

/** The connection-backed exchange of a view, or null for a history-only view (Lighter). */
export const connectableView = (x: ViewExchange): 'MEXC' | 'BITUNIX' | null => (x === 'LIGHTER' ? null : x);

/**
 * Exchange switch for reporting pages. Live: MEXC / Bitunix (shown when the investor has a Bitunix
 * account). A Lighter tab appears only for an investor with Lighter history (read-only). Accounts in
 * different currencies are never summed.
 */
export function ExchangeTabs({ exchange, path, params = {}, mode = 'LIVE', options: given }: { exchange: ViewExchange; path: string; params?: Record<string, string | undefined>; mode?: ViewMode; options?: ViewExchange[] }) {
  const options: ViewExchange[] = given ?? (mode === 'LIVE' ? ['MEXC', 'BITUNIX'] : ['MEXC']);
  const href = (x: ViewExchange) => {
    const q = new URLSearchParams(Object.entries({ ...params, mode: mode === 'LIVE' ? 'live' : undefined, exchange: x === 'MEXC' ? undefined : x.toLowerCase() }).filter((e): e is [string, string] => !!e[1]));
    return `${path}${q.size ? `?${q}` : ''}`;
  };
  return (
    <nav className="inline-flex rounded-lg border border-line bg-inset p-0.5 text-sm" aria-label="Exchange" data-testid="exchange-tabs">
      {options.map((x) => (
        <Link key={x} href={href(x)} aria-current={exchange === x ? 'page' : undefined} className={cn('rounded-md px-3 py-1 font-semibold transition-colors', exchange === x ? (mode === 'LIVE' ? 'bg-warn/15 text-warn' : 'bg-accent/15 text-accent') : 'text-muted hover:text-ink')}>
          {viewExchangeLabel(x, mode)}
        </Link>
      ))}
    </nav>
  );
}

/** Paper / Live switch for reporting pages. Keeps the other query parameters. */
export function ModeTabs({ mode, path, params = {} }: { mode: ViewMode; path: string; params?: Record<string, string | undefined> }) {
  const href = (m: ViewMode) => {
    const q = new URLSearchParams(Object.entries({ ...params, mode: m === 'LIVE' ? 'live' : undefined }).filter((e): e is [string, string] => !!e[1]));
    return `${path}${q.size ? `?${q}` : ''}`;
  };
  return (
    <nav className="inline-flex rounded-lg border border-line bg-inset p-0.5 text-sm" aria-label="Paper or Live" data-testid="mode-tabs">
      {(['PAPER', 'LIVE'] as const).map((m) => (
        <Link
          key={m}
          href={href(m)}
          aria-current={mode === m ? 'page' : undefined}
          className={cn('rounded-md px-3 py-1 font-semibold transition-colors', mode === m ? (m === 'LIVE' ? 'bg-warn/15 text-warn' : 'bg-accent/15 text-accent') : 'text-muted hover:text-ink')}
        >
          {m === 'LIVE' ? 'Live' : 'Paper'}
        </Link>
      ))}
    </nav>
  );
}
