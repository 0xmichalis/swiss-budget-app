import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { eq, desc, and, gte, inArray, sql } from 'drizzle-orm';
import { finnhubClient, type StockQuote } from '../external/finnhub.client.js';
import { yahooClient } from '../external/yahoo.client.js';
import type { YuhHolding } from '../parsers/yuh-pdf.js';
import { logger } from '../utils/logger.js';
import { getRate } from './fx.service.js';
import { currentHoldings, replaceSnapshotHoldings, type InvestmentSource } from './current-holdings.js';

export interface CashAccountUpdate {
  currency: string;
  name: string;
  balance: number;
  valuationChf: number;
}

/** 15 minutes in milliseconds */
const PRICE_FRESHNESS_MS = 15 * 60 * 1000;

/** Furthest a ticker's price may be from the broker's and still count as the same security. */
const MAX_PRICE_GAP = 0.2;

/** 7-day candle default window */
const DEFAULT_CANDLE_DAYS = 7;

// ---------------------------------------------------------------------------
// Public-facing types
// ---------------------------------------------------------------------------

export interface HoldingWithPrice {
  id: number;
  securityName: string;
  isin: string | null;
  ticker: string | null;
  exchange: string | null;
  assetClass: string | null;
  currency: string;
  quantity: number | null;
  averagePrice: number | null;
  marketPrice: number | null;
  /** As stored. PDF imports put the CHF value here, whatever the currency. */
  valuationOriginal: number | null;
  valuationChf: number | null;
  portfolioPercentage: number | null;
  snapshotDate: string;
  // Live price data (from price_cache)
  livePrice: number | null;
  livePriceCurrency: string | null;
  previousClose: number | null;
  changePercent: number | null;
  priceUpdatedAt: string | null;
  unrealizedPnl: number | null;
}

export interface ISINMapping {
  id: number;
  isin: string;
  ticker: string;
  exchange: string | null;
  securityName: string | null;
  resolvedBy: string | null;
  createdAt: string | null;
}

