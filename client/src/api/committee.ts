import { api } from './client';

export type Action = 'BUY' | 'HOLD' | 'SELL' | 'ABSTAIN';
export const CRITERIA = ['quality', 'valuation', 'growth', 'risk', 'sentiment'] as const;

export interface Rating extends Record<(typeof CRITERIA)[number], { score: number; confidence: number; rationale: string }> {
  abstainReason: string;
  conclusion: string;
  bearCase: string;
  changeMyMind: string[];
  missingInformation: string[];
}

export interface CommitteeVote {
  role: string;
  name: string;
  action: Action;
  score: number;
  confidence: number;
  rating: Rating;
}

export interface CommitteeVerdict {
  ratedAt: string;
  modelId: string;
  notes: string;
  action: Action;
  score: number;
  confidence: number;
  disputed: boolean;
  outdated: boolean;
  votes: CommitteeVote[];
}

export interface CommitteeHolding {
  key: string;
  name: string;
  ticker: string | null;
  weightPct: number | null;
  verdict: CommitteeVerdict | null;
}

export interface Committee {
  enabled: boolean;
  provider: 'anthropic' | 'chatgpt';
  model: string;
  callsPerRating: number;
  policy: { horizonYears: number; maxPositionPct: number | null; constraints: string[] };
  holdings: CommitteeHolding[];
}

export async function fetchCommittee(): Promise<Committee> {
  const { data } = await api.get('/committee');
  return data.data;
}

export async function rateHolding(input: { key: string; notes: string }): Promise<Committee> {
  // Several model calls, some of them one after the other
  const { data } = await api.post('/committee/rate', input, { timeout: 10 * 60_000 });
  return data.data;
}
