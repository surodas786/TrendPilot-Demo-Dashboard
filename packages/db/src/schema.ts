import { sql } from 'drizzle-orm';
import type { AdxMode, DiConfirmationScope, HullSource, HullVariation, SignalGenerator, SmtConfig, SmtEvent, SmtEventStatus, SmtGateDetail, SmtMode, SmtState, SmtTimeframe } from '@trendpilot/domain';
import {
  bigint,
  boolean,
  pgSequence,
  primaryKey,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core';

/**
 * §10 data model, M1 slice: users, sessions, catalog, order blocks, audit.
 * Money and quantities use numeric; timestamps are UTC (timestamptz).
 */

export const userRole = pgEnum('user_role', ['ADMIN', 'INVESTOR']);
export const userStatus = pgEnum('user_status', ['ACTIVE', 'SUSPENDED', 'INVITED']);
export const instrumentStatus = pgEnum('instrument_status', ['PUBLISHED', 'DISABLED']);
export const timeframe = pgEnum('timeframe', ['5m', '15m']);
export const direction = pgEnum('direction', ['LONG_ONLY', 'SHORT_ONLY', 'BOTH']);
export const emaFilter = pgEnum('ema_filter', ['OFF', 'EMA200']);
export const oppositePolicy = pgEnum('opposite_policy', ['KEEP_OPEN', 'CLOSE_ONLY', 'CLOSE_AND_REVERSE']);
export const tradingMode = pgEnum('trading_mode', ['PAPER', 'LIVE']);
export const marginMode = pgEnum('margin_mode', ['ISOLATED', 'CROSS']);
export const blockStatus = pgEnum('block_status', ['ACTIVE', 'PAUSED']);
export const sessionStage = pgEnum('session_stage', ['ACTIVE', 'MFA_PENDING']);
export const tokenKind = pgEnum('token_kind', ['INVITE', 'RESET']);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    role: userRole('role').notNull(),
    status: userStatus('status').notNull().default('ACTIVE'),
    passwordHash: text('password_hash'),
    timezone: text('timezone').notNull().default('Asia/Dhaka'),
    /** AES-GCM sealed TOTP secret (security/secretBox). Never returned by any API. */
    mfaSecretEnc: text('mfa_secret_enc'),
    mfaPendingSecretEnc: text('mfa_pending_secret_enc'),
    mfaEnabledAt: timestamp('mfa_enabled_at', { withTimezone: true }),
    /** Last accepted TOTP time step, for replay protection. */
    mfaLastStep: integer('mfa_last_step'),
    invitedBy: uuid('invited_by'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [uniqueIndex('users_email_key').on(t.email), check('users_email_lowercase', sql`${t.email} = lower(${t.email})`)]
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the opaque cookie token. The token itself is never stored. */
    tokenHash: text('token_hash').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** MFA_PENDING sessions only allow completing the second factor. */
    stage: sessionStage('stage').notNull().default('ACTIVE'),
    userAgent: text('user_agent'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [uniqueIndex('sessions_token_hash_key').on(t.tokenHash), index('sessions_user_id_idx').on(t.userId)]
);

export const instruments = pgTable(
  'instruments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    exchange: text('exchange').notNull(),
    symbol: text('symbol').notNull(),
    base: text('base').notNull(),
    quote: text('quote').notNull(),
    status: instrumentStatus('status').notNull().default('DISABLED'),
    contractMultiplier: numeric('contract_multiplier', { precision: 28, scale: 12 }).notNull(),
    qtyStep: numeric('qty_step', { precision: 28, scale: 12 }).notNull(),
    minQty: numeric('min_qty', { precision: 28, scale: 12 }).notNull(),
    maxQty: numeric('max_qty', { precision: 28, scale: 12 }).notNull().default('1000000'),
    priceTick: numeric('price_tick', { precision: 28, scale: 12 }).notNull().default('0.01'),
    takerFeeRate: numeric('taker_fee_rate', { precision: 10, scale: 8 }).notNull().default('0.0004'),
    exchangeSymbol: text('exchange_symbol').notNull().default(''),
    /**
     * The exchange's own numeric market identifier, when its API addresses markets by ID (Lighter
     * `market_id` from the official catalog). Null for MEXC and Bitunix, which use the symbol.
     */
    exchangeMarketId: integer('exchange_market_id'),
    /** Minimum order value in the settlement currency, when the exchange reports one (Lighter `min_quote_amount`). */
    minNotional: numeric('min_notional', { precision: 28, scale: 12 }),
    /** Maximum order value in the settlement currency, when the exchange reports one (Lighter `order_quote_limit`). */
    maxNotional: numeric('max_notional', { precision: 28, scale: 12 }),
    leverageChoices: integer('leverage_choices').array().notNull(),
    suggestedStopPct: numeric('suggested_stop_pct', { precision: 10, scale: 4 }).notNull(),
    suggestedTakeProfitPct: numeric('suggested_take_profit_pct', { precision: 10, scale: 4 }).notNull(),
    suggestedTrailingEnabled: boolean('suggested_trailing_enabled').notNull().default(false),
    suggestedTrailingPct: numeric('suggested_trailing_pct', { precision: 10, scale: 4 }).notNull(),
    /** True for seeded fixture metadata that is not verified against the live exchange. */
    isFixture: boolean('is_fixture').notNull().default(false),
    /** Live allowlist: Live opening orders are refused on contracts an administrator has not allowed. */
    liveAllowed: boolean('live_allowed').notNull().default(false),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('instruments_exchange_symbol_key').on(t.exchange, t.symbol),
    uniqueIndex('instruments_exchange_market_id_key').on(t.exchange, t.exchangeMarketId).where(sql`${t.exchangeMarketId} IS NOT NULL`),
    // A Lighter instrument is addressed by its verified market ID; it can never exist without one.
    check('instruments_lighter_market_id', sql`${t.exchange} <> 'LIGHTER' OR (${t.exchangeMarketId} IS NOT NULL AND ${t.exchangeMarketId} >= 0)`)
  ]
);

export const strategyPackages = pgTable('strategy_packages', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Display name only; renaming never changes the ID, versions, routes or investor settings. */
  name: text('name').notNull(),
  /** Archived packages keep their history but are hidden from new selections. */
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  archivedBy: uuid('archived_by'),
  /** SUPERTREND | HULL_SUITE (migration 0040). Fixed at creation (DB trigger); existing packages are SUPERTREND. */
  signalGenerator: text('signal_generator').$type<SignalGenerator>().notNull().default('SUPERTREND'),
  revision: integer('revision').notNull().default(1),
  createdAt: createdAt()
});

/** CFG-02: a published version is immutable. Repositories expose no update for it. */
export const strategyVersions = pgTable(
  'strategy_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    packageId: uuid('package_id')
      .notNull()
      .references(() => strategyPackages.id),
    version: integer('version').notNull(),
    timeframe: timeframe('timeframe').notNull(),
    /** Copied from the package on insert (DB trigger). A CHECK ties the indicator columns below to it. */
    signalGenerator: text('signal_generator').$type<SignalGenerator>().notNull().default('SUPERTREND'),
    /** Supertrend inputs (null for Hull Suite versions since migration 0040). */
    atrLength: integer('atr_length'),
    atrFactor: numeric('atr_factor', { precision: 10, scale: 4 }),
    /**
     * Hull Suite by InSilico inputs of the configured TradingView alert (null for Supertrend). They
     * describe the alert setup; a webhook does not prove which settings generated it.
     */
    hullVariation: text('hull_variation').$type<HullVariation>(),
    hullSource: text('hull_source').$type<HullSource>(),
    hullLength: integer('hull_length'),
    hullLengthMultiplier: numeric('hull_length_multiplier', { precision: 10, scale: 4 }),
    /** "Show Hull MA from X timeframe?": always false (higher-timeframe Hull is unsupported). */
    hullUseHtf: boolean('hull_use_htf'),
    permittedDirections: direction('permitted_directions').notNull(),
    emaFilter: emaFilter('ema_filter').notNull().default('OFF'),
    /**
     * Optional ADX entry filter (migration 0043), independent of emaFilter. Off by default; the other
     * columns keep their (validated) values while it is off. Timeframe = the version's timeframe.
     */
    adxEnabled: boolean('adx_enabled').notNull().default(false),
    adxDiLength: integer('adx_di_length').notNull().default(14),
    adxSmoothing: integer('adx_smoothing').notNull().default(14),
    adxActivationThreshold: numeric('adx_activation_threshold', { precision: 5, scale: 2 }).notNull().default('25'),
    adxBlockingThreshold: numeric('adx_blocking_threshold', { precision: 5, scale: 2 }).notNull().default('20'),
    adxConfirmationBars: integer('adx_confirmation_bars').notNull().default(2),
    /**
     * Trend strength and direction filter (migration 0044). NULL on rows created before 0044 (published
     * versions are immutable, so they were not rewritten): the mode is then derived from adx_enabled
     * (true → LEGACY_HYSTERESIS, the 0043 behaviour; false → OFF). New drafts always store the mode.
     */
    adxMode: text('adx_mode').$type<AdxMode>(),
    adxFixedMinimum: numeric('adx_fixed_minimum', { precision: 5, scale: 2 }).notNull().default('25'),
    adxConditionalLower: numeric('adx_conditional_lower', { precision: 5, scale: 2 }).notNull().default('20'),
    adxConditionalUpper: numeric('adx_conditional_upper', { precision: 5, scale: 2 }).notNull().default('25'),
    adxRequireRising: boolean('adx_require_rising').notNull().default(true),
    adxRiseCount: integer('adx_rise_count').notNull().default(2),
    adxDiScope: text('adx_di_scope').$type<DiConfirmationScope>().notNull().default('OFF'),
    /** Minimum directional DI difference in DI points (migration 0045). 0 = direction check only. */
    adxMinDiDifference: numeric('adx_min_di_difference', { precision: 5, scale: 2 }).notNull().default('0'),
    /** Optional SMT divergence context (migration 0050); OFF on every version created before it. */
    smtMode: text('smt_mode').$type<SmtMode>().notNull().default('OFF'),
    smtComparisonExchange: text('smt_comparison_exchange'),
    smtComparisonSymbol: text('smt_comparison_symbol'),
    smtTimeframe: text('smt_timeframe').$type<SmtTimeframe>().notNull().default('STRATEGY'),
    smtPivotLeft: integer('smt_pivot_left').notNull().default(2),
    smtPivotRight: integer('smt_pivot_right').notNull().default(2),
    smtPairTolerance: integer('smt_pair_tolerance').notNull().default(2),
    smtMinSwingBps: numeric('smt_min_swing_bps', { precision: 6, scale: 2 }).notNull().default('0'),
    smtValidity: integer('smt_validity').notNull().default(3),
    smtCorrelationEnabled: boolean('smt_correlation_enabled').notNull().default(false),
    smtCorrelationLookback: integer('smt_correlation_lookback').notNull().default(50),
    smtMinCorrelation: numeric('smt_min_correlation', { precision: 3, scale: 2 }).notNull().default('0.5'),
    oppositePolicy: oppositePolicy('opposite_policy').notNull().default('KEEP_OPEN'),
    signalMaxAgeSeconds: integer('signal_max_age_seconds').notNull().default(120),
    maxPriceDeviationPct: numeric('max_price_deviation_pct', { precision: 10, scale: 4 }).notNull().default('0.5'),
    /** Null while a draft. Once set, the row and its pair mappings are immutable (DB trigger). */
    publishedAt: timestamp('published_at', { withTimezone: true }),
    publishedBy: uuid('published_by'),
    createdBy: uuid('created_by'),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('strategy_versions_package_version_key').on(t.packageId, t.version)]
);

/** CFG-02 approved contract mappings of a strategy version. */
export const strategyVersionInstruments = pgTable(
  'strategy_version_instruments',
  {
    versionId: uuid('version_id')
      .notNull()
      .references(() => strategyVersions.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id)
  },
  (t) => [primaryKey({ columns: [t.versionId, t.instrumentId] })]
);

