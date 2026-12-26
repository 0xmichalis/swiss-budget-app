/**
 * autoCategorize: rules → merchant history → built-ins, with treatment (type, share, spread)
 * inherited from the merchant's earlier rows. No model is called on this path.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('categorization-service-test');
});

const generate = vi.hoisted(() => vi.fn(async () => null));
vi.mock('./llm.service.js', () => ({ generate }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { autoCategorize, categorize } from './categorization.service.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';

type TxInsert = typeof schema.transactions.$inferInsert;
const tx = (v: Partial<TxInsert> & Pick<TxInsert, 'date' | 'amount' | 'merchant'>): TxInsert => ({
  source: 'yuh',
  description: `Transfer to ${v.merchant}`,
  currency: 'CHF',
  transactionType: 'spending',
  ...v,
});
const byMerchant = async (merchant: string, date: string) =>
  (await db.select().from(schema.transactions).where(eq(schema.transactions.merchant, merchant))).find((r) => r.date === date)!;

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  generate.mockClear();
});
afterAll(() => closeAndRemove(sqlite, testDir));

describe('AI categorization', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, 'false', 'true'])('respects the reasoning opt-out (%s)', async (setting) => {
    vi.stubEnv('OPENAI_COMPATIBLE_DISABLE_CATEGORY_REASONING', setting);
    expect(await categorize({ id: 1, description: 'Unknown merchant' })).toBeNull();
    expect(generate).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      maxTokens: 30, disableReasoning: setting === 'true',
    }));
  });
});

describe('autoCategorize', () => {
  it('labels a known merchant from its history and inherits the 50/50 share', async () => {
    await db.insert(schema.transactions).values([
      tx({ merchant: 'Zorgo Strom AG', date: '2026-06-24', amount: -90, category: 'Utilities', personalShare: 0.5 }),
      tx({ merchant: 'Zorgo Strom AG', date: '2026-08-24', amount: -95, category: 'Utilities', personalShare: 0.5 }),
      tx({ merchant: 'Zorgo Strom AG', date: '2026-10-24', amount: -99, importBatchId: 'b1' }),
    ]);
    const result = await autoCategorize({ batchId: 'b1' });
    expect(result).toMatchObject({ total: 1, categorized: 1, treatmentsApplied: 1, remaining: 0 });
    expect(await byMerchant('Zorgo Strom AG', '2026-10-24')).toMatchObject({
      category: 'Utilities',
      categorySource: 'history',
      personalShare: 0.5,
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it('re-types an own-account transfer that the parser read as income', async () => {
    await db.insert(schema.transactions).values([
      ...['2026-08-01', '2026-09-01', '2026-10-01'].map((date) =>
        tx({ merchant: 'Own Other Bank', date, amount: 5000, category: 'Internal Transfer', transactionType: 'transfer' }),
      ),
      tx({ merchant: 'Own Other Bank', date: '2026-11-30', amount: 5000, transactionType: 'income' }),
    ]);
    const result = await autoCategorize();
    expect(result.retyped).toBe(1);
    expect(await byMerchant('Own Other Bank', '2026-11-30')).toMatchObject({
      category: 'Internal Transfer',
      transactionType: 'transfer',
    });
  });

  it('does not put a share on a row that history turns into a transfer', async () => {
    await db.insert(schema.transactions).values([
      ...['2026-08-01', '2026-09-01', '2026-10-01'].map((date) =>
        tx({ merchant: 'Joint Pot', date, amount: -1000, category: 'Internal Transfer', transactionType: 'transfer', personalShare: 0.5 }),
      ),
      tx({ merchant: 'Joint Pot', date: '2026-11-30', amount: -1000 }),
    ]);
    await autoCategorize();
    const row = await byMerchant('Joint Pot', '2026-11-30');
    expect(row.transactionType).toBe('transfer');
    expect(row.personalShare).toBeNull();
  });

  it('flags a coworking charge as a work expense, from history or on first sight', async () => {
    await db.insert(schema.transactions).values([
      tx({ merchant: 'Desk Co', date: '2026-09-21', amount: -300, category: 'Coworking', isWorkRelated: true }),
      tx({ merchant: 'Desk Co', date: '2026-10-14', amount: -300, category: 'Coworking', isWorkRelated: true }),
      tx({ merchant: 'Desk Co', date: '2026-11-15', amount: -300 }),
      tx({ merchant: 'Spaces Bleicherweg', date: '2026-11-16', amount: -45 }),
    ]);
    await autoCategorize();
    expect((await byMerchant('Desk Co', '2026-11-15')).isWorkRelated).toBe(true);
    expect((await byMerchant('Spaces Bleicherweg', '2026-11-16')).isWorkRelated).toBe(true);
  });

  it('prefers an explicit rule over history', async () => {
    await db.insert(schema.categoryRules).values({ pattern: 'Qwertz Shop', category: 'Shopping', priority: 10, source: 'manual' });
    await db.insert(schema.transactions).values([
      tx({ merchant: 'Qwertz Shop', date: '2026-01-01', amount: -10, category: 'Groceries' }),
      tx({ merchant: 'Qwertz Shop', date: '2026-02-01', amount: -10 }),
    ]);
    // A rule added after the cache was filled must still be seen within its TTL in production;
    // here the cache is cold or belongs to an earlier test, so wait it out deterministically.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 120_000);
    await autoCategorize();
    vi.useRealTimers();
    expect(await byMerchant('Qwertz Shop', '2026-02-01')).toMatchObject({ category: 'Shopping', categorySource: 'rule' });
  });

  it('leaves unknown merchants for review and only touches the given batch', async () => {
    await db.insert(schema.transactions).values([
      tx({ merchant: 'Xyzzy Unknown', date: '2026-02-01', amount: -10, importBatchId: 'b1' }),
      tx({ merchant: 'Migros', date: '2026-02-01', amount: -10, importBatchId: 'other' }),
    ]);
    const result = await autoCategorize({ batchId: 'b1' });
    expect(result).toMatchObject({ total: 1, categorized: 0, remaining: 1 });
    expect((await byMerchant('Migros', '2026-02-01')).category).toBeNull();
  });
});
