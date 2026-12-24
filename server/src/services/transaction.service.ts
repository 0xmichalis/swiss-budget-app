import Papa from 'papaparse';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { eq, and, gte, lte, like, or, sql, desc, asc, ne, isNull } from 'drizzle-orm';
import type { ParsedTransaction, TransactionFilters } from '../types/index.js';
import { convertToChf } from './fx.service.js';
import { logger } from '../utils/logger.js';

/** ParsedTransaction extended with optional pre-computed CHF amount from FX enrichment */
export type EnrichedTransaction = ParsedTransaction & { amountChf?: number };
type TransactionWriter = Pick<typeof db, 'insert'>;

/**
 * Bulk insert parsed transactions into the database.
 * Returns the number of rows successfully inserted.
 */
export function importFromSource(
  database: TransactionWriter,
  source: string,
  accountIdFor: (currency: string) => number | null,
  parsedRows: EnrichedTransaction[],
  batchId: string,
): number {
  if (parsedRows.length === 0) return 0;

  let inserted = 0;

  // Insert in chunks to avoid SQLite parameter limits
  const CHUNK_SIZE = 200;
  for (let i = 0; i < parsedRows.length; i += CHUNK_SIZE) {
    const chunk = parsedRows.slice(i, i + CHUNK_SIZE);
    const values = chunk.map((tx) => ({
      accountId: accountIdFor(tx.currency) ?? undefined,
      source,
      date: tx.date,
      description: tx.description,
      merchant: tx.merchant ?? undefined,
      amount: tx.amount,
      currency: tx.currency,
      amountChf: tx.amountChf ?? undefined,
      foreignCurrency: tx.foreignCurrency ?? undefined,
      foreignAmount: tx.foreignAmount ?? undefined,
      category: tx.category ?? undefined,
      categoryConfidence: tx.categoryConfidence ?? undefined,
      categorySource: tx.categorySource ?? undefined,
      transactionType: tx.transactionType,
      rawType: tx.rawType,
      // Keep only the identifying suffix, even if a statement includes the full number.
      cardNumber: tx.cardNumber?.trim().match(/\d{4}$/)?.[0],
      location: tx.location ?? undefined,
      isDuplicate: false,
      importBatchId: batchId,
      mortgageAccount: tx.mortgageAccount ?? undefined,
      createdAt: new Date().toISOString(),
    }));

    try {
      database.insert(schema.transactions).values(values).run();
      inserted += chunk.length;
    } catch (err) {
      logger.error({ err, batchId }, 'Failed to insert transaction chunk');
      throw err;
    }
  }

  return inserted;
}

export interface TransactionRow {
  id: number;
  accountId: number | null;
  source: string;
  date: string;
  description: string;
  merchant: string | null;
  amount: number;
  currency: string;
  amountChf: number | null;
  foreignCurrency: string | null;
  foreignAmount: number | null;
  category: string | null;
  categoryConfidence: number | null;
  categorySource: string | null;
  transactionType: string | null;
  rawType: string | null;
  cardNumber: string | null;
  location: string | null;
  isDuplicate: boolean | null;
  importBatchId: string | null;
  createdAt: string | null;
}

export interface PaginatedTransactions {
  data: TransactionRow[];
  total: number;
  page: number;
  pageSize: number;
}

/** All non-duplicate transactions as CSV, oldest first. */
export async function exportTransactionsCsv(): Promise<string> {
  const t = schema.transactions;
  const rows = await db
    .select({
      date: t.date,
      source: t.source,
      description: t.description,
      merchant: t.merchant,
      amount: t.amount,
      currency: t.currency,
      amountChf: t.amountChf,
      category: t.category,
      transactionType: t.transactionType,
    })
    .from(t)
    .where(or(eq(t.isDuplicate, false), sql`${t.isDuplicate} IS NULL`))
    .orderBy(asc(t.date), asc(t.id));
  // Merchants choose the description text, so don't let a spreadsheet run it as a formula.
  return Papa.unparse(
    {
      fields: ['date', 'source', 'description', 'merchant', 'amount', 'currency', 'amountChf', 'category', 'transactionType'],
      data: rows,
    },
    { escapeFormulae: true },
  );
}

/**
 * Fetch transactions with optional filtering and pagination.
 */
