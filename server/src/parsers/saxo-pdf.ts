import pdf from 'pdf-parse';
import { parseSwissNumber } from '../utils/currency.js';
import { looksLikeRow } from './statement-check.js';
import type { ParseResult } from './types.js';
import type { YuhHolding } from './yuh-pdf.js';

interface SaxoAccountOverview {
  accountId: string;
  currency: string;
  cashEnd: number;
  positionsEnd: number;
  accountValueEnd: number;
}

interface SaxoOverview {
  accounts: SaxoAccountOverview[];
  totalPositionsChf: number | null;
  totalAccountValueChf: number | null;
}

export interface SaxoTickerMapping {
  isin: string;
  ticker: string;
  exchange: string | null;
  securityName: string;
}

export interface SaxoParseResult extends ParseResult {
  holdings: YuhHolding[];
  tickerMappings: SaxoTickerMapping[];
}

const CURRENCIES = ['CHF', 'USD', 'EUR', 'GBP'] as const;
const CURRENCY_RE = CURRENCIES.join('|');
const ISIN_LINE_RE = /^\(ISIN:([A-Z]{2}[A-Z0-9]{10})\)$/;

const MONTHS: Record<string, string> = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12',
};

export async function parseSaxoPdf(buffer: Buffer): Promise<SaxoParseResult> {
  const pdfData = await pdf(buffer);
  const fullText = pdfData.text;
  const lines = fullText.split('\n').map((line) => line.trim()).filter(Boolean);

  // Saxo redesigned the Portfolio Report. The legacy export had an
  // "InstrumentSymbolPositionID" holdings table; the new one is a "Portfolio
  // Report" with a "Product … Unrealized P/L … MarketValue" positions section.
  if (!/InstrumentSymbolPositionID/i.test(fullText)) {
    return parseSaxoPortfolioV2(lines);
  }

  const snapshotDate = parseSnapshotDate(fullText);
  const overview = parseAccountOverview(lines);
  const accountFxRates = deriveAccountFxRates(overview);
  const summary = overview.totalAccountValueChf ? { totalValue: overview.totalAccountValueChf } : {};

  const holdings: YuhHolding[] = [];
  const tickerMappings: SaxoTickerMapping[] = [];
  const errors: ParseResult['errors'] = [];

  let inHoldings = false;
  let inHoldingsTable = false;
  let currentAccountId: string | null = null;
  let currentAccountCurrency = 'CHF';
  let pendingNameLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';

    const holdingsHeader = line.match(/^Holdings-.*\((\d+\/\d+)\),([A-Z]{3})$/);
    if (holdingsHeader) {
      inHoldings = true;
      inHoldingsTable = false;
      currentAccountId = holdingsHeader[1] ?? null;
      currentAccountCurrency = holdingsHeader[2] ?? 'CHF';
      pendingNameLines = [];
      continue;
    }

    if (inHoldings && /^(Transactions-|Bookingsstatement-)/.test(line)) {
      inHoldings = false;
      inHoldingsTable = false;
      currentAccountId = null;
      pendingNameLines = [];
      continue;
    }

    if (!inHoldings) continue;

    if (/^InstrumentSymbolPositionID/i.test(line)) {
      inHoldingsTable = true;
      pendingNameLines = [];
      continue;
    }

    if (!inHoldingsTable) continue;
    if (/^(Instrument|currency|Opendate|Total-)/i.test(line)) continue;

    const isinMatch = line.match(ISIN_LINE_RE);
    if (isinMatch) {
      const dataLine = lines[i + 1] ?? '';
      const parsed = parseHoldingDataLine({
        dataLine,
        isin: isinMatch[1]!,
        nameLines: pendingNameLines,
        accountId: currentAccountId,
        accountCurrency: currentAccountCurrency,
        accountFxRates,
        snapshotDate,
      });

      if (parsed) {
        holdings.push(parsed.holding);
        tickerMappings.push(parsed.mapping);
        i += 1;
      } else {
        errors.push({ line: i + 1, message: `Unable to parse Saxo holding for ${isinMatch[1]}` });
      }

      pendingNameLines = [];
      continue;
    }

    if (!isNoiseLine(line)) {
      pendingNameLines.push(line);
    }
  }

  return {
    transactions: holdings.map((h) => ({
      date: h.snapshotDate,
      description: h.securityName,
      merchant: h.isin ?? undefined,
      amount: h.valuationChf ?? 0,
      currency: 'CHF',
      transactionType: 'investment',
      rawType: `${h.assetClass}|${h.currency}`,
      category: h.assetClass,
    })),
    errors,
    summary,
    // The account value also includes cash, which is not read
    rowsTotal: overview.totalPositionsChf === null ? undefined : { statedChf: overview.totalPositionsChf, skippedChf: 0 },
    holdings,
    tickerMappings,
  };
}

