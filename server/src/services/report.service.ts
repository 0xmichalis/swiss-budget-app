import { and, count, eq, gte, lt } from 'drizzle-orm';
import { db } from '../db/connection.js';
import { transactions } from '../db/schema.js';
import { getIncomeAndInvested, getPersonalCosts, lastDayOfMonth, monthBounds, roundMoney } from './monthly.service.js';

/** A zero or negative base has no meaningful share. Keep zero numerators distinct. */
function percentage(amount: number, base: number): number | null {
  return base > 0 ? Math.round((amount / base) * 1000) / 10 : null;
}

async function monthTotals(year: number, month: number) {
  const { start } = monthBounds(year, month);
  const last = lastDayOfMonth(year, month);
  const { income, invested } = await getIncomeAndInvested(start, last);
  // Personal costs include joint shares, net refunds and bills spread over several months.
  const costs = await getPersonalCosts(start, last);
  const spending = costs.reduce((sum, cost) => sum + cost.costChf, 0);
  return { income, invested, spending, costs };
}

/** Both report views and chat use these figures. Round only after aggregating personal costs. */
export async function monthlyReport(year: number, month: number) {
  const { start, end } = monthBounds(year, month);
  const { income, invested, spending, costs } = await monthTotals(year, month);
  const previous = month === 1 ? await monthTotals(year - 1, 12) : await monthTotals(year, month - 1);
  const saved = income - spending;

  const categories = new Map<string, { total: number; count: number }>();
  const merchants = new Map<string, { total: number; count: number; category: string }>();
  const daily = new Map<string, number>();
  for (const { row, costChf, month: costMonth } of costs) {
    const category = row.category || 'Uncategorized';
    const cat = categories.get(category) ?? { total: 0, count: 0 };
    cat.total += costChf;
    cat.count++;
    categories.set(category, cat);

    const name = row.merchant || row.description;
    const merchant = merchants.get(name) ?? { total: 0, count: 0, category };
    if (merchant.category !== category) merchant.category = 'Multiple categories';
    merchant.total += costChf;
    merchant.count++;
    merchants.set(name, merchant);

    // A spread bill paid in a different month lands on the first day of this one.
    const date = row.date.startsWith(costMonth) ? row.date : `${costMonth}-01`;
    daily.set(date, (daily.get(date) ?? 0) + costChf);
  }

  const byCategory = Array.from(categories, ([category, { total, count }]) => ({
    category, total: roundMoney(total), count,
    percentage: percentage(total, spending),
    incomePercentage: percentage(total, income),
  })).sort((a, b) => b.total - a.total);

  const topMerchants = Array.from(merchants, ([merchant, { total, count, category }]) => ({
    merchant, total: roundMoney(total), count, category,
    percentage: percentage(total, spending),
    incomePercentage: percentage(total, income),
  })).sort((a, b) => b.total - a.total).slice(0, 10);

  const dailySpending = Array.from(daily, ([date, total]) => ({ date, total: roundMoney(total) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const counts = await db.select({ type: transactions.transactionType, total: count() })
    .from(transactions)
    .where(and(gte(transactions.date, start), lt(transactions.date, end), eq(transactions.isDuplicate, false)))
    .groupBy(transactions.transactionType);
  const txCounts = { income: 0, spending: 0, investment: 0, transfer: 0 };
  let transactionCount = 0;
  for (const { type, total } of counts) {
    transactionCount += total;
    if (type && Object.hasOwn(txCounts, type)) txCounts[type as keyof typeof txCounts] = total;
  }

  return {
    year, month, byCategory, topMerchants, dailySpending,
    summary: {
      income: roundMoney(income), spending: roundMoney(spending), invested: roundMoney(invested),
      saved: roundMoney(saved), savingsRate: percentage(saved, income), spendingRate: percentage(spending, income),
      // Dated transactions and charges allocated to this month differ for spread bills.
      costCount: costs.length, transactionCount, txCounts,
    },
    comparison: {
      income: roundMoney(previous.income), spending: roundMoney(previous.spending), invested: roundMoney(previous.invested),
      incomeChange: percentage(income - previous.income, previous.income),
      spendingChange: percentage(spending - previous.spending, previous.spending),
    },
  };
}

export type MonthlyReport = Awaited<ReturnType<typeof monthlyReport>>;
