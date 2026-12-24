import { sqliteTable, text, integer, real, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

export const accounts = sqliteTable('accounts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  source: text('source').notNull(),
  currency: text('currency').notNull(),
  currentBalance: real('current_balance'),
  lastUpdated: text('last_updated'),
  /** Shared account (e.g. a co-owned household ZKB account). */
  isJoint: integer('is_joint', { mode: 'boolean' }).default(false),
  /** Fraction of this account's spending that is personal (0.5 on the joint account). */
  personalShare: real('personal_share').default(1.0),
});

export const transactions = sqliteTable('transactions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  accountId: integer('account_id').references(() => accounts.id),
  source: text('source').notNull(),
  date: text('date').notNull(),
  description: text('description').notNull(),
  merchant: text('merchant'),
  amount: real('amount').notNull(),
  currency: text('currency').notNull(),
  amountChf: real('amount_chf'),
  foreignCurrency: text('foreign_currency'),
  foreignAmount: real('foreign_amount'),
  category: text('category'),
  categoryConfidence: real('category_confidence'),
  categorySource: text('category_source'),
  transactionType: text('transaction_type'),
  rawType: text('raw_type'),
  cardNumber: text('card_number'),
  location: text('location'),
  isDuplicate: integer('is_duplicate', { mode: 'boolean' }).default(false),
  isWorkRelated: integer('is_work_related', { mode: 'boolean' }).default(false),
  importBatchId: text('import_batch_id'),
  /** ZKB mortgage contract number parsed from an interest-payment booking line. */
  mortgageAccount: text('mortgage_account'),
  /** Accrual smoothing: first month (YYYY-MM) a lumpy bill covers. */
  spreadStart: text('spread_start'),
  /** Accrual smoothing: number of months the bill is spread across. */
  spreadMonths: integer('spread_months'),
  /** Personal share of a shared bill paid from a personal account; overrides the account's share. */
  personalShare: real('personal_share'),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
}, (table) => [
  index('idx_transactions_date').on(table.date),
  index('idx_transactions_category').on(table.category),
  index('idx_transactions_source').on(table.source),
  index('idx_transactions_account_id').on(table.accountId),
  index('idx_transactions_merchant').on(table.merchant),
  index('idx_transactions_type').on(table.transactionType),
  index('idx_transactions_currency').on(table.currency),
  index('idx_transactions_import_batch').on(table.importBatchId),
  index('idx_transactions_date_category').on(table.date, table.category),
  index('idx_transactions_date_source').on(table.date, table.source),
  index('idx_transactions_dedup').on(table.date, table.amount, table.description),
  index('idx_transactions_mortgage_account').on(table.mortgageAccount),
]);

export const holdings = sqliteTable('holdings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  securityName: text('security_name').notNull(),
  isin: text('isin'),
  assetClass: text('asset_class'),
  currency: text('currency').notNull(),
  quantity: real('quantity'),
  averagePrice: real('average_price'),
  marketPrice: real('market_price'),
  priceDate: text('price_date'),
  valuationOriginal: real('valuation_original'),
  exchangeRate: real('exchange_rate'),
  valuationChf: real('valuation_chf'),
  portfolioPercentage: real('portfolio_percentage'),
  snapshotDate: text('snapshot_date').notNull(),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
});

export const portfolioSnapshots = sqliteTable('portfolio_snapshots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  snapshotDate: text('snapshot_date').notNull(),
  totalValueChf: real('total_value_chf'),
  absolutePerformance: real('absolute_performance'),
  performanceMwr: real('performance_mwr'),
  netNewMonies: real('net_new_monies'),
  variationAssets: real('variation_assets'),
  kind: text('kind').default('live'), // 'live' | 'reconstructed' | 'partial'
});