function parseSnapshotDate(text: string): string {
  const asOfMatches = [...text.matchAll(/Asof\s*(\d{1,2})-([A-Za-z]{3})-(\d{4})/gi)];
  const asOf = asOfMatches[asOfMatches.length - 1];
  if (asOf) return formatSaxoDate(asOf[1]!, asOf[2]!, asOf[3]!);

  const period = text.match(/Reportingperiod\s*\d{1,2}-[A-Za-z]{3}-\d{4}-(\d{1,2})-([A-Za-z]{3})-(\d{4})/i);
  if (period) return formatSaxoDate(period[1]!, period[2]!, period[3]!);

  return new Date().toISOString().slice(0, 10);
}

function formatSaxoDate(day: string, monthName: string, year: string): string {
  const month = MONTHS[monthName.slice(0, 3)] ?? '01';
  return `${year}-${month}-${day.padStart(2, '0')}`;
}

function parseAccountOverview(lines: string[]): SaxoOverview {
  const accounts: SaxoAccountOverview[] = [];
  let totalPositionsChf: number | null = null;
  let totalAccountValueChf: number | null = null;

  for (const line of lines) {
    if (line.startsWith('Total-CHF')) {
      const nums = extractNumbers(line);
      if (nums.length >= 8) {
        totalPositionsChf = nums[6] ?? null;
        totalAccountValueChf = nums[7] ?? null;
      }
      continue;
    }

    const match = line.match(new RegExp(`^(\\d+\\/\\d+).*?(${CURRENCY_RE})(?=-?\\d)(.*)$`));
    if (!match) continue;

    const nums = extractNumbers(match[3] ?? '');
    if (nums.length < 8) continue;

    accounts.push({
      accountId: match[1]!,
      currency: match[2]!,
      cashEnd: nums[4] ?? 0,
      positionsEnd: nums[6] ?? 0,
      accountValueEnd: nums[7] ?? 0,
    });
  }

  return { accounts, totalPositionsChf, totalAccountValueChf };
}

function deriveAccountFxRates(overview: SaxoOverview): Map<string, number> {
  const rates = new Map<string, number>();
  for (const account of overview.accounts) {
    if (account.currency === 'CHF') rates.set(account.accountId, 1);
  }

  const foreignAccounts = overview.accounts.filter((account) => account.currency !== 'CHF' && account.positionsEnd > 0);
  const chfPositions = overview.accounts
    .filter((account) => account.currency === 'CHF')
    .reduce((sum, account) => sum + account.positionsEnd, 0);

  const totalPositionsChf = overview.totalPositionsChf ?? chfPositions;
  const foreignPositionsChf = totalPositionsChf - chfPositions;

  if (foreignAccounts.length === 1 && foreignPositionsChf > 0) {
    const account = foreignAccounts[0]!;
    rates.set(account.accountId, foreignPositionsChf / account.positionsEnd);
  }

  return rates;
}

function parseHoldingDataLine({
  dataLine,
  isin,
  nameLines,
  accountId,
  accountCurrency,
  accountFxRates,
  snapshotDate,
}: {
  dataLine: string;
  isin: string;
  nameLines: string[];
  accountId: string | null;
  accountCurrency: string;
  accountFxRates: Map<string, number>;
  snapshotDate: string;
}): { holding: YuhHolding; mapping: SaxoTickerMapping } | null {
  const match = dataLine.match(new RegExp(`^(.+?)(\\d{6,})(${CURRENCY_RE})(\\d{1,2}-[A-Za-z]{3}-\\d{4})(.+)$`));
  if (!match) return null;

  const symbolParts = parseSymbol(match[1]!);
  const metrics = parseHoldingMetrics(match[5]!);
  if (!metrics) return null;

  const cleanName = nameLines.join(' ').replace(/\s+/g, ' ').trim() || symbolParts.ticker;
  const securityName = `Saxo ${cleanName}`;
  const fxRate = accountId ? accountFxRates.get(accountId) : undefined;
  const valuationChf = Math.round(metrics.marketValue * (fxRate ?? 1) * 100) / 100;

  return {
    holding: {
      securityName,
      isin,
      assetClass: 'Funds',
      currency: accountCurrency,
      quantity: metrics.quantity,
      averagePrice: metrics.openingPrice,
      marketPrice: metrics.currentPrice,
      valuationChf,
      portfolioPercentage: null,
      snapshotDate,
    },
    mapping: {
      isin,
      ticker: symbolParts.ticker,
      exchange: symbolParts.exchange,
      securityName,
    },
  };
}