/** IAM-01 invitation and password-reset links: hashed, expiring, single-use. */
export const userTokens = pgTable(
  'user_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: tokenKind('kind').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    /** Set when a newer link of the same kind replaces this one. */
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    createdBy: uuid('created_by'),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('user_tokens_token_hash_key').on(t.tokenHash), index('user_tokens_user_idx').on(t.userId, t.kind)]
);

/** Development email capture (§13 "mock email"). Replaced by a provider adapter later. */
export const emailOutbox = pgTable(
  'email_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    toEmail: text('to_email').notNull(),
    subject: text('subject').notNull(),
    bodyText: text('body_text').notNull(),
    template: text('template').notNull(),
    /** CAPTURED (dev/test capture, never sent), QUEUED, SENT or FAILED (SMTP delivery). */
    deliveryStatus: text('delivery_status').notNull().default('CAPTURED'),
    /** Redacted SMTP error or reason; never credentials. */
    deliveryError: text('delivery_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: createdAt()
  },
  (t) => [
    check('email_outbox_delivery_status', sql`${t.deliveryStatus} IN ('CAPTURED', 'QUEUED', 'SENT', 'FAILED')`),
    index('email_outbox_delivery_idx').on(t.deliveryStatus, t.createdAt)
  ]
);

/**
 * Admin → Settings → Mail Box. Single row (id = 1). The SMTP password is sealed with the
 * platform secret box (AES-256-GCM, DATA_ENCRYPTION_KEY) and is never returned by any API.
 */
export const mailSettings = pgTable(
  'mail_settings',
  {
    id: integer('id').primaryKey().default(1),
    smtpHost: text('smtp_host').notNull(),
    smtpPort: integer('smtp_port').notNull(),
    smtpSecurity: text('smtp_security').notNull(),
    smtpUsername: text('smtp_username').notNull().default(''),
    smtpPasswordSealed: text('smtp_password_sealed'),
    senderName: text('sender_name').notNull(),
    senderEmail: text('sender_email').notNull(),
    replyTo: text('reply_to'),
    revision: integer('revision').notNull().default(1),
    updatedBy: uuid('updated_by').references(() => users.id),
    lastTestAt: timestamp('last_test_at', { withTimezone: true }),
    lastTestOk: boolean('last_test_ok'),
    lastTestRecipient: text('last_test_recipient'),
    lastTestDetail: text('last_test_detail'),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    check('mail_settings_singleton', sql`${t.id} = 1`),
    check('mail_settings_port', sql`${t.smtpPort} BETWEEN 1 AND 65535`),
    check('mail_settings_security', sql`${t.smtpSecurity} IN ('STARTTLS', 'TLS')`)
  ]
);

/** CFG-03 order block. One per owner, instrument and mode (D5). */
export const orderBlocks = pgTable(
  'order_blocks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    strategyVersionId: uuid('strategy_version_id')
      .notNull()
      .references(() => strategyVersions.id),
    mode: tradingMode('mode').notNull(),
    direction: direction('direction').notNull(),
    orderCostUsdt: numeric('order_cost_usdt', { precision: 28, scale: 8 }).notNull(),
    leverage: integer('leverage').notNull(),
    marginMode: marginMode('margin_mode').notNull(),
    stop: jsonb('stop').notNull(),
    /** Long Take Profit (the column predates per-side Take Profit and kept its name). */
    takeProfitLong: jsonb('take_profit').notNull(),
    /** Short Take Profit. Backfilled from the shared configuration by migration 0021. */
    takeProfitShort: jsonb('take_profit_short').notNull(),
    /** Legacy shared Trailing Take Profit (before per-side trailing, migration 0037). No longer written. */
    trailing: jsonb('trailing'),
    /** EXT-04 Trailing Take Profit per position side (migration 0037 converted the shared setting). */
    trailingLong: jsonb('trailing_long').notNull(),
    trailingShort: jsonb('trailing_short').notNull(),
    /**
     * "Sync Admin Setting": new entries use the latest published Common Exit Definition for Take
     * Profit and Trailing Take Profit. The block's own exit columns are kept as the custom plan and
     * apply again when sync is turned off.
     */
    syncAdminExit: boolean('sync_admin_exit').notNull().default(false),
    weekdays: text('weekdays')
      .array()
      .notNull()
      .default(sql`ARRAY['SUN','MON','TUE','WED','THU','FRI','SAT']::text[]`),
    timezone: text('timezone').notNull().default('Asia/Dhaka'),
    /**
     * CFG-04 trading schedule for new exposure (migration 0051 replaced the single
     * trading_window_start/end): {"mode":"ALL_DAY","windows":[]} or {"mode":"WINDOWS","windows":
     * [{id,start,end,enabled}]}, HH:mm in `timezone`. End earlier than Start crosses midnight (the
     * session belongs to the day it started). Validated by tradingScheduleSchema and scheduleIssues.
     */
    tradingSchedule: jsonb('trading_schedule').notNull().default({ mode: 'ALL_DAY', windows: [] }),
    allowAdds: boolean('allow_adds').notNull().default(false),
    maxAdds: integer('max_adds'),
    risk: jsonb('risk').notNull().default({}),
    status: blockStatus('status').notNull().default('PAUSED'),
    /**
     * Saved before Trailing Take Profit, with the old trailing stop on. New entries are held
     * until the investor saves trailing settings again with an explicit activation value.
     */
    trailingConversionRequired: boolean('trailing_conversion_required').notNull().default(false),
    /**
     * Removed by the investor (Trade Settings → Remove) while trade or signal history still
     * references it: kept for that history, hidden from Trade Settings and never dispatched.
     * Reversible (clear the column). A block without any history is deleted instead.
     */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /**
     * Order execution settings (migration 0039): null = market entry and market take profit (the
     * behaviour before maker execution existed). Snapshotted with each intent; see makerExecution.ts.
     */
    execution: jsonb('execution'),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    // One live (not archived) block per pair and mode; archived blocks keep their history.
    uniqueIndex('order_blocks_owner_instrument_mode_key').on(t.ownerId, t.instrumentId, t.mode).where(sql`${t.archivedAt} IS NULL`),
    index('order_blocks_owner_id_idx').on(t.ownerId),
    check('order_blocks_order_cost_positive', sql`${t.orderCostUsdt} > 0`),
    check('order_blocks_leverage_positive', sql`${t.leverage} > 0`),
    check('order_blocks_weekdays_valid', sql`${t.weekdays} <@ ARRAY['SUN','MON','TUE','WED','THU','FRI','SAT']::text[]`),
    check(
      'order_blocks_trading_schedule_shape',
      sql`jsonb_typeof(${t.tradingSchedule}) = 'object' AND ${t.tradingSchedule}->>'mode' IN ('ALL_DAY', 'WINDOWS') AND jsonb_typeof(${t.tradingSchedule}->'windows') = 'array'`
    ),
    check('order_blocks_max_adds_range', sql`${t.maxAdds} IS NULL OR (${t.maxAdds} BETWEEN 1 AND 10)`),
    check('order_blocks_revision_positive', sql`${t.revision} > 0`)
  ]
);

/** OPS-04: append-only audit trail. No update or delete path exists in the repositories. */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorUserId: uuid('actor_user_id').references(() => users.id),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    result: text('result').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    metadata: jsonb('metadata'),
    correlationId: text('correlation_id').notNull(),
    createdAt: createdAt()
  },
  (t) => [index('audit_events_target_idx').on(t.targetType, t.targetId), index('audit_events_actor_idx').on(t.actorUserId)]
);

/* ───────────────────────── M2 slice 1: TradingView intake (§6) and jobs (ARC-01) ───────────────────────── */

export const signalAction = pgEnum('signal_action', ['BULLISH_FLIP', 'BEARISH_FLIP', 'CLOSE_LONG', 'CLOSE_SHORT']);
export const routeKind = pgEnum('route_kind', ['ACTIONABLE', 'INFO_ONLY']);
export const eventDisposition = pgEnum('event_disposition', ['DISPATCH', 'INFO_ONLY']);
export const eventStatus = pgEnum('event_status', ['ACCEPTED', 'DISPATCHED']);
export const jobStatus = pgEnum('job_status', ['PENDING', 'RUNNING', 'DONE', 'DEAD']);
export const decisionStatus = pgEnum('decision_status', ['READY_FOR_EVALUATION', 'SKIPPED', 'ENTRY_APPROVED', 'EXIT_REQUESTED', 'HELD']);

/** SIG-01: rotatable ingress. Only a SHA-256 verifier and a short lookup prefix are stored. */
export const webhookIngress = pgTable(
  'webhook_ingress',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Stable namespace for the SIG-05 dedupe key; survives token rotation. */
    namespace: text('namespace').notNull(),
    name: text('name').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    createdBy: uuid('created_by'),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('webhook_ingress_namespace_key').on(t.namespace), index('webhook_ingress_prefix_idx').on(t.tokenPrefix)]
);

/** SIG-04: source tuple → execution contract and strategy lineage (package). */
export const signalRoutes = pgTable(
  'signal_routes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ingressId: uuid('ingress_id')
      .notNull()
      .references(() => webhookIngress.id),
    name: text('name').notNull(),
    sourceExchange: text('source_exchange').notNull(),
    sourceSymbol: text('source_symbol').notNull(),
    interval: text('interval').notNull(),
    action: signalAction('action').notNull(),
    kind: routeKind('kind').notNull().default('ACTIONABLE'),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    packageId: uuid('package_id')
      .notNull()
      .references(() => strategyPackages.id),
    /** The package's generator (DB trigger on insert / package change). Supertrend routes match alerts without strategy_id. */
    signalGenerator: text('signal_generator').$type<SignalGenerator>().notNull().default('SUPERTREND'),
    maxSignalAgeSeconds: integer('max_signal_age_seconds').notNull().default(120),
    clockToleranceSeconds: integer('clock_tolerance_seconds').notNull().default(5),
    enabled: boolean('enabled').notNull().default(true),
    revision: integer('revision').notNull().default(1),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    // Reject ambiguous routes. Supertrend alerts carry no strategy_id: one enabled Supertrend route
    // per source tuple. Every enabled route is also unique per tuple and package (migration 0040).
    uniqueIndex('signal_routes_tuple_key')
      .on(t.ingressId, t.sourceExchange, t.sourceSymbol, t.interval, t.action)
      .where(sql`${t.enabled} AND ${t.signalGenerator} = 'SUPERTREND'`),
    uniqueIndex('signal_routes_package_tuple_key')
      .on(t.ingressId, t.sourceExchange, t.sourceSymbol, t.interval, t.action, t.packageId)
      .where(sql`${t.enabled}`),
    check('signal_routes_interval_valid', sql`${t.interval} IN ('5', '15')`),
    check('signal_routes_age_range', sql`${t.maxSignalAgeSeconds} BETWEEN 10 AND 3600`),
    check('signal_routes_tolerance_range', sql`${t.clockToleranceSeconds} BETWEEN 0 AND 60`)
  ]
);

/** SIG-05: one row per accepted canonical event. */
/**
 * Explicit additional targets of a signal route (Step 4: Bitunix). The route's own instrument stays
 * its primary (MEXC) target; a target names the same contract on another exchange. One target per
 * route and exchange; disabled targets receive nothing.
 */
