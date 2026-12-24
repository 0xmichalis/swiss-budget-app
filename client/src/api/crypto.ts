import { api } from './client';

export interface CryptoWallet {
  id: number;
  address: string;
  label: string | null;
  lastSynced: string | null;
  totalValueChf: number | null;
}

export interface ZerionPortfolioData {
  totalValueChf: number;
  change1dChf: number;
  change1dPercent: number;
  distributionByType: {
    wallet: number;
    deposited: number;
    staked: number;
    locked: number;
    borrowed: number;
  };
}

export interface CryptoPortfolio {
  wallets: CryptoWallet[];
  totalValueChf: number;
  walletCount: number;
}

export interface TokenPosition {
  name: string;
  symbol: string;
  quantity: number;
  valueChf: number | null;
  priceChf: number | null;
  positionType: string;
  iconUrl: string | null;
  chainId: string | null;
}

export interface AddWalletPayload {
  address: string;
  label?: string;
}

/** An extended public key of a Bitcoin account, which the server reads without Zerion. */
export function isBitcoinKey(address: string): boolean {
  return /^[xyz]pub/.test(address);
}

export async function fetchWallets(): Promise<CryptoWallet[]> {
  const res = await api.get<{ success: boolean; data: CryptoWallet[] }>('/crypto/wallets');
  return res.data.data;
}

export async function addWallet(payload: AddWalletPayload): Promise<CryptoWallet> {
  const res = await api.post<{ success: boolean; data: CryptoWallet }>('/crypto/wallets', payload);
  return res.data.data;
}

export async function deleteWallet(id: number): Promise<void> {
  await api.delete(`/crypto/wallets/${id}`);
}

export async function syncWallet(
  id: number,
): Promise<{ wallet: CryptoWallet; portfolio: ZerionPortfolioData | null }> {
  const res = await api.post<{
    success: boolean;
    data: { wallet: CryptoWallet; portfolio: ZerionPortfolioData | null };
  }>(`/crypto/sync/${id}`);
  return res.data.data;
}

export interface WalletSyncResult {
  /** Null for an exchange. */
  id: number | null;
  label: string | null;
  ok: boolean;
  totalValueChf?: number;
  error?: string;
}

/** Syncs wallets one by one server-side (Zerion allows 1 request/second), then Kraken if it is set up. */
export async function syncAllWallets(): Promise<WalletSyncResult[]> {
  const res = await api.post<{ success: boolean; data: WalletSyncResult[] }>('/crypto/sync-all', undefined, {
    timeout: 120_000,
  });
  return res.data.data;
}

export async function fetchWalletPositions(walletId: number): Promise<TokenPosition[]> {
  const res = await api.get<{ success: boolean; data: TokenPosition[] }>(
    `/crypto/wallets/${walletId}/positions`,
  );
  return res.data.data;
}

export interface KrakenBalance {
  id: number;
  asset: string;
  symbol: string;
  kind: 'crypto' | 'cash';
  quantity: number;
  /** Null when no price was found: the balance is missing from every total. */
  priceChf: number | null;
  valueChf: number | null;
}

export interface KrakenData {
  configured: boolean;
  lastSynced: string | null;
  balances: KrakenBalance[];
}

export async function fetchKraken(): Promise<KrakenData> {
  const res = await api.get<{ success: boolean; data: KrakenData }>('/crypto/kraken');
  return res.data.data;
}

export async function syncKraken(): Promise<KrakenData> {
  const res = await api.post<{ success: boolean; data: KrakenData }>('/crypto/kraken/sync');
  return res.data.data;
}

export async function deleteKraken(): Promise<void> {
  await api.delete('/crypto/kraken');
}

export async function fetchPortfolio(): Promise<CryptoPortfolio> {
  const res = await api.get<{ success: boolean; data: CryptoPortfolio }>('/crypto/portfolio');
  return res.data.data;
}
