import { api } from './client';

export interface NetWorthSummary {
  bankAccountsChf: number;
  investmentsChf: number;
  cryptoChf: number;
  pillar3aChf: number;
  propertyEquity: number;
  propertyValueTotal: number;
  ownershipShare: number;
  mortgageOutstanding: number;
  mortgageYourShare: number;
  creditCardBalance: number;
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  /** Held on an exchange but without a price, so missing from every total above. */
  unpricedAssets: string[];
}

export interface NetWorthSnapshot {
  id: number;
  date: string;
  bankAccountsChf: number | null;
  investmentsChf: number | null;
  cryptoChf: number | null;
  pillar3aChf: number | null;
  propertyValue: number | null;
  mortgageOutstanding: number | null;
  creditCardBalance: number | null;
  totalAssets: number | null;
  totalLiabilities: number | null;
  netWorth: number | null;
}

export async function fetchNetWorth(): Promise<NetWorthSummary> {
  const res = await api.get<{ success: boolean; data: NetWorthSummary }>('/networth');
  return res.data.data;
}

export async function fetchNetWorthHistory(): Promise<NetWorthSnapshot[]> {
  const res = await api.get<{ success: boolean; data: NetWorthSnapshot[] }>('/networth/history');
  return res.data.data;
}

export interface NetWorthProjectionPoint {
  year: number;
  bankAccounts: number;
  investments: number;
  crypto: number;
  pillar3a: number;
  propertyEquity: number;
  mortgageOutstanding: number;
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
}

export interface ProjectionParams {
  years?: number;
  investmentReturn?: number;
  propertyGrowth?: number;
  inflationRate?: number;
}

export async function fetchNetWorthProjection(params: ProjectionParams = {}): Promise<NetWorthProjectionPoint[]> {
  const searchParams = new URLSearchParams();
  if (params.years != null) searchParams.set('years', String(params.years));
  if (params.investmentReturn != null) searchParams.set('investmentReturn', String(params.investmentReturn));
  if (params.propertyGrowth != null) searchParams.set('propertyGrowth', String(params.propertyGrowth));
  if (params.inflationRate != null) searchParams.set('inflationRate', String(params.inflationRate));
  const qs = searchParams.toString();
  const url = `/networth/projection${qs ? `?${qs}` : ''}`;
  const res = await api.get<{ success: boolean; data: NetWorthProjectionPoint[] }>(url);
  return res.data.data;
}

export async function takeSnapshot(): Promise<NetWorthSnapshot> {
  const res = await api.post<{ success: boolean; data: NetWorthSnapshot }>('/networth/snapshot');
  return res.data.data;
}

export interface NetWorthAttribution {
  current: NetWorthSnapshot | null;
  previous: NetWorthSnapshot | null;
  totalChange: number;
  components: Array<{
    key: string;
    label: string;
    current: number;
    previous: number;
    change: number;
  }>;
}

export async function fetchNetWorthAttribution(): Promise<NetWorthAttribution> {
  const res = await api.get<{ success: boolean; data: NetWorthAttribution }>('/networth/attribution');
  return res.data.data;
}

export type PortfolioAssetClass = 'cash' | 'stocks' | 'crypto' | 'pension' | 'property' | 'liabilities';

export interface PortfolioItem {
  id: string;
  assetClass: PortfolioAssetClass;
  name: string;
  detail: string | null;
  source: string;
  quantity: number | null;
  price: number | null;
  currency: string;
  valueOriginal: number | null;
  valueChf: number;
  asOf: string | null;
  changePercent: number | null;
  note: string | null;
  /** No price was found, so the item is not in the totals. */
  unpriced?: boolean;
}

export interface PortfolioOverview {
  netWorth: number;
  totalAssets: number;
  totalLiabilities: number;
  byClass: Record<PortfolioAssetClass, number>;
  items: PortfolioItem[];
  generatedAt: string;
}

export async function fetchPortfolioOverview(): Promise<PortfolioOverview> {
  const res = await api.get<{ success: boolean; data: PortfolioOverview }>('/networth/portfolio');
  return res.data.data;
}
