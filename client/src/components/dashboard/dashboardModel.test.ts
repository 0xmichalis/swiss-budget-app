import { describe, expect, it } from 'vitest';
import type { MonthlySummary } from '@/api/monthly';
import type { NetWorthSummary } from '@/api/networth';
import { buildAttentionItems, findLatestUsableMonth, hasMonthlyActivity } from './dashboardModel';

const month = (m: number, over: Partial<MonthlySummary> = {}) =>
  ({ year: 2026, month: m, totalIncome: 0, totalSpending: 0, totalSaved: 0, totalInvested: 0, savingsRate: 0, ...over }) as MonthlySummary;

const base = {
  netWorth: undefined as NetWorthSummary | undefined,
  ltv: null as number | null,
  snapshotCount: 5,
  latestPeriodLabel: 'Oct 2026',
  currentPeriodHasData: true,
};

describe('findLatestUsableMonth', () => {
  it('skips trailing months with no imported activity', () => {
    const trend = [month(9, { totalIncome: 1 }), month(10, { totalSpending: 5 }), month(11)];
    expect(findLatestUsableMonth(trend)?.month).toBe(10);
  });

  it('falls back to the last month when none has activity, and null for no data', () => {
    expect(findLatestUsableMonth([month(10), month(11)])?.month).toBe(11);
    expect(findLatestUsableMonth([])).toBeNull();
    expect(hasMonthlyActivity(undefined)).toBe(false);
  });
});

describe('findLatestUsableMonth with today', () => {
  const dec1 = new Date(2026, 11, 1);

  it('passes over the month in progress when an earlier month has data', () => {
    const trend = [month(10, { totalIncome: 9000 }), month(11, { totalIncome: 9100 }), month(12, { totalSpending: 400 })];
    expect(findLatestUsableMonth(trend, dec1)?.month).toBe(11);
  });

  it('still uses the month in progress when it is all there is', () => {
    expect(findLatestUsableMonth([month(11), month(12, { totalSpending: 10 })], dec1)?.month).toBe(12);
  });
});

describe('buildAttentionItems', () => {
  it('names assets that net worth leaves out for lack of a price', () => {
    const items = buildAttentionItems({ ...base, netWorth: { unpricedAssets: ['ABC', 'XYZ.S'] } as NetWorthSummary, monthly: month(10) });
    expect(items[0]).toMatchObject({ tone: 'warning', detail: expect.stringContaining('ABC, XYZ.S') });
  });

  it('praises a 30%+ savings month', () => {
    const items = buildAttentionItems({ ...base, monthly: month(10, { savingsRate: 35, totalSaved: 3000 }) });
    expect(items[0]).toMatchObject({ title: 'Savings engine is strong', tone: 'positive' });
  });

  it('treats spending with no income as a missing statement, not a bad month', () => {
    const items = buildAttentionItems({ ...base, monthly: month(10, { totalSpending: 5617, totalSaved: -5617 }) });
    expect(items[0]).toMatchObject({ title: 'No income recorded for Oct 2026', tone: 'warning' });
  });

  it('flags a negative month before the moderate-rate message', () => {
    const items = buildAttentionItems({ ...base, monthly: month(10, { totalIncome: 5000, totalSpending: 5500, savingsRate: -10, totalSaved: -500 }) });
    expect(items[0]).toMatchObject({ title: 'Oct 2026 ran negative', tone: 'negative' });
  });

  it('grades mortgage leverage at the 65% and 80% LTV boundaries', () => {
    const tone = (ltv: number) =>
      buildAttentionItems({ ...base, ltv, monthly: month(10, { savingsRate: 25 }) }).find((i) => i.title.startsWith('Mortgage'))?.tone;
    expect(tone(65)).toBe('positive');
    expect(tone(65.1)).toBe('warning');
    expect(tone(80.1)).toBe('negative');
  });

  it('notes a pending current month and caps the list at four items', () => {
    const items = buildAttentionItems({
      ...base,
      currentPeriodHasData: false,
      ltv: 70,
      netWorth: { creditCardBalance: 120 } as NetWorthSummary,
      monthly: month(10, { savingsRate: 10 }),
    });
    expect(items[0]?.title).toBe('Current month is pending import');
    expect(items).toHaveLength(4);
  });
});
