import pdf from 'pdf-parse';
import { parseSwissNumber } from '../utils/currency.js';
import type { YuhHolding } from './yuh-pdf.js';
import { looksLikeRow } from './statement-check.js';
import type { ParseResult } from './types.js';

/**
 * Parse a VIAC Invest portfolio PDF.
 *
 * The VIAC PDF has a well-structured layout:
 * - Page 2: Portfolio overview (balance, deposits, withdrawals, return)
 * - Page 4: Asset class + currency breakdown
 * - Page 6: Securities overview (individual fund holdings with ISINs)
 * - Page 8: Transaction history
 *
 * The securities overview (page 6) has this structure:
 *   Asset class | FX | Quantity | Name | ISIN | Initial price | Price | Return % | Share % | Share CHF
 *
 * Liquidity line:
 *   "Invest Account CHF 500.00 0.00% Interest 35.00% 500.00"
 *
 * Equity lines:
 *   "Switzerland CHF 3.00 VIAC Equity Switzerland CH1336969154 110.00 108.00 -1.82% 25.00% 324.00"
 */
export async function parseViacPdf(buffer: Buffer): Promise<ParseResult & { holdings: YuhHolding[] }> {
  const pdfData = await pdf(buffer);
  const fullText: string = pdfData.text;

  const snapshotDate = parseSnapshotDate(fullText);
  const summary = parseSummary(fullText);

  const holdings: YuhHolding[] = [];
  const errors: ParseResult['errors'] = [];

  const lines = fullText.split('\n');

  // The PDF text extraction puts securities data BEFORE the "Securities overview" header.
  // The actual data follows the "Asset classFXQuantityNameISIN..." header row.
  let inSecuritiesSection = false;
  let currentAssetClass: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;

    // Detect the table header row that precedes the securities data
    if (/^Asset class\s*FX/i.test(line) || /^Asset classFX/i.test(line)) {
      inSecuritiesSection = true;
      continue;
    }

    // Exit on section boundaries
    if (inSecuritiesSection && /^(Contract |Securities overview|Performance overview|Transactions |Appendix|Remarks)/i.test(line)) {
      inSecuritiesSection = false;
      currentAssetClass = null;
      continue;
    }

    if (!inSecuritiesSection) continue;

    // Skip sub-header lines
    if (/^(in CHF|since inception|Share|Price|Return)/i.test(line)) continue;

    // Detect asset class sub-headers
    if (/^Liquidity$/i.test(line)) {
      currentAssetClass = 'Liquidity';
      continue;
    }
    if (/^Equity$/i.test(line)) {
      currentAssetClass = 'Equity';
      continue;
    }

    let holding: YuhHolding | null = null;
    if (currentAssetClass === 'Liquidity') holding = parseLiquidityLine(line, snapshotDate);
    else if (currentAssetClass === 'Equity') holding = parseEquityLine(line, snapshotDate);

    if (holding) {
      holdings.push(holding);
    } else if (looksLikeRow(line)) {
      errors.push({ line: i + 1, message: `Unable to parse VIAC holding row: ${line.slice(0, 120)}` });
    }
  }

  const transactions = holdings.map((h) => ({
    date: h.snapshotDate,
    description: h.securityName,
    merchant: h.isin ?? undefined,
    amount: h.valuationChf ?? 0,
    currency: 'CHF',
    transactionType: 'investment' as const,
    rawType: `${h.assetClass}|${h.currency}`,
    category: h.assetClass,
  }));

  return {
    transactions,
    errors,
    summary,
    // The balance is the invest account plus every security
    rowsTotal: summary?.totalValue === undefined ? undefined : { statedChf: summary.totalValue, skippedChf: 0 },
    holdings,
  };
}

/**
 * Parse a liquidity line like:
 *   "Invest Account CHF 500.00 0.00% Interest 35.00% 500.00"
 */
