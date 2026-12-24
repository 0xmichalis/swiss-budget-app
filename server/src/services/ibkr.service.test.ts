import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('ibkr-service-test');
});
vi.mock('../external/ibkr.client.js', () => ({ fetchFlexReport: vi.fn() }));
vi.mock('../external/fx-rates.client.js', () => ({ fetchRate: vi.fn() }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { fetchRate } from '../external/fx-rates.client.js';
import { fetchFlexReport } from '../external/ibkr.client.js';
import { parseFlexReply } from '../parsers/ibkr-flex.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';
import { cashRow, position, report, statement } from '../test-utils/ibkr.js';
import { currentHoldings } from './current-holdings.js';
import { getSourceFreshness } from './freshness.service.js';
import { syncIbkrPortfolio } from './ibkr.service.js';
import { getHoldings, importHoldings } from './investment.service.js';
import { calculateNetWorth, getPortfolioOverview } from './networth.service.js';

const OTHERS = ['Example Fund', 'VIAC Example Fund', 'Saxo Example'];
const NO_CASH = cashRow('BASE_SUMMARY', '0');

const fetchMock = vi.mocked(fetchFlexReport);
function serve(...args: Parameters<typeof statement>) {
  fetchMock.mockImplementation(async () => {
    const reply = parseFlexReply(report(statement(...args)));
    if (reply.kind !== 'report') throw new Error('expected a report');
    return reply.report;
  });
}
const stored = () => ({
  holdings: db.select().from(schema.holdings).all(),
  accounts: db.select().from(schema.accounts).all(),
});
const names = async () => (await currentHoldings()).map((h) => h.securityName);
const balances = () => Object.fromEntries(db.select().from(schema.accounts).all().map((a) => [a.name, a.currentBalance]));

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-05-30T12:00:00Z'));
  vi.resetAllMocks();
  vi.mocked(fetchRate).mockResolvedValue(0.8);
  serve();
  db.insert(schema.holdings).values(OTHERS.map((securityName) => (
    { securityName, snapshotDate: '2026-04-30', currency: 'CHF', valuationChf: 10 }))).run();
  db.insert(schema.accounts).values({ name: 'Yuh USD', source: 'yuh', currency: 'USD', currentBalance: 5 }).run();
});
afterEach(() => vi.useRealTimers());
afterAll(() => closeAndRemove(sqlite, testDir));