function parseSymbol(value: string): { ticker: string; exchange: string | null } {
  const [ticker, exchange] = value.split(':');
  return {
    ticker: (ticker ?? value).toUpperCase(),
    exchange: exchange ?? null,
  };
}

function parseHoldingMetrics(value: string): {
  quantity: number;
  openingPrice: number;
  currentPrice: number;
  marketValue: number;
} | null {
  const percentIdx = value.indexOf('%');
  if (percentIdx === -1) return null;

  const beforePercent = value.slice(0, percentIdx);
  const afterPercent = value.slice(percentIdx + 1);
  const valueNums = extractNumbers(afterPercent);
  const marketValue = valueNums[valueNums.length - 1];
  if (marketValue === undefined) return null;

  const priceChangeMatch = beforePercent.match(/^(.*\.\d{4})-?\d{1,3}\.\d{2}$/);
  if (!priceChangeMatch?.[1]) return null;

  const parsed = parseConcatenatedSaxoNumbers(priceChangeMatch[1]);
  if (!parsed) return null;

  return {
    quantity: parsed.quantity,
    openingPrice: parsed.openingPrice,
    currentPrice: parsed.currentPrice,
    marketValue,
  };
}

function parseConcatenatedSaxoNumbers(value: string): {
  quantity: number;
  openingPrice: number;
  currentPrice: number;
} | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;

  const [quantityAndConversionInt, conversionDecAndOpeningInt, openingDecAndCurrentInt, currentDec] = parts;
  if (
    !quantityAndConversionInt ||
    !conversionDecAndOpeningInt ||
    !openingDecAndCurrentInt ||
    !currentDec ||
    conversionDecAndOpeningInt.length <= 4 ||
    openingDecAndCurrentInt.length <= 4 ||
    currentDec.length !== 4
  ) {
    return null;
  }

  const quantity = parseSwissNumber(quantityAndConversionInt.slice(0, -1));
  const openingPrice = parseSwissNumber(
    `${conversionDecAndOpeningInt.slice(4)}.${openingDecAndCurrentInt.slice(0, 4)}`,
  );
  const currentPrice = parseSwissNumber(`${openingDecAndCurrentInt.slice(4)}.${currentDec}`);

  if (![quantity, openingPrice, currentPrice].every(Number.isFinite)) return null;
  return { quantity, openingPrice, currentPrice };
}

function extractNumbers(value: string): number[] {
  const matches = value.match(/-?\d[\d,]*\.\d{2}/g);
  if (!matches) return [];
  return matches.map((num) => parseSwissNumber(num)).filter(Number.isFinite);
}

function isNoiseLine(line: string): boolean {
  return /^(Introduction|Thissection|Overseaslisted|exchange\.|Sinceforeign|Europeantype|Exchangetradedproducts|ETF,ETC,ETN)$/i.test(line);
}

// ---------------------------------------------------------------------------
// Portfolio Report v2 (redesigned Saxo export, 2026+)
// ---------------------------------------------------------------------------
//
// The holdings live in a "Holdings" section split into "Stocks" and
// "Exchange traded products (ETF, ETC, ETN)" sub-tables. pdf-parse strips
// intra-cell whitespace, so each position is a security name (1–3 lines, with
// the ISIN possibly split across a line break) followed by a data line of
// concatenated numbers, e.g.
//
//   ExampleHoldingsInc.
//   (ISIN:US0378331005)
//   USD10.80000100.00000110.000010.00%8.0088.001.50%
//
// Columns: [instrument currency] Quantity ConversionRate OpenPrice
//          CurrentPrice %PriceChange% UnrealizedP/L MarketValue MarketValue%%
// ETF rows insert an "asset class focus" word (e.g. "Equity") after the
// currency. MarketValue is already expressed in the report currency (CHF).

