import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  getHoldings,
  refreshPrices,
  getISINMappings,
  setISINMapping,
  importYuhPdf,
  importViacPdf,
  previewInvestmentPdf,
  importInvestmentPdf,
  getIbkrStatus,
  syncIbkr,
} from '@/api/investments';
import type { HoldingWithPrice, ISINMapping, InvestmentPdfProvider } from '@/api/investments';

// ---------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------

export const investmentKeys = {
  all: ['investments'] as const,
  holdings: () => [...investmentKeys.all, 'holdings'] as const,
  isinMappings: () => [...investmentKeys.all, 'isin-map'] as const,
};

// ---------------------------------------------------------------------------
// Holdings query — auto-refetch disabled, refresh is manual
// ---------------------------------------------------------------------------

export function useHoldings() {
  return useQuery({
    queryKey: investmentKeys.holdings(),
    queryFn: getHoldings,
    staleTime: Infinity, // never auto-refetch; user triggers refresh
    refetchOnWindowFocus: false,
    refetchOnMount: true,
  });
}

// ---------------------------------------------------------------------------
// Derived selectors
// ---------------------------------------------------------------------------

/** Aggregate portfolio summary from holdings. */
export function usePortfolioSummary(holdings: HoldingWithPrice[] | undefined) {
  if (!holdings || holdings.length === 0) {
    return {
      totalValueChf: 0,
      unrealizedPnl: 0,
      assetAllocation: {} as Record<string, number>,
      currencyAllocation: {} as Record<string, number>,
      snapshotDate: null as string | null,
      lastPriceUpdate: null as string | null,
    };
  }

  const totalValueChf = holdings.reduce((sum, h) => sum + (h.valuationChf ?? 0), 0);
  const unrealizedPnl = holdings.reduce((sum, h) => sum + (h.unrealizedPnl ?? 0), 0);

  const assetAllocation: Record<string, number> = {};
  const currencyAllocation: Record<string, number> = {};

  for (const h of holdings) {
    const val = h.valuationChf ?? 0;
    const assetClass = h.assetClass ?? 'Other';
    const currency = h.currency;
    assetAllocation[assetClass] = (assetAllocation[assetClass] ?? 0) + val;
    currencyAllocation[currency] = (currencyAllocation[currency] ?? 0) + val;
  }

  // Find the most-recent price update timestamp
  const priceTimestamps = holdings
    .map((h) => h.priceUpdatedAt)
    .filter((t): t is string => t !== null)
    .map((t) => new Date(t).getTime());
  const lastPriceUpdate =
    priceTimestamps.length > 0
      ? new Date(Math.max(...priceTimestamps)).toISOString()
      : null;

  return {
    totalValueChf,
    unrealizedPnl,
    assetAllocation,
    currencyAllocation,
    snapshotDate: holdings[0]?.snapshotDate ?? null,
    lastPriceUpdate,
  };
}

// ---------------------------------------------------------------------------
// Price refresh mutation
// ---------------------------------------------------------------------------

export function useRefreshPrices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: refreshPrices,
    onSuccess: () => {
      // A refresh also maps missing tickers
      qc.invalidateQueries({ queryKey: investmentKeys.isinMappings() });
      qc.invalidateQueries({ queryKey: investmentKeys.holdings() });
    },
  });
}

// ---------------------------------------------------------------------------
// ISIN mappings
// ---------------------------------------------------------------------------

export function useISINMappings() {
  return useQuery({
    queryKey: investmentKeys.isinMappings(),
    queryFn: getISINMappings,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useSetISINMapping() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      isin,
      ticker,
      exchange,
      securityName,
    }: {
      isin: string;
      ticker: string;
      exchange?: string;
      securityName?: string;
    }) => setISINMapping(isin, ticker, exchange, securityName),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: investmentKeys.isinMappings() });
      // Also refresh holdings so the new ticker appears immediately
      qc.invalidateQueries({ queryKey: investmentKeys.holdings() });
    },
  });
}

// ---------------------------------------------------------------------------
// PDF import mutation
// ---------------------------------------------------------------------------

export function useImportYuhPdf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (file: File) => importYuhPdf(file),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: investmentKeys.holdings() });
    },
  });
}

export function useImportViacPdf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (file: File) => importViacPdf(file),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: investmentKeys.holdings() });
    },
  });
}

export function usePreviewInvestmentPdf() {
  return useMutation({
    mutationFn: ({ provider, file }: { provider: InvestmentPdfProvider; file: File }) =>
      previewInvestmentPdf(provider, file),
  });
}

export function useImportInvestmentPdf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, file, acceptIncomplete }: { provider: InvestmentPdfProvider; file: File; acceptIncomplete: boolean }) =>
      importInvestmentPdf(provider, file, acceptIncomplete),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: investmentKeys.holdings() });
      qc.invalidateQueries({ queryKey: investmentKeys.isinMappings() });
    },
  });
}

export function useIbkrStatus() {
  return useQuery({ queryKey: ['ibkr', 'status'], queryFn: getIbkrStatus, staleTime: Infinity });
}

export function useSyncIbkr() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: syncIbkr,
    // Positions and cash feed the dashboard, net worth, Portfolio and data freshness too.
    onSuccess: () => qc.invalidateQueries(),
  });
}

/** Return unresolved ISINs — those present in holdings but without a ticker mapping. */
export function useUnresolvedISINs(
  holdings: HoldingWithPrice[] | undefined,
  mappings: ISINMapping[] | undefined,
): string[] {
  if (!holdings) return [];
  const mappedIsins = new Set((mappings ?? []).map((m) => m.isin));
  const seen = new Set<string>();
  const unresolved: string[] = [];

  for (const h of holdings) {
    if (h.isin && !mappedIsins.has(h.isin) && !seen.has(h.isin)) {
      seen.add(h.isin);
      unresolved.push(h.isin);
    }
  }

  return unresolved;
}
