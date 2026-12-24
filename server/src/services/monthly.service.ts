import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { changesAccountBalance, isSavingsPotMove } from '../utils/savings-pot.js';
import { eq, and, gte, lt, gt, or, inArray, sql } from 'drizzle-orm';
import { logger } from '../utils/logger.js';
import { convertToChf } from './fx.service.js';

export interface MonthlySummaryResult {
  year: number;
  month: number;
  totalIncome: number;
  totalSpending: number;
  totalSaved: number;
  savingsRate: number;
  totalInvested: number;
  currency: string;
}

export interface AccountReconciliation {
  accountId: number;
  name: string;
  source: string;
  currency: string;
  currentBalance: number | null;
  lastUpdated: string | null;
  transactionCount: number;
  monthNet: number;
  monthNetChf: number;
  estimatedOpeningBalance: number | null;
  estimatedClosingBalance: number | null;
  latestTransactionDate: string | null;
  missingChfCount: number;
  uncategorizedCount: number;
  status: 'ok' | 'warning' | 'needs_attention';
  notes: string[];
}

export interface MonthlyCloseChecklistItem {
  id: string;
  label: string;
  status: 'done' | 'warning' | 'action';
  detail: string;
  actionUrl?: string;
}

export interface MonthlyReconciliationResult {
  year: number;
  month: number;
  transactionCount: number;
  importBatchCount: number;
  uncategorizedCount: number;
  missingChfCount: number;
  unlinkedTransactionCount: number;
  workRelatedCount: number;
  accounts: AccountReconciliation[];
  checklist: MonthlyCloseChecklistItem[];
}

