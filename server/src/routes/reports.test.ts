import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import axios from 'axios';

const dir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('report-test');
});

import app from '../app.js';
import { db, sqlite } from '../db/connection.js';
import { transactions } from '../db/schema.js';
import * as ollama from '../services/ollama.service.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';

const path = '/api/reports/2026/1';
const report = () => request(app).get(path).expect(200);
const ask = (question: string) => request(app).post(`${path}/chat`).send({ question }).expect(200);
const row = { source: 'zkb', currency: 'CHF', date: '2026-01-02', transactionType: 'spending' };
const salary = { ...row, description: 'Salary', amount: 5000, transactionType: 'income' };
const rent = { ...row, description: 'Rent', amount: -1780, category: 'Housing' };
const other = { ...row, description: 'Food', amount: -1720, category: 'Groceries' };

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  vi.stubEnv('AUTH_USERNAME', undefined);
  vi.stubEnv('AUTH_PASSWORD', undefined);
  vi.stubEnv('OLLAMA_ALLOW_REMOTE', 'false');
  vi.spyOn(ollama, 'isLocalEndpoint').mockReturnValue(true);
  vi.spyOn(ollama, 'chat').mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => closeAndRemove(sqlite, dir));

describe('monthly financial facts', () => {
  it('distinguishes category shares, spending and savings even with a false premise', async () => {
    db.insert(transactions).values([salary, rent, other, { ...rent, isDuplicate: true }]).run();
    vi.mocked(ollama.chat).mockResolvedValue('{"picks":[]}');
    const { data } = (await report()).body;
    expect(data.summary).toMatchObject({ income: 5000, spending: 3500, saved: 1500, spendingRate: 70, savingsRate: 30 });
    expect(data.byCategory[0]).toMatchObject({ total: 1780, percentage: 50.9, incomePercentage: 35.6 });
    const answer = (await ask('Did Housing really use 50.9% of my income?')).body.data.answer;
    expect(answer).toContain('50.9% of spending, 35.6% of income');
    expect(data.commentary).toContain(answer);
    const system = vi.mocked(ollama.chat).mock.calls[0]![0][0]!.content;
    expect(system).toContain('Housing (Rent)');
    expect(system.match(/50\.9% of spending/g)).toHaveLength(1);
  });

  it('shows undefined shares for missing income and keeps a negative balance', async () => {
    db.insert(transactions).values(rent).run();
    const { data } = (await report()).body;
    expect(data.summary).toMatchObject({ saved: -1780, savingsRate: null, spendingRate: null });
    expect(data.byCategory[0]).toMatchObject({ percentage: 100, incomePercentage: null });
    expect(data.commentary[0]).toContain('shortfall');
    const answer = (await ask('What share of income went to housing?')).body.data.answer;
    expect(answer).toContain('share of income unavailable');
    expect(answer).not.toContain('0% of income');
  });

  it('distinguishes a zero share from a zero denominator when refunds cancel spending', async () => {
    db.insert(transactions).values([salary, rent, { ...rent, amount: 1780, transactionType: 'refund' }]).run();
    const { data } = (await report()).body;
    expect(data.summary).toMatchObject({ spending: 0, spendingRate: 0, savingsRate: 100 });
    expect(data.byCategory[0]).toMatchObject({ percentage: null, incomePercentage: 0 });
    expect(data.commentary.join(' ')).toContain('share of spending unavailable, 0.0% of income');
  });

  it('retains negative savings and shares above 100% without clamping', async () => {
    db.insert(transactions).values([{ ...salary, amount: 1000 }, rent]).run();
    const { data } = (await report()).body;
    expect(data.summary).toMatchObject({ saved: -780, savingsRate: -78, spendingRate: 178 });
    expect(data.byCategory[0].incomePercentage).toBe(178);
    expect(data.commentary[0]).toContain('-78.0% of income');
  });

  it('uses the same personal share and spread bill across the year boundary in both views', async () => {
    const december = '2025-12-01';
    db.insert(transactions).values([
      { ...salary, date: december, amount: 4000 },
      { ...rent, date: december, amount: -1200, spreadMonths: 12, personalShare: 0.5 },
      salary,
    ]).run();
    const { data } = (await report()).body;
    expect(data.summary).toMatchObject({ spending: 50, savingsRate: 99 });
    expect(data.comparison).toMatchObject({ spending: 50, spendingChange: 0, incomeChange: 25 });
    expect(data.dailySpending).toEqual([{ date: '2026-01-01', total: 50 }]);
    expect((await ask('Tell me about housing')).body.data.answer).toContain('100.0% of spending, 1.0% of income');
  });

  it('keeps an allocated charge in the breakdown when no new payment was made this month', async () => {
    db.insert(transactions).values({ ...rent, date: '2025-12-01', amount: -120, spreadMonths: 2 }).run();
    const { data } = (await report()).body;
    expect(data.summary).toMatchObject({ transactionCount: 0, costCount: 1, spending: 60 });
    expect(data.topMerchants[0]).toMatchObject({ total: 60, percentage: 100, incomePercentage: null });
  });

  it('asks Ollama for a structured selection and rejects unverified text', async () => {
    db.insert(transactions).values([salary, rent, other]).run();
    vi.mocked(ollama.chat).mockRestore();
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { message: { content: 'Housing cost 50.9% of income.' } },
    });
    const answer = (await ask('Housing?')).body.data.answer;
    expect(answer).toContain('50.9% of spending, 35.6% of income');
    expect(post).toHaveBeenCalledWith(expect.stringMatching(/\/api\/chat$/), expect.objectContaining({
      format: expect.objectContaining({ type: 'object', required: ['picks'] }),
    }), expect.anything());
  });

  it('uses the correct category beyond the displayed top ten when remote use is disabled', async () => {
    vi.mocked(ollama.isLocalEndpoint).mockReturnValue(false);
    db.insert(transactions).values([
      salary, ...Array.from({ length: 10 }, (_, n) => ({ ...other, category: `Item ${n}`, amount: -100 })),
      { ...rent, amount: -12.75 },
    ]).run();
    const res = await ask('Housing?');
    expect(res.body.data.answer).toContain('Housing accounted for CHF 12.75');
    expect(ollama.chat).not.toHaveBeenCalled();
  });

  it('bounds history before asking for a selection', async () => {
    const history = Array.from({ length: 6 }, () => ({ role: 'user', content: 'Savings?' }));
    const send = () => request(app).post(`${path}/chat`).send({ question: 'Housing?', history });
    await send().expect(200);
    history.push(history[0]!);
    await send().expect(400);
    expect(ollama.chat).toHaveBeenCalledTimes(1);
  });

  it('validates the month before dispatching chat', async () => {
    await request(app).post('/api/reports/2026/13/chat').send({ question: 'Housing?' }).expect(400);
    expect(ollama.chat).not.toHaveBeenCalled();
  });
});
