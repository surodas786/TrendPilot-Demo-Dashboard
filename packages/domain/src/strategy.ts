import { z } from 'zod';
import { Decimal, percentDistance, positiveDecimal } from './decimal';
import { DIRECTIONS } from './orderBlock';
import { adxDefaults, adxSettingsSchema } from './adx';
import { smtDefaults, smtSettingsSchema } from './smt';

/** CFG-02 strategy package versions and UI-05 trading pairs (admin configuration). */

export const TIMEFRAMES = ['5m', '15m'] as const;
export const EMA_FILTERS = ['OFF', 'EMA200'] as const;
export const OPPOSITE_POLICIES = ['KEEP_OPEN', 'CLOSE_ONLY', 'CLOSE_AND_REVERSE'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export type EmaFilter = (typeof EMA_FILTERS)[number];
export type OppositePolicy = (typeof OPPOSITE_POLICIES)[number];

export const TIMEFRAME_LABELS: Record<Timeframe, string> = { '5m': '5 minutes', '15m': '15 minutes' };
export const EMA_LABELS: Record<EmaFilter, string> = { OFF: 'Off', EMA200: 'EMA 200' };
export const OPPOSITE_LABELS: Record<OppositePolicy, string> = {
  KEEP_OPEN: 'Keep position open',
  CLOSE_ONLY: 'Close position only',
  CLOSE_AND_REVERSE: 'Close and reverse'
};

/**
 * The TradingView indicator whose alerts drive a strategy package (lineage). Fixed when the package
 * is created (a DB trigger refuses changes) so every version, route and position of a lineage has
 * one generator. Packages created before this existed are SUPERTREND (migration 0040 default).
 * TrendPilot never calculates either indicator: TradingView evaluates it and sends a directional
 * alert (BULLISH_FLIP / BEARISH_FLIP); everything after intake is generator-agnostic.
 */
export const SIGNAL_GENERATORS = ['SUPERTREND', 'HULL_SUITE'] as const;
export type SignalGenerator = (typeof SIGNAL_GENERATORS)[number];
export const SIGNAL_GENERATOR_LABELS: Record<SignalGenerator, string> = { SUPERTREND: 'Supertrend', HULL_SUITE: 'Hull Suite by InSilico' };

/**
 * Inputs of the open-source "Hull Suite" by InSilico (Pine v4, tradingview.com/script/hg92pFwS),
 * as its settings dialog names them. Recorded on a version to describe how the admin configured the
 * TradingView alert; a webhook never proves which settings produced it.
 *   src        = input(close, title="Source")
 *   modeSwitch = input("Hma", title="Hull Variation", options=["Hma", "Thma", "Ehma"])
 *   length     = input(55, title="Length(…)")       lengthMult = input(1.0, title="Length multiplier (…)")
 *   useHtf     = input(false, title="Show Hull MA from X timeframe? …")   htf = input("240", …)
 * Alert conditions (verified in the published source):
 *   "Hull trending up."   = crossover(MHULL, SHULL)  → BULLISH_FLIP
 *   "Hull trending down." = crossover(SHULL, MHULL)  → BEARISH_FLIP
 * where HULL = useHtf ? security(syminfo.ticker, htf, _hull) : _hull, MHULL = HULL[0], SHULL = HULL[2].
 */
export const HULL_VARIATIONS = ['HMA', 'THMA', 'EHMA'] as const;
export type HullVariation = (typeof HULL_VARIATIONS)[number];
/** The option text TradingView shows in "Hull Variation". */
export const HULL_VARIATION_LABELS: Record<HullVariation, string> = { HMA: 'Hma', THMA: 'Thma', EHMA: 'Ehma' };
/** Built-in price sources TradingView offers for a `source` input. */
export const HULL_SOURCES = ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'] as const;
export type HullSource = (typeof HULL_SOURCES)[number];
export const HULL_CONDITION_TITLES = { BULLISH_FLIP: 'Hull trending up.', BEARISH_FLIP: 'Hull trending down.' } as const;
/** Indicator defaults from the published source (Source close, Hma, Length 55, multiplier 1.0). */
export const HULL_DEFAULTS = { hullVariation: 'HMA' as HullVariation, hullSource: 'close' as HullSource, hullLength: 55, hullLengthMultiplier: '1' };
/**
 * "Show Hull MA from X timeframe?" stays off: with it on, the Hull value comes from security() on a
 * higher timeframe whose bar is still forming when the chart bar closes, so a confirmed chart-bar
 * alert is not a confirmed Hull state. Unsupported until that behaviour is verified.
 */
export const HULL_HTF_UNSUPPORTED = 'Higher-timeframe Hull ("Show Hull MA from X timeframe?") is not supported: alerts must come from the chart timeframe with confirmed bar-close signals.';

/** Effective Hull length the indicator uses: int(length * lengthMult) (Pine truncation). */
export const hullEffectiveLength = (length: number, mult: string) => new Decimal(length).times(mult).toDecimalPlaces(0, Decimal.ROUND_DOWN).toNumber();

export const packageCreateSchema = z
  .object({
    name: z.string().trim().min(3, 'Enter at least 3 characters.').max(80),
    /** Omitted = SUPERTREND (the only generator before Hull support; existing callers keep working). */
    signalGenerator: z.enum(SIGNAL_GENERATORS, { error: 'Choose Supertrend or Hull Suite by InSilico.' }).default('SUPERTREND')
  })
  .strict();

/** Rename: the name only. The generator of a package never changes after creation. */
export const packageRenameSchema = z.object({ name: z.string().trim().min(3, 'Enter at least 3 characters.').max(80) }).strict();

const versionCommon = {
  timeframe: z.enum(TIMEFRAMES),
  permittedDirections: z.enum(DIRECTIONS),
  emaFilter: z.enum(EMA_FILTERS),
  oppositePolicy: z.enum(OPPOSITE_POLICIES),
  signalMaxAgeSeconds: z.number().int().min(10).max(3600),
  maxPriceDeviationPct: percentDistance.refine((v) => new Decimal(v).lte(10), 'At most 10%.'),
  /**
   * Optional ADX entry filter, independent of emaFilter. Omitted (older clients) = off with the
   * defaults; when sent, every value is validated (also while disabled), never silently defaulted.
   */
  adxFilter: adxSettingsSchema.default(adxDefaults),
  /** Optional SMT divergence context. Omitted (older clients) = OFF; every sent value is validated. */
  smtFilter: smtSettingsSchema.default(smtDefaults),
  /** Approved contract mappings: pairs this version may trade. */
  instrumentIds: z.array(z.uuid()).min(1, 'Approve at least one pair.').max(50)
};

/** Settings of a Supertrend draft version. Publishing freezes them (immutable published versions). */
export const strategyVersionDraftSchema = z
  .object({
    ...versionCommon,
    atrLength: z.number().int('Whole number.').min(1).max(200),
    atrFactor: positiveDecimal.refine((v) => new Decimal(v).lte(20), 'Factor must be 20 or less.')
  })
  .strict();

/** Settings of a Hull Suite by InSilico draft version (the TradingView alert's indicator inputs). */
export const hullVersionDraftSchema = z
  .object({
    ...versionCommon,
    hullVariation: z.enum(HULL_VARIATIONS, { error: 'Choose Hma, Thma or Ehma.' }),
    hullSource: z.enum(HULL_SOURCES, { error: 'Choose a TradingView price source (close, open, high, low, hl2, hlc3, ohlc4, hlcc4).' }),
    hullLength: z.number().int('Whole number.').min(2).max(1000),
    hullLengthMultiplier: positiveDecimal.refine((v) => new Decimal(v).lte(100), 'Multiplier must be 100 or less.'),
    /** Recorded explicitly; only false is accepted (see HULL_HTF_UNSUPPORTED). */
    hullUseHigherTimeframe: z.literal(false, { error: HULL_HTF_UNSUPPORTED }).default(false)
  })
  .strict()
  .superRefine((v, ctx) => {
    if (hullEffectiveLength(v.hullLength, v.hullLengthMultiplier) < 2) {
      ctx.addIssue({ code: 'custom', path: ['hullLengthMultiplier'], message: 'Length × multiplier must be at least 2 (the indicator uses int(length × multiplier)).' });
    }
  });

export type SupertrendVersionDraft = z.output<typeof strategyVersionDraftSchema>;
export type HullVersionDraft = z.output<typeof hullVersionDraftSchema>;
export type StrategyVersionDraft = SupertrendVersionDraft | HullVersionDraft;

/** The draft schema of a package's generator. */
export const versionDraftSchemaFor = (g: SignalGenerator): z.ZodType<StrategyVersionDraft> => (g === 'HULL_SUITE' ? hullVersionDraftSchema : strategyVersionDraftSchema);
export const isHullDraft = (d: StrategyVersionDraft): d is HullVersionDraft => 'hullVariation' in d;

export const PAPER_TEMPLATE: Omit<SupertrendVersionDraft, 'instrumentIds'> = {
  timeframe: '15m',
  atrLength: 10,
  atrFactor: '3',
  permittedDirections: 'BOTH',
  emaFilter: 'OFF',
  adxFilter: adxDefaults(),
  smtFilter: smtDefaults(),
  oppositePolicy: 'KEEP_OPEN',
  signalMaxAgeSeconds: 120,
  maxPriceDeviationPct: '0.5'
};

const suggestions = {
  suggestedStopPct: percentDistance,
  suggestedTakeProfitPct: percentDistance,
  suggestedTrailingEnabled: z.boolean(),
  suggestedTrailingPct: percentDistance
};

/** "XAUUSDT", "xau_usdt", "XAU_USDC" → platform symbol XAUUSDT / XAUUSDC + MEXC Futures symbol XAU_USDT / XAU_USDC. */
export const PAIR_INPUT_RE = /^([A-Z0-9]{2,20})_?(USDT|USDC)$/;

export const tickerSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(PAIR_INPUT_RE, 'Enter a USDT or USDC perpetual ticker such as BTCUSDT or XAU_USDC.');

/**
 * Admin pair input → the platform symbol (no separator, e.g. XAUUSDT) and the MEXC Futures symbol
 * to look up (XAU_USDT). The exchange-returned symbol is what gets stored for execution. The
 * TradingView source symbol (e.g. XAUUSDT.P) is configured separately on signal routes.
 */
export function normalizePairInput(raw: string): { symbol: string; exchangeSymbol: string; base: string; quote: 'USDT' | 'USDC' } | null {
  const m = PAIR_INPUT_RE.exec(raw.trim().toUpperCase());
  if (!m) return null;
  const quote = m[2] as 'USDT' | 'USDC';
  return { symbol: `${m[1]}${quote}`, exchangeSymbol: `${m[1]}_${quote}`, base: m[1]!, quote };
}

export const instrumentValidateSchema = z.object({ symbol: tickerSchema }).strict();
export const instrumentCreateSchema = z.object({ symbol: tickerSchema, ...suggestions }).strict();
export const instrumentUpdateSchema = z
  .object({
    suggestedStopPct: suggestions.suggestedStopPct.optional(),
    suggestedTakeProfitPct: suggestions.suggestedTakeProfitPct.optional(),
    suggestedTrailingEnabled: suggestions.suggestedTrailingEnabled.optional(),
    suggestedTrailingPct: suggestions.suggestedTrailingPct.optional(),
    status: z.enum(['PUBLISHED', 'DISABLED']).optional()
  })
  .strict();

