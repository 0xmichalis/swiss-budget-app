/**
 * Holdings import and valuation against a temp SQLite DB. All data is fictional.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('investment-service-test');
});
vi.mock('./fx.service.js', () => ({
  getRate: vi.fn(async (_d: string, from: string) => {
    const rates: Record<string, number> = { CHF: 1, USD: 0.8 };
    if (rates[from] === undefined) throw new Error(`no rate for ${from}`);
    return rates[from];
  }),
}));
vi.mock('../external/yahoo.client.js', () => ({ yahooClient: {} }));
vi.mock('../external/finnhub.client.js', () => ({ finnhubClient: {} }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { getHoldings, importHoldings } from './investment.service.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';

beforeAll(() => migrateTestDb(db));
beforeEach(() => clearAllTables(sqlite));
afterAll(() => closeAndRemove(sqlite, testDir));

type Holding = Parameters<typeof importHoldings>[0][number];
const holding = (o: Partial<Holding>): Holding =>
  ({ securityName: 'Alpha ETF', isin: null, assetClass: 'ETF', currency: 'CHF', quantity: 1, valuationChf: 100, ...o }) as Holding;
const cash = (balance: number) => holding({ securityName: 'Yuh CHF', assetClass: 'Cash', quantity: balance, valuationChf: balance });

describe('importHoldings', () => {
  const date = '2026-05-31';
  const snapshot = () => ({
    holdings: db.select().from(schema.holdings).all(),
    totals: db.select().from(schema.portfolioSnapshots).all(),
    accounts: db.select().from(schema.accounts).all(),
  });

  it.each(['INSERT ON holdings', 'UPDATE ON portfolio_snapshots', 'UPDATE ON accounts'])(
    'keeps the previous statement when %s fails',
    async (stage) => {
      await importHoldings([holding({}), cash(500)], date);
      const before = snapshot();
      sqlite.exec(`CREATE TEMP TRIGGER fail_write BEFORE ${stage} BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
      try {
        await expect(importHoldings([holding({ valuationChf: 200 }), cash(700)], date)).rejects.toThrow();
        expect(snapshot()).toEqual(before);
      } finally {
        sqlite.exec('DROP TRIGGER fail_write');
      }
    },
  );

  it('replaces only the matching statement and includes other providers in the total', async () => {
    await importHoldings([holding({ securityName: 'VIAC Fund' })], date, undefined, 'VIAC');
    const first = await importHoldings([holding({}), cash(500)], date);
    const result = await importHoldings([holding({ valuationChf: 250 }), cash(700)], date);
    expect(result.snapshotId).toBe(first.snapshotId);
    expect(snapshot()).toMatchObject({
      holdings: [{ securityName: 'VIAC Fund' }, { securityName: 'Alpha ETF', valuationChf: 250 }],
      totals: [{ totalValueChf: 350 }],
      accounts: [{ currentBalance: 700 }],
    });
  });

  it('keeps one snapshot across batch boundaries and a failed final batch', async () => {
    const batch = Array.from({ length: 200 }, (_, i) => holding({ securityName: `Fund ${i}` }));
    await importHoldings(batch, date);
    const before = snapshot();
    const next = [...batch, holding({ securityName: 'Extra fund' })];
    sqlite.exec(`CREATE TEMP TRIGGER fail_write BEFORE INSERT ON holdings
      WHEN NEW.security_name = 'Extra fund' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    try {
      await expect(importHoldings(next, date)).rejects.toThrow();
      expect(snapshot()).toEqual(before);
    } finally {
      sqlite.exec('DROP TRIGGER fail_write');
    }
    await importHoldings(next, date);
    expect(snapshot().holdings).toHaveLength(201);
    await importHoldings(batch, date);
    expect(snapshot().holdings).toHaveLength(200);
  });

  it('keeps the newer cash balance when an older statement is imported later', async () => {
    await importHoldings([holding({}), cash(500)], '2026-05-31');
    const older = await importHoldings([holding({}), cash(900)], '2026-03-31');
    expect(older.cashAccounts).toEqual([]);
    expect((await db.select().from(schema.accounts)).map((a) => a.currentBalance)).toEqual([500]);
    await importHoldings([holding({}), cash(700)], '2026-06-30');
    expect((await db.select().from(schema.accounts)).map((a) => a.currentBalance)).toEqual([700]);
  });

  it('a statement with only cash left empties the portfolio', async () => {
    await importHoldings([holding({}), cash(500)], '2026-05-31');
    expect(await getHoldings()).toHaveLength(1);
    await importHoldings([cash(600)], '2026-06-30');
    expect(await getHoldings()).toEqual([]);
  });
});

describe('getHoldings', () => {
  it('gives unrealized profit in CHF, converting quote and purchase price separately', async () => {
    await db.insert(schema.isinTickerMap).values([
      { isin: 'US0000000001', ticker: 'AAA' },
      { isin: 'CH0000000002', ticker: 'BBB' },
      { isin: 'US0000000003', ticker: 'CCC' },
    ]);
    await db.insert(schema.priceCache).values([
      { ticker: 'AAA', currentPrice: 150, currency: 'USD', fetchedAt: '2026-06-01T00:00:00Z' },
      { ticker: 'BBB', currentPrice: 100, currency: 'USD', fetchedAt: '2026-06-01T00:00:00Z' },
      { ticker: 'CCC', currentPrice: 100, currency: 'XXX', fetchedAt: '2026-06-01T00:00:00Z' },
    ]);
    await importHoldings([
      holding({ securityName: 'A', isin: 'US0000000001', currency: 'USD', quantity: 10, averagePrice: 100 }),
      holding({ securityName: 'B', isin: 'CH0000000002', currency: 'CHF', quantity: 10, averagePrice: 70 }),
      holding({ securityName: 'C', isin: 'US0000000003', currency: 'USD', quantity: 10, averagePrice: 100 }),
    ], '2026-05-31');
    const pnl = Object.fromEntries((await getHoldings()).map((h) => [h.securityName, h.unrealizedPnl]));
    expect(pnl['A']).toBeCloseTo(400, 6); // 10 × (150 − 100) USD × 0.8
    expect(pnl['B']).toBeCloseTo(100, 6); // 10 × (100 USD × 0.8 − 70 CHF)
    expect(pnl['C']).toBeNull(); // no rate
  });
});