export const signalRouteTargets = pgTable(
  'signal_route_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    routeId: uuid('route_id')
      .notNull()
      .references(() => signalRoutes.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    exchange: text('exchange').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: uuid('created_by'),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [uniqueIndex('signal_route_targets_route_exchange_key').on(t.routeId, t.exchange), check('signal_route_targets_exchange_valid', sql`${t.exchange} IN ('BITUNIX', 'LIGHTER')`)]
);

export const signalEvents = pgTable(
  'signal_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ingressNamespace: text('ingress_namespace').notNull(),
    routeId: uuid('route_id')
      .notNull()
      .references(() => signalRoutes.id),
    streamKey: text('stream_key').notNull(),
    action: signalAction('action').notNull(),
    sourceExchange: text('source_exchange').notNull(),
    sourceSymbol: text('source_symbol').notNull(),
    interval: text('interval').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    packageId: uuid('package_id')
      .notNull()
      .references(() => strategyPackages.id),
    /** The route's generator when the event was accepted (migration 0040; older events are SUPERTREND). */
    signalGenerator: text('signal_generator').$type<SignalGenerator>().notNull().default('SUPERTREND'),
    barOpenAt: timestamp('bar_open_at', { withTimezone: true }).notNull(),
    barCloseAt: timestamp('bar_close_at', { withTimezone: true }).notNull(),
    alertFiredAt: timestamp('alert_fired_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    referencePrice: numeric('reference_price', { precision: 32, scale: 12 }).notNull(),
    /**
     * Bitunix routing (Step 4): instruments this event ALSO dispatches to besides `instrument_id`,
     * snapshotted from the route's enabled targets at intake, so a re-run dispatch (crash recovery)
     * always reaches exactly the same blocks. Empty for every MEXC-only route.
     */
    targetInstrumentIds: uuid('target_instrument_ids').array().notNull().default(sql`'{}'::uuid[]`),
    disposition: eventDisposition('disposition').notNull(),
    status: eventStatus('status').notNull().default('ACCEPTED'),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    correlationId: text('correlation_id').notNull(),
    createdAt: createdAt()
  },
  (t) => [
    uniqueIndex('signal_events_dedupe_key').on(t.ingressNamespace, t.routeId, t.barOpenAt, t.action),
    index('signal_events_stream_idx').on(t.streamKey, t.barOpenAt),
    check('signal_events_bar_order', sql`${t.barCloseAt} > ${t.barOpenAt}`)
  ]
);

/** Rejected deliveries, kept for operations. Never contains the ingress token. */
export const signalRejections = pgTable(
  'signal_rejections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ingressNamespace: text('ingress_namespace'),
    routeId: uuid('route_id'),
    reason: text('reason').notNull(),
    httpStatus: integer('http_status').notNull(),
    detail: jsonb('detail'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    correlationId: text('correlation_id').notNull(),
    createdAt: createdAt()
  },
  (t) => [index('signal_rejections_received_idx').on(t.receivedAt)]
);

/** ARC-01 durable job queue (transactional outbox). At-least-once; claims expire; fenced completion. */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    /** Idempotency: one job per logical unit of work (e.g. one dispatch per event). */
    dedupeKey: text('dedupe_key').notNull(),
    payload: jsonb('payload').notNull(),
    status: jobStatus('status').notNull().default('PENDING'),
    runAfter: timestamp('run_after', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(8),
    claimedBy: text('claimed_by'),
    claimToken: uuid('claim_token'),
    claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
    lastError: text('last_error'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [uniqueIndex('jobs_dedupe_key').on(t.dedupeKey), index('jobs_claimable_idx').on(t.status, t.runAfter)]
);

/** SIG-05 / §10: private per-investor outcome. Unique per event, order block and decision step. */
export const signalDecisions = pgTable(
  'signal_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => signalEvents.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    orderBlockId: uuid('order_block_id')
      .notNull()
      .references(() => orderBlocks.id),
    strategyVersionId: uuid('strategy_version_id')
      .notNull()
      .references(() => strategyVersions.id),
    step: text('step').notNull(),
    status: decisionStatus('status').notNull(),
    reason: text('reason'),
    detail: jsonb('detail').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    correlationId: text('correlation_id').notNull(),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('signal_decisions_unique_step').on(t.eventId, t.orderBlockId, t.step), index('signal_decisions_owner_idx').on(t.ownerId, t.createdAt)]
);

/* ───────────────────────── M2 slice 2: market fixtures, paper execution (EXE-01..04, ARC-02) ───────────────────────── */

export const intentState = pgEnum('intent_state', ['INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'UNKNOWN']);
export const positionStatus = pgEnum('position_status', ['OPEN', 'CLOSED']);
export const protectionStatus = pgEnum('protection_status', ['PENDING', 'PROTECTED', 'UNPROTECTED']);

const money = (name: string) => numeric(name, { precision: 28, scale: 8 });
const qty = (name: string) => numeric(name, { precision: 28, scale: 12 });
const price = (name: string) => numeric(name, { precision: 32, scale: 12 });

/** MKT-01 closed-candle cache. Fixture rows in this slice; the market data worker fills it later. */
export const marketCandles = pgTable(
  'market_candles',
  {
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    interval: text('interval').notNull(),
    openTime: timestamp('open_time', { withTimezone: true }).notNull(),
    open: price('open').notNull(),
    high: price('high').notNull(),
    low: price('low').notNull(),
    close: price('close').notNull(),
    closed: boolean('closed').notNull(),
    source: text('source').notNull(),
    createdAt: createdAt()
  },
  (t) => [primaryKey({ columns: [t.instrumentId, t.interval, t.openTime] }), check('market_candles_interval_valid', sql`${t.interval} IN ('5', '15')`)]
);

/**
 * ADX/DI candle recovery (migration 0047): one row per public-API refetch of the window behind one
 * signal candle. The key with attempt 1..4 is the enforced, cross-process refetch limit.
 */
export const marketCandleRecoveryFetches = pgTable(
  'market_candle_recovery_fetches',
  {
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    interval: text('interval').notNull(),
    signalBarOpen: timestamp('signal_bar_open', { withTimezone: true }).notNull(),
    attempt: integer('attempt').notNull(),
    windowBars: integer('window_bars').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull(),
    claimedBy: text('claimed_by'),
    outcome: text('outcome'),
    fetched: integer('fetched'),
    written: integer('written'),
    persistent: boolean('persistent').notNull().default(false),
    error: text('error'),
    causeBefore: text('cause_before'),
    causeAfter: text('cause_after')
  },
  (t) => [
    primaryKey({ name: 'market_candle_recovery_fetches_pk', columns: [t.instrumentId, t.interval, t.signalBarOpen, t.attempt] }),
    check('market_candle_recovery_fetches_attempt_range', sql`${t.attempt} BETWEEN 1 AND 4`),
    check('market_candle_recovery_fetches_outcome_valid', sql`${t.outcome} IS NULL OR ${t.outcome} IN ('FETCHED', 'FETCH_FAILED')`)
  ]
);

/** MKT-01 top of book. The newest row per instrument is the current quote. */
export const marketQuotes = pgTable(
  'market_quotes',
  {
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    asOf: timestamp('as_of', { withTimezone: true }).notNull(),
    bid: price('bid').notNull(),
    ask: price('ask').notNull(),
    mark: price('mark').notNull(),
    last: price('last').notNull(),
    /** Fixture liquidity: a market order fills at most this many contracts (null = unlimited). */
    liquidityContracts: qty('liquidity_contracts'),
    source: text('source').notNull(),
    /** MEXC_PUBLIC transport: WS (primary), REST_FALLBACK or REST_POLL. Null for fixtures. */
    channel: text('channel'),
    createdAt: createdAt()
  },
  (t) => [primaryKey({ columns: [t.instrumentId, t.asOf] }), check('market_quotes_book', sql`${t.ask} >= ${t.bid} AND ${t.bid} > 0`)]
);

/**
 * SCP-03 trading account per investor AND mode (the table keeps its historical name).
 * PAPER: the isolated simulated balance. LIVE: the investor's MEXC Futures account as TrendPilot
 * sees it — wallet follows the synced exchange balance (EXCHANGE_BALANCE_SYNC ledger rows), and
 * positions, orders, fills and the ledger are separate from Paper because they are keyed by account.
 * available = wallet − positionMargin − orderReserve (Live is also capped by exchange_available).
 */
export const paperAccounts = pgTable(
  'paper_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    mode: tradingMode('mode').notNull().default('PAPER'),
    /**
     * The exchange a LIVE account trades on (MEXC or BITUNIX); every row from before Bitunix is
     * MEXC. PAPER accounts are MEXC (the simulator prices on MEXC public data).
     */
    exchange: text('exchange').notNull().default('MEXC'),
    currency: text('currency').notNull().default('USDT'),
    /** LIVE only: last synced MEXC equity and available-to-open balance (USDT). */
    exchangeEquity: numeric('exchange_equity', { precision: 28, scale: 8 }),
    exchangeAvailable: numeric('exchange_available', { precision: 28, scale: 8 }),
    exchangeSyncedAt: timestamp('exchange_synced_at', { withTimezone: true }),
    walletBalance: money('wallet_balance').notNull(),
    positionMargin: money('position_margin').notNull().default('0'),
    orderReserve: money('order_reserve').notNull().default('0'),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('paper_accounts_owner_mode_exchange_key').on(t.ownerId, t.mode, t.exchange),
    // Live: MEXC, Bitunix or Lighter (USDC; Lighter plan Step 4 — the account follows the Lighter
    // snapshot; Lighter Live ENTRIES stay refused in code). Paper: MEXC (USDT) or Lighter (USDC, isolated).
    check('paper_accounts_exchange_valid', sql`(${t.mode} = 'LIVE' AND ${t.exchange} IN ('MEXC', 'BITUNIX', 'LIGHTER')) OR (${t.mode} = 'PAPER' AND ${t.exchange} IN ('MEXC', 'LIGHTER'))`),
    check('paper_accounts_nonnegative', sql`${t.walletBalance} >= 0 AND ${t.positionMargin} >= 0 AND ${t.orderReserve} >= 0`)
  ]
);

/** EXE-04 durable order intent. Committed (with its margin reservation) before any submission. */
export const orderIntents = pgTable(
  'order_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    orderBlockId: uuid('order_block_id')
      .notNull()
      .references(() => orderBlocks.id),
    /** Entries and signal-driven exits are linked to the decision that caused them. */
    decisionId: uuid('decision_id').references(() => signalDecisions.id),
    eventId: uuid('event_id').references(() => signalEvents.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    mode: tradingMode('mode').notNull(),
    /** OPEN or CLOSE. */
    kind: text('kind').notNull(),
    /** CLOSE only: the managed position being reduced. */
    positionId: uuid('position_id'),
    exitReason: text('exit_reason'),
    /** CLOSE for a take-profit target: the target's immutable level ID (EXT-03). */
    targetLevelId: text('target_level_id'),
    /** Manual closes: client-supplied Idempotency-Key, unique per owner. */
    idempotencyKey: text('idempotency_key'),
    requestedBy: uuid('requested_by'),
    filledContracts: qty('filled_contracts').notNull().default('0'),
    side: text('side').notNull(),
    /** Stable client order ID: the same value is sent on every (re)submission. */
    clientOrderId: text('client_order_id').notNull(),
    state: intentState('state').notNull().default('INTENT'),
    stateReason: text('state_reason'),
    contracts: qty('contracts').notNull(),
    quantity: qty('quantity').notNull(),
    expectedPrice: price('expected_price').notNull(),
    stopPrice: price('stop_price').notNull(),
    stopBasis: text('stop_basis').notNull(),
    leverage: integer('leverage').notNull(),
    marginMode: marginMode('margin_mode').notNull(),
    reservedUsdt: money('reserved_usdt').notNull(),
    sizing: jsonb('sizing').notNull(),
    /** Immutable copy of the block and pinned strategy version at decision time. */
    settingsSnapshot: jsonb('settings_snapshot').notNull(),
    /**
     * Sanitized venue exchange for the last submission of this intent: endpoint and serialized
     * body (no key, secret or signature), and the exchange's code and message. Evidence for
     * rejected orders; never used to resend.
     */
    venueRequest: jsonb('venue_request'),
    venueResponse: jsonb('venue_response'),
    /** The exchange's own order ID once the exchange reports it (REST lookup or private order push). */
    exchangeOrderId: text('exchange_order_id'),
    /** Reconciliation outside the submit job (sync, private order push, ops recovery). */
    reconcileAttempts: integer('reconcile_attempts').notNull().default(0),
    lastReconcileAt: timestamp('last_reconcile_at', { withTimezone: true }),
    lastReconcileNote: text('last_reconcile_note'),
    /**
     * Entry execution actually used and why, written once at submission (migration 0041). Null for
     * closes and for intents submitted before 0041. See ExecutionDecision (paper/entry.ts).
     */
    executionDecision: jsonb('execution_decision'),
    /** Exchange status last reported for this order, never regressed (NEW < PART_FILLED < final). */
    exchangeOrderStatus: text('exchange_order_status'),
    exchangeOrderStatusAt: timestamp('exchange_order_status_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('order_intents_decision_key').on(t.decisionId),
    uniqueIndex('order_intents_client_order_key').on(t.clientOrderId),
    index('order_intents_owner_idx').on(t.ownerId, t.createdAt),
    // ARC-02: at most one unresolved exposure-changing operation per scope.
    uniqueIndex('order_intents_one_unresolved_per_scope')
      .on(t.paperAccountId, t.instrumentId, t.mode)
      .where(sql`${t.state} IN ('INTENT', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'UNKNOWN')`),
    uniqueIndex('order_intents_idempotency_key').on(t.ownerId, t.idempotencyKey).where(sql`${t.idempotencyKey} IS NOT NULL`),
    index('order_intents_position_idx').on(t.positionId),
    check('order_intents_side_valid', sql`${t.side} IN ('LONG', 'SHORT')`),
    check('order_intents_kind_valid', sql`${t.kind} IN ('OPEN', 'CLOSE')`),
    check('order_intents_positive', sql`${t.contracts} > 0 AND (${t.kind} <> 'OPEN' OR ${t.reservedUsdt} > 0)`),
    check('order_intents_links', sql`(${t.kind} = 'OPEN' AND ${t.decisionId} IS NOT NULL) OR (${t.kind} = 'CLOSE' AND ${t.positionId} IS NOT NULL)`)
  ]
);

/**
 * Paper simulator state — the "exchange" side of paper trading. Written only by the simulator,
 * in its own transaction, exactly like a remote venue would. Keyed by client order ID.
 */
export const simOrders = pgTable(
  'sim_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    clientOrderId: text('client_order_id').notNull(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    kind: text('kind').notNull(),
    side: text('side').notNull(),
    contracts: qty('contracts').notNull(),
    status: text('status').notNull(),
    reduceOnly: boolean('reduce_only').notNull().default(false),
    triggerPrice: price('trigger_price'),
    triggerBasis: text('trigger_basis'),
    parentOrderId: uuid('parent_order_id'),
    rejectReason: text('reject_reason'),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('sim_orders_client_key').on(t.clientOrderId), index('sim_orders_parent_idx').on(t.parentOrderId)]
);

export const simFills = pgTable(
  'sim_fills',
  {
    id: text('id').primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => simOrders.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    contracts: qty('contracts').notNull(),
    price: price('price').notNull(),
    fee: money('fee').notNull(),
    filledAt: timestamp('filled_at', { withTimezone: true }).notNull()
  },
  (t) => [index('sim_fills_order_idx').on(t.orderId)]
);

/** Platform fill record. Deduplicated by exchange fill ID within the account (EXE-04). */
export const fills = pgTable(
  'fills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    intentId: uuid('intent_id')
      .notNull()
      .references(() => orderIntents.id),
    exchangeFillId: text('exchange_fill_id').notNull(),
    side: text('side').notNull(),
    contracts: qty('contracts').notNull(),
    price: price('price').notNull(),
    fee: money('fee').notNull(),
    /** EXCHANGE_TRADES | EXCHANGE_ORDER_SUMMARY | SIMULATED; null = recorded before migration 0041 (unknown). */
    feeSource: text('fee_source').$type<'EXCHANGE_TRADES' | 'EXCHANGE_ORDER_SUMMARY' | 'SIMULATED'>(),
    /** The exchange's maker/taker labels for this fill's trades; null = not reported. */
    makerContracts: qty('maker_contracts'),
    takerContracts: qty('taker_contracts'),
    unknownLiquidityContracts: qty('unknown_liquidity_contracts'),
    filledAt: timestamp('filled_at', { withTimezone: true }).notNull(),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('fills_account_fill_key').on(t.paperAccountId, t.exchangeFillId), index('fills_owner_idx').on(t.ownerId)]
);

/** Managed position. One open position per account, contract and mode (one-way, SCP-01). */
export const positions = pgTable(
  'positions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    orderBlockId: uuid('order_block_id')
      .notNull()
      .references(() => orderBlocks.id),
    openIntentId: uuid('open_intent_id')
      .notNull()
      .references(() => orderIntents.id),
    mode: tradingMode('mode').notNull(),
    side: text('side').notNull(),
    status: positionStatus('status').notNull().default('OPEN'),
    contracts: qty('contracts').notNull(),
    initialContracts: qty('initial_contracts').notNull(),
    quantity: qty('quantity').notNull(),
    avgEntryPrice: price('avg_entry_price').notNull(),
    leverage: integer('leverage').notNull(),
    marginMode: marginMode('margin_mode').notNull(),
    marginUsdt: money('margin_usdt').notNull(),
    liquidationEstimate: price('liquidation_estimate').notNull(),
    stopPrice: price('stop_price').notNull(),
    stopBasis: text('stop_basis').notNull(),
    stopOrderRef: text('stop_order_ref'),
    stopContracts: qty('stop_contracts'),
    /** Strategy version saved at entry; closing signals match its lineage (SIG-04). */
    strategyVersionId: uuid('strategy_version_id').references(() => strategyVersions.id),
    /** Fixed TP target from the confirmed average entry (null = TP off). */
    takeProfitPrice: price('take_profit_price'),
    takeProfitBasis: text('take_profit_basis'),
    /**
     * EXT-04 trailing exit, persisted so it survives restarts: OFF, WAITING (not yet activated),
     * ACTIVE, or DONE (Trailing Take Profit has closed all the quantity it manages). Watermark =
     * highest (Long) / lowest (Short) basis price since activation; the level only tightens. A
     * software trigger: the fixed venue stop stays in place for the whole open quantity.
     * `trailingKind` is saved at entry: TAKE_PROFIT (Trailing Take Profit) or STOP (legacy
     * trailing stop of positions opened before it; their saved behaviour is kept).
     */
    trailingStatus: text('trailing_status').notNull().default('OFF'),
    trailingKind: text('trailing_kind').notNull().default('TAKE_PROFIT'),
    trailingBasis: text('trailing_basis'),
    trailingDistancePct: numeric('trailing_distance_pct', { precision: 10, scale: 4 }),
    trailingActivationPrice: price('trailing_activation_price'),
    trailingActivatedAt: timestamp('trailing_activated_at', { withTimezone: true }),
    trailingWatermark: price('trailing_watermark'),
    trailingStopPrice: price('trailing_stop_price'),
    trailingUpdatedAt: timestamp('trailing_updated_at', { withTimezone: true }),
    /**
     * Contracts of the confirmed opening quantity assigned to Trailing Take Profit ("Position to
     * close (%)"), and how many of them confirmed fills have closed. Null planned = a position
     * opened before explicit allocation: its trailing exit manages what no target reserves.
     */
    trailingPlannedContracts: qty('trailing_planned_contracts'),
    trailingFilledContracts: qty('trailing_filled_contracts').notNull().default('0'),
    /**
     * Partial Trailing Take Profit (positions opened from migration 0037; non-null marks them): each
     * trigger closes this share of the trailing pool (remaining quantity no unfinished target
     * reserves). `trailingCycle` counts completed cycles; `trailingCycleContracts` is the quantity
     * the current trigger fixed when it fired (persisted before submission, completed by retries
     * and partial fills without recalculating) and `trailingCycleFilled` its confirmed fills. Once
     * complete the status is REARM until price makes a new best beyond `trailingCycleExtreme`.
     */
    trailingClosePct: numeric('trailing_close_pct', { precision: 12, scale: 8 }),
    trailingCycle: integer('trailing_cycle').notNull().default(0),
    trailingCycleExtreme: price('trailing_cycle_extreme'),
    trailingCycleContracts: qty('trailing_cycle_contracts'),
    trailingCycleFilled: qty('trailing_cycle_filled').notNull().default('0'),
    /** One-shot target close inside Trailing Take Profit (status null = none configured). */
    trailingTargetPrice: price('trailing_target_price'),
    trailingTargetClosePct: numeric('trailing_target_close_pct', { precision: 12, scale: 8 }),
    trailingTargetStatus: text('trailing_target_status'),
    trailingTargetContracts: qty('trailing_target_contracts'),
    trailingTargetFilled: qty('trailing_target_filled').notNull().default('0'),
    /** Latest runtime exit report (e.g. a partial close the exchange limits refuse). */
    exitNotice: text('exit_notice'),
    exitNoticeAt: timestamp('exit_notice_at', { withTimezone: true }),
    /** Which exit plan the position uses: its block's own (CUSTOM) or an admin Common Exit Definition version. */
    exitPlanSource: text('exit_plan_source').notNull().default('CUSTOM'),
    exitPlanAdminVersion: integer('exit_plan_admin_version'),
    /**
     * Source ADMIN: GLOBAL or PAIR (migration 0046). NULL on CUSTOM positions and on ADMIN positions
     * opened before 0046, which came from the global definition (read as GLOBAL).
     */
    exitPlanAdminScope: text('exit_plan_admin_scope').$type<'GLOBAL' | 'PAIR'>(),
    /** Pair override version (scope PAIR), else NULL. The pair is the position's own instrument. */
    exitPlanPairVersion: integer('exit_plan_pair_version'),
    /** Set when an admin revision was applied to this open position ("Apply to existing linked positions"). */
    exitPlanAppliedAt: timestamp('exit_plan_applied_at', { withTimezone: true }),
    realizedPnlUsdt: money('realized_pnl_usdt').notNull().default('0'),
    feesUsdt: money('fees_usdt').notNull().default('0'),
    closeReason: text('close_reason'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    protectionStatus: protectionStatus('protection_status').notNull().default('PENDING'),
    protectionVerifiedAt: timestamp('protection_verified_at', { withTimezone: true }),
    /** LIVE: MEXC positionId, liquidation price and cumulative funding from the private sync. */
    exchangePositionRef: text('exchange_position_ref'),
    exchangeLiquidationPrice: price('exchange_liquidation_price'),
    exchangeFundingUsdt: money('exchange_funding_usdt'),
    exchangeSyncedAt: timestamp('exchange_synced_at', { withTimezone: true }),
    /**
     * LIVE manual-close reconciliation. `exchangeContracts`: what MEXC reported for this position at
     * the last successful sync. `exchangeCloseState` = FILLS_PENDING when MEXC holds less than
     * TrendPilot (fully closed when 0) but the closing fills are not yet listed, so the exit is not
     * booked; null otherwise. `exchangeFlatAt`: when MEXC was first seen holding none of it.
     */
    exchangeContracts: qty('exchange_contracts'),
    exchangeCloseState: text('exchange_close_state'),
    exchangeFlatAt: timestamp('exchange_flat_at', { withTimezone: true }),
    /** Contracts closed on MEXC whose fills are not booked yet (FILLS_PENDING, also after the position is CLOSED). */
    exchangePendingContracts: qty('exchange_pending_contracts'),
    /** Why the closing fills are still pending (shown to the investor), e.g. nothing listed yet or order not final. */
    exchangePendingReason: text('exchange_pending_reason'),
    /**
     * Automatic exits halted for this position (take profit, trailing, signal close, reversal,
     * emergency close): set when the venue rejects a close deterministically (e.g. MEXC 2001) or
     * the automatic retry budget is spent, so the same trigger is not resubmitted on every price.
     * The exchange stop stays in place; a manual close is still accepted. Cleared by an operator
     * (`npm run ops:exit-halt -- --clear`) after the cause is resolved.
     */
    exitHaltedAt: timestamp('exit_halted_at', { withTimezone: true }),
    exitHaltReason: text('exit_halt_reason'),
    exitHaltIntentId: uuid('exit_halt_intent_id'),
    /** Automatic retry budget counts rejections after this moment only (set when a halt is cleared). */
    exitRetryFrom: timestamp('exit_retry_from', { withTimezone: true }),
    settingsSnapshot: jsonb('settings_snapshot').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('positions_open_intent_key').on(t.openIntentId),
    uniqueIndex('positions_one_open_per_scope').on(t.paperAccountId, t.instrumentId, t.mode).where(sql`${t.status} = 'OPEN'`),
    index('positions_owner_idx').on(t.ownerId, t.openedAt),
    check('positions_trailing_status_valid', sql`${t.trailingStatus} IN ('OFF', 'WAITING', 'ACTIVE', 'REARM', 'DONE')`),
    check('positions_trailing_target_status_valid', sql`${t.trailingTargetStatus} IS NULL OR ${t.trailingTargetStatus} IN ('PENDING', 'REQUESTED', 'DONE', 'SKIPPED', 'CANCELLED')`),
    check('positions_trailing_cycle_valid', sql`${t.trailingCycle} >= 0 AND ${t.trailingCycleFilled} >= 0 AND (${t.trailingCycleContracts} IS NULL OR ${t.trailingCycleFilled} <= ${t.trailingCycleContracts})`),
    check('positions_exit_plan_source_valid', sql`${t.exitPlanSource} IN ('CUSTOM', 'ADMIN')`),
    check(
      'positions_exit_plan_admin_scope_valid',
      sql`(${t.exitPlanAdminScope} IS NULL OR (${t.exitPlanSource} = 'ADMIN' AND ${t.exitPlanAdminScope} IN ('GLOBAL', 'PAIR'))) AND ((coalesce(${t.exitPlanAdminScope}, '') = 'PAIR') = (${t.exitPlanPairVersion} IS NOT NULL))`
    ),
    check('positions_trailing_kind_valid', sql`${t.trailingKind} IN ('TAKE_PROFIT', 'STOP')`),
    check('positions_exchange_close_state_valid', sql`${t.exchangeCloseState} IS NULL OR ${t.exchangeCloseState} IN ('FILLS_PENDING')`),
    check('positions_trailing_alloc_valid', sql`${t.trailingFilledContracts} >= 0 AND (${t.trailingPlannedContracts} IS NULL OR ${t.trailingFilledContracts} <= ${t.trailingPlannedContracts})`)
  ]
);

/** Paper ledger. Append-only; one row per (account, kind, reference) so nothing books twice. */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    kind: text('kind').notNull(),
    /** Which balance the entry moves: WALLET, POSITION_MARGIN or ORDER_RESERVE. */
    bucket: text('bucket').notNull(),
    amount: money('amount').notNull(),
    refType: text('ref_type').notNull(),
    refId: text('ref_id').notNull(),
    memo: text('memo'),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('ledger_entries_once_key').on(t.paperAccountId, t.kind, t.refId), index('ledger_entries_owner_idx').on(t.ownerId, t.createdAt)]
);