export const mortgage = sqliteTable('mortgage', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  propertyName: text('property_name'),
  propertyValue: real('property_value'),
  purchasePrice: real('purchase_price'),
  tranche: integer('tranche'),
  principal: real('principal').notNull(),
  interestRate: real('interest_rate').notNull(),
  rateType: text('rate_type'),
  fixedRateEndDate: text('fixed_rate_end_date'),
  startDate: text('start_date').notNull(),
  monthlyInterest: real('monthly_interest'),
  ownershipShare: real('ownership_share').default(1.0),
  /**
   * ZKB mortgage contract number. Interest is billed per contract rather than
   * per tranche, and one contract can span several tranches — so this is what
   * an incoming interest payment can actually be matched against.
   */
  accountNumber: text('account_number'),
});

export const amortizationLog = sqliteTable('amortization_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mortgageId: integer('mortgage_id').references(() => mortgage.id),
  date: text('date').notNull(),
  amount: real('amount').notNull(),
  type: text('type').notNull(),
  notes: text('notes'),
});

export const pillar3a = sqliteTable('pillar_3a', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  provider: text('provider').notNull(),
  accountNumber: text('account_number'),
  strategy: text('strategy'),
  currentBalance: real('current_balance'),
  linkedToMortgage: integer('linked_to_mortgage', { mode: 'boolean' }).default(false),
  linkedMortgageId: integer('linked_mortgage_id').references(() => mortgage.id),
  lastUpdated: text('last_updated'),
  annualContribution: real('annual_contribution').default(0),
  ytdContribution: real('ytd_contribution').default(0),
  isExcluded: integer('is_excluded', { mode: 'boolean' }).default(false),
});

export const pillar3aContributions = sqliteTable('pillar_3a_contributions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  accountId: integer('account_id').references(() => pillar3a.id).notNull(),
  date: text('date').notNull(),
  amount: real('amount').notNull(),
  mortgageTrancheId: integer('mortgage_tranche_id').references(() => mortgage.id),
  notes: text('notes'),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
});

export const cryptoWallets = sqliteTable('crypto_wallets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  address: text('address').notNull(),
  label: text('label'),
  chains: text('chains'),
  lastSynced: text('last_synced'),
  totalValueChf: real('total_value_chf'),
});

export const cryptoPositions = sqliteTable('crypto_positions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  walletId: integer('wallet_id').references(() => cryptoWallets.id).notNull(),
  name: text('name').notNull(),
  symbol: text('symbol').notNull(),
  quantity: real('quantity').notNull(),
  valueChf: real('value_chf'),
  priceChf: real('price_chf'),
  positionType: text('position_type').notNull(), // wallet, deposited, staked, locked, reward, borrowed
  chainId: text('chain_id'),
  /** DeFi protocol for deposits/loans/rewards (e.g. "Aave V3"); null for plain balances. */
  protocol: text('protocol'),
  syncedAt: text('synced_at').notNull(),
}, (table) => [
  index('idx_crypto_positions_wallet').on(table.walletId),
]);

/** An exchange read through its API. Unlike a wallet it has no address. */
export const exchangeAccounts = sqliteTable('exchange_accounts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exchange: text('exchange').notNull().unique(),
  lastSynced: text('last_synced').notNull(),
});

/** Balances of the last successful sync. */
export const exchangeBalances = sqliteTable('exchange_balances', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  accountId: integer('account_id').references(() => exchangeAccounts.id).notNull(),
  /** The exchange's own code, such as XBT.F; `symbol` is the underlying asset. */
  asset: text('asset').notNull(),
  symbol: text('symbol').notNull(),
  kind: text('kind', { enum: ['crypto', 'cash'] }).notNull(),
  quantity: real('quantity').notNull(),
  /** Null when no price was found. */
  priceChf: real('price_chf'),
  valueChf: real('value_chf'),
}, (table) => [
  uniqueIndex('idx_exchange_balances_unique').on(table.accountId, table.asset),
]);

export const monthlySummaries = sqliteTable('monthly_summaries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  year: integer('year').notNull(),
  month: integer('month').notNull(),
  totalIncome: real('total_income'),
  totalSpending: real('total_spending'),
  totalSaved: real('total_saved'),
  savingsRate: real('savings_rate'),
  totalInvested: real('total_invested'),
  investmentPerformance: real('investment_performance'),
  currency: text('currency').default('CHF'),
}, (table) => [
  uniqueIndex('idx_monthly_summaries_unique').on(table.year, table.month, table.currency),
]);