export function monthBounds(year: number, month: number): { start: string; end: string } {
  const paddedMonth = String(month).padStart(2, '0');
  const start = `${year}-${paddedMonth}-01`;
  // Last day of month: first day of next month minus 1
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  const paddedNext = String(nextMonth).padStart(2, '0');
  const end = `${nextYear}-${paddedNext}-01`;
  // We use strict < end for date comparison (ISO string comparison works for YYYY-MM-DD)
  return { start, end };
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function lastDayOfMonth(year: number, month: number): string {
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addMonths(yearMonth: string, offset: number): string {
  const [y, m] = yearMonth.split('-').map(Number);
  const index = y! * 12 + (m! - 1) + offset;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

type TransactionRow = typeof schema.transactions.$inferSelect;

export interface PersonalCost {
  row: TransactionRow;
  /** YYYY-MM the cost is attributed to (differs from row.date for spread bills). */
  month: string;
  /** Personal cost in CHF: positive = money out, negative = refund. */
  costChf: number;
}

/**
 * Personal spending between two dates (inclusive), as the owner experiences it:
 *  - joint-account rows count at the account's personal_share (0.5 for the
 *    household account the couple funds equally), and a row's own
 *    personal_share overrides that for shared bills paid personally;
 *  - account, card and FX fees count as spending;
 *  - refunds and positive spending rows net off instead of adding;
 *  - bills with spread_months > 1 are attributed evenly across the months they
 *    cover (quarterly tax, mortgage interest, STWE, annual memberships).
 * Work-related and duplicate rows are excluded.
 */
/**
 * CHF value of a transaction. Rows imported without a CHF amount (FX was unavailable at import)
 * are converted at the rate for their date instead of being counted as if already in CHF.
 */
async function chfOf(row: { amount: number; amountChf: number | null; currency: string; date: string }): Promise<number> {
  if (row.amountChf != null) return row.amountChf;
  if (row.currency === 'CHF') return row.amount;
  try {
    return await convertToChf(row.amount, row.currency, row.date);
  } catch (err) {
    logger.warn({ err, currency: row.currency, date: row.date }, 'No FX rate at all; counting amount at face value');
    return row.amount;
  }
}

export async function getPersonalCosts(dateFrom: string, dateTo: string): Promise<PersonalCost[]> {
  const accounts = await db.select().from(schema.accounts);
  const shareByAccount = new Map(accounts.map((a) => [a.id, a.personalShare ?? 1]));

  const rows = await db
    .select()
    .from(schema.transactions)
    .where(
      and(
        inArray(schema.transactions.transactionType, ['spending', 'refund', 'fee']),
        eq(schema.transactions.isDuplicate, false),
        eq(schema.transactions.isWorkRelated, false),
        or(
          and(gte(schema.transactions.date, dateFrom), sql`${schema.transactions.date} <= ${dateTo}`),
          gt(schema.transactions.spreadMonths, 1),
        ),
      ),
    );

  const costs: PersonalCost[] = [];
  for (const row of rows) {
    const share = row.personalShare ?? (row.accountId != null ? shareByAccount.get(row.accountId) ?? 1 : 1);
    const cost = -(await chfOf(row)) * share;
    const spread = row.spreadMonths ?? 1;
    if (spread > 1) {
      const startMonth = row.spreadStart ?? row.date.slice(0, 7);
      for (let i = 0; i < spread; i++) {
        const month = addMonths(startMonth, i);
        const monthStart = `${month}-01`;
        if (monthStart >= dateFrom.slice(0, 7) + '-01' && monthStart <= dateTo) {
          costs.push({ row, month, costChf: cost / spread });
        }
      }
    } else if (row.date >= dateFrom && row.date <= dateTo) {
      costs.push({ row, month: row.date.slice(0, 7), costChf: cost });
    }
  }
  return costs;
}

/**
 * Income and net investments between two dates (inclusive), in CHF.
 *  - Income on a joint account counts at the same personal share as joint spending.
 *  - Invested is purchases minus sales, so selling lowers it (negative = more sold than bought).
 */
export async function getIncomeAndInvested(dateFrom: string, dateTo: string): Promise<{ income: number; invested: number }> {
  const accounts = await db.select().from(schema.accounts);
  const shareByAccount = new Map(accounts.map((a) => [a.id, a.personalShare ?? 1]));
  const rows = await db
    .select()
    .from(schema.transactions)
    .where(
      and(
        inArray(schema.transactions.transactionType, ['income', 'investment']),
        gte(schema.transactions.date, dateFrom),
        sql`${schema.transactions.date} <= ${dateTo}`,
        eq(schema.transactions.isDuplicate, false),
      ),
    );

  let income = 0;
  let invested = 0;
  for (const row of rows) {
    const amountChf = await chfOf(row);
    if (row.transactionType === 'income') {
      income += amountChf * (row.personalShare ?? (row.accountId != null ? shareByAccount.get(row.accountId) ?? 1 : 1));
    } else {
      invested -= amountChf;
    }
  }
  return { income, invested };
}

export async function getMonthlySummary(year: number, month: number): Promise<MonthlySummaryResult> {
  const { start } = monthBounds(year, month);

  // Always computed from transactions (~1 ms per month). A stored cache went stale whenever rows
  // were recategorised outside the app.

  // Income and investments are cash-basis; spending is the personal view
  // (joint share, refunds netted, lumpy bills spread) from getPersonalCosts.
  const { income: totalIncome, invested: totalInvested } = await getIncomeAndInvested(start, lastDayOfMonth(year, month));
  const costs = await getPersonalCosts(start, lastDayOfMonth(year, month));
  const totalSpending = costs.reduce((sum, c) => sum + c.costChf, 0);

  const totalSaved = totalIncome - totalSpending;
  const savingsRate = totalIncome > 0 ? (totalSaved / totalIncome) * 100 : 0;

  const result: MonthlySummaryResult = {
    year,
    month,
    totalIncome,
    totalSpending,
    totalSaved,
    savingsRate,
    totalInvested,
    currency: 'CHF',
  };

  return result;
}

export async function getTrend(months: number = 12): Promise<MonthlySummaryResult[]> {
  const results: MonthlySummaryResult[] = [];
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1; // 1-indexed

  for (let i = months - 1; i >= 0; i--) {
    let year = currentYear;
    let month = currentMonth - i;
    while (month <= 0) {
      month += 12;
      year -= 1;
    }
    const summary = await getMonthlySummary(year, month);
    results.push(summary);
  }

  return results;
}

export async function getMonthlyReconciliation(year: number, month: number): Promise<MonthlyReconciliationResult> {
  const { start, end } = monthBounds(year, month);

  const rows = await db
    .select()
    .from(schema.transactions)
    .where(
      and(
        gte(schema.transactions.date, start),
        lt(schema.transactions.date, end),
        eq(schema.transactions.isDuplicate, false),
      ),
    );

  const accounts = await db.select().from(schema.accounts);

  const importBatchRows = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.importBatches)
    .where(
      and(
        gte(schema.importBatches.createdAt, start),
        lt(schema.importBatches.createdAt, end),
      ),
    );

  const afterMonthTotals = await db
    .select({
      accountId: schema.transactions.accountId,
      currency: schema.transactions.currency,
      total: sql<number>`coalesce(sum(${schema.transactions.amount}), 0)`,
    })
    .from(schema.transactions)
    .where(
      and(
        gte(schema.transactions.date, end),
        eq(schema.transactions.isDuplicate, false),
        changesAccountBalance(),
      ),
    )
    .groupBy(schema.transactions.accountId, schema.transactions.currency);

  const afterMonthNetByAccountCurrency = new Map<string, number>();
  for (const row of afterMonthTotals) {
    if (row.accountId === null) continue;
    afterMonthNetByAccountCurrency.set(`${row.accountId}:${row.currency}`, row.total ?? 0);
  }

  const accountRows = accounts.map((account): AccountReconciliation => {
    const monthRows = rows.filter((row) => row.accountId === account.id);

    const balanceRows = monthRows.filter((row) => !isSavingsPotMove(row.rawType));
    const monthNet = balanceRows
      .filter((row) => row.currency === account.currency)
      .reduce((sum, row) => sum + row.amount, 0);

    const monthNetChf = balanceRows.reduce((sum, row) => sum + (row.amountChf ?? row.amount), 0);

    const afterMonthNet = afterMonthNetByAccountCurrency.get(`${account.id}:${account.currency}`) ?? 0;

    const estimatedClosingBalance = account.currentBalance === null || account.currentBalance === undefined
      ? null
      : roundMoney(account.currentBalance - afterMonthNet);
    const estimatedOpeningBalance = estimatedClosingBalance === null
      ? null
      : roundMoney(estimatedClosingBalance - monthNet);

    const missingChfCount = monthRows.filter((row) => row.currency !== 'CHF' && row.amountChf === null).length;
    const uncategorizedCount = monthRows.filter((row) => row.transactionType === 'spending' && !row.category).length;
    const latestTransactionDate = monthRows
      .map((row) => row.date)
      .sort((a, b) => b.localeCompare(a))[0] ?? null;

    const notes: string[] = [];
    if (account.currentBalance === null || account.currentBalance === undefined) {
      notes.push('No current balance saved');
    }
    if (missingChfCount > 0) {
      notes.push(`${missingChfCount} transaction${missingChfCount === 1 ? '' : 's'} missing CHF conversion`);
    }
    if (uncategorizedCount > 0) {
      notes.push(`${uncategorizedCount} spending transaction${uncategorizedCount === 1 ? '' : 's'} uncategorized`);
    }
    if (monthRows.length === 0) {
      notes.push('No linked transactions this month');
    }

    const status = account.currentBalance === null || account.currentBalance === undefined || monthRows.length === 0
      ? 'needs_attention'
      : missingChfCount > 0 || uncategorizedCount > 0
        ? 'warning'
        : 'ok';

    return {
      accountId: account.id,
      name: account.name,
      source: account.source,
      currency: account.currency,
      currentBalance: account.currentBalance ?? null,
      lastUpdated: account.lastUpdated ?? null,
      transactionCount: monthRows.length,
      monthNet: roundMoney(monthNet),
      monthNetChf: roundMoney(monthNetChf),
      estimatedOpeningBalance,
      estimatedClosingBalance,
      latestTransactionDate,
      missingChfCount,
      uncategorizedCount,
      status,
      notes,
    };
  });

  const transactionCount = rows.length;
  const uncategorizedCount = rows.filter((row) => row.transactionType === 'spending' && !row.category).length;
  const missingChfCount = rows.filter((row) => row.currency !== 'CHF' && row.amountChf === null).length;
  const unlinkedTransactionCount = rows.filter((row) => row.accountId === null).length;
  const workRelatedCount = rows.filter((row) => row.isWorkRelated).length;
  const importBatchCount = importBatchRows[0]?.count ?? 0;

  const checklist: MonthlyCloseChecklistItem[] = [
    {
      id: 'import',
      label: 'Import transactions',
      status: transactionCount > 0 ? 'done' : 'action',
      detail: transactionCount > 0
        ? `${transactionCount} transaction${transactionCount === 1 ? '' : 's'} found for the month`
        : 'No transactions found for this month',
      actionUrl: '/import',
    },
    {
      id: 'reconcile',
      label: 'Reconcile accounts',
      status: unlinkedTransactionCount > 0
        ? 'action'
        : accountRows.some((account) => account.status !== 'ok')
          ? 'warning'
          : 'done',
      detail: unlinkedTransactionCount > 0
        ? `${unlinkedTransactionCount} transaction${unlinkedTransactionCount === 1 ? '' : 's'} are not linked to an account`
        : `${accountRows.filter((account) => account.status === 'ok').length} of ${accountRows.length} accounts look clean`,
      actionUrl: '/review',
    },
    {
      id: 'categorize',
      label: 'Categorize spending',
      status: uncategorizedCount === 0 ? 'done' : 'action',
      detail: uncategorizedCount === 0
        ? 'All spending transactions have categories'
        : `${uncategorizedCount} spending transaction${uncategorizedCount === 1 ? '' : 's'} need a category`,
      actionUrl: '/review',
    },
    {
      id: 'currency',
      label: 'Check currency conversion',
      status: missingChfCount === 0 ? 'done' : 'warning',
      detail: missingChfCount === 0
        ? 'All foreign-currency transactions have CHF values'
        : `${missingChfCount} foreign-currency transaction${missingChfCount === 1 ? '' : 's'} need CHF enrichment`,
      actionUrl: '/review',
    },
    {
      id: 'review',
      label: 'Review monthly report',
      status: transactionCount > 0 && uncategorizedCount === 0 && missingChfCount === 0 ? 'done' : 'warning',
      detail: workRelatedCount > 0
        ? `${workRelatedCount} work-related transaction${workRelatedCount === 1 ? '' : 's'} excluded from personal spending`
        : 'Report is ready for review once the checks above are clear',
      actionUrl: '/reports',
    },
  ];

  return {
    year,
    month,
    transactionCount,
    importBatchCount,
    uncategorizedCount,
    missingChfCount,
    unlinkedTransactionCount,
    workRelatedCount,
    accounts: accountRows,
    checklist,
  };
}