/* ───────────────────────── M2 slice 3: paper exits (EXT-01/02/05/06/07) ───────────────────────── */

/** One row per confirmed exit fill: reason, quantity, price, fee, realized P&L, released margin. Append-only. */
export const positionExits = pgTable(
  'position_exits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    positionId: uuid('position_id')
      .notNull()
      .references(() => positions.id),
    /** Null for venue-triggered stops (no platform order intent). */
    intentId: uuid('intent_id').references(() => orderIntents.id),
    reason: text('reason').notNull(),
    exchangeFillId: text('exchange_fill_id').notNull(),
    contracts: qty('contracts').notNull(),
    price: price('price').notNull(),
    fee: money('fee').notNull(),
    realizedPnl: money('realized_pnl').notNull(),
    marginReleased: money('margin_released').notNull(),
    remainingContracts: qty('remaining_contracts').notNull(),
    filledAt: timestamp('filled_at', { withTimezone: true }).notNull(),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('position_exits_fill_key').on(t.paperAccountId, t.exchangeFillId), index('position_exits_position_idx').on(t.positionId)]
);

/** The simulator's own view of each paper position (the venue's authority for reduce-only). */
export const simPositions = pgTable(
  'sim_positions',
  {
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    side: text('side'),
    contracts: qty('contracts').notNull().default('0'),
    updatedAt: updatedAt()
  },
  (t) => [primaryKey({ columns: [t.paperAccountId, t.instrumentId] }), check('sim_positions_nonnegative', sql`${t.contracts} >= 0`)]
);