export const budgetTargets = sqliteTable('budget_targets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  category: text('category').notNull(),
  monthlyLimit: real('monthly_limit').notNull(),
  currency: text('currency').default('CHF'),
  isActive: integer('is_active', { mode: 'boolean' }).default(true),
});

export const categoryRules = sqliteTable('category_rules', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  pattern: text('pattern').notNull(),
  category: text('category').notNull(),
  priority: integer('priority').default(0),
  source: text('source').default('manual'),
});

export const exchangeRates = sqliteTable('exchange_rates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  date: text('date').notNull(),
  baseCurrency: text('base_currency').notNull(),
  targetCurrency: text('target_currency').notNull(),
  rate: real('rate').notNull(),
}, (table) => [
  uniqueIndex('idx_exchange_rates_unique').on(table.date, table.baseCurrency, table.targetCurrency),
]);

export const isinTickerMap = sqliteTable('isin_ticker_map', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  isin: text('isin').notNull().unique(),
  ticker: text('ticker').notNull(),
  exchange: text('exchange'),
  securityName: text('security_name'),
  resolvedBy: text('resolved_by').default('auto'),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
});

export const priceCache = sqliteTable('price_cache', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticker: text('ticker').notNull().unique(),
  currentPrice: real('current_price'),
  previousClose: real('previous_close'),
  dayHigh: real('day_high'),
  dayLow: real('day_low'),
  dayOpen: real('day_open'),
  changePercent: real('change_percent'),
  currency: text('currency'),
  fetchedAt: text('fetched_at').notNull(),
});

export const priceCandles = sqliteTable('price_candles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticker: text('ticker').notNull(),
  date: text('date').notNull(),
  open: real('open'),
  high: real('high'),
  low: real('low'),
  close: real('close'),
  volume: integer('volume'),
}, (table) => [
  uniqueIndex('idx_price_candles_unique').on(table.ticker, table.date),
]);

export const netWorthSnapshots = sqliteTable('net_worth_snapshots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  date: text('date').notNull(),
  bankAccountsChf: real('bank_accounts_chf'),
  investmentsChf: real('investments_chf'),
  cryptoChf: real('crypto_chf'),
  pillar3aChf: real('pillar_3a_chf'),
  propertyValue: real('property_value'),
  mortgageOutstanding: real('mortgage_outstanding'),
  creditCardBalance: real('credit_card_balance'),
  totalAssets: real('total_assets'),
  totalLiabilities: real('total_liabilities'),
  netWorth: real('net_worth'),
});

export const statementBalances = sqliteTable('statement_balances', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  accountId: integer('account_id').references(() => accounts.id).notNull(),
  year: integer('year').notNull(),
  month: integer('month').notNull(),
  openingBalance: real('opening_balance').notNull(),
  closingBalance: real('closing_balance').notNull(),
  currency: text('currency').notNull(),
  notes: text('notes'),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
  updatedAt: text('updated_at').default('CURRENT_TIMESTAMP'),
}, (table) => [
  uniqueIndex('idx_statement_balances_unique').on(table.accountId, table.year, table.month),
]);

export const reportSnapshots = sqliteTable('report_snapshots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  year: integer('year').notNull(),
  month: integer('month').notNull(),
  title: text('title').notNull(),
  summaryJson: text('summary_json').notNull(),
  reportJson: text('report_json').notNull(),
  notes: text('notes'),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
}, (table) => [
  uniqueIndex('idx_report_snapshots_unique').on(table.year, table.month),
]);

