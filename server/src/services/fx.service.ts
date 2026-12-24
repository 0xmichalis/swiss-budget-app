import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { and, desc, eq, sql } from 'drizzle-orm';
import { fetchRate } from '../external/fx-rates.client.js';
import { logger } from '../utils/logger.js';
import type { ParsedTransaction } from '../types/index.js';

/**
 * Hardcoded fallback rates to CHF for when the API is unavailable.
 * These are approximate and should be updated periodically.
 */
const FALLBACK_RATES_TO_CHF: Record<string, number> = {
  ZAR: 0.04822,
};

/**
 * Get the exchange rate from `from` to `to` for a given date.
 * Checks the local DB cache first; falls back to the Frankfurter API and
 * caches the result. Uses hardcoded fallback rates as a last resort.
 */
export async function getRate(
  date: string,
  from: string,
  to: string,
): Promise<number> {
  if (from === to) return 1;

  // Normalise date to YYYY-MM-DD
  const normalisedDate = date.substring(0, 10);

  // Check cache
  const cached = await db
    .select()
    .from(schema.exchangeRates)
    .where(
      and(
        eq(schema.exchangeRates.date, normalisedDate),
        eq(schema.exchangeRates.baseCurrency, from),
        eq(schema.exchangeRates.targetCurrency, to),
      ),
    )
    .limit(1);

  if (cached.length > 0 && cached[0]!.rate !== null) {
    return cached[0]!.rate;
  }

  // Fetch from Frankfurter (will use nearest available trading day)
  let rate: number;
  try {
    rate = await fetchRate(normalisedDate, from, to);
  } catch (err) {
    // Prefer the most recent stored rate for this pair (on or before the date, else any date):
    // a rate a few days old is far closer than treating the amount as CHF. Not cached.
    const [lastKnown] = await db
      .select()
      .from(schema.exchangeRates)
      .where(and(eq(schema.exchangeRates.baseCurrency, from), eq(schema.exchangeRates.targetCurrency, to)))
      .orderBy(sql`${schema.exchangeRates.date} > ${normalisedDate}`, desc(schema.exchangeRates.date))
      .limit(1);
    if (lastKnown?.rate != null) {
      logger.warn({ date: normalisedDate, from, to, rateDate: lastKnown.date }, 'FX API failed, using last stored rate (not cached)');
      return lastKnown.rate;
    }
    // Try hardcoded fallback for known currency pairs — but never cache it,
    // or the approximate rate would be served as historical truth forever
    if (to === 'CHF' && FALLBACK_RATES_TO_CHF[from] !== undefined) {
      logger.warn(
        { date: normalisedDate, from, to },
        'FX API failed, using approximate fallback rate (not cached)',
      );
      return FALLBACK_RATES_TO_CHF[from];
    }
    logger.warn({ err, date: normalisedDate, from, to }, 'FX rate fetch failed');
    throw new Error(`FX rate unavailable for ${from} -> ${to} on ${normalisedDate}`, { cause: err });
  }

  // Cache in DB (ignore conflicts — unique index on date+base+target)
  try {
    await db
      .insert(schema.exchangeRates)
      .values({
        date: normalisedDate,
        baseCurrency: from,
        targetCurrency: to,
        rate,
      })
      .onConflictDoNothing();
  } catch (err) {
    logger.warn({ err }, 'Failed to cache exchange rate');
  }

  return rate;
}

/**
 * Convert any currency amount to CHF using historical rates.
 * If the currency is already CHF, returns the amount unchanged.
 */
export async function convertToChf(
  amount: number,
  currency: string,
  date: string,
): Promise<number> {
  if (currency === 'CHF') return amount;

  const rate = await getRate(date, currency, 'CHF');
  return applyRate(amount, rate);
}

function applyRate(amount: number, rate: number): number {
  return Math.round(amount * rate * 100) / 100;
}

// Two foreign currencies over five years of daily statements. Leave time for
// the last 5s rate lookup and the SQLite write within the client's 30s timeout.
const MAX_IMPORT_RATES = 2 * 366 * 5;
const RATE_LOOKUP_WINDOW_MS = 20_000;
const CONCURRENT_LOOKUPS = 4;

/** Share one lookup per day and currency, including failures. Unresolved rows
 * keep their original amounts and can be re-enriched later. */
export async function convertImportToChf(rows: ParsedTransaction[]) {
  const rates = new Map<string, number | undefined>();
  const pending = rows.values();
  const deadline = performance.now() + RATE_LOOKUP_WINDOW_MS;
  const rateKey = (row: ParsedTransaction) => `${row.date.slice(0, 10)}:${row.currency}`;

  async function fetchRates() {
    for (const row of pending) {
      if (row.currency === 'CHF') continue;
      const key = rateKey(row);
      if (rates.has(key)) continue;
      if (rates.size >= MAX_IMPORT_RATES || performance.now() >= deadline) break;
      // Claim the pair before yielding so other workers can pick a different day.
      rates.set(key, undefined);
      const rate = await getRate(row.date.slice(0, 10), row.currency, 'CHF').catch(() => undefined);
      rates.set(key, rate);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENT_LOOKUPS }, fetchRates));
  return rows.map((row) => {
    if (row.currency === 'CHF') return { ...row, amountChf: row.amount };
    const rate = rates.get(rateKey(row));
    return { ...row, amountChf: rate === undefined ? undefined : applyRate(row.amount, rate) };
  });
}