/**
 * EXT-03 take-profit targets of one position (a fixed TP is one target). Immutable level ID and
 * planned share of the base quantity; requested and confirmed filled quantities are tracked
 * separately, and only confirmed fills complete a target.
 */
export const positionTargets = pgTable(
  'position_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    positionId: uuid('position_id')
      .notNull()
      .references(() => positions.id),
    levelId: text('level_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    movePct: numeric('move_pct', { precision: 10, scale: 4 }).notNull(),
    closePct: numeric('close_pct', { precision: 10, scale: 4 }).notNull(),
    triggerPrice: price('trigger_price').notNull(),
    triggerBasis: text('trigger_basis').notNull(),
    plannedContracts: qty('planned_contracts').notNull(),
    requestedContracts: qty('requested_contracts').notNull().default('0'),
    filledContracts: qty('filled_contracts').notNull().default('0'),
    status: text('status').notNull().default('PENDING'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    /**
     * ARM_PULLBACK: reaching the target arms it (persisted here, so it survives worker restarts)
     * and a later price back through the target closes its quantity. TOUCH: targets of positions
     * opened before that rule, which close when reached.
     */
    triggerRule: text('trigger_rule').notNull().default('TOUCH'),
    armedAt: timestamp('armed_at', { withTimezone: true }),
    armedPrice: price('armed_price'),
    /**
     * SOFTWARE: the price-triggered market close (existing path). EXCHANGE_LIMIT: a resting Post
     * Only closing limit at the exchange holds this target's unfilled share; the software trigger
     * skips it (migration 0039).
     */
    execution: text('execution').notNull().default('SOFTWARE'),
    /** Why the target is (back) on the software path, or the last exchange-limit event. */
    executionNote: text('execution_note'),
    /** Limit take profit state of this target (migration 0048; TARGET_LIMIT_STATES). NULL = never managed by limit TP. */
    limitState: text('limit_state'),
    limitStateAt: timestamp('limit_state_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('position_targets_level_key').on(t.positionId, t.levelId),
    check('position_targets_execution_valid', sql`${t.execution} IN ('SOFTWARE', 'EXCHANGE_LIMIT')`),
    check(
      'position_targets_limit_state_valid',
      sql`${t.limitState} IS NULL OR ${t.limitState} IN ('PLACEMENT_PENDING', 'AWAITING_POSITION_LINK', 'SUBMIT_UNCONFIRMED', 'RESTING', 'PARTIALLY_FILLED', 'FILLED', 'CROSSED', 'BELOW_MINIMUM', 'REJECTED', 'CANCELLED', 'RECOVERY_REQUIRED', 'MARKET_FALLBACK', 'UNAVAILABLE')`
    ),
    check('position_targets_trigger_rule_valid', sql`${t.triggerRule} IN ('TOUCH', 'ARM_PULLBACK')`),
    check('position_targets_status_valid', sql`${t.status} IN ('PENDING', 'REQUESTED', 'PARTIAL', 'DONE', 'CANCELLED')`),
    check('position_targets_quantities', sql`${t.plannedContracts} >= 0 AND ${t.requestedContracts} >= 0 AND ${t.filledContracts} >= 0 AND ${t.filledContracts} <= ${t.plannedContracts}`)
  ]
);

/**
 * ADX entry-permission state per analysis context (migration 0043): strategy version × execution
 * contract × timeframe, with the candle source and configuration in config_hash. Written only by the
 * ADX refresh (row lock; last_candle_open makes each closed candle count once across workers).
 */
export const adxFilterStates = pgTable(
  'adx_filter_states',
  {
    strategyVersionId: uuid('strategy_version_id')
      .notNull()
      .references(() => strategyVersions.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    interval: text('interval').notNull(),
    source: text('source').notNull(),
    configHash: text('config_hash').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    permission: text('permission').$type<'BLOCKED' | 'ALLOWED'>().notNull().default('BLOCKED'),
    confirmations: integer('confirmations').notNull().default(0),
    readiness: text('readiness').$type<'WARMING_UP' | 'READY' | 'UNAVAILABLE'>().notNull().default('WARMING_UP'),
    readinessCause: text('readiness_cause'),
    reason: text('reason').notNull().default('ADX_BELOW_ACTIVATION'),
    lastCandleOpen: timestamp('last_candle_open', { withTimezone: true }),
    lastAdx: numeric('last_adx', { precision: 12, scale: 6 }),
    lastPlusDi: numeric('last_plus_di', { precision: 12, scale: 6 }),
    lastMinusDi: numeric('last_minus_di', { precision: 12, scale: 6 }),
    lastTransitionAt: timestamp('last_transition_at', { withTimezone: true }),
    /** Recent observations (newest last, bounded): candle, ADX, state before/after, counted or why not. */
    history: jsonb('history').notNull().default([]),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.strategyVersionId, t.instrumentId, t.interval] })]
);

/**
 * Optional observation of a candidate trend-filter configuration (migration 0044), one per strategy
 * version, off by default. Editable at any time (it never affects orders): the candidate is evaluated
 * next to the version's active filter for every evaluated entry and only recorded.
 */