export const subscriptions = sqliteTable('subscriptions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  merchantName: text('merchant_name').notNull(),
  merchantPattern: text('merchant_pattern').notNull(),
  category: text('category'),
  frequency: text('frequency').notNull(), // 'monthly' | 'quarterly' | 'annual'
  currentAmount: real('current_amount').notNull(),
  currency: text('currency').default('CHF'),
  firstSeenDate: text('first_seen_date'),
  lastSeenDate: text('last_seen_date'),
  nextExpectedDate: text('next_expected_date'),
  status: text('status').default('active'), // 'active' | 'cancelled' | 'paused'
  isConfirmed: integer('is_confirmed', { mode: 'boolean' }).default(false),
  billingCycle: text('billing_cycle').default('monthly'),
  previousAmount: real('previous_amount'),
  priceChangeDate: text('price_change_date'),
  confidence: real('confidence'),
  matchedTransactionCount: integer('matched_transaction_count'),
  subcategory: text('subcategory'),
  notes: text('notes'),
});

export const aiInsightsCache = sqliteTable('ai_insights_cache', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  year: integer('year').notNull(),
  month: integer('month').notNull(),
  insights: text('insights').notNull(), // JSON array of Insight objects
  generatedAt: text('generated_at').notNull(),
});

export const importBatches = sqliteTable('import_batches', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  batchId: text('batch_id').notNull().unique(),
  source: text('source').notNull(),
  fileName: text('file_name').notNull(),
  fileHash: text('file_hash').notNull(),
  transactionCount: integer('transaction_count').default(0),
  duplicateCount: integer('duplicate_count').default(0),
  status: text('status').default('completed'),
  createdAt: text('created_at').default('CURRENT_TIMESTAMP'),
});

/**
 * Saxo OAuth state. Pinned to a single row (id = 1): Saxo rotates refresh
 * tokens on every use — the new one replaces and invalidates the old — so the
 * stored token is a single-writer resource. Concurrent refreshes invalidate
 * each other and force a browser re-auth.
 */
export const saxoTokens = sqliteTable('saxo_tokens', {
  id: integer('id').primaryKey(),
  accessToken: text('access_token'),
  accessTokenExpiresAt: text('access_token_expires_at'),
  refreshToken: text('refresh_token'),
  refreshTokenExpiresAt: text('refresh_token_expires_at'),
  environment: text('environment').notNull().default('live'),
  lastRefreshedAt: text('last_refreshed_at'),
  lastError: text('last_error'),
  updatedAt: text('updated_at').notNull(),
});

/**
 * UIC ↔ ISIN bridge. Saxo identifies instruments by UIC and cannot distribute
 * ISINs (licensing), but the rest of this schema keys on ISIN — so positions
 * are joined to holdings through here. Resolved by reverse lookup against
 * /ref/v1/instruments and cached, since the mapping is stable and the lookup
 * is rate-limited.
 */
export const saxoInstruments = sqliteTable('saxo_instruments', {
  uic: integer('uic').primaryKey(),
  assetType: text('asset_type').notNull(),
  symbol: text('symbol'),
  description: text('description'),
  isin: text('isin'),
  currency: text('currency'),
  exchangeId: text('exchange_id'),
  resolvedAt: text('resolved_at').notNull(),
}, (table) => [
  index('idx_saxo_instruments_isin').on(table.isin),
]);

/** One row per role and run of the portfolio committee. The five rows of a run are written together. */
export const committeeRatings = sqliteTable('committee_ratings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  runId: text('run_id').notNull(),
  /** ISIN, or the security name where there is none */
  holdingKey: text('holding_key').notNull(),
  role: text('role').notNull(),
  action: text('action', { enum: ['BUY', 'HOLD', 'SELL', 'ABSTAIN'] }).notNull(),
  score: real('score').notNull(),
  confidence: real('confidence').notNull(),
  /** The model's full answer, as validated by ratingSchema */
  ratingJson: text('rating_json').notNull(),
  /** Hash of the roles and owner policy: a rating made under other rules counts as outdated */
  rulesHash: text('rules_hash').notNull(),
  modelId: text('model_id').notNull(),
  notes: text('notes').notNull(),
  ratedAt: text('rated_at').notNull(),
}, (table) => [
  index('idx_committee_ratings_holding').on(table.holdingKey),
]);
