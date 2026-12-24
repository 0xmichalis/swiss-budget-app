import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDateRange, getPriorDateRange } from './periodRanges';
import { formatPercent, formatShare } from './formatCurrency';

describe('getDateRange', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 8, 12)); // local noon
  });
  afterEach(() => vi.useRealTimers());

  it('YTD starts on 1 January of the current year', () => {
    expect(getDateRange('ytd')).toEqual({ dateFrom: '2026-01-01', dateTo: '2026-11-08' });
  });

  it('3M goes back three calendar months', () => {
    expect(getDateRange('3m')).toEqual({ dateFrom: '2026-08-08', dateTo: '2026-11-08' });
  });

  it('prior range ends the day before the current range starts', () => {
    const current = getDateRange('1m');
    const prior = getPriorDateRange('1m');
    expect(prior.dateTo < current.dateFrom).toBe(true);
  });
});

describe('formatPercent', () => {
  it('signs positive values and keeps negatives', () => {
    expect(formatPercent(4.25)).toBe('+4.3%');
    expect(formatPercent(-1)).toBe('-1.0%');
  });
});

describe('formatShare', () => {
  it('distinguishes a missing report ratio from a genuine zero', () => {
    expect(formatShare(null)).toBe('—');
    expect(formatShare(undefined)).toBe('—');
    expect(formatShare(0)).toBe('0.0%');
    expect(formatShare(35.6)).toBe('35.6%');
    expect(formatShare(-10)).toBe('-10.0%');
  });
});

describe('getPriorDateRange', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 8, 12)); // 8 Nov 2026, local noon
  });
  afterEach(() => vi.useRealTimers());

  it('is the same length as the current range and ends the day before it', () => {
    expect(getDateRange('1m')).toEqual({ dateFrom: '2026-10-08', dateTo: '2026-11-08' });
    expect(getPriorDateRange('1m')).toEqual({ dateFrom: '2026-09-06', dateTo: '2026-10-07' });
  });
});
