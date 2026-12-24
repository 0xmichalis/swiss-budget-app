import { api } from './client';

// ---------------------------------------------------------------------------
// Types mirrored from server — keep in sync with investment.service.ts
// ---------------------------------------------------------------------------

export interface HoldingWithPrice {
  id: number;
  securityName: string;
  isin: string | null;
  ticker: string | null;
  exchange: string | null;
  assetClass: string | null;
  currency: string;
  quantity: number | null;
  averagePrice: number | null;
  marketPrice: number | null;
  valuationChf: number | null;
  portfolioPercentage: number | null;
  snapshotDate: string;
  livePrice: number | null;
  previousClose: number | null;
  changePercent: number | null;
  priceUpdatedAt: string | null;
  unrealizedPnl: number | null;
}

export interface ISINMapping {
  id: number;
  isin: string;
  ticker: string;
  exchange: string | null;
  securityName: string | null;
  resolvedBy: string | null;
  createdAt: string | null;
}

export interface QuoteData {
  ticker: string;
  currentPrice: number | null;
  previousClose: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  dayOpen: number | null;
  changePercent: number | null;
  fetchedAt: string;
}

export interface CandleData {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface RefreshResult {
  refreshed: number;
  errors: string[];
}

export interface ImportResult {
  imported: number;
  snapshotDate: string;
  snapshotId: number;
  summary: {
    totalValueChf?: number;
    absolutePerformance?: number;
    performanceMwr?: number;
  };
  parseErrors: Array<{ line: number; message: string }>;
}

export type InvestmentPdfProvider = 'yuh' | 'viac' | 'saxo';

export interface CashAccountImpact {
  currency: string;
  name: string;
  balance: number;
  valuationChf: number;
}

export interface HoldingImpact {
  key: string;
  securityName: string;
  valuationChf: number | null;
}

export interface ChangedHoldingImpact {
  key: string;
  securityName: string;
  previousValueChf: number | null;
  newValueChf: number | null;
  changeChf: number | null;
}

export interface InvestmentImportImpact {
  source: 'Yuh' | 'VIAC' | 'Saxo';
  snapshotDate: string;
  previousSnapshotDate: string | null;
  importedHoldings: number;
  cashAccounts: CashAccountImpact[];
  newInvestmentValueChf: number;
  previousInvestmentValueChf: number | null;
  valueChangeChf: number | null;
  valueChangePercent: number | null;
  addedHoldings: HoldingImpact[];
  removedHoldings: HoldingImpact[];
  changedHoldings: ChangedHoldingImpact[];
  replacingSameDate: boolean;
  existingSameDateHoldings: number;
}

/** How the rows read from the statement compare with the total printed on it. */
export interface StatementCheck {
  complete: boolean;
  /** Null when the statement has no total that covers the same rows. */
  statedChf: number | null;
  readChf: number;
  skippedChf: number;
  differenceChf: number | null;
}

export interface InvestmentImportPreview {
  provider: InvestmentPdfProvider;
  source: 'Yuh' | 'VIAC' | 'Saxo';
  snapshotDate: string;
  summary: ImportResult['summary'];
  impact: InvestmentImportImpact;
  parseErrors: Array<{ line: number; message: string }>;
  statementCheck: StatementCheck;
  tickerMappings: Array<{
    isin: string;
    ticker: string;
    exchange: string | null;
    securityName: string;
  }>;
}

// ---------------------------------------------------------------------------
// API functions
// ---------------------------------------------------------------------------

/** Fetch all holdings from the latest snapshot, with live price data merged in. */
export async function getHoldings(): Promise<HoldingWithPrice[]> {
  const res = await api.get<{ success: boolean; data: HoldingWithPrice[] }>('/investments/holdings');
  return res.data.data;
}

/** Trigger a price refresh for all holdings with mapped tickers. */
export async function refreshPrices(): Promise<RefreshResult> {
  const res = await api.post<{ success: boolean; data: RefreshResult }>('/investments/refresh');
  return res.data.data;
}

/** Fetch the latest quote for a single ticker symbol. */
export async function getQuote(ticker: string): Promise<QuoteData> {
  const res = await api.get<{ success: boolean; data: QuoteData }>(`/investments/quote/${ticker}`);
  return res.data.data;
}

/** Fetch OHLCV candles for a ticker over the last N days (default 7). */
export async function getCandles(ticker: string, days = 7): Promise<CandleData[]> {
  const res = await api.get<{ success: boolean; data: CandleData[] }>(
    `/investments/candles/${ticker}`,
    { params: { days } },
  );
  return res.data.data;
}

/** Fetch all stored ISIN→ticker mappings. */
export async function getISINMappings(): Promise<ISINMapping[]> {
  const res = await api.get<{ success: boolean; data: ISINMapping[] }>('/investments/isin-map');
  return res.data.data;
}

/** Manually set an ISIN→ticker mapping. */
export async function setISINMapping(
  isin: string,
  ticker: string,
  exchange?: string,
  securityName?: string,
): Promise<ISINMapping> {
  const res = await api.post<{ success: boolean; data: ISINMapping }>('/investments/isin-map', {
    isin,
    ticker,
    exchange,
    securityName,
  });
  return res.data.data;
}

/** The server refuses a statement with missing rows unless `acceptIncomplete` is set. */
function statementForm(file: File, acceptIncomplete: boolean): FormData {
  const formData = new FormData();
  formData.append('file', file);
  if (acceptIncomplete) formData.append('acceptIncomplete', 'true');
  return formData;
}

export interface IbkrSyncResult {
  snapshotDate: string;
  positions: number;
  cashAccounts: number;
  totalValueChf: number;
  missingRates: string[];
  unvaluedPositions: string[];
}

/** Whether the server has a Flex token and query for Interactive Brokers. */
export async function getIbkrStatus(): Promise<{ configured: boolean }> {
  const res = await api.get<{ success: boolean; data: { configured: boolean } }>('/ibkr/status');
  return res.data.data;
}

/** Fetch the Interactive Brokers report. IBKR can take over a minute to generate it. */
export async function syncIbkr(): Promise<IbkrSyncResult> {
  const res = await api.post<{ success: boolean; data: IbkrSyncResult }>('/ibkr/sync', undefined, { timeout: 100_000 });
  return res.data.data;
}

/** Upload a Yuh PDF portfolio statement and import the holdings. */
export async function importYuhPdf(file: File, acceptIncomplete = false): Promise<ImportResult> {
  const res = await api.post<{ success: boolean; data: ImportResult }>('/investments/yuh-pdf', statementForm(file, acceptIncomplete), {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 60_000,
  });
  return res.data.data;
}

/** Upload a VIAC Invest PDF portfolio statement and import the holdings. */
export async function importViacPdf(file: File, acceptIncomplete = false): Promise<ImportResult> {
  const res = await api.post<{ success: boolean; data: ImportResult }>('/investments/viac-pdf', statementForm(file, acceptIncomplete), {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 60_000,
  });
  return res.data.data;
}

/** Upload a Saxo transaction and balance report PDF and import the holdings. */
export async function importSaxoPdf(file: File, acceptIncomplete = false): Promise<ImportResult> {
  const res = await api.post<{ success: boolean; data: ImportResult }>('/investments/saxo-pdf', statementForm(file, acceptIncomplete), {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 60_000,
  });
  return res.data.data;
}

/** Parse an investment PDF and return the impact without writing to the database. */
export async function previewInvestmentPdf(
  provider: InvestmentPdfProvider,
  file: File,
): Promise<InvestmentImportPreview> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await api.post<{ success: boolean; data: InvestmentImportPreview }>(
    `/investments/preview/${provider}`,
    formData,
    {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60_000,
    },
  );
  return res.data.data;
}

export async function importInvestmentPdf(
  provider: InvestmentPdfProvider,
  file: File,
  acceptIncomplete: boolean,
): Promise<ImportResult> {
  if (provider === 'viac') return importViacPdf(file, acceptIncomplete);
  if (provider === 'saxo') return importSaxoPdf(file, acceptIncomplete);
  return importYuhPdf(file, acceptIncomplete);
}
