import pdf from 'pdf-parse';
import { parseSwissNumber } from '../utils/currency.js';
import { looksLikeRow } from './statement-check.js';
import type { ParseResult } from './types.js';
import type { ParsedTransaction } from '../types/index.js';

/** Parsed holding from the Yuh PDF portfolio statement */
export interface YuhHolding {
  securityName: string;
  isin: string | null;
  assetClass: 'Cash' | 'Shares' | 'Funds';
  currency: string;
  quantity: number | null;
  averagePrice: number | null;
  marketPrice: number | null;
  valuationChf: number | null;
  portfolioPercentage: number | null;
  snapshotDate: string;
}

/** ISIN with country-code prefix to avoid false matches on concatenated text like "DCH0008899764" */
const ISIN_RE =
  /((?:CH|US|FR|IE|DE|GB|LU|NL|JE|GG|LI|AT|IT|ES|SE|DK|FI|NO|BE|AU|CA|JP|HK|SG|KY)\d[A-Z0-9]{8}\d)/;

/** Price numbers: require 2-3 decimal places (avg/market prices) */
const PRICE_NUM_RE = /\d[\d']*\.\d{2,3}/g;

/** Valuation numbers: exactly 2 decimal places (valuations, weights) */
const VAL_NUM_RE = /\d[\d']*\.\d{2}/g;

/** Embedded date: DD.MM.YYYY */
const EMBEDDED_DATE_RE = /(\d{2}\.\d{2}\.\d{4})/;

/** Detect asset-class sections. PDF text may omit the space: "Shares inUSD" / "Funds in CHF" */
const SECTION_RE =
  /^(Cash|Shares\s*in\s*(CHF|USD|EUR|GBP)|Funds\s*in\s*(CHF|USD|EUR|GBP)|Cryptocurrency)$/i;

/** Printed total of every section: cash, shares, funds and cryptocurrency */
const TOTAL_ASSETS_RE = /Total\s+assets\s+in\s+CHF\s*([\d']+\.\d{2})/i;

function matchSection(
  line: string,
): { assetClass: 'Cash' | 'Shares' | 'Funds'; currency: string } | null {
  const m = line.match(SECTION_RE);
  if (!m) return null;
  const header = (m[1] ?? '').toLowerCase();
  if (header === 'cash' || header === 'cryptocurrency') {
    return { assetClass: 'Cash', currency: 'CHF' };
  }
  const currency = (m[2] ?? m[3] ?? 'CHF').toUpperCase();
  const assetClass = header.startsWith('shares') ? 'Shares' : 'Funds';
  return { assetClass, currency };
}

function extractNums(str: string, re: RegExp): number[] {
  const matches = str.match(re);
  if (!matches) return [];
  return matches.map((m) => parseSwissNumber(m)).filter((n) => !isNaN(n));
}

/** Strip section headers, ISIN, and trailing/leading noise from a line to get the security name */
function extractSecurityName(line: string): string {
  let name = line;

  // Remove ISIN
  name = name.replace(ISIN_RE, '');

  // Remove numbers that look like prices / quantities / percentages
  name = name.replace(/[\d']+\.?\d*\s*%?/g, '');

  // Remove common non-name tokens
  name = name.replace(/\b(CHF|USD|EUR|GBP|JPY)\b/g, '').trim();

  // Collapse whitespace
  name = name.replace(/\s{2,}/g, ' ').trim();

  return name;
}

/**
 * Parse a holdings line from a Yuh PDF portfolio export.
 *
 * The PDF text extraction concatenates columns without spaces, e.g.:
 *   "100.0000iSh SMI CH CHF DCH0008899764120.000130.00002.01.202613'000.0013.00"
 *
 * Strategy:
 * 1. Find ISIN using country-code prefix regex (avoids false matches).
 * 2. Extract quantity from text before ISIN.
 * 3. Split text after ISIN on the embedded date (DD.MM.YYYY).
 * 4. Parse prices (before date) with PRICE_NUM_RE (2-3 decimal places).
 * 5. Parse valuations + weight (after date) with VAL_NUM_RE (exactly 2 decimals).
 */
function parseHoldingLine(
  line: string,
  section: { assetClass: 'Cash' | 'Shares' | 'Funds'; currency: string },
  snapshotDate: string,
): YuhHolding | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length < 5) return null;

  // Skip pure header/separator lines
  if (/^[-=\s]+$/.test(trimmed)) return null;
  if (/^(Security|Name|ISIN|Quantity|Price|Valuation|Weight|Total)/i.test(trimmed)) return null;
  // Skip standalone currency headers (e.g. "CHF" alone) but NOT data lines like "CHF100000001..."
  if (/^(CHF|EUR|USD|GBP)$/i.test(trimmed)) return null;

  // Cash lines don't have ISINs — handle separately
  // Raw PDF text (concatenated, no spaces):
  //   "CHF100000001Current Account (CHF)10'000.001.0000010'000.0010.00"
  //   "EUR100000002Current Account (EUR)2'000.000.950001'900.001.90"
  //   "USD100000003Current Account (USD)1'000.000.80000800.000.80"
  //   "SWQPosition inSWQ5000.00.0200000100.000.10"  (cryptocurrency)
  if (section.assetClass === 'Cash') {
    // Detect currency from start of line (no word boundary — PDF concatenates without spaces)
    const currencyMatch = trimmed.match(/^(CHF|EUR|USD|GBP|ZAR|JPY|SWQ)/i);
    const currency = currencyMatch ? currencyMatch[1]!.toUpperCase() : section.currency;

    // Cash account lines (CHF/EUR/USD/GBP) have a 5-decimal exchange rate.
    // Regex: {originalValue 2dec}{fxRate 5dec}{valuationChf 2dec}{pct 2dec}
    const CASH_TAIL_RE = /(\d[\d']*\.\d{2})(\d\.\d{5})([\d']+\.\d{2})(\d{1,2}\.\d{2})$/;
    const cashMatch = trimmed.match(CASH_TAIL_RE);

    if (cashMatch) {
      // Standard cash account line (CHF, EUR, USD, GBP)
      const originalValue = parseSwissNumber(cashMatch[1]!);
      const valuationChf = parseSwissNumber(cashMatch[3]!);
      const pct = parseFloat(cashMatch[4]!);
      const securityName = extractSecurityName(trimmed);
      return {
        securityName: securityName || `Cash ${currency}`,
        isin: null,
        assetClass: 'Cash',
        currency,
        quantity: originalValue, // Store original currency balance in quantity field
        averagePrice: null,
        marketPrice: null,
        valuationChf,
        portfolioPercentage: pct,
        snapshotDate,
      };
    }

    // Fallback for cryptocurrency and other non-standard cash lines.
    // Crypto: "SWQPosition inSWQ5000.00.0200000100.000.10"
    //   → value=5000.0, rate=0.0200000, valCHF=100.00, pct=0.10
    // The exchange rate has many decimal places (5-7) which bleeds into valCHF.
    // Strategy: match the LAST occurrence of a reasonable {number.2dec}{number.2dec} pair
    // by working from the known "Total cryptocurrency" line.
    //
    // Since SWQ is Yuh's internal crypto token with negligible value,
    // and the concatenated text makes reliable parsing fragile,
    // skip crypto lines entirely — they'll be excluded from both holdings and accounts.
    // The statement total includes them, so parseYuhPdf counts them as skipped.
    if (currency === 'SWQ' || /\bSWQ\b/i.test(trimmed)) {
      return null;
    }

    // Generic fallback for any other unexpected cash-like lines
    const nums = extractNums(trimmed, VAL_NUM_RE);
    if (nums.length < 2) return null;

    const securityName = extractSecurityName(trimmed);
    return {
      securityName: securityName || `Cash ${currency}`,
      isin: null,
      assetClass: 'Cash',
      currency,
      quantity: null,
      averagePrice: null,
      marketPrice: null,
      valuationChf: nums[nums.length - 2] ?? null,
      portfolioPercentage: nums[nums.length - 1] ?? null,
      snapshotDate,
    };
  }

  const isinMatch = trimmed.match(ISIN_RE);
  const isin = isinMatch?.[1] ?? null;
  if (!isin) return null;

  const isinIdx = trimmed.indexOf(isin);
  const beforeIsin = trimmed.substring(0, isinIdx);
  const afterIsin = trimmed.substring(isinIdx + isin.length);

  // Quantity: first number at start of line (before security name + ISIN)
  const qtyMatch = beforeIsin.match(/^(\d[\d']*(?:\.\d+)?)/);
  const quantity = qtyMatch ? parseSwissNumber(qtyMatch[1]) : null;

  // Split afterIsin on the embedded date
  const dateMatch = afterIsin.match(EMBEDDED_DATE_RE);
  let beforeDate: string;
  let afterDate: string;
  if (dateMatch) {
    const dateIdx = afterIsin.indexOf(dateMatch[0]);
    beforeDate = afterIsin.substring(0, dateIdx);
    afterDate = afterIsin.substring(dateIdx + dateMatch[0].length);
  } else {
    beforeDate = afterIsin;
    afterDate = '';
  }

  // Prices: 2-3 decimal places (avg_price, market_price)
  const priceNums = extractNums(beforeDate, PRICE_NUM_RE);
  let averagePrice: number | null = null;
  let marketPrice: number | null = null;

  if (priceNums.length >= 2) {
    averagePrice = priceNums[0] ?? null;
    marketPrice = priceNums[1] ?? null;
  } else if (priceNums.length === 1) {
    averagePrice = priceNums[0] ?? null;
  }

  // Valuations: exactly 2 decimal places
  // Non-CHF: valuation_local, [fx_rate,] valuation_chf, weight → take last 2
  // CHF:     valuation_chf, weight → take last 2
  const valNums = extractNums(afterDate, VAL_NUM_RE);

  let valuationChf: number | null = null;
  let portfolioPercentage: number | null = null;

  if (valNums.length >= 2) {
    valuationChf = valNums[valNums.length - 2] ?? null;
    portfolioPercentage = valNums[valNums.length - 1] ?? null;
  } else if (valNums.length === 1) {
    valuationChf = valNums[0] ?? null;
  }

  const securityName = extractSecurityName(trimmed);
  if (!securityName && !isin) return null;

  return {
    securityName: securityName || isin || 'Unknown',
    isin,
    assetClass: section.assetClass,
    currency: section.currency,
    quantity,
    averagePrice,
    marketPrice,
    valuationChf,
    portfolioPercentage,
    snapshotDate,
  };
}

/**
 * CHF value of an SWQ row such as "SWQPosition inSWQ5000.00.0200000100.000.10"
 * (amount, rate, value, weight). The rate has 5 to 7 decimals and runs into the value,
 * so only the split where amount × rate gives the value is accepted. A weight that rounds
 * to nothing is printed as a bare "0".
 */
function parseSwqValueChf(line: string): number | null {
  for (const amountDecimals of [1, 2]) {
    for (const rateDecimals of [7, 6, 5]) {
      const m = line.match(
        new RegExp(`(\\d[\\d']*\\.\\d{${amountDecimals}})(\\d\\.\\d{${rateDecimals}})([\\d']+\\.\\d{2})(?:\\d{1,2}\\.\\d{2}|0)$`),
      );
      if (!m) continue;
      const amount = parseSwissNumber(m[1]!);
      const value = parseSwissNumber(m[3]!);
      const roundingChf = amount * 10 ** -rateDecimals + 0.01;
      if (Math.abs(amount * parseFloat(m[2]!) - value) <= roundingChf) return value;
    }
  }
  return null;
}

/** Attempt to parse the snapshot date from the PDF text (Page 1 or 2 header area). */
function parseSnapshotDate(text: string): string {
  // Yuh typically prints: "Portfolio per DD.MM.YYYY" or "Portfolioauszug per DD.MM.YYYY"
  const dateRe = /(?:per|as of|date[:\s]*)\s*(\d{1,2})[./](\d{1,2})[./](\d{4})/i;
  const m = text.match(dateRe);
  if (m && m[1] && m[2] && m[3]) {
    const day = m[1].padStart(2, '0');
    const month = m[2].padStart(2, '0');
    const year = m[3];
    return `${year}-${month}-${day}`;
  }
  // Fall back to today
  return new Date().toISOString().slice(0, 10);
}

/** Parse the summary block from page 2 of the PDF. */
function parseSummary(text: string): ParseResult['summary'] {
  const summary: ParseResult['summary'] = {};

  // Total portfolio value: "Total assets in CHF 100'000.00" or "Total ... CHF"
  const totalAssetM = text.match(TOTAL_ASSETS_RE);
  if (totalAssetM && totalAssetM[1]) {
    summary.totalValue = parseSwissNumber(totalAssetM[1]);
  } else {
    const totalRe = /Total\s+[\w\s]*?([0-9']+\.[0-9]{2})\s*CHF/i;
    const totalM = text.match(totalRe);
    if (totalM && totalM[1]) {
      summary.totalValue = parseSwissNumber(totalM[1]);
    }
  }

  // MWR performance: e.g. "+2.34%" or "-1.5 %"
  const mwrRe = /MWR[^%\d-+]*([+-]?\d+\.?\d*)\s*%/i;
  const mwrM = text.match(mwrRe);
  if (mwrM && mwrM[1]) {
    summary.performanceMwr = parseFloat(mwrM[1]);
  }

  // Absolute performance: look for "Performance" followed by a signed CHF number
  const absRe = /(?:absolute|abs\.?)\s+performance[^0-9+-]*([+-]?[0-9']+\.[0-9]{2})/i;
  const absM = text.match(absRe);
  if (absM && absM[1]) {
    summary.absolutePerformance = parseSwissNumber(absM[1]);
  }

  return summary;
}

/**
 * Parse a Yuh portfolio PDF export.
 *
 * Strategy:
 * 1. Extract all text from the buffer via pdf-parse.
 * 2. Split into individual lines.
 * 3. Detect section headers to track current assetClass + currency context.
 * 4. For each line in a section, try to extract a holding row.
 * 5. Parse page 2 summary area for aggregate stats.
 */
export async function parseYuhPdf(buffer: Buffer): Promise<ParseResult> {
  const pdfData = await pdf(buffer);
  const fullText: string = pdfData.text;

  const snapshotDate = parseSnapshotDate(fullText);
  const summary = parseSummary(fullText);

  const lines = fullText.split('\n');

  const holdings: YuhHolding[] = [];
  const errors: ParseResult['errors'] = [];

  let currentSection: { assetClass: 'Cash' | 'Shares' | 'Funds'; currency: string } | null = null;
  let inHoldingsSection = false;
  let skippedChf = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    // Detect section headers
    const sectionMatch = matchSection(trimmed);
    if (sectionMatch) {
      currentSection = sectionMatch;
      inHoldingsSection = true;
      continue;
    }

    // Exit holdings section on known terminators
    if (inHoldingsSection && /^(Total|Summary|Performance|Disclaimer|Page \d)/i.test(trimmed)) {
      // Don't null currentSection immediately — accumulate after terminator lines
      inHoldingsSection = false;
      currentSection = null;
    }

    if (!inHoldingsSection || !currentSection) continue;

    const holding = parseHoldingLine(trimmed, currentSection, snapshotDate);
    if (holding) {
      holdings.push(holding);
      continue;
    }

    const swqValueChf = /SWQ/i.test(trimmed) ? parseSwqValueChf(trimmed) : null;
    if (swqValueChf !== null) {
      skippedChf += swqValueChf;
    } else if (looksLikeRow(trimmed)) {
      errors.push({ line: i + 1, message: `Unable to parse Yuh holding row: ${trimmed.slice(0, 120)}` });
    }
  }

  const statedTotal = fullText.match(TOTAL_ASSETS_RE)?.[1];

  // Map YuhHoldings to ParsedTransaction shape (reused for import pipeline)
  // We carry holding-specific fields inside `description` as serialised JSON and
  // use `transactionType = 'investment'` to distinguish from banking transactions.
  const transactions: ParsedTransaction[] = holdings.map((h) => ({
    date: h.snapshotDate,
    description: h.securityName,
    merchant: h.isin ?? undefined,
    amount: h.valuationChf ?? 0,
    currency: 'CHF',
    transactionType: 'investment',
    rawType: `${h.assetClass}|${h.currency}`,
    category: h.assetClass,
  }));

  return {
    transactions,
    errors,
    summary,
    rowsTotal: statedTotal ? { statedChf: parseSwissNumber(statedTotal), skippedChf } : undefined,
    // Attach the raw holdings array so callers can access typed data
    // without re-parsing the transactions array.
    // @ts-expect-error — extended field not on base ParseResult
    holdings,
  };
}

export type { ParseResult };