describe('syncIbkrPortfolio', () => {
  it('shows positions and cash in Investments, net worth, Portfolio and data freshness', async () => {
    expect(await syncIbkrPortfolio()).toEqual({
      snapshotDate: '2026-05-29', positions: 1, cashAccounts: 2, totalValueChf: 400, missingRates: [], unvaluedPositions: [],
    });
    expect((await getHoldings()).find((h) => h.isin === 'US0000000001')).toMatchObject({
      securityName: 'IBKR EXAMPLE & CO (EXMP)', quantity: 10, averagePrice: 40, marketPrice: 50, currency: 'USD',
      valuationChf: 400, snapshotDate: '2026-05-29',
    });
    // Cash: 200 CHF + 100 USD at IBKR and 5 USD at Yuh, at 0.8.
    expect(await calculateNetWorth()).toMatchObject({ investmentsChf: 430, bankAccountsChf: 284 });
    const { items } = await getPortfolioOverview();
    expect(items.filter((i) => i.source.toLowerCase() === 'ibkr')).toMatchObject([
      { name: 'EXAMPLE & CO (EXMP)', source: 'IBKR', valueOriginal: 500, valueChf: 400, asOf: '2026-05-29', note: null },
      { name: 'IBKR CHF', detail: 'Broker cash', valueChf: 200, asOf: '2026-05-29' },
      { name: 'IBKR USD', detail: 'Broker cash', valueChf: 80, asOf: '2026-05-29' },
    ]);
    expect(await getSourceFreshness()).toEqual(expect.arrayContaining([
      expect.objectContaining({ group: 'Investments', source: 'IBKR', lastUpdated: '2026-05-29', status: 'ok' }),
      expect.objectContaining({ group: 'Bank & cards', source: 'IBKR USD', status: 'ok' }),
    ]));
  });

  it('leaves other brokers alone, and their imports leave IBKR alone', async () => {
    await syncIbkrPortfolio();
    expect(await names()).toEqual([...OTHERS, 'IBKR EXAMPLE & CO (EXMP)']);
    expect(balances()).toEqual({ 'Yuh USD': 5, 'IBKR CHF': 200, 'IBKR USD': 100 });

    const before = (await currentHoldings()).filter((h) => h.securityName.startsWith('IBKR '));
    for (const [source, securityName] of [['Yuh', 'New'], ['VIAC', 'VIAC New'], ['Saxo', 'Saxo New']] as const) {
      await importHoldings([{
        securityName, isin: null, assetClass: 'Shares', currency: 'CHF', quantity: 1, valuationChf: 1,
      }] as unknown as Parameters<typeof importHoldings>[0], '2026-05-29', undefined, source);
    }
    expect((await currentHoldings()).filter((h) => h.securityName.startsWith('IBKR '))).toEqual(before);
    expect(balances()).toMatchObject({ 'IBKR CHF': 200, 'IBKR USD': 100 });
  });

  it('replaces the snapshot of the same report date and keeps earlier ones', async () => {
    await syncIbkrPortfolio();
    vi.setSystemTime(new Date('2026-05-31T12:00:00Z'));
    serve({ positions: position({ position: '4', positionValue: '200' }) });
    await syncIbkrPortfolio();
    serve({ toDate: '20260530', positions: position({ reportDate: '20260530', symbol: 'NEXT' }) });
    await syncIbkrPortfolio();
    expect(stored().holdings.filter((h) => h.securityName.startsWith('IBKR '))).toMatchObject([
      { snapshotDate: '2026-05-29', quantity: 4 },
      { snapshotDate: '2026-05-30', quantity: 10 },
    ]);
  });

  it('does not overwrite cash with an older report', async () => {
    await syncIbkrPortfolio();
    serve({ toDate: '20260528', positions: '', cash: cashRow('CHF', '1') });
    expect(await syncIbkrPortfolio()).toMatchObject({ cashAccounts: 0 });
    expect(balances()).toMatchObject({ 'IBKR CHF': 200, 'IBKR USD': 100 });
    expect(await names()).toContain('IBKR EXAMPLE & CO (EXMP)');
  });

  it('clears positions and cash that are gone', async () => {
    await syncIbkrPortfolio();
    serve({ positions: '', cash: NO_CASH });
    expect(await syncIbkrPortfolio()).toMatchObject({ positions: 0, totalValueChf: 0 });
    expect(await names()).toEqual(OTHERS);
    expect(balances()).toEqual({ 'Yuh USD': 5, 'IBKR CHF': 0, 'IBKR USD': 0 });
  });

  it('flags a missing exchange rate instead of counting the amount as CHF', async () => {
    vi.mocked(fetchRate).mockRejectedValue(new Error('unavailable'));
    expect(await syncIbkrPortfolio()).toMatchObject({ positions: 1, totalValueChf: 0, missingRates: ['USD'] });
    const { items } = await getPortfolioOverview();
    expect(items.find((i) => i.source === 'IBKR')).toMatchObject({ valueChf: 0, valueOriginal: 500, note: 'No CHF value, counted as 0' });
    expect(items.find((i) => i.name === 'IBKR USD')!.note).toBe('No exchange rate, counted at face value');
    expect(items.find((i) => i.name === 'IBKR CHF')!.note).toBeNull();
  });

  it('values options as reported and leaves futures without a value', async () => {
    serve({
      positions: position({ assetCategory: 'OPT', symbol: 'OPTX', isin: '', position: '2', markPrice: '3', positionValue: '600' }) +
        position({ assetCategory: 'FUT', symbol: 'FUTX', isin: '', position: '1', markPrice: '5000', positionValue: '250000' }),
    });
    expect(await syncIbkrPortfolio()).toMatchObject({ positions: 2, totalValueChf: 480, unvaluedPositions: ['FUTX'] });
    const items = (await getPortfolioOverview()).items.filter((i) => i.source === 'IBKR');
    expect(items).toMatchObject([
      { valueOriginal: 600, valueChf: 480, note: null },
      { valueOriginal: null, valueChf: 0, note: 'No CHF value, counted as 0' },
    ]);
  });

  it('keeps the last snapshot when the report fails or is dated in the future', async () => {
    await syncIbkrPortfolio();
    const before = stored();
    fetchMock.mockRejectedValueOnce(new Error('failed'));
    await expect(syncIbkrPortfolio()).rejects.toThrow('failed');
    serve({ toDate: '20260531', positions: '' });
    await expect(syncIbkrPortfolio()).rejects.toThrow('future');
    expect(stored()).toEqual(before);
  });

  it.each(['INSERT ON holdings', 'UPDATE ON accounts'])('rolls back when %s fails', async (stage) => {
    await syncIbkrPortfolio();
    const before = stored();
    serve({ positions: position({ position: '4' }), cash: cashRow('USD', '1') });
    sqlite.exec(`CREATE TEMP TRIGGER fail_write BEFORE ${stage} BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    try {
      await expect(syncIbkrPortfolio()).rejects.toThrow();
      expect(stored()).toEqual(before);
    } finally {
      sqlite.exec('DROP TRIGGER fail_write');
    }
  });

  it('shares one report between simultaneous syncs', async () => {
    const [a, b] = await Promise.all([syncIbkrPortfolio(), syncIbkrPortfolio()]);
    expect(a).toBe(b);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await syncIbkrPortfolio();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