export const adxObservationConfigs = pgTable('adx_observation_configs', {
  strategyVersionId: uuid('strategy_version_id')
    .primaryKey()
    .references(() => strategyVersions.id),
  enabled: boolean('enabled').notNull().default(false),
  /** Candidate AdxSettings (FIXED or CONDITIONAL), validated by adxSettingsSchema. */
  candidate: jsonb('candidate').notNull(),
  updatedBy: uuid('updated_by'),
  revision: integer('revision').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

/**
 * Hypothetical decisions of the observed candidate (migration 0044). Never an order, never a trade:
 * kept apart from signal_decisions so a candidate outcome can never be read as an executed entry.
 * One row per (signal event, order block, entry kind).
 */
export const adxObservationDecisions = pgTable(
  'adx_observation_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => signalEvents.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    orderBlockId: uuid('order_block_id')
      .notNull()
      .references(() => orderBlocks.id),
    strategyVersionId: uuid('strategy_version_id')
      .notNull()
      .references(() => strategyVersions.id),
    side: text('side').$type<'LONG' | 'SHORT'>().notNull(),
    /** The active configuration's filter outcome (what really gated the entry). */
    activePass: boolean('active_pass'),
    activeReason: text('active_reason'),
    /** The active entry decision (ENTRY_APPROVED / SKIPPED + reason); an approval is not a fill. */
    activeEntryStatus: text('active_entry_status'),
    activeEntryReason: text('active_entry_reason'),
    /** The candidate's hypothetical filter outcome. */
    candidatePass: boolean('candidate_pass'),
    candidateReason: text('candidate_reason').notNull(),
    detail: jsonb('detail').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('adx_observation_decisions_unique').on(t.eventId, t.orderBlockId), index('adx_observation_decisions_version_idx').on(t.strategyVersionId, t.evaluatedAt)]
);

/* ─────────────────────── SMT divergence (migration 0050) ─────────────────────── */

/**
 * One row per SMT analysis configuration (smtConfigKey: exchange, canonical pair, timeframe and
 * parameters). Market data only: shared by every strategy version using it, no investor information.
 */
export const smtStates = pgTable('smt_states', {
  configKey: text('config_key').primaryKey(),
  config: jsonb('config').$type<SmtConfig>().notNull(),
  instrumentAId: uuid('instrument_a_id')
    .notNull()
    .references(() => instruments.id),
  instrumentBId: uuid('instrument_b_id')
    .notNull()
    .references(() => instruments.id),
  /** Null until the first synchronized candles were processed. */
  state: jsonb('state').$type<SmtState>(),
  source: text('source'),
  /** Open of the newest synchronized candle processed. */
  lastCandleOpen: timestamp('last_candle_open', { withTimezone: true }),
  /** Why processing stopped before the newest closed candle (null = up to date when last run). */
  cause: text('cause'),
  causeSymbol: text('cause_symbol'),
  blockedAt: timestamp('blocked_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt()
});

/** Divergence events. Only ever move ACTIVE → ended; detection and expiry are never rewritten. */
export const smtEvents = pgTable(
  'smt_events',
  {
    id: text('id').primaryKey(),
    configKey: text('config_key')
      .notNull()
      .references(() => smtStates.configKey),
    direction: text('direction').$type<'BEARISH' | 'BULLISH'>().notNull(),
    status: text('status').$type<SmtEventStatus>().notNull(),
    statusReason: text('status_reason'),
    detectedAt: timestamp('detected_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    event: jsonb('event').$type<SmtEvent>().notNull(),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('smt_events_one_active').on(t.configKey).where(sql`status = 'ACTIVE'`), index('smt_events_config_idx').on(t.configKey, t.detectedAt)]
);

/** OBSERVE decisions, private to their owner. Never read by order code. */
export const smtObservations = pgTable(
  'smt_observations',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => signalEvents.id),
    orderBlockId: uuid('order_block_id')
      .notNull()
      .references(() => orderBlocks.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    strategyVersionId: uuid('strategy_version_id')
      .notNull()
      .references(() => strategyVersions.id),
    side: text('side').$type<'LONG' | 'SHORT'>().notNull(),
    detail: jsonb('detail').$type<SmtGateDetail>().notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    /** Null while the signal candle was not stored yet at the decision. */
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt()
  },
  (t) => [primaryKey({ name: 'smt_observations_pk', columns: [t.eventId, t.orderBlockId] }), index('smt_observations_version_idx').on(t.strategyVersionId, t.evaluatedAt)]
);

/* ─────────────────────── Step 8: MKT-01/02 public market-data feed ─────────────────────── */

/** Per contract and source: the feed's current health. Survives feed-process restarts. */
export const marketFeedStatus = pgTable(
  'market_feed_status',
  {
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    source: text('source').notNull(),
    exchangeSymbol: text('exchange_symbol').notNull(),
    state: text('state').notNull().default('STARTING'),
    stateSince: timestamp('state_since', { withTimezone: true }).notNull().defaultNow(),
    /** Newest written quote, in the local clock domain. */
    lastQuoteAt: timestamp('last_quote_at', { withTimezone: true }),
    /** The exchange's own timestamp of that quote (repeat detection). */
    lastExchangeTime: timestamp('last_exchange_time', { withTimezone: true }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    /** Newest closed bar open synced, per interval: {"5": iso, "15": iso}. */
    lastCandleOpen: jsonb('last_candle_open'),
    /** Closed-candle sync outcome per interval: {"5": {lastAttemptAt, lastSuccessAt, lastError, lastErrorAt}}. */
    candleSync: jsonb('candle_sync'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    lastError: text('last_error'),
    clockOffsetMs: integer('clock_offset_ms'),
    /** Channel of the newest written quote (WS, REST_FALLBACK, REST_POLL). */
    quoteChannel: text('quote_channel'),
    /** Local receipt time of the newest WebSocket ticker for this contract (repeats included). */
    lastStreamAt: timestamp('last_stream_at', { withTimezone: true }),
    contractCheck: jsonb('contract_check'),
    contractCheckedAt: timestamp('contract_checked_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    primaryKey({ columns: [t.instrumentId, t.source] }),
    check('market_feed_status_state_valid', sql`${t.state} IN ('STARTING', 'HEALTHY', 'STALE', 'DOWN', 'CLOCK_SKEW', 'SYMBOL_UNAVAILABLE')`)
  ]
);

/** Append-only feed history: state changes, gaps, backfills, revisions, unverifiable windows. */
export const marketFeedEvents = pgTable(
  'market_feed_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    source: text('source').notNull(),
    kind: text('kind').notNull(),
    message: text('message').notNull(),
    detail: jsonb('detail').notNull().default({}),
    windowFrom: timestamp('window_from', { withTimezone: true }),
    windowTo: timestamp('window_to', { withTimezone: true }),
    createdAt: createdAt()
  },
  (t) => [index('market_feed_events_created_idx').on(t.createdAt), index('market_feed_events_instrument_idx').on(t.instrumentId, t.createdAt)]
);

/* ───────────────────────── Step 9: settled funding (REP-02) ───────────────────────── */

/** Settled funding rates per contract (public history or fixture). A predicted rate is never stored here. */
export const fundingRates = pgTable(
  'funding_rates',
  {
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    settledAt: timestamp('settled_at', { withTimezone: true }).notNull(),
    rate: numeric('rate', { precision: 18, scale: 10 }).notNull(),
    source: text('source').notNull(),
    createdAt: createdAt()
  },
  (t) => [primaryKey({ columns: [t.instrumentId, t.settledAt] })]
);

/** Simulated funding booked to a paper position at one settlement. Once per position and settlement. */
export const paperFunding = pgTable(
  'paper_funding',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    positionId: uuid('position_id')
      .notNull()
      .references(() => positions.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    settledAt: timestamp('settled_at', { withTimezone: true }).notNull(),
    rate: numeric('rate', { precision: 18, scale: 10 }).notNull(),
    contracts: qty('contracts').notNull(),
    markPrice: price('mark_price').notNull(),
    notional: money('notional').notNull(),
    /** Paid is negative, received positive (REP-02). */
    amount: money('amount').notNull(),
    source: text('source').notNull(),
    createdAt: createdAt()
  },
  (t) => [uniqueIndex('paper_funding_once').on(t.positionId, t.settledAt), index('paper_funding_owner_idx').on(t.ownerId, t.settledAt)]
);

/* ───────────────────────── Step 10: operations (OPS) ───────────────────────── */

/** Liveness of background services (worker, market feed). One row per service instance. */
export const serviceHeartbeats = pgTable(
  'service_heartbeats',
  {
    service: text('service').notNull(),
    instance: text('instance').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    detail: jsonb('detail').notNull().default({}),
    stoppedAt: timestamp('stopped_at', { withTimezone: true })
  },
  (t) => [primaryKey({ columns: [t.service, t.instance] })]
);

/* ───────────────────────── Step 12: live pilot scope (OPS-02) ───────────────────────── */

/**
 * The live pilot allowlist: one investor, one MEXC account (reference only, never credentials),
 * one contract, operator-approved limits. At most one pilot is open at a time; adds and automatic
 * reversals are off by constraint.
 */
export const livePilots = pgTable(
  'live_pilots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status').notNull().default('DRAFT'),
    investorId: uuid('investor_id')
      .notNull()
      .references(() => users.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    /** Human reference for the verified MEXC account (e.g. UID suffix). Never a key. */
    exchangeAccountRef: text('exchange_account_ref').notNull(),
    maxOrderContracts: numeric('max_order_contracts', { precision: 28, scale: 12 }).notNull(),
    maxOrderNotionalUsdt: numeric('max_order_notional_usdt', { precision: 28, scale: 8 }).notNull(),
    maxLeverage: integer('max_leverage').notNull(),
    maxExposureUsdt: numeric('max_exposure_usdt', { precision: 28, scale: 8 }).notNull(),
    allowAdds: boolean('allow_adds').notNull().default(false),
    allowReversal: boolean('allow_reversal').notNull().default(false),
    /** Recorded pre-pilot checks: { CHECK_ID: { passed, evidence, by, at } }. */
    checks: jsonb('checks').notNull().default({}),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    investorActivatedAt: timestamp('investor_activated_at', { withTimezone: true }),
    entriesHalted: boolean('entries_halted').notNull().default(false),
    haltReason: text('halt_reason'),
    haltedAt: timestamp('halted_at', { withTimezone: true }),
    revision: integer('revision').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true })
  },
  (t) => [
    check('live_pilots_status_valid', sql`${t.status} IN ('DRAFT', 'APPROVED', 'ACTIVE', 'ENDED')`),
    check('live_pilots_no_adds_or_reversal', sql`${t.allowAdds} = false AND ${t.allowReversal} = false`),
    check('live_pilots_limits_positive', sql`${t.maxOrderContracts} > 0 AND ${t.maxOrderNotionalUsdt} > 0 AND ${t.maxExposureUsdt} > 0 AND ${t.maxLeverage} BETWEEN 1 AND 20`),
    uniqueIndex('live_pilots_one_open').on(sql`(true)`).where(sql`${t.status} <> 'ENDED'`)
  ]
);

/* ───────────────────────── Live mode: exchange connections and the platform switch ───────────────────────── */

/**
 * OPS-01 one MEXC Futures connection per investor. The API key and secret are sealed with
 * AES-256-GCM (DATA_ENCRYPTION_KEY) and are only opened on the server to sign requests; no API
 * returns them. Live opening orders need: VERIFIED (read checks passed), approved by an
 * administrator with limits, activated by the investor (default Off), and not halted.
 */
export const exchangeConnections = pgTable(
  'exchange_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    /** MEXC or BITUNIX. Rows from before Bitunix keep the default MEXC. */
    exchange: text('exchange').notNull().default('MEXC'),
    /** Non-secret account reference (e.g. UID suffix). */
    accountRef: text('account_ref').notNull(),
    apiKeySealed: text('api_key_sealed').notNull(),
    secretSealed: text('secret_sealed').notNull(),
    /** Last 4 characters of the API key, for display only. */
    keyFingerprint: text('key_fingerprint').notNull(),
    status: text('status').notNull().default('PENDING'),
    /** Result of the read-only verification: position mode, balances, open positions, errors. */
    verification: jsonb('verification').notNull().default({}),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    positionMode: text('position_mode'),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    maxOrderContracts: numeric('max_order_contracts', { precision: 28, scale: 12 }),
    maxOrderNotionalUsdt: numeric('max_order_notional_usdt', { precision: 28, scale: 8 }),
    maxLeverage: integer('max_leverage'),
    maxExposureUsdt: numeric('max_exposure_usdt', { precision: 28, scale: 8 }),
    /** Investor activation of Live trading. Default Off. */
    liveEnabled: boolean('live_enabled').notNull().default(false),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    entriesHalted: boolean('entries_halted').notNull().default(false),
    haltReason: text('halt_reason'),
    haltedAt: timestamp('halted_at', { withTimezone: true }),
    /** Who halted: OPERATOR (admin), INVESTOR, or SYSTEM (Live guard / sync). Null when not halted. */
    haltOrigin: text('halt_origin'),
    /** The order (client order ID) or drift that caused a SYSTEM halt. */
    haltRef: text('halt_ref'),
    /**
     * AUTO: a temporary automatic block that the worker lifts once a reconciliation confirms recovery
     * (order resolved, positions protected, no drift, a successful sync after the halt). MANUAL: an
     * intentional or unresolved halt that only an administrator resumes.
     */
    haltRecovery: text('halt_recovery'),
    /** Latest recovery evaluation: what is still unresolved, or why the halt stays manual. */
    haltRecoveryNote: text('halt_recovery_note'),
    haltCheckedAt: timestamp('halt_checked_at', { withTimezone: true }),
    /** The most recent ended halt: { origin, reason, ref, haltedAt, resumedAt, resumedBy: AUTO|OPERATOR, note }. */
    lastHalt: jsonb('last_halt').notNull().default({}),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastSyncError: text('last_sync_error'),
    /** Last sync that completed every MEXC query (lastSyncAt also moves on a failed attempt). */
    lastSyncOkAt: timestamp('last_sync_ok_at', { withTimezone: true }),
    /** Held by the running private sync (one run per account); expires if a run dies. */
    syncLeaseUntil: timestamp('sync_lease_until', { withTimezone: true }),
    /** Differences between MEXC and TrendPilot found by the private sync (OPS-03). */
    drift: jsonb('drift').notNull().default([]),
    /**
     * Bitunix (read-only sync): the account as last reconciled — USDT balance (REST snapshot or a
     * newer balance push), position mode, pending orders, pending TP/SL, history watermark. `{}`
     * for MEXC rows, whose account lives in paper_accounts (mode LIVE).
     */
    accountState: jsonb('account_state').notNull().default({}),
    /** Bitunix private WebSocket health (auth, connected, last message, reconnects). Separate from the public feed. */
    streamState: jsonb('stream_state').notNull().default({}),
    /**
     * Lighter only (Step 4): the account the API key signs for. Lighter has no API "key" string to
     * fingerprint: `apiKeySealed` holds the sealed API PRIVATE key, `secretSealed` a sealed marker.
     * Environment, account index and API key index are not secret and are queryable so one Lighter
     * account can never be attached to two investors.
     */
    venueEnvironment: text('venue_environment'),
    venueAccountIndex: bigint('venue_account_index', { mode: 'number' }),
    venueApiKeyIndex: integer('venue_api_key_index'),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    // One connection per investor AND exchange: a Bitunix key sits next to the MEXC key.
    uniqueIndex('exchange_connections_owner_exchange_key').on(t.ownerId, t.exchange),
    check('exchange_connections_exchange_valid', sql`${t.exchange} IN ('MEXC', 'BITUNIX', 'LIGHTER')`),
    check(
      'exchange_connections_lighter_identity',
      sql`${t.exchange} <> 'LIGHTER' OR (${t.venueEnvironment} IN ('MAINNET', 'TESTNET') AND ${t.venueAccountIndex} >= 0 AND ${t.venueApiKeyIndex} BETWEEN 4 AND 254)`
    ),
    // One investor per Lighter account (any API key of it). Only a VERIFIED connection (its key proven
    // to be the account's registered key) holds the account, so nobody can squat an index they typed.
    uniqueIndex('exchange_connections_lighter_account_key')
      .on(t.venueEnvironment, t.venueAccountIndex)
      .where(sql`${t.exchange} = 'LIGHTER' AND ${t.status} = 'VERIFIED'`),
    check('exchange_connections_status_valid', sql`${t.status} IN ('PENDING', 'VERIFIED', 'FAILED', 'REVOKED')`),
    check('exchange_connections_position_mode_valid', sql`${t.positionMode} IS NULL OR ${t.positionMode} IN ('ONE_WAY', 'HEDGE')`),
    check(
      'exchange_connections_limits_valid',
      sql`(${t.approvedAt} IS NULL) OR (${t.maxOrderContracts} > 0 AND ${t.maxOrderNotionalUsdt} > 0 AND ${t.maxExposureUsdt} >= ${t.maxOrderNotionalUsdt} AND ${t.maxLeverage} BETWEEN 1 AND 125)`
    ),
    check('exchange_connections_halt_origin_valid', sql`${t.haltOrigin} IS NULL OR ${t.haltOrigin} IN ('OPERATOR', 'INVESTOR', 'SYSTEM')`),
    check('exchange_connections_halt_recovery_valid', sql`${t.haltRecovery} IS NULL OR ${t.haltRecovery} IN ('AUTO', 'MANUAL')`),
    check('exchange_connections_activation_needs_approval', sql`${t.liveEnabled} = false OR (${t.approvedAt} IS NOT NULL AND ${t.status} = 'VERIFIED')`)
  ]
);

/**
 * The platform Live switch (single row, id = 1). Default Off. `entries_halted` stops every new
 * Live entry at once while protection and closes keep running. `capability_evidence` holds the
 * operator's record for each MEXC order capability (VERIFIED with evidence, or PILOT_ACCEPTED for
 * the supervised first trades).
 */
export const liveControl = pgTable(
  'live_control',
  {
    id: integer('id').primaryKey().default(1),
    liveEnabled: boolean('live_enabled').notNull().default(false),
    entriesHalted: boolean('entries_halted').notNull().default(false),
    haltReason: text('halt_reason'),
    haltedAt: timestamp('halted_at', { withTimezone: true }),
    capabilityEvidence: jsonb('capability_evidence').notNull().default({}),
    note: text('note'),
    updatedBy: uuid('updated_by').references(() => users.id),
    revision: integer('revision').notNull().default(1),
    updatedAt: updatedAt()
  },
  (t) => [check('live_control_singleton', sql`${t.id} = 1`)]
);

/* ───────────────────────── Bitunix Step 2: read-only account mirror ───────────────────────── */

/**
 * An exchange position as the exchange reports it, per exchange connection (investor + exchange).
 * Keyed by the exchange's own position ID, so a symbol's LONG and SHORT legs are separate rows.
 * Not a TrendPilot position (that is `positions`, tied to an account and mode): Paper and the MEXC
 * Live account never read this table. Quantities and prices are unscaled numerics (exact
 * decimals as reported); IDs are text.
 *
 * status: OPEN; CLOSED only once the exchange's position history confirms the close; DETACHED when
 * the investor replaced the API key (the old account is no longer read, so nothing is claimed).
 * close_check PENDING: the exchange no longer lists it (or pushed a close) and history has not
 * confirmed it yet; the row stays OPEN.
 */
export const exchangePositions = pgTable(
  'exchange_positions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => exchangeConnections.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    exchange: text('exchange').notNull(),
    exchangePositionId: text('exchange_position_id').notNull(),
    symbol: text('symbol').notNull(),
    side: text('side').notNull(),
    positionMode: text('position_mode'),
    marginMode: text('margin_mode'),
    leverage: integer('leverage'),
    qty: numeric('qty').notNull(),
    maxQty: numeric('max_qty'),
    avgOpenPrice: numeric('avg_open_price'),
    liqPrice: numeric('liq_price'),
    margin: numeric('margin'),
    unrealizedPnl: numeric('unrealized_pnl'),
    realizedPnl: numeric('realized_pnl'),
    /** Cumulative fee / funding the exchange shows on the OPEN position (not a settlement). */
    reportedFee: numeric('reported_fee'),
    reportedFunding: numeric('reported_funding'),
    status: text('status').notNull().default('OPEN'),
    closeCheck: text('close_check').notNull().default('NONE'),
    closeCheckSince: timestamp('close_check_since', { withTimezone: true }),
    closeCheckReason: text('close_check_reason'),
    closePrice: numeric('close_price'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** Settlement as the exchange's position history reports it; null = not reported (unknown). */
    settledFee: numeric('settled_fee'),
    settledFunding: numeric('settled_funding'),
    settledRealizedPnl: numeric('settled_realized_pnl'),
    /** TRENDPILOT when opened by a TrendPilot order; EXCHANGE otherwise (all Bitunix positions in Step 2). */
    origin: text('origin').notNull().default('EXCHANGE'),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    /** Exchange time of the state this row holds; older reports never overwrite it. */
    exchangeUpdatedAt: timestamp('exchange_updated_at', { withTimezone: true }),
    lastSource: text('last_source'),
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('exchange_positions_connection_position_key').on(t.connectionId, t.exchangePositionId),
    index('exchange_positions_owner_idx').on(t.ownerId, t.status),
    check('exchange_positions_side_valid', sql`${t.side} IN ('LONG', 'SHORT')`),
    check('exchange_positions_status_valid', sql`${t.status} IN ('OPEN', 'CLOSED', 'DETACHED')`),
    check('exchange_positions_close_check_valid', sql`${t.closeCheck} IN ('NONE', 'PENDING')`),
    check('exchange_positions_origin_valid', sql`${t.origin} IN ('EXCHANGE', 'TRENDPILOT')`),
    check('exchange_positions_qty_nonneg', sql`${t.qty} >= 0`)
  ]
);

/**
 * Exchange-reported account activity per connection, append-only and deduplicated on
 * (connection, dedup_key): position opened / increased / reduced / close suspected / closed,
 * orders, fills, TP/SL lifecycle (a TPSL_TRIGGERED row carries detail.execution until fills confirm
 * it). `origin` separates exchange-originated activity from TrendPilot's; `source` says how it was
 * learned (REST snapshot, WS push, HISTORY read).
 */
export const exchangeAccountEvents = pgTable(
  'exchange_account_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => exchangeConnections.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    exchange: text('exchange').notNull(),
    kind: text('kind').notNull(),
    dedupKey: text('dedup_key').notNull(),
    origin: text('origin').notNull(),
    source: text('source').notNull(),
    exchangePositionId: text('exchange_position_id'),
    exchangeOrderId: text('exchange_order_id'),
    symbol: text('symbol'),
    side: text('side'),
    qtyBefore: numeric('qty_before'),
    qtyAfter: numeric('qty_after'),
    businessTime: timestamp('business_time', { withTimezone: true }),
    detail: jsonb('detail').notNull().default({}),
    createdAt: createdAt()
  },
  (t) => [
    uniqueIndex('exchange_account_events_dedup_key').on(t.connectionId, t.dedupKey),
    index('exchange_account_events_connection_idx').on(t.connectionId, t.createdAt),
    check('exchange_account_events_origin_valid', sql`${t.origin} IN ('EXCHANGE', 'TRENDPILOT')`),
    check('exchange_account_events_source_valid', sql`${t.source} IN ('REST', 'WS', 'HISTORY')`)
  ]
);