const SAXO_DATA_LINE_RE = /^(CHF|USD|EUR|GBP)([A-Za-z]*)(.+)$/;
// quantity | conversionRate(1 int digit, 5dp) | open(5dp) | current(5dp) | %change(2dp)
const SAXO_CHUNK_A_RE = /^(\d+?)(\d\.\d{5})(\d+\.\d{5})(\d+\.\d{5})(-?\d+\.\d{2})$/;
const SAXO_MONEY_RE = /-?\d{1,3}(?:,\d{3})*\.\d{2}/g;
const SAXO_ISIN_RE = /\(ISIN:\s*([A-Z]{2}[A-Z0-9]{10})\)/;

/** Lines that delimit/decorate the positions table and never form a name. */
function isSaxoStructuralLine(line: string): boolean {
  return (
    line === 'Stocks' ||
    /^Exchangetradedproducts/.test(line) ||
    /^(Instrument|Instrumentcurrency|currency|Sustainability|rating|Assetclass|focus|Quantity|Conversion|Rate|change|Openprice|Currentprice)$/.test(line) ||
    /^(QuantityConversionRate|OpenpriceCurrentprice|%Price|UnrealizedP\/L|Product|Summary|Allpositions)/.test(line) ||
    line.startsWith('Total') ||
    line.startsWith('GrandTotal') ||
    line.startsWith('Holdings') ||
    line === 'Asof' ||
    /^\d{1,2}-[A-Za-z]{3}-\d{4}/.test(line) ||
    line.startsWith('SaxoBankCH') ||
    /^Page\d+of\d+/.test(line) ||
    line.startsWith('CH-') ||
    line.startsWith('Currency:') ||
    line.startsWith('Account(s):') ||
    line.startsWith('Reportingperiod') ||
    line.startsWith('Generatedat')
  );
}

function parseSaxoMoneyTokens(value: string): number[] {
  const matches = value.match(SAXO_MONEY_RE);
  if (!matches) return [];
  return matches.map((m) => parseSwissNumber(m)).filter(Number.isFinite);
}

function parseSaxoV2DataLine(
  line: string,
): { currency: string; quantity: number | null; openPrice: number | null; marketPrice: number | null; valuationChf: number; portfolioPercentage: number | null } | null {
  const match = line.match(SAXO_DATA_LINE_RE);
  if (!match) return null;
  const currency = match[1]!;
  const numeric = match[3] ?? '';

  // %Price change and MarketValue% each end with '%', splitting the row in two.
  const pctParts = numeric.split('%');
  if (pctParts.length < 2) return null;
  const chunkA = pctParts[0] ?? '';
  const chunkB = pctParts[1] ?? '';

  // chunkB = UnrealizedP/L, MarketValue, MarketValue% — MarketValue is in CHF.
  const moneyTokens = parseSaxoMoneyTokens(chunkB);
  if (moneyTokens.length < 2) return null;
  const valuationChf = moneyTokens[moneyTokens.length - 2]!;
  const portfolioPercentage = moneyTokens[moneyTokens.length - 1] ?? null;

  // chunkA holds quantity + prices; best-effort (valuation stays correct if it fails).
  let quantity: number | null = null;
  let openPrice: number | null = null;
  let marketPrice: number | null = null;
  const a = chunkA.match(SAXO_CHUNK_A_RE);
  if (a) {
    quantity = parseSwissNumber(a[1]!);
    openPrice = parseSwissNumber(a[3]!);
    marketPrice = parseSwissNumber(a[4]!);
  }

  return { currency, quantity, openPrice, marketPrice, valuationChf, portfolioPercentage };
}

function parseSaxoV2SnapshotDate(lines: string[]): string {
  // Reporting period "01-May-2026-28-May-2026" — the end date is the snapshot.
  const re = /(\d{1,2})-([A-Za-z]{3})-(\d{4})-(\d{1,2})-([A-Za-z]{3})-(\d{4})/;
  for (const line of lines) {
    const m = line.match(re);
    if (m) return formatSaxoDate(m[4]!, m[5]!, m[6]!);
  }
  // Fallback: a lone "Asof" followed by a date on the next line.
  const idx = lines.findIndex((l) => l === 'Asof');
  if (idx >= 0) {
    const m = lines[idx + 1]?.match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})/);
    if (m) return formatSaxoDate(m[1]!, m[2]!, m[3]!);
  }
  return new Date().toISOString().slice(0, 10);
}