export async function getTransactions(
  filters: TransactionFilters,
): Promise<PaginatedTransactions> {
  const page = filters.page ?? 1;
  const pageSize = Math.min(filters.pageSize ?? 50, 500);
  const offset = (page - 1) * pageSize;

  // Build where conditions
  const conditions = [];

  // Only show non-duplicates by default
  conditions.push(
    or(
      eq(schema.transactions.isDuplicate, false),
      sql`${schema.transactions.isDuplicate} IS NULL`,
    )!,
  );

  if (filters.dateFrom) {
    conditions.push(gte(schema.transactions.date, filters.dateFrom));
  }

  if (filters.dateTo) {
    conditions.push(lte(schema.transactions.date, filters.dateTo));
  }

  if (filters.source) {
    conditions.push(eq(schema.transactions.source, filters.source));
  }

  if (filters.currency) {
    conditions.push(eq(schema.transactions.currency, filters.currency));
  }

  if (filters.category) {
    conditions.push(eq(schema.transactions.category, filters.category));
  }

  if (filters.transactionType) {
    conditions.push(
      eq(schema.transactions.transactionType, filters.transactionType),
    );
  }

  if (filters.search) {
    const searchPattern = `%${filters.search}%`;
    conditions.push(
      or(
        like(schema.transactions.description, searchPattern),
        like(schema.transactions.merchant, searchPattern),
      )!,
    );
  }

  if (filters.amountMin !== undefined) {
    conditions.push(gte(schema.transactions.amount, filters.amountMin));
  }

  if (filters.amountMax !== undefined) {
    conditions.push(lte(schema.transactions.amount, filters.amountMax));
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  // Count total
  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.transactions)
    .where(where);

  const total = countResult[0]?.count ?? 0;

  // Build orderBy
  const sortColumnMap = {
    date: schema.transactions.date,
    amount: schema.transactions.amount,
    source: schema.transactions.source,
    category: schema.transactions.category,
    currency: schema.transactions.currency,
  } as const;

  const dirFn = filters.sortDir === 'asc' ? asc : desc;
  const sortColumn = filters.sortBy ? sortColumnMap[filters.sortBy] : null;
  const orderClauses = sortColumn
    ? [dirFn(sortColumn), desc(schema.transactions.id)]
    : [desc(schema.transactions.date), desc(schema.transactions.id)];

  // Fetch page
  const data = await db
    .select()
    .from(schema.transactions)
    .where(where)
    .orderBy(...orderClauses)
    .limit(pageSize)
    .offset(offset);

  return {
    data: data as TransactionRow[],
    total,
    page,
    pageSize,
  };
}

/**
 * Update the category for a single transaction.
 */
export async function updateCategory(
  id: number,
  category: string,
  source: 'manual' = 'manual',
): Promise<void> {
  await db
    .update(schema.transactions)
    .set({
      category,
      categorySource: source,
      categoryConfidence: 1.0,
    })
    .where(eq(schema.transactions.id, id));
  await invalidateMonthlySummaries();
}

/**
 * Monthly summaries are cached per month — any transaction edit can change
 * them, so drop the whole cache (it is tiny and rebuilt on demand).
 */
async function invalidateMonthlySummaries(): Promise<void> {
  try {
    await db.delete(schema.monthlySummaries);
  } catch (err) {
    logger.warn({ err }, 'Failed to invalidate monthly summary cache');
  }
}

export async function toggleWorkRelated(id: number): Promise<{ id: number; isWorkRelated: boolean }> {
  const [row] = await db
    .select({ isWorkRelated: schema.transactions.isWorkRelated })
    .from(schema.transactions)
    .where(eq(schema.transactions.id, id));

  const newValue = !(row?.isWorkRelated ?? false);
  await db
    .update(schema.transactions)
    .set({ isWorkRelated: newValue })
    .where(eq(schema.transactions.id, id));

  await invalidateMonthlySummaries();
  return { id, isWorkRelated: newValue };
}

/**
 * Re-enrich amountChf for non-CHF transactions that are either:
 *  - missing amountChf (null), or
 *  - have amountChf suspiciously equal to amount (bad 1:1 fallback).
 * Uses convertToChf which has its own fallback rates for unreliable APIs.
 * Returns the number of rows updated.
 */
export async function reEnrichChfAmounts(): Promise<{ updated: number; failed: number }> {
  // Find all non-CHF rows where amountChf is null or equal to amount (bad 1:1 rate)
  const rows = await db
    .select({
      id: schema.transactions.id,
      amount: schema.transactions.amount,
      currency: schema.transactions.currency,
      date: schema.transactions.date,
      amountChf: schema.transactions.amountChf,
    })
    .from(schema.transactions)
    .where(
      and(
        ne(schema.transactions.currency, 'CHF'),
        or(
          isNull(schema.transactions.amountChf),
          sql`${schema.transactions.amountChf} = ${schema.transactions.amount}`,
        ),
      ),
    );

  let updated = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const chf = await convertToChf(row.amount, row.currency, row.date);
      await db
        .update(schema.transactions)
        .set({ amountChf: chf })
        .where(eq(schema.transactions.id, row.id));
      updated++;
    } catch {
      failed++;
    }
  }

  if (updated > 0) await invalidateMonthlySummaries();
  logger.info({ updated, failed, total: rows.length }, 'Re-enrichment completed');
  return { updated, failed };
}
