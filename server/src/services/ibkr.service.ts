/**
 * Interactive Brokers sync: positions and cash from one Flex report, read only.
 *
 * The report is fetched and checked in full before anything is stored, so a failed or incomplete
 * one keeps the last good snapshot. Snapshots carry the report's date, not the day of the sync.
 */
import { eq } from 'drizzle-orm';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { fetchFlexReport } from '../external/ibkr.client.js';
import { IbkrError, type FlexPosition } from '../parsers/ibkr-flex.js';
import { today } from '../utils/date.js';
import { logger } from '../utils/logger.js';
import { replaceSnapshotHoldings } from './current-holdings.js';
import { getRate } from './fx.service.js';
import { upsertCashAccount } from './investment.service.js';

/**
 * Futures and CFDs report the size of the contract as their value, which is exposure, not money
 * you own. They are listed without a value rather than inflating net worth.
 */
const NOTIONAL_CATEGORIES = new Set(['FUT', 'FSFOP', 'FSOPT', 'CFD', 'FXCFD']);

export interface IbkrSyncResult {
  snapshotDate: string;
  positions: number;
  cashAccounts: number;
  totalValueChf: number;
  /** Currencies without an exchange rate. Positions in them have no CHF value. */
  missingRates: string[];
  /** Futures and CFDs, which are listed without a value. */
  unvaluedPositions: string[];
}

let running: Promise<IbkrSyncResult> | null = null;

/** A second request while a sync runs shares its result: IBKR limits requests per token. */
export function syncIbkrPortfolio(): Promise<IbkrSyncResult> {
  running ??= sync().finally(() => { running = null; });
  return running;
}

async function sync(): Promise<IbkrSyncResult> {
  const { date, positions, cash } = await fetchFlexReport();
  // A snapshot from the future would hide every later one.
  if (date > today()) throw new IbkrError('The IBKR report is dated in the future');
  const open = positions.filter((p) => p.quantity !== 0);

  // Complete the remote lookups before starting the SQLite transaction.
  const currencies = [...new Set([...open.map((p) => p.currency), ...cash.keys()])];
  const rates = new Map(await Promise.all(
    currencies.map(async (currency) => [currency, await getRate(date, currency, 'CHF').catch(() => null)] as const),
  ));
  const rows = open.map((p) => toHolding(p, date, rates.get(p.currency) ?? null));

  const cashAccounts = db.transaction((tx) => {
    replaceSnapshotHoldings(tx, 'IBKR', date, rows);
    const known = new Set(tx.select({ currency: schema.accounts.currency })
      .from(schema.accounts).where(eq(schema.accounts.source, 'ibkr')).all().map((a) => a.currency));
    // A currency that left the report has been spent or converted.
    const balances = new Map([...[...known].map((currency) => [currency, 0] as const), ...cash]);
    let updated = 0;
    for (const [currency, balance] of balances) {
      if (balance === 0 && !known.has(currency)) continue;
      if (upsertCashAccount(tx, { currency, balance }, 'IBKR', date)) updated++;
    }
    return updated;
  });

  const result: IbkrSyncResult = {
    snapshotDate: date,
    positions: rows.length,
    cashAccounts,
    totalValueChf: Math.round(rows.reduce((sum, r) => sum + (r.valuationChf ?? 0), 0) * 100) / 100,
    missingRates: currencies.filter((currency) => rates.get(currency) === null),
    unvaluedPositions: open.filter((p) => NOTIONAL_CATEGORIES.has(p.assetCategory)).map((p) => p.symbol),
  };
  if (result.missingRates.length > 0) logger.warn({ currencies: result.missingRates }, 'No exchange rate for IBKR currencies');
  logger.info({ positions: result.positions, cashAccounts, snapshotDate: date }, 'IBKR portfolio synced');
  return result;
}

function toHolding(p: FlexPosition, date: string, rate: number | null) {
  const value = NOTIONAL_CATEGORIES.has(p.assetCategory) ? null : p.value;
  const name = p.description === p.symbol ? p.symbol : `${p.description} (${p.symbol})`;
  return {
    securityName: `IBKR ${name}`,
    isin: p.isin,
    assetClass: p.assetCategory,
    currency: p.currency,
    quantity: p.quantity,
    averagePrice: p.costBasisPrice,
    marketPrice: p.markPrice,
    priceDate: date,
    valuationOriginal: value,
    exchangeRate: rate,
    valuationChf: value === null || rate === null ? null : Math.round(value * rate * 100) / 100,
    snapshotDate: date,
    createdAt: new Date().toISOString(),
  };
}