function parseSaxoPortfolioV2(lines: string[]): SaxoParseResult {
  const snapshotDate = parseSaxoV2SnapshotDate(lines);
  const holdings: YuhHolding[] = [];
  const errors: ParseResult['errors'] = [];
  let totalValue: number | null = null;

  let inPositions = false;
  // The summary lists a total per product, including cash. Those lines are not holdings.
  let inSummary = false;
  let assetClass: 'Shares' | 'Funds' | null = null;
  let nameBuffer: string[] = [];

  for (const line of lines) {
    // The positions table starts at its summary header.
    if (/^Product.*UnrealizedP\/LMarketValue/.test(line)) {
      inPositions = true;
      inSummary = true;
      continue;
    }
    if (!inPositions) continue;

    // GrandTotal row of the summary carries the total account/positions value.
    if (line.startsWith('GrandTotal')) {
      const tokens = parseSaxoMoneyTokens(line);
      if (tokens.length >= 2) totalValue = tokens[tokens.length - 2]!;
      inSummary = false;
      nameBuffer = [];
      continue;
    }

    // The Cash holdings sub-section / cost summary end the positions tables.
    if (line === 'Cash' || line.startsWith('Costsummary')) {
      inPositions = false;
      assetClass = null;
      nameBuffer = [];
      continue;
    }

    if (line === 'Stocks') {
      inSummary = false;
      assetClass = 'Shares';
      nameBuffer = [];
      continue;
    }
    if (/^Exchangetradedproducts/.test(line)) {
      assetClass = 'Funds';
      nameBuffer = [];
      continue;
    }

    if (isSaxoStructuralLine(line)) {
      nameBuffer = [];
      continue;
    }

    // A holding data line starts with a currency code, contains a '%', and parses.
    if (assetClass && /^(CHF|USD|EUR|GBP)/.test(line) && line.includes('%')) {
      const parsed = parseSaxoV2DataLine(line);
      if (parsed) {
        const joined = nameBuffer.join('');
        const isinMatch = joined.match(SAXO_ISIN_RE);
        const isin = isinMatch?.[1] ?? null;
        const cleanName = joined.replace(SAXO_ISIN_RE, '').replace(/\(ISIN:.*$/i, '').trim();
        const securityName = `Saxo ${cleanName || isin || parsed.currency}`;

        holdings.push({
          securityName,
          isin,
          assetClass,
          currency: parsed.currency,
          quantity: parsed.quantity,
          averagePrice: parsed.openPrice,
          marketPrice: parsed.marketPrice,
          valuationChf: parsed.valuationChf,
          portfolioPercentage: parsed.portfolioPercentage,
          snapshotDate,
        });
      } else {
        errors.push({ line: 0, message: `Unable to parse Saxo holding row: ${line.slice(0, 60)}` });
      }
      nameBuffer = [];
      continue;
    }

    // A row in a currency that SAXO_DATA_LINE_RE does not know
    if (assetClass && !inSummary && looksLikeRow(line)) {
      errors.push({ line: 0, message: `Unable to parse Saxo holding row: ${line.slice(0, 60)}` });
      nameBuffer = [];
      continue;
    }

    // Otherwise it's part of a security name (possibly carrying the ISIN).
    nameBuffer.push(line);
  }

  return {
    transactions: holdings.map((h) => ({
      date: h.snapshotDate,
      description: h.securityName,
      merchant: h.isin ?? undefined,
      amount: h.valuationChf ?? 0,
      currency: 'CHF',
      transactionType: 'investment',
      rawType: `${h.assetClass}|${h.currency}`,
      category: h.assetClass,
    })),
    errors,
    // GrandTotal may include cash, which is not read, so it can't serve as rowsTotal
    summary: totalValue ? { totalValue } : {},
    holdings,
    // The redesigned report omits ticker symbols; ISIN→ticker resolution runs
    // automatically in the background on import (see investments route).
    tickerMappings: [],
  };
}
