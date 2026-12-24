import { api } from './client';

export interface AppSettings {
  appVersion: string;
  pillar3aAnnualLimit: number;
  baseCurrency: string;
  features: {
    zerionEnabled: boolean;
    krakenEnabled: boolean;
    finnhubEnabled: boolean;
    ollamaEnabled: boolean;
    aiProvider: 'ollama' | 'openai-compatible';
    aiEnabled: boolean;
    aiModel: string | null;
    aiModelListed: boolean;
  };
}

export interface ExchangeRate {
  id: number;
  date: string;
  baseCurrency: string;
  targetCurrency: string;
  rate: number;
}

export async function fetchSettings(): Promise<AppSettings> {
  const res = await api.get<{ success: boolean; data: AppSettings }>('/settings');
  return res.data.data;
}

export async function fetchFxRates(): Promise<ExchangeRate[]> {
  const res = await api.get<{ success: boolean; data: ExchangeRate[] }>('/settings/rates');
  return res.data.data;
}
