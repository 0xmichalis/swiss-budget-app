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
vi.mock('../external/yahoo.client.js', () => ({ yahooClient: { findTicker: vi.fn(), getQuote: vi.fn() } }));
vi.mock('../external/finnhub.client.js', () => ({ finnhubClient: { resolveISIN: vi.fn(), getQuote: vi.fn() } }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { finnhubClient } from '../external/finnhub.client.js';
import { yahooClient } from '../external/yahoo.client.js';
import { getRate } from './fx.service.js';
import { getHoldings, importHoldings, refreshPrices, setISINMapping } from './investment.service.js';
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

describe('refreshPrices', () => {
  const ISIN = 'US0000000001';
  const findTicker = vi.mocked(yahooClient.findTicker);
  const getQuote = vi.mocked(yahooClient.getQuote);
  const quote = (currentPrice: number, currency: string | null = 'USD') =>
    ({ currentPrice, currency, previousClose: 1, dayHigh: 1, dayLow: 1, dayOpen: 1, changePercent: 1 });
  const hold = (o: Partial<Holding> = {}) =>
    importHoldings([holding({ isin: ISIN, currency: 'USD', marketPrice: 100, averagePrice: 80, ...o })], '2026-05-31');
  const first = async () => (await getHoldings())[0];

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getRate).mockImplementation(async (_d, from, to) => {
      if (from === to) return 1;
      if (from === 'USD' && to === 'CHF') return 0.8;
      throw new Error('no rate');
    });
    findTicker.mockResolvedValue('AAA');
    getQuote.mockResolvedValue(quote(110));
  });

  it('finds the ticker of an unmapped holding and shows its live price', async () => {
    await hold();
    expect(await refreshPrices()).toEqual({ refreshed: 1, errors: [] });
    expect(await first()).toMatchObject({ ticker: 'AAA', livePrice: 110, livePriceCurrency: 'USD' });
    await refreshPrices();
    expect(findTicker).toHaveBeenCalledTimes(1);
  });

  it.each([[80, 'AAA'], [79.9, null], [120, 'AAA'], [120.1, null]])(
    'compares a quote of %d with a broker price of 100', async (price, ticker) => {
      await hold();
      getQuote.mockResolvedValue(quote(price));
      await refreshPrices();
      expect((await first())!.ticker).toBe(ticker);
    });

  it('compares prices in the same currency', async () => {
    await hold({ currency: 'CHF', marketPrice: 80 });
    getQuote.mockResolvedValue(quote(100));
    await refreshPrices();
    expect(await first()).toMatchObject({ ticker: 'AAA', livePriceCurrency: 'USD' });
  });

  it.each([
    ['the quote has no currency', () => getQuote.mockResolvedValue(quote(100, null))],
    ['there is no exchange rate', () => getQuote.mockResolvedValue(quote(100, 'XXX'))],
    ['there is no quote', () => getQuote.mockResolvedValue(null)],
    ['no ticker is known', () => findTicker.mockResolvedValue(null)],
  ])('leaves the holding unmapped when %s', async (_case, arrange) => {
    await hold();
    arrange();
    expect(await refreshPrices()).toEqual({ refreshed: 0, errors: [] });
    expect((await first())!.ticker).toBeNull();
  });

  it('does not look up a holding without a broker price to compare with', async () => {
    await hold({ marketPrice: null } as Partial<Holding>);
    await refreshPrices();
    expect(findTicker).not.toHaveBeenCalled();
  });

  it.each([
    [ISIN, 'IBKR EXAMPLE CO (EXMP)', 'EXMP'],
    [ISIN, 'IBKR EXAMPLE CO-CL B (EXM B)', 'EXM-B'],
    [ISIN, 'IBKR EXAMPLE CO (EXMPm)', null],
    [ISIN, 'Example Fund (USD)', null],
    ['IT0000000001', 'IBKR EXAMPLE SPA (EXMP)', null],
  ])('when Yahoo does not know %s, reads the ticker of %s as %s', async (isin, securityName, ticker) => {
    await importHoldings([holding({ isin, securityName, currency: 'USD', marketPrice: 100 })], '2026-05-31', undefined,
      securityName.startsWith('IBKR') ? 'IBKR' : 'Yuh');
    findTicker.mockResolvedValue(null);
    await refreshPrices();
    expect((await first())!.ticker).toBe(ticker);
  });

  it('falls back to Finnhub when Yahoo does not know the ISIN', async () => {
    await hold();
    findTicker.mockResolvedValue(null);
    vi.mocked(finnhubClient.resolveISIN).mockResolvedValue({ isin: ISIN, ticker: 'BBB', exchange: '', securityName: 'B' });
    await refreshPrices();
    expect((await first())!.ticker).toBe('BBB');
  });

  it('keeps a ticker set by hand, also one set during the lookup', async () => {
    await hold();
    findTicker.mockImplementation(async () => {
      await setISINMapping(ISIN, 'MINE');
      return 'AAA';
    });
    await refreshPrices();
    await refreshPrices();
    expect((await first())!.ticker).toBe('MINE');
    expect(findTicker).toHaveBeenCalledTimes(1);
  });

  it('stops looking up after a failed request and still refreshes known tickers', async () => {
    await importHoldings([ISIN, 'US0000000002', 'US0000000003'].map((isin) =>
      holding({ securityName: isin, isin, currency: 'USD', marketPrice: 100 })), '2026-05-31');
    await setISINMapping(ISIN, 'MINE');
    findTicker.mockRejectedValue(new Error('unavailable'));
    expect(await refreshPrices()).toEqual({ refreshed: 1, errors: [] });
    expect(findTicker).toHaveBeenCalledTimes(1);
  });
});