export interface CandleData {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type { InvestmentSource };

export interface ImportImpactSummary {
  source: InvestmentSource;
  snapshotDate: string;
  previousSnapshotDate: string | null;
  importedHoldings: number;
  cashAccounts: CashAccountUpdate[];
  newInvestmentValueChf: number;
  previousInvestmentValueChf: number | null;
  valueChangeChf: number | null;
  valueChangePercent: number | null;
  addedHoldings: Array<{ key: string; securityName: string; valuationChf: number | null }>;
  removedHoldings: Array<{ key: string; securityName: string; valuationChf: number | null }>;
  changedHoldings: Array<{
    key: string;
    securityName: string;
    previousValueChf: number | null;
    newValueChf: number | null;
    changeChf: number | null;
  }>;
  replacingSameDate: boolean;
  existingSameDateHoldings: number;
}

// ---------------------------------------------------------------------------
// Holdings import
// ---------------------------------------------------------------------------

/** Store the statement's positions, aggregate investment value and cash accounts together. */
export async function importHoldings(
  holdings: YuhHolding[],
  snapshotDate: string,
  summary?: { totalValueChf?: number; absolutePerformance?: number; performanceMwr?: number },
  source: InvestmentSource = 'Yuh',
): Promise<{ imported: number; snapshotId: number; cashAccounts: CashAccountUpdate[] }> {
  if (holdings.length === 0) return { imported: 0, snapshotId: 0, cashAccounts: [] };

  const { investmentHoldings, cashAccounts } = splitInvestmentAndCashHoldings(holdings);
  const totalCashChf = cashAccounts.reduce((sum, cash) => sum + cash.valuationChf, 0);
  const rows = investmentHoldings.map((h) => ({
    securityName: h.securityName,
    isin: h.isin ?? null,
    assetClass: h.assetClass,
    currency: h.currency,
    quantity: h.quantity ?? null,
    averagePrice: h.averagePrice ?? null,
    marketPrice: h.marketPrice ?? null,
    priceDate: snapshotDate,
    valuationOriginal: h.valuationChf ?? null,
    exchangeRate: 1,
    valuationChf: h.valuationChf ?? null,
    portfolioPercentage: h.portfolioPercentage ?? null,
    snapshotDate,
  }));

  return db.transaction((tx) => {
    replaceSnapshotHoldings(tx, source, snapshotDate, rows);

    // Include other providers that share the statement date.
    const valuations = tx.select({ valuationChf: schema.holdings.valuationChf })
      .from(schema.holdings)
      .where(eq(schema.holdings.snapshotDate, snapshotDate))
      .all();
    const total = sumDbHoldingValues(valuations);
    const values = {
      totalValueChf: total > 0 ? total : (summary?.totalValueChf != null ? summary.totalValueChf - totalCashChf : null),
      absolutePerformance: summary?.absolutePerformance ?? null,
      performanceMwr: summary?.performanceMwr ?? null,
    };
    const { portfolioSnapshots } = schema;
    const existing = tx.select({ id: portfolioSnapshots.id })
      .from(portfolioSnapshots)
      .where(eq(portfolioSnapshots.snapshotDate, snapshotDate))
      .get();
    let snapshotId: number;
    if (existing) {
      tx.update(portfolioSnapshots).set(values).where(eq(portfolioSnapshots.id, existing.id)).run();
      snapshotId = existing.id;
    } else {
      snapshotId = tx.insert(portfolioSnapshots).values({ snapshotDate, ...values })
        .returning({ id: portfolioSnapshots.id }).get().id;
    }

    const updatedCash: CashAccountUpdate[] = [];
    for (const cash of cashAccounts) {
      if (upsertCashAccount(tx, cash, source, snapshotDate)) updatedCash.push(cash);
    }
    return { imported: rows.length, snapshotId, cashAccounts: updatedCash };
  });
}

export async function previewHoldingsImport(
  holdings: YuhHolding[],
  snapshotDate: string,
  source: InvestmentSource,
): Promise<ImportImpactSummary> {
  const { investmentHoldings, cashAccounts } = splitInvestmentAndCashHoldings(holdings);
  const newInvestmentValueChf = sumHoldingValues(investmentHoldings);
  const existingSameDate = await getSourceHoldingsForSnapshot(snapshotDate, source);
  const previousSnapshotDate = await getPreviousSourceSnapshotDate(snapshotDate, source);
  const previousHoldings = previousSnapshotDate
    ? await getSourceHoldingsForSnapshot(previousSnapshotDate, source)
    : [];
  const previousInvestmentValueChf = previousSnapshotDate ? sumDbHoldingValues(previousHoldings) : null;
  const valueChangeChf = previousInvestmentValueChf === null ? null : newInvestmentValueChf - previousInvestmentValueChf;
  const valueChangePercent =
    valueChangeChf === null || previousInvestmentValueChf === 0 || previousInvestmentValueChf === null
      ? null
      : (valueChangeChf / previousInvestmentValueChf) * 100;

  const previousByKey = new Map(previousHoldings.map((h) => [holdingIdentity(h), h]));
  const newByKey = new Map(investmentHoldings.map((h) => [holdingIdentity(h), h]));

  const addedHoldings = [...newByKey.entries()]
    .filter(([key]) => !previousByKey.has(key))
    .map(([key, h]) => ({
      key,
      securityName: h.securityName,
      valuationChf: h.valuationChf ?? null,
    }));

  const removedHoldings = [...previousByKey.entries()]
    .filter(([key]) => !newByKey.has(key))
    .map(([key, h]) => ({
      key,
      securityName: h.securityName,
      valuationChf: h.valuationChf ?? null,
    }));

  const changedHoldings = [...newByKey.entries()]
    .filter(([key, h]) => {
      const previous = previousByKey.get(key);
      return previous && Math.abs((h.valuationChf ?? 0) - (previous.valuationChf ?? 0)) >= 0.01;
    })
    .map(([key, h]) => {
      const previous = previousByKey.get(key);
      const previousValueChf = previous?.valuationChf ?? null;
      const newValueChf = h.valuationChf ?? null;
      return {
        key,
        securityName: h.securityName,
        previousValueChf,
        newValueChf,
        changeChf:
          previousValueChf === null || newValueChf === null
            ? null
            : Math.round((newValueChf - previousValueChf) * 100) / 100,
      };
    })
    .sort((a, b) => Math.abs(b.changeChf ?? 0) - Math.abs(a.changeChf ?? 0));

  return {
    source,
    snapshotDate,
    previousSnapshotDate,
    importedHoldings: investmentHoldings.length,
    cashAccounts,
    newInvestmentValueChf,
    previousInvestmentValueChf,
    valueChangeChf: valueChangeChf === null ? null : Math.round(valueChangeChf * 100) / 100,
    valueChangePercent: valueChangePercent === null ? null : Math.round(valueChangePercent * 100) / 100,
    addedHoldings,
    removedHoldings,
    changedHoldings,
    replacingSameDate: existingSameDate.length > 0,
    existingSameDateHoldings: existingSameDate.length,
  };
}

function splitInvestmentAndCashHoldings(holdings: YuhHolding[]): {
  investmentHoldings: YuhHolding[];
  cashAccounts: CashAccountUpdate[];
} {
  // Crypto positions can also be marked as cash. Keep them in investments.
  const realCurrencies = new Set(['CHF', 'EUR', 'USD', 'GBP', 'ZAR', 'JPY']);
  const cashHoldings = holdings.filter((h) => h.assetClass === 'Cash' && realCurrencies.has(h.currency));
  const investmentHoldings = holdings.filter((h) => !(h.assetClass === 'Cash' && realCurrencies.has(h.currency)));
  const cashAccounts: CashAccountUpdate[] = cashHoldings.map((h) => ({
    currency: h.currency,
    name: h.securityName || `Yuh ${h.currency}`,
    balance: h.quantity ?? h.valuationChf ?? 0,
    valuationChf: h.valuationChf ?? 0,
  }));

  return { investmentHoldings, cashAccounts };
}

async function getPreviousSourceSnapshotDate(snapshotDate: string, source: InvestmentSource): Promise<string | null> {
  const snapshots = await db
    .select({ snapshotDate: schema.holdings.snapshotDate })
    .from(schema.holdings)
    .groupBy(schema.holdings.snapshotDate)
    .orderBy(desc(schema.holdings.snapshotDate));

  for (const snapshot of snapshots) {
    if (snapshot.snapshotDate >= snapshotDate) continue;
    const holdings = await getSourceHoldingsForSnapshot(snapshot.snapshotDate, source);
    if (holdings.length > 0) return snapshot.snapshotDate;
  }

  return null;
}

async function getSourceHoldingsForSnapshot(snapshotDate: string, source: InvestmentSource) {
  const holdings = await db
    .select()
    .from(schema.holdings)
    .where(eq(schema.holdings.snapshotDate, snapshotDate));

  return holdings.filter((h) => inferHoldingSource(h.securityName) === source);
}

export function inferHoldingSource(securityName: string): InvestmentSource {
  if (securityName.startsWith('VIAC ')) return 'VIAC';
  if (securityName.startsWith('Saxo ')) return 'Saxo';
  if (securityName.startsWith('IBKR ')) return 'IBKR';
  return 'Yuh';
}

function sumHoldingValues(holdings: YuhHolding[]): number {
  return Math.round(holdings.reduce((sum, h) => sum + (h.valuationChf ?? 0), 0) * 100) / 100;
}

function sumDbHoldingValues(holdings: Array<{ valuationChf: number | null }>): number {
  return Math.round(holdings.reduce((sum, h) => sum + (h.valuationChf ?? 0), 0) * 100) / 100;
}

function holdingIdentity(holding: Pick<YuhHolding, 'isin' | 'securityName'>): string {
  return holding.isin ?? holding.securityName.trim().toLowerCase();
}

/**
 * Find or create the provider's cash account for a cash position and update its
 * balance. Keyed by provider, so a VIAC statement never overwrites Yuh cash. A statement older
 * than the stored balance leaves it alone. Returns whether the balance was stored.
 */
export function upsertCashAccount(
  tx: Pick<typeof db, 'select' | 'insert' | 'update'>,
  cash: Pick<CashAccountUpdate, 'currency' | 'balance'>,
  source: InvestmentSource,
  statementDate: string,
): boolean {
  const accountSource = source.toLowerCase();
  const existing = tx.select()
    .from(schema.accounts)
    .where(and(eq(schema.accounts.source, accountSource), eq(schema.accounts.currency, cash.currency)))
    .get();

  const balance = { currentBalance: cash.balance, lastUpdated: `${statementDate}T23:59:59.000Z` };
  if (existing) {
    if (existing.currentBalance != null && (existing.lastUpdated?.slice(0, 10) ?? '') > statementDate) {
      logger.info({ accountId: existing.id, statementDate }, 'Statement is older than the stored cash balance; balance kept');
      return false;
    }
    tx.update(schema.accounts).set(balance).where(eq(schema.accounts.id, existing.id)).run();
  } else {
    tx.insert(schema.accounts).values({
      name: `${source} ${cash.currency}`,
      source: accountSource,
      currency: cash.currency,
      ...balance,
    }).run();
  }
  return true;
}

// ---------------------------------------------------------------------------
// Holdings query
// ---------------------------------------------------------------------------

/** Return holdings from the most-recent snapshot, enriched with live prices. */
export async function getHoldings(): Promise<HoldingWithPrice[]> {
  const rows = await currentHoldings();
  if (rows.length === 0) return [];

  // Fetch all ISIN→ticker mappings for ISINs in this snapshot
  const isins = rows
    .map((r) => r.isin)
    .filter((isin): isin is string => isin !== null);

  const mappings = isins.length > 0
    ? await db
        .select()
        .from(schema.isinTickerMap)
        .where(inArray(schema.isinTickerMap.isin, isins))
    : [];

  const mappingByIsin = new Map(mappings.map((m) => [m.isin, m]));

  // Fetch all price cache entries for tickers we know about
  const tickers = mappings.map((m) => m.ticker).filter(Boolean);
  const priceRows = tickers.length > 0
    ? await db
        .select()
        .from(schema.priceCache)
        .where(inArray(schema.priceCache.ticker, tickers))
    : [];

  const priceByTicker = new Map(priceRows.map((p) => [p.ticker, p]));

  // Quote and purchase price can be in different currencies (a CHF holding quoted in USD), so
  // each is converted on its own, at today's rate. No rate = no profit figure rather than a wrong one.
  const today = new Date().toISOString().slice(0, 10);
  const rateToChf = new Map<string, number | null>();
  for (const currency of new Set([...rows.map((r) => r.currency), ...priceRows.map((p) => p.currency)])) {
    if (!currency) continue;
    rateToChf.set(currency, await getRate(today, currency, 'CHF').catch(() => null));
  }

  return rows.map((row) => {
    const mapping = row.isin ? mappingByIsin.get(row.isin) : undefined;
    const price = mapping ? priceByTicker.get(mapping.ticker) : undefined;

    const costRate = rateToChf.get(row.currency) ?? null;
    const priceRate = rateToChf.get(price?.currency ?? row.currency) ?? null;
    /** In CHF */
    let unrealizedPnl: number | null = null;
    if (
      row.quantity !== null &&
      row.averagePrice !== null &&
      price?.currentPrice !== null &&
      price?.currentPrice !== undefined &&
      costRate !== null &&
      priceRate !== null
    ) {
      unrealizedPnl = row.quantity * (price.currentPrice * priceRate - row.averagePrice * costRate);
    }

    return {
      id: row.id,
      securityName: row.securityName,
      isin: row.isin,
      ticker: mapping?.ticker ?? null,
      exchange: mapping?.exchange ?? null,
      assetClass: row.assetClass,
      currency: row.currency,
      quantity: row.quantity,
      averagePrice: row.averagePrice,
      marketPrice: row.marketPrice,
      valuationOriginal: row.valuationOriginal,
      valuationChf: row.valuationChf,
      portfolioPercentage: row.portfolioPercentage,
      snapshotDate: row.snapshotDate,
      livePrice: price?.currentPrice ?? null,
      livePriceCurrency: price?.currency ?? null,
      previousClose: price?.previousClose ?? null,
      changePercent: price?.changePercent ?? null,
      priceUpdatedAt: price?.fetchedAt ?? null,
      unrealizedPnl,
    };
  });
}

// ---------------------------------------------------------------------------
// Price refresh
// ---------------------------------------------------------------------------

/** Find missing tickers, then refresh prices for all holdings that have one. */
export async function refreshPrices(): Promise<{ refreshed: number; errors: string[] }> {
  await mapMissingTickers();
  const mappings = await db.select().from(schema.isinTickerMap);
  const errors: string[] = [];
  let refreshed = 0;

  for (const mapping of mappings) {
    if (!(await refreshQuote(mapping.ticker))) {
      errors.push(`No quote returned for ${mapping.ticker}`);
      continue;
    }
    refreshed++;
  }

  logger.info({ refreshed, errorCount: errors.length }, 'Price refresh complete');
  return { refreshed, errors };
}

/**
 * Fetch one ticker's quote (Finnhub first, Yahoo for European listings) and
 * upsert it into `price_cache`. Also used for watchlist candidates, which have
 * no ISIN mapping and so are never covered by `refreshPrices()`.
 */
export async function refreshQuote(ticker: string): Promise<typeof schema.priceCache.$inferSelect | null> {
  const quote = (await finnhubClient.getQuote(ticker)) ?? (await yahooClient.getQuote(ticker));
  return quote ? saveQuote(ticker, quote) : null;
}

async function saveQuote(ticker: string, quote: StockQuote): Promise<typeof schema.priceCache.$inferSelect | null> {
  const row = {
    currentPrice: quote.currentPrice,
    previousClose: quote.previousClose,
    dayHigh: quote.dayHigh,
    dayLow: quote.dayLow,
    dayOpen: quote.dayOpen,
    changePercent: quote.changePercent,
    currency: quote.currency,
    fetchedAt: new Date().toISOString(),
  };
  const [saved] = await db
    .insert(schema.priceCache)
    .values({ ticker, ...row })
    .onConflictDoUpdate({
      target: schema.priceCache.ticker,
      set: { ...row, currency: sql`coalesce(excluded.currency, ${schema.priceCache.currency})` },
    })
    .returning();
  return saved ?? null;
}

// ---------------------------------------------------------------------------
// ISIN resolution
// ---------------------------------------------------------------------------

/**
 * The symbol IBKR puts at the end of a holding's name, for US securities only: there it is the
 * ticker, with a space before the share class (`BRK B`). Elsewhere it lacks the exchange.
 */
function usTicker(isin: string, name: string): string | null {
  if (!isin.startsWith('US')) return null;
  return /^IBKR .*\(([A-Z]{1,6}(?: [A-Z])?)\)$/.exec(name)?.[1]?.replace(' ', '-') ?? null;
}

/**
 * Map current holdings that have an ISIN but no ticker. An ISIN trades on several exchanges, so a
 * ticker is only stored when its price agrees with the broker's. The rest stay for manual mapping.
 */
async function mapMissingTickers(): Promise<void> {
  const mapped = new Set((await getISINMappings()).map((m) => m.isin));
  const missing = new Map<string, { name: string; price: number; currency: string }>();
  for (const h of await currentHoldings()) {
    if (!h.isin || mapped.has(h.isin) || !h.marketPrice || h.marketPrice <= 0) continue;
    missing.set(h.isin, { name: h.securityName, price: h.marketPrice, currency: h.currency });
  }

  for (const [isin, holding] of missing) {
    try {
      const ticker = (await yahooClient.findTicker(isin)) ?? usTicker(isin, holding.name) ?? (await finnhubClient.resolveISIN(isin))?.ticker;
      const quote = ticker ? await yahooClient.getQuote(ticker) : null;
      if (!ticker || !quote?.currency) continue;
      const rate = await getRate(new Date().toISOString(), quote.currency, holding.currency).catch(() => null);
      if (rate === null || Math.abs((quote.currentPrice * rate) / holding.price - 1) > MAX_PRICE_GAP) {
        logger.warn({ isin, ticker }, 'Ticker price does not match the broker price; not mapped');
        continue;
      }
      // Saved with its currency, which Finnhub's later quotes for the same ticker lack.
      await saveQuote(ticker, quote);
      // A ticker the user set in the meantime wins.
      await db.insert(schema.isinTickerMap)
        .values({ isin, ticker, securityName: holding.name, resolvedBy: 'auto' })
        .onConflictDoNothing();
    } catch (err) {
      // Yahoo is down or limiting requests: more lookups would only add timeouts.
      logger.warn({ err }, 'Ticker lookup failed; remaining holdings are tried at the next refresh');
      return;
    }
  }
}

/** Resolve an ISIN to a ticker — checks local DB first, then calls Finnhub. */
export async function resolveISIN(isin: string): Promise<ISINMapping | null> {
  // Check local cache
  const existing = await db
    .select()
    .from(schema.isinTickerMap)
    .where(eq(schema.isinTickerMap.isin, isin))
    .limit(1);

  if (existing.length > 0 && existing[0]) {
    return dbRowToMapping(existing[0]);
  }

  // Try Finnhub
  const resolved = await finnhubClient.resolveISIN(isin);
  if (!resolved) return null;

  // Persist the resolved mapping
  const inserted = await db
    .insert(schema.isinTickerMap)
    .values({
      isin: resolved.isin,
      ticker: resolved.ticker,
      exchange: resolved.exchange,
      securityName: resolved.securityName,
      resolvedBy: 'auto',
    })
    .onConflictDoUpdate({
      target: schema.isinTickerMap.isin,
      set: {
        ticker: resolved.ticker,
        exchange: resolved.exchange,
        securityName: resolved.securityName,
        resolvedBy: 'auto',
      },
    })
    .returning();

  return inserted[0] ? dbRowToMapping(inserted[0]) : null;
}

/** List all stored ISIN→ticker mappings. */
export async function getISINMappings(): Promise<ISINMapping[]> {
  const rows = await db
    .select()
    .from(schema.isinTickerMap)
    .orderBy(schema.isinTickerMap.isin);
  return rows.map(dbRowToMapping);
}

/** Manually set or override an ISIN→ticker mapping. */
export async function setISINMapping(
  isin: string,
  ticker: string,
  exchange?: string,
  securityName?: string,
): Promise<ISINMapping> {
  const inserted = await db
    .insert(schema.isinTickerMap)
    .values({
      isin,
      ticker,
      exchange: exchange ?? null,
      securityName: securityName ?? null,
      resolvedBy: 'manual',
    })
    .onConflictDoUpdate({
      target: schema.isinTickerMap.isin,
      set: {
        ticker,
        exchange: exchange ?? null,
        securityName: securityName ?? null,
        resolvedBy: 'manual',
      },
    })
    .returning();

  return dbRowToMapping(inserted[0]!);
}

// ---------------------------------------------------------------------------
// Quote / candle helpers
// ---------------------------------------------------------------------------

/** Return a cached quote (max 15 min old) or fetch fresh. */
export async function getQuote(ticker: string) {
  const existing = await db
    .select()
    .from(schema.priceCache)
    .where(eq(schema.priceCache.ticker, ticker))
    .limit(1);

  if (existing.length > 0 && existing[0]) {
    const row = existing[0];
    const age = Date.now() - new Date(row.fetchedAt).getTime();
    if (age < PRICE_FRESHNESS_MS) return row;
  }

  // Fetch fresh — try Finnhub first, fall back to Yahoo Finance
  let quote = await finnhubClient.getQuote(ticker);
  if (!quote) {
    quote = await yahooClient.getQuote(ticker);
  }
  if (!quote) return existing[0] ?? null;

  const updated = await db
    .insert(schema.priceCache)
    .values({
      ticker,
      currentPrice: quote.currentPrice,
      previousClose: quote.previousClose,
      dayHigh: quote.dayHigh,
      dayLow: quote.dayLow,
      dayOpen: quote.dayOpen,
      changePercent: quote.changePercent,
      currency: quote.currency,
      fetchedAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: schema.priceCache.ticker,
      set: {
        currentPrice: quote.currentPrice,
        previousClose: quote.previousClose,
        dayHigh: quote.dayHigh,
        dayLow: quote.dayLow,
        dayOpen: quote.dayOpen,
        changePercent: quote.changePercent,
        // Keep a currency learned earlier if this provider (Finnhub) does not report one.
        currency: sql`coalesce(excluded.currency, ${schema.priceCache.currency})`,
        fetchedAt: new Date().toISOString(),
      },
    })
    .returning();

  return updated[0] ?? null;
}

/** Return cached candles or fetch from Finnhub and store. */
export async function getCandles(ticker: string, days: number = DEFAULT_CANDLE_DAYS): Promise<CandleData[]> {
  const toDate = new Date();
  const fromDate = new Date(toDate.getTime() - days * 24 * 60 * 60 * 1000);
  const fromStr = fromDate.toISOString().slice(0, 10);

  // Check DB cache
  const cached = await db
    .select()
    .from(schema.priceCandles)
    .where(
      and(
        eq(schema.priceCandles.ticker, ticker),
        gte(schema.priceCandles.date, fromStr),
      ),
    )
    .orderBy(schema.priceCandles.date);

  if (cached.length >= days - 2) {
    // Enough cached data (allow 2-day gap for weekends)
    return cached.map(candleRowToData);
  }

  // Fetch from Finnhub
  const candles = await finnhubClient.getCandles(ticker, fromDate, toDate);
  if (candles.length === 0) return cached.map(candleRowToData);

  // Upsert candles
  for (const candle of candles) {
    const dateStr = candle.date.toISOString().slice(0, 10);
    await db
      .insert(schema.priceCandles)
      .values({
        ticker,
        date: dateStr,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
      })
      .onConflictDoUpdate({
        target: [schema.priceCandles.ticker, schema.priceCandles.date],
        set: {
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
          volume: candle.volume,
        },
      });
  }

  // Re-query from DB to get consistent data
  const fresh = await db
    .select()
    .from(schema.priceCandles)
    .where(
      and(
        eq(schema.priceCandles.ticker, ticker),
        gte(schema.priceCandles.date, fromStr),
      ),
    )
    .orderBy(schema.priceCandles.date);

  return fresh.map(candleRowToData);
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function dbRowToMapping(row: typeof schema.isinTickerMap.$inferSelect): ISINMapping {
  return {
    id: row.id,
    isin: row.isin,
    ticker: row.ticker,
    exchange: row.exchange,
    securityName: row.securityName,
    resolvedBy: row.resolvedBy,
    createdAt: row.createdAt,
  };
}

function candleRowToData(row: typeof schema.priceCandles.$inferSelect): CandleData {
  return {
    date: row.date,
    open: row.open ?? 0,
    high: row.high ?? 0,
    low: row.low ?? 0,
    close: row.close ?? 0,
    volume: row.volume ?? 0,
  };
}
