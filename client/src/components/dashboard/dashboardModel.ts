import type { MonthlySummary } from '@/api/monthly';
import type { NetWorthSummary } from '@/api/networth';
import { formatCurrency } from '@/utils/formatCurrency';

/** Pure dashboard logic (no React), kept separate so it can be unit-tested. */

export interface AttentionItem {
  title: string;
  detail: string;
  tone: 'positive' | 'warning' | 'negative' | 'neutral';
}

export function hasMonthlyActivity(monthly: MonthlySummary | null | undefined) {
  if (!monthly) return false;
  return (
    monthly.totalIncome !== 0 ||
    monthly.totalSpending !== 0 ||
    monthly.totalSaved !== 0 ||
    monthly.totalInvested !== 0
  );
}

/**
 * The month the dashboard judges cash flow on: the latest one with imported activity.
 * With `today`, the month still in progress is passed over when an earlier month has data —
 * on the 1st, "CHF 0 income, savings rate 0%" is a calendar artefact, not a finding.
 */
export function findLatestUsableMonth(trend: MonthlySummary[] | undefined, today?: Date) {
  if (!trend || trend.length === 0) return null;
  const newestFirst = [...trend].reverse();
  if (today) {
    const inProgress = (m: MonthlySummary) => m.year === today.getFullYear() && m.month === today.getMonth() + 1;
    const settled = newestFirst.find((m) => !inProgress(m) && hasMonthlyActivity(m));
    if (settled) return settled;
  }
  return newestFirst.find(hasMonthlyActivity) ?? trend[trend.length - 1] ?? null;
}

export function buildAttentionItems({
  netWorth,
  monthly,
  ltv,
  snapshotCount,
  latestPeriodLabel,
  currentPeriodHasData,
}: {
  netWorth: NetWorthSummary | undefined;
  monthly: MonthlySummary | null | undefined;
  ltv: number | null;
  snapshotCount: number;
  latestPeriodLabel: string;
  currentPeriodHasData: boolean;
}): AttentionItem[] {
  const savingsRate = monthly?.savingsRate ?? 0;
  const saved = monthly?.totalSaved ?? 0;
  const items: AttentionItem[] = [];

  const unpriced = netWorth?.unpricedAssets ?? [];
  if (unpriced.length > 0) {
    items.push({
      title: 'Net worth is missing unpriced assets',
      detail: `No price was found for ${unpriced.join(', ')} on Kraken, so the totals leave them out.`,
      tone: 'warning',
    });
  }

  if (!currentPeriodHasData) {
    items.push({
      title: 'Current month is pending import',
      detail: `Cash-flow signals are using ${latestPeriodLabel}, the latest month with imported activity.`,
      tone: 'neutral',
    });
  }

  const income = monthly?.totalIncome ?? 0;
  const spending = monthly?.totalSpending ?? 0;

  if (income === 0 && spending > 0) {
    // Spending without any income is far more often a missing statement than a real month.
    items.push({
      title: `No income recorded for ${latestPeriodLabel}`,
      detail: `${formatCurrency(spending)} of spending is imported but no income. Check that the salary account statement is in.`,
      tone: 'warning',
    });
  } else if (savingsRate >= 30) {
    items.push({
      title: 'Savings engine is strong',
      detail: `${savingsRate.toFixed(1)}% saved in ${latestPeriodLabel}, with ${formatCurrency(saved)} net retained.`,
      tone: 'positive',
    });
  } else if (saved < 0) {
    items.push({
      title: `${latestPeriodLabel} ran negative`,
      detail: `${formatCurrency(Math.abs(saved))} more spending than income.`,
      tone: 'negative',
    });
  } else {
    items.push({
      title: 'Savings rate needs watching',
      detail: `${savingsRate.toFixed(1)}% saved in ${latestPeriodLabel}. A 20%+ month would give more margin.`,
      tone: savingsRate >= 20 ? 'positive' : 'warning',
    });
  }

  if (ltv !== null) {
    items.push({
      title: ltv > 80 ? 'Mortgage leverage is high' : ltv > 65 ? 'Mortgage leverage is moderate' : 'Mortgage leverage looks healthy',
      detail: `Current loan-to-value is ${ltv.toFixed(1)}%.`,
      tone: ltv > 80 ? 'negative' : ltv > 65 ? 'warning' : 'positive',
    });
  }

  if ((netWorth?.creditCardBalance ?? 0) > 0) {
    items.push({
      title: 'Card balance is on the books',
      detail: `${formatCurrency(netWorth?.creditCardBalance ?? 0)} is included in liabilities.`,
      tone: 'warning',
    });
  }

  items.push({
    title: snapshotCount > 1 ? 'Trend history is active' : 'Take another snapshot soon',
    detail:
      snapshotCount > 1
        ? `${snapshotCount} snapshots available for trend and attribution views.`
        : 'More snapshots will make movement attribution much more useful.',
    tone: snapshotCount > 1 ? 'positive' : 'neutral',
  });

  return items.slice(0, 4);
}