function parseLiquidityLine(line: string, snapshotDate: string): YuhHolding | null {
  if (!/invest account/i.test(line)) return null;

  // Extract the numbers from the line
  const nums = extractNumbers(line);
  if (nums.length < 2) return null;

  // Last number is the valuation in CHF, second-to-last is the percentage
  const valuationChf = nums[nums.length - 1] ?? null;

  // Extract percentage
  const pctMatch = line.match(/([\d.]+)%\s*[\d']+\.\d{2}\s*$/);
  const portfolioPercentage = pctMatch ? parseFloat(pctMatch[1]!) : null;

  return {
    securityName: 'VIAC Invest Account',
    isin: null,
    assetClass: 'Cash',
    currency: 'CHF',
    quantity: valuationChf,
    averagePrice: null,
    marketPrice: null,
    valuationChf,
    portfolioPercentage,
    snapshotDate,
  };
}

/**
 * Parse an equity line from VIAC PDF text extraction.
 *
 * The PDF text comes concatenated without spaces:
 *   "SwitzerlandCHF3.00VIAC Equity SwitzerlandCH1336969154110.00108.00-1.82%25.00%324.00"
 *
 * Strategy:
 * 1. Find ISIN (CH + 10 digits)
 * 2. Before ISIN: extract region, currency, quantity, and fund name
 * 3. After ISIN: split on percentage signs to extract prices, return%, share%, valuation
 */
function parseEquityLine(line: string, snapshotDate: string): YuhHolding | null {
  // Must contain an ISIN
  const isinMatch = line.match(/(CH\d{10})/);
  if (!isinMatch) return null;
  const isin = isinMatch[1]!;

  const isinIdx = line.indexOf(isin);
  const beforeIsin = line.substring(0, isinIdx);
  const afterIsin = line.substring(isinIdx + isin.length);

  // Before ISIN: "SwitzerlandCHF3.00VIAC Equity Switzerland" or "Developed MarketsCHF1.00VIAC Equity Europe"
  // Extract currency and quantity
  const beforeMatch = beforeIsin.match(/(CHF|USD|EUR)([\d.]+)(.*)/);
  let quantity: number | null = null;
  let securityName = '';

  if (beforeMatch) {
    quantity = parseFloat(beforeMatch[2]!);
    securityName = beforeMatch[3]!.trim();
  }

  if (!securityName) securityName = `VIAC Fund ${isin}`;

  // After ISIN: "110.00108.00-1.82%25.00%324.00"
  // The numbers are concatenated. We know the structure:
  //   {initialPrice}{currentPrice}{returnPct}%{sharePct}%{valuationChf}
  //
  // Split on percentage signs first
  const parts = afterIsin.split('%');
  // parts[0] = "110.00108.00-1.82"  (prices + return value)
  // parts[1] = "25.00"              (share percentage)
  // parts[2] = "324.00"             (valuation in CHF)

  let averagePrice: number | null = null;
  let marketPrice: number | null = null;
  let portfolioPercentage: number | null = null;
  let valuationChf: number | null = null;

  if (parts.length >= 3) {
    // Valuation is the last part
    const valStr = parts[parts.length - 1]!.trim();
    if (valStr) valuationChf = parseSwissNumber(valStr);

    // Share percentage is second-to-last
    const shareStr = parts[parts.length - 2]!.trim();
    if (shareStr) portfolioPercentage = parseFloat(shareStr);

    // First part has: initialPrice + currentPrice + returnValue concatenated
    // e.g. "110.00108.00-1.82" or "99.0098.00-1.01"
    // Numbers with exactly 2 decimal places are prices (xxx.xx format)
    // The return value at the end is negative and has fewer digits
    const priceBlock = parts[0]!;
    // Match numbers with exactly 2 decimal digits (prices), greedily from left
    // Use a regex that matches N+.NN patterns (not NNN.NNNNN which is two concatenated)
    const priceNums: number[] = [];
    let remaining = priceBlock;
    // Strip leading negative/return value from the end
    remaining = remaining.replace(/-\d+\.\d+$/, '');
    // Now split concatenated prices: "110.00108.00" → "110.00", "108.00"
    const priceRe = /(\d+\.\d{2})/g;
    let pm;
    while ((pm = priceRe.exec(remaining)) !== null) {
      priceNums.push(parseFloat(pm[1]!));
    }
    if (priceNums.length >= 2) {
      averagePrice = priceNums[0] ?? null;
      marketPrice = priceNums[1] ?? null;
    }
  }

  return {
    securityName,
    isin,
    assetClass: 'Funds',
    currency: 'CHF',
    quantity,
    averagePrice,
    marketPrice,
    valuationChf,
    portfolioPercentage,
    snapshotDate,
  };
}

function extractNumbers(text: string): number[] {
  const matches = text.match(/[\d']+\.\d{2,}/g);
  if (!matches) return [];
  return matches.map((m) => parseSwissNumber(m)).filter((n) => !isNaN(n));
}

function parseSnapshotDate(text: string): string {
  // VIAC prints: "Reporting as of DD.MM.YYYY" or "Reporting date DD.MM.YYYY"
  const dateRe = /(?:Reporting\s+(?:as\s+of|date)\s*)(\d{1,2})[./](\d{1,2})[./](\d{4})/i;
  const m = text.match(dateRe);
  if (m && m[1] && m[2] && m[3]) {
    const day = m[1].padStart(2, '0');
    const month = m[2].padStart(2, '0');
    return `${m[3]}-${month}-${day}`;
  }
  return new Date().toISOString().slice(0, 10);
}

function parseSummary(text: string): ParseResult['summary'] {
  const summary: ParseResult['summary'] = {};

  // The total row in VIAC PDF text is concatenated:
  // "Total1'000.000.00-2.00%-20.00980.00"
  // Format: Total{deposits}{withdrawals}{returnPct}%{returnChf}{balance}
  const totalRe = /Total([\d']+\.\d{2})([\d']+\.\d{2})(-?\d+\.\d+)%(-?[\d']+\.\d{2})([\d']+\.\d{2})/;
  const totalM = text.match(totalRe);
  if (totalM) {
    summary.totalValue = parseSwissNumber(totalM[5]!);
    summary.performanceMwr = parseFloat(totalM[3]!);
    summary.absolutePerformance = parseSwissNumber(totalM[4]!);
  }

  return summary;
}

export type { ParseResult };
