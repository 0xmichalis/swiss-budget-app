/** Format amount in Swiss style: CHF 1'234.56 */
export function formatCurrency(amount: number, currency = 'CHF'): string {
  return new Intl.NumberFormat('de-CH', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

/** Format number in Swiss style: 1'234.56 (no currency symbol) */
export function formatNumber(value: number, decimals = 2): string {
  return new Intl.NumberFormat('de-CH', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

/** Format percentage: 45.2% */
export function formatPercent(value: number, decimals = 1): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(decimals)}%`;
}

/** Report shares have no leading plus sign. A missing denominator leaves the rate undefined. */
export function formatShare(value: number | null | undefined): string {
  return value == null ? '—' : `${value.toFixed(1)}%`;
}

/** Format compact: 1.2M, 456K */
export function formatCompact(value: number): string {
  return new Intl.NumberFormat('de-CH', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}
