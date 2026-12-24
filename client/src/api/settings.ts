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
    aiProvider: 'ollama' | 'openai-compatible' | 'chatgpt';
    aiEnabled: boolean;
    aiModel: string | null;
    aiModelListed: boolean;
  };
}

export interface ApiKey {
  name: string;
  label: string;
  note: string;
  source: 'environment' | 'app' | null;
}

export interface ApiKeyStatus {
  /** Why no key can be changed right now, or null. */
  blocked: string | null;
  protection: 'none' | 'locked' | 'unlocked';
  keys: ApiKey[];
}

export interface SaxoStatus {
  configured: boolean;
  connected: boolean;
  refreshTokenExpired: boolean;
  /** The sign-in must start on the host in SAXO_REDIRECT_URI, which may differ from this page's. */
  connectUrl: string | null;
}

export interface AiChoices {
  committeeProvider: 'anthropic' | 'chatgpt';
  chatGptModel: string;
  /** Set by the environment, so not changeable here */
  fixed: { committeeProvider: boolean; chatGptModel: boolean };
  /** By the committee or budget AI. Without it, the fields below are not looked up. */
  usesChatGpt: boolean;
  signedIn: boolean;
  models: { id: string; name: string }[];
  loginCommand: string;
}

export async function fetchAiChoices(): Promise<AiChoices> {
  const res = await api.get<{ success: boolean; data: AiChoices }>('/settings/ai');
  return res.data.data;
}

export async function saveAiChoices(choices: Partial<Pick<AiChoices, 'committeeProvider' | 'chatGptModel'>>): Promise<AiChoices> {
  const res = await api.put<{ success: boolean; data: AiChoices }>('/settings/ai', choices);
  return res.data.data;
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

export async function fetchApiKeys(): Promise<ApiKeyStatus> {
  const res = await api.get<{ success: boolean; data: ApiKeyStatus }>('/settings/keys');
  return res.data.data;
}

export async function saveApiKey(name: string, value: string): Promise<void> {
  await api.put(`/settings/keys/${name}`, { value });
}

export async function removeApiKey(name: string): Promise<void> {
  await api.delete(`/settings/keys/${name}`);
}

/** Turn encryption on or off, or unlock the keys until the server restarts. */
export async function changeKeyProtection(action: 'encrypt' | 'unlock' | 'decrypt', password: string): Promise<void> {
  await api.post(`/settings/keys/${action}`, { password });
}

export async function fetchSaxoStatus(): Promise<SaxoStatus> {
  const res = await api.get<{ success: boolean; data: SaxoStatus }>('/saxo/status');
  return res.data.data;
}

export async function fetchFxRates(): Promise<ExchangeRate[]> {
  const res = await api.get<{ success: boolean; data: ExchangeRate[] }>('/settings/rates');
  return res.data.data;
}
