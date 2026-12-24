/**
 * Committee runs against a temp SQLite DB and a fake model. All data is fictional.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('committee-service-test');
});
const model = vi.hoisted(() => ({ enabled: true, ask: vi.fn() }));
vi.mock('../external/anthropic.client.js', () => ({ anthropicEnabled: () => model.enabled, askForJson: model.ask }));
const chatGpt = vi.hoisted(() => ({ ready: true, ask: vi.fn() }));
vi.mock('../external/chatgpt.client.js', () => ({ chatGptReady: async () => chatGpt.ready, askChatGptForJson: chatGpt.ask }));
vi.mock('./fx.service.js', () => ({ getRate: vi.fn(async () => 1) }));
vi.mock('../external/yahoo.client.js', () => ({ yahooClient: {} }));
vi.mock('../external/finnhub.client.js', () => ({ finnhubClient: {} }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { getCommittee, rateHolding } from './committee.service.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';
import { makeRating } from '../test-utils/rating.js';

const KEY = 'CH0000000001';
const answer = (score: number, confidence = 0.8) => ({ value: makeRating(score, confidence), modelId: 'fake-model' });
const systemOf = (call: unknown[]) => (call[0] as { system: string }).system;
const userOf = (call: unknown[]) => (call[0] as { user: string }).user;
const isChair = (req: { system: string }) => req.system.includes('in this role: Chair');

beforeAll(() => migrateTestDb(db));
beforeEach(async () => {
  clearAllTables(sqlite);
  model.enabled = true;
  model.ask.mockReset().mockImplementation(async (req: { system: string }) => answer(isChair(req) ? 5 : 8));
  await db.insert(schema.holdings).values([
    { securityName: 'Alpha ETF', isin: KEY, currency: 'CHF', quantity: 1234, marketPrice: 50, valuationChf: 61700, snapshotDate: '2026-06-30' },
    { securityName: 'Saxo Alpha ETF', isin: KEY, currency: 'CHF', quantity: 100, marketPrice: 50, valuationChf: 5000, snapshotDate: '2026-06-30' },
    { securityName: 'Beta AG', currency: 'CHF', quantity: 10, marketPrice: 3330, valuationChf: 33300, snapshotDate: '2026-06-30' },
  ]);
});
afterAll(() => closeAndRemove(sqlite, testDir));

describe('rateHolding', () => {
  it('asks four specialists, then the chair, whose view is the verdict', async () => {
    await rateHolding(KEY, 'Invented note');
    expect(model.ask).toHaveBeenCalledTimes(5);
    expect(systemOf(model.ask.mock.calls[4]!)).toContain('in this role: Chair');
    expect(userOf(model.ask.mock.calls[4]!)).toContain("specialists' findings");

    const { holdings } = await getCommittee();
    expect(holdings.map((h) => [h.name, Math.round(h.weightPct!)])).toEqual([['Alpha ETF', 67], ['Beta AG', 33]]);
    expect(holdings[0]!.verdict).toMatchObject({ action: 'HOLD', score: 5, disputed: true, outdated: false, notes: 'Invented note' });
    expect(holdings[0]!.verdict!.votes.map((v) => v.role)).toEqual(['quality-value', 'growth', 'skeptic', 'portfolio-risk', 'chair']);
    expect(holdings[1]!.verdict).toBeNull();
  });

  it('sends the share of the portfolio but no amounts, quantities or other holdings', async () => {
    await rateHolding(KEY);
    const sent = model.ask.mock.calls.map((c) => systemOf(c) + userOf(c)).join('\n');
    expect(sent).toContain('66.7');
    for (const secret of ['1234', '61700', '66700', '5000', 'Beta AG']) expect(sent).not.toContain(secret);
  });

  it('saves nothing when a specialist fails, does not call the chair, and keeps the earlier verdict', async () => {
    await rateHolding(KEY);
    const before = (await getCommittee()).holdings[0]!.verdict;
    model.ask.mockClear();
    model.ask.mockRejectedValueOnce(new Error('invented failure'));
    await expect(rateHolding(KEY)).rejects.toThrow('invented failure');
    expect(model.ask).toHaveBeenCalledTimes(4);
    expect((await getCommittee()).holdings[0]!.verdict).toEqual(before);
  });

  it('does not pay twice for a double click', async () => {
    const first = rateHolding(KEY);
    await expect(rateHolding(KEY)).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    await first;
    expect(model.ask).toHaveBeenCalledTimes(5);
  });

  it('makes no call without a key or for something not held', async () => {
    await expect(rateHolding('CH0000000099')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    model.enabled = false;
    await expect(rateHolding(KEY)).rejects.toMatchObject({ code: 'COMMITTEE_DISABLED' });
    expect(model.ask).not.toHaveBeenCalled();
  });
});

describe('with a ChatGPT plan', () => {
  beforeEach(() => {
    vi.stubEnv('COMMITTEE_PROVIDER', 'chatgpt');
    vi.stubEnv('CHATGPT_MODEL', 'test-gpt');
    chatGpt.ready = true;
    chatGpt.ask.mockReset().mockResolvedValue(answer(8));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('asks only ChatGPT, also when a call fails', async () => {
    await rateHolding(KEY);
    expect(chatGpt.ask).toHaveBeenCalledTimes(5);
    expect(await getCommittee()).toMatchObject({ enabled: true, provider: 'chatgpt', model: 'test-gpt' });
    chatGpt.ask.mockRejectedValue(new Error('invented failure'));
    await expect(rateHolding(KEY)).rejects.toThrow('invented failure');
    expect(model.ask).not.toHaveBeenCalled();
  });

  it('is off until signed in, even with an Anthropic key', async () => {
    chatGpt.ready = false;
    expect(await getCommittee()).toMatchObject({ enabled: false });
    await expect(rateHolding(KEY)).rejects.toMatchObject({ code: 'COMMITTEE_DISABLED' });
    expect(chatGpt.ask).not.toHaveBeenCalled();
    expect(model.ask).not.toHaveBeenCalled();
  });
});

describe('getCommittee', () => {
  it('marks a verdict as outdated after 28 days or when the rules changed', async () => {
    await rateHolding(KEY);
    const outdated = async (now?: number) => (await getCommittee(now)).holdings[0]!.verdict!.outdated;
    expect(await outdated()).toBe(false);
    expect(await outdated(Date.now() + 29 * 86_400_000)).toBe(true);
    await db.update(schema.committeeRatings).set({ rulesHash: 'other' });
    expect(await outdated()).toBe(true);
  });
});