/* ───────────────────────── Lighter private execution state (Lighter plan Step 4) ───────────────────────── */

/**
 * Lighter `clientOrderIndex` (uint48, unique across all markets of an account). One database
 * sequence for every Lighter account: an index is never reused, across processes and restarts.
 */
export const lighterClientOrderIndexSeq = pgSequence('lighter_client_order_index_seq', { startWith: 1000, increment: 1, minValue: 1, maxValue: 281474976710655 });

/**
 * Nonce stream of one Lighter API key (nonces are per account index AND API key index). Every
 * signed transaction is sent by the holder of this row's lease, in nonce order, so workers sharing
 * the key never race. `next_nonce` null = unknown: read `nextNonce` from Lighter before signing.
 */
export const lighterNonces = pgTable(
  'lighter_nonces',
  {
    environment: text('environment').notNull(),
    accountIndex: bigint('account_index', { mode: 'number' }).notNull(),
    apiKeyIndex: integer('api_key_index').notNull(),
    nextNonce: bigint('next_nonce', { mode: 'number' }),
    leaseOwner: text('lease_owner'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
    updatedAt: updatedAt()
  },
  (t) => [primaryKey({ columns: [t.environment, t.accountIndex, t.apiKeyIndex] }), check('lighter_nonces_next_valid', sql`${t.nextNonce} IS NULL OR ${t.nextNonce} >= 0`)]
);

/**
 * One signed Lighter transaction per TrendPilot order action, persisted BEFORE signing. Its nonce,
 * client order indexes and transaction hash never change once recorded, so an uncertain outcome is
 * reconciled (transaction status, next nonce, orders) and resent only with the SAME nonce — never
 * re-signed with a new one. The signed payload itself is never stored.
 */
export const lighterTxs = pgTable(
  'lighter_txs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => exchangeConnections.id),
    environment: text('environment').notNull(),
    accountIndex: bigint('account_index', { mode: 'number' }).notNull(),
    apiKeyIndex: integer('api_key_index').notNull(),
    /** TrendPilot's order ID for this action (the intent's client order ID, or a stop-resize ID). */
    clientOrderId: text('client_order_id').notNull(),
    purpose: text('purpose').notNull(),
    marketId: integer('market_id').notNull(),
    clientOrderIndex: bigint('client_order_index', { mode: 'number' }).notNull(),
    /** OPEN_WITH_STOP: the linked reduce-only stop's index. */
    stopClientOrderIndex: bigint('stop_client_order_index', { mode: 'number' }),
    nonce: bigint('nonce', { mode: 'number' }),
    txType: integer('tx_type').notNull(),
    txHash: text('tx_hash'),
    state: text('state').notNull().default('PREPARED'),
    /** The order fields as integers (no signature, no key). */
    request: jsonb('request').notNull(),
    /** Last Lighter answer (code, message, tx status) and reconciliation notes. */
    response: jsonb('response').notNull().default({}),
    attempts: integer('attempts').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('lighter_txs_client_order_id_key').on(t.connectionId, t.clientOrderId),
    // A new order's index is never reused; a STOP_RESIZE (ModifyOrder) targets the stop's existing index.
    uniqueIndex('lighter_txs_client_order_index_key').on(t.environment, t.accountIndex, t.clientOrderIndex).where(sql`${t.purpose} <> 'STOP_RESIZE'`),
    index('lighter_txs_key_state_idx').on(t.environment, t.accountIndex, t.apiKeyIndex, t.state),
    check('lighter_txs_purpose_valid', sql`${t.purpose} IN ('OPEN_WITH_STOP', 'CLOSE', 'STOP_RESIZE')`),
    check('lighter_txs_state_valid', sql`${t.state} IN ('PREPARED', 'SENDING', 'ACCEPTED', 'API_REJECTED', 'EXECUTED', 'FAILED', 'UNKNOWN')`),
    check('lighter_txs_client_order_index_valid', sql`${t.clientOrderIndex} BETWEEN 1 AND 281474976710655`)
  ]
);

