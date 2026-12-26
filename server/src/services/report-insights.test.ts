import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as llm from './llm.service.js';
import { reportInsights } from './report-insights.js';
import type { MonthlyReport } from './report.service.js';

const report: MonthlyReport = {
  year: 2026, month: 12,
  summary: {
    income: 5000, spending: 3500, saved: 1500, invested: 0, savingsRate: 30, spendingRate: 70,
    costCount: 2, transactionCount: 3, txCounts: { spending: 2, income: 1, investment: 0, transfer: 0 },
  },
  comparison: { income: 0, spending: 0, invested: 0, incomeChange: null, spendingChange: null },
  byCategory: [
    { category: 'Housing', total: 1780, count: 1, percentage: 50.9, incomePercentage: 35.6 },
    { category: 'Shopping', total: 1720, count: 1, percentage: 49.1, incomePercentage: 34.4 },
  ],
  topMerchants: [], dailySpending: [],
};
const chat = { question: 'Tell me about this month.', history: [] };

beforeEach(() => {
  vi.spyOn(llm, 'isEnabled').mockReturnValue(true);
  vi.spyOn(llm, 'chat').mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('model selection', () => {
  it.each([undefined, 'false', 'true'])('honours the ranking opt-out (%s) independently of categories', async (setting) => {
    vi.stubEnv('OPENAI_COMPATIBLE_DISABLE_CATEGORY_REASONING', setting === 'true' ? 'false' : 'true');
    vi.stubEnv('OPENAI_COMPATIBLE_DISABLE_REPORT_RANKING_REASONING', setting);
    await reportInsights(report);
    await reportInsights(report, chat);
    expect(llm.chat).toHaveBeenCalledTimes(2);
    for (const [, options] of vi.mocked(llm.chat).mock.calls) {
      expect(options).toMatchObject({
        maxTokens: 512, responseSchema: expect.any(Object), disableReasoning: setting === 'true',
      });
    }
  });

  it('keeps the selected order and removes duplicate picks without dropping required facts', async () => {
    vi.mocked(llm.chat).mockResolvedValue('{"picks":[3,3,1]}');
    const answer = await reportInsights(report, chat);
    expect(answer).toHaveLength(2);
    expect(answer[0]).toContain('Shopping');
    expect(answer[1]).toContain('30.0% of income');
    const commentary = await reportInsights(report);
    expect(commentary[1]).toContain('50.9% of spending, 35.6% of income');
    expect(commentary[2]).toBe(answer[0]);
  });

  it.each([
    null,
    'Housing was 50.9% of income.',
    '{"picks":[3],"answer":"Housing used most of your income."}',
    '{"picks":[3,0]}',
    '{"picks":[3,999]}',
    '{"picks":["3"]}',
    '{"picks":[3.5]}',
    '{"picks":[3,1,1,1,1]}',
    '{"picks":[3]}'.padEnd(129),
  ])('falls back on invalid or unavailable selections (case %#)', async (reply) => {
    vi.mocked(llm.chat).mockResolvedValue(reply);
    const answer = await reportInsights(report, chat);
    expect(answer).toHaveLength(2);
    expect(answer[0]).toContain("CHF 1'500");
    expect(answer[1]).toContain('50.9% of spending, 35.6% of income');
    expect(answer.join(' ')).not.toContain('Shopping');
  });

  it('accepts the last valid choice, four picks and the maximum response length', async () => {
    vi.mocked(llm.chat).mockImplementation(async (_messages, options) => {
      const schema = options?.responseSchema as { properties: { picks: { items: { maximum: number } } } };
      const last = schema.properties.picks.items.maximum;
      return JSON.stringify({ picks: [last, 1, 2, 3] }).padEnd(128);
    });
    const answer = await reportInsights(report, chat);
    expect(answer).toHaveLength(4);
    expect(answer[0]).toContain('housing costs');
  });

  it('distinguishes an unanswered question from a model outage', async () => {
    vi.mocked(llm.chat).mockResolvedValue('{"picks":[]}');
    expect((await reportInsights(report, { question: 'What is my pension balance?', history: [] }))[0])
      .toContain('could not find');
  });
});