/* ───────────────────────── Admin → Common Exit Definition, in-app notifications ───────────────────────── */

/** Published revisions of the admin's Common Exit Definition. Append-only; the highest version is current. */
export const commonExitDefinitions = pgTable(
  'common_exit_definitions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    version: integer('version').notNull(),
    /** takeProfitLong, takeProfitShort, trailingLong, trailingShort (commonExitDefinitionSchema). */
    plan: jsonb('plan').notNull(),
    /** [{ field, before, after }] against the previous version. */
    changes: jsonb('changes').notNull(),
    scope: text('scope').notNull(),
    note: text('note'),
    /** EXISTING_POSITIONS: per-position outcome (applied, skipped with reason). */
    applyResult: jsonb('apply_result'),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('common_exit_definitions_version_key').on(t.version),
    check('common_exit_definitions_scope_valid', sql`${t.scope} IN ('FUTURE_ENTRIES', 'EXISTING_POSITIONS')`),
    check('common_exit_definitions_version_positive', sql`${t.version} > 0`)
  ]
);

/**
 * Admin → Common Exit Definition, pair-specific overrides (migration 0046): append-only revisions per
 * (exchange, symbol) — the instruments' unique contract key. The latest revision of a pair decides:
 * enabled → its plan, otherwise the global definition. plan is kept (for review) when disabled.
 */
export const commonExitPairOverrides = pgTable(
  'common_exit_pair_overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    exchange: text('exchange').notNull(),
    symbol: text('symbol').notNull(),
    version: integer('version').notNull(),
    enabled: boolean('enabled').notNull(),
    /** commonExitDefinitionSchema; required when enabled. */
    plan: jsonb('plan'),
    changes: jsonb('changes').notNull(),
    scope: text('scope').notNull(),
    note: text('note'),
    applyResult: jsonb('apply_result'),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('common_exit_pair_overrides_pair_version_key').on(t.exchange, t.symbol, t.version),
    foreignKey({ name: 'common_exit_pair_overrides_instrument_fk', columns: [t.exchange, t.symbol], foreignColumns: [instruments.exchange, instruments.symbol] }),
    check('common_exit_pair_overrides_version_positive', sql`${t.version} > 0`),
    check('common_exit_pair_overrides_scope_valid', sql`${t.scope} IN ('FUTURE_ENTRIES', 'EXISTING_POSITIONS')`),
    check('common_exit_pair_overrides_plan_when_enabled', sql`NOT ${t.enabled} OR ${t.plan} IS NOT NULL`)
  ]
);

/** In-app notifications shown to a signed-in user (e.g. an admin exit rule change that affects them). */
export const userNotifications = pgTable(
  'user_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    data: jsonb('data'),
    dedupeKey: text('dedupe_key'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [index('user_notifications_user_idx').on(t.userId, t.createdAt), uniqueIndex('user_notifications_dedupe_key').on(t.userId, t.dedupeKey).where(sql`${t.dedupeKey} IS NOT NULL`)]
);

/* ─────────────────────── Maker execution (migration 0039) ─────────────────────── */

/**
 * Maker-first execution of one OPEN intent: the persisted state machine the `entry.maker` job
 * advances (Post Only limit → cancel → bounded market fallback). The intent stays SUBMITTING (one
 * unresolved operation per scope) until this reaches COMPLETE and the confirmed fills are booked.
 * Everything a restart needs is here: deadline, reference price, quantities and the child orders
 * (venue_orders).
 */
export const entryExecutions = pgTable(
  'entry_executions',
  {
    intentId: uuid('intent_id')
      .primaryKey()
      .references(() => orderIntents.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    side: text('side').notNull(),
    phase: text('phase').notNull().default('PREPARING'),
    /** Pending cancel purpose: REPRICE (replace inside the wait), FALLBACK (deadline) or ABANDON. */
    cancelPurpose: text('cancel_purpose'),
    /** Settings in force (copied from the intent snapshot). */
    settings: jsonb('settings').notNull(),
    /** Reference price at the initial decision (Long: best ask; Short: best bid); never reset. */
    referencePrice: price('reference_price'),
    referenceBook: jsonb('reference_book'),
    referenceAt: timestamp('reference_at', { withTimezone: true }),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    requestedContracts: qty('requested_contracts').notNull(),
    limitFilledContracts: qty('limit_filled_contracts').notNull().default('0'),
    fallbackContracts: qty('fallback_contracts').notNull().default('0'),
    fallbackFilledContracts: qty('fallback_filled_contracts').notNull().default('0'),
    skippedContracts: qty('skipped_contracts').notNull().default('0'),
    skipReason: text('skip_reason'),
    /** Interruption requested from outside the job (opposite signal, …); acted on at the next step. */
    abandonReason: text('abandon_reason'),
    fallbackCheck: jsonb('fallback_check'),
    postOnlyRejections: integer('post_only_rejections').notNull().default(0),
    repriceAttempts: integer('reprice_attempts').notNull().default(0),
    bookAttempts: integer('book_attempts').notNull().default(0),
    /** Monotonic step counter: compare-and-set guard for state transitions. */
    stepSeq: integer('step_seq').notNull().default(0),
    /** Bounded counters between steps (leg / protection visibility after a fill, book read errors). */
    monitor: jsonb('monitor').notNull().default({}),
    note: text('note'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    index('entry_executions_owner_idx').on(t.ownerId, t.createdAt),
    check('entry_executions_phase_valid', sql`${t.phase} IN ('PREPARING', 'LIMIT_WORKING', 'CANCEL_PENDING', 'FALLBACK_PENDING', 'FALLBACK_SUBMITTED', 'FINALIZING', 'COMPLETE')`),
    check('entry_executions_cancel_purpose_valid', sql`${t.cancelPurpose} IS NULL OR ${t.cancelPurpose} IN ('REPRICE', 'FALLBACK', 'ABANDON')`),
    check('entry_executions_side_valid', sql`${t.side} IN ('LONG', 'SHORT')`)
  ]
);

/**
 * Every child order a maker execution sends (entry limits, the entry market fallback, take-profit
 * limits), each with its own client ID. Inserted BEFORE the request is sent: a retry finds the row
 * and looks the order up by that client ID instead of sending again. Unique indexes make a duplicate
 * fallback or a duplicate live leg for one target impossible, whichever worker runs.
 */
export const venueOrders = pgTable(
  'venue_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id),
    paperAccountId: uuid('paper_account_id')
      .notNull()
      .references(() => paperAccounts.id),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id),
    /** OPEN intent (entry orders). */
    intentId: uuid('intent_id').references(() => orderIntents.id),
    /** Position (take-profit orders). */
    positionId: uuid('position_id').references(() => positions.id),
    targetLevelId: text('target_level_id'),
    purpose: text('purpose').notNull(),
    /** Position side the order belongs to (it trades BUY/SELL per the exchange mapping). */
    side: text('side').notNull(),
    action: text('action').notNull(),
    orderType: text('order_type').notNull(),
    postOnly: boolean('post_only').notNull().default(false),
    clientOrderId: text('client_order_id').notNull(),
    exchangeOrderId: text('exchange_order_id'),
    price: price('price'),
    requestedContracts: qty('requested_contracts').notNull(),
    filledContracts: qty('filled_contracts').notNull().default('0'),
    avgFillPrice: price('avg_fill_price'),
    /** Exchange-reported fee total; null = not reported (never estimated). */
    fee: money('fee'),
    makerContracts: qty('maker_contracts').notNull().default('0'),
    takerContracts: qty('taker_contracts').notNull().default('0'),
    unknownLiquidityContracts: qty('unknown_liquidity_contracts').notNull().default('0'),
    status: text('status').notNull().default('PENDING_SUBMIT'),
    /** Last exchange status seen (REST or private push). */
    exchangeStatus: text('exchange_status'),
    reason: text('reason'),
    /** Sanitized request / response evidence (no key, signature or secret). */
    request: jsonb('request'),
    response: jsonb('response'),
    reference: jsonb('reference'),
    cancelRequests: integer('cancel_requests').notNull().default(0),
    statusChecks: integer('status_checks').notNull().default(0),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    finalAt: timestamp('final_at', { withTimezone: true }),
    /** Last read of this order from the exchange (migration 0048). */
    lastReconciledAt: timestamp('last_reconciled_at', { withTimezone: true }),
    /** Order-block revision the position was opened with (target configuration version). */
    configRevision: integer('config_revision'),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (t) => [
    uniqueIndex('venue_orders_client_order_key').on(t.clientOrderId),
    index('venue_orders_intent_idx').on(t.intentId),
    index('venue_orders_position_idx').on(t.positionId),
    // One entry fallback per intent, ever.
    uniqueIndex('venue_orders_one_fallback_per_intent').on(t.intentId).where(sql`${t.purpose} = 'ENTRY_MARKET_FALLBACK'`),
    // At most one live entry limit per intent.
    uniqueIndex('venue_orders_one_live_entry_limit').on(t.intentId).where(sql`${t.purpose} = 'ENTRY_LIMIT' AND ${t.status} IN ('PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING')`),
    // At most one live take-profit order per target leg.
    uniqueIndex('venue_orders_one_live_tp_leg').on(t.positionId, t.targetLevelId).where(sql`${t.purpose} = 'TP_LIMIT' AND ${t.status} IN ('PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING')`),
    check('venue_orders_purpose_valid', sql`${t.purpose} IN ('ENTRY_LIMIT', 'ENTRY_MARKET_FALLBACK', 'TP_LIMIT')`),
    check('venue_orders_status_valid', sql`${t.status} IN ('PENDING_SUBMIT', 'SUBMIT_UNCERTAIN', 'OPEN', 'PARTIALLY_FILLED', 'CANCEL_PENDING', 'CANCELED', 'FILLED', 'REJECTED', 'NOT_AT_VENUE')`),
    check('venue_orders_kind_valid', sql`${t.side} IN ('LONG', 'SHORT') AND ${t.action} IN ('OPEN', 'CLOSE') AND ${t.orderType} IN ('LIMIT', 'MARKET')`),
    check('venue_orders_links', sql`(${t.purpose} LIKE 'ENTRY_%' AND ${t.intentId} IS NOT NULL) OR (${t.purpose} = 'TP_LIMIT' AND ${t.positionId} IS NOT NULL AND ${t.targetLevelId} IS NOT NULL)`),
    check('venue_orders_quantities', sql`${t.requestedContracts} > 0 AND ${t.filledContracts} >= 0`)
  ]
);
