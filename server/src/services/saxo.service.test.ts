import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('saxo-service-test');
});
vi.mock('../external/saxo.client.js', () => ({
  loadSaxoConfig: () => ({ environment: 'live' }),
  saxoClient: { get: vi.fn() },
}));
vi.mock('./fx.service.js', () => ({ convertToChf: vi.fn() }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { saxoClient } from '../external/saxo.client.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';
import { convertToChf } from './fx.service.js';
import { syncSaxoPortfolio } from './saxo.service.js';
import { emptySnapshotRow } from './current-holdings.js';

const date = '2026-05-31';
const positions = { Data: [{
  NetPositionBase: { Amount: 2 },
  NetPositionView: { MarketValue: 100 },
  DisplayAndFormat: { Symbol: 'ABC', Currency: 'USD' },
}] };
const accounts = { Data: [{ AccountKey: 'fixture', ClientKey: 'fixture', Currency: 'CHF' }] };
const get = vi.mocked(saxoClient.get);
const stored = () => ({
  holdings: db.select().from(schema.holdings).all(),
  accounts: db.select().from(schema.accounts).all(),
});

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${date}T12:00:00Z`));
  vi.resetAllMocks();
  vi.mocked(convertToChf).mockResolvedValue(80);
  db.insert(schema.holdings).values({ securityName: 'Saxo Old', snapshotDate: date, currency: 'CHF' }).run();
  db.insert(schema.accounts).values({ name: 'Saxo CHF', source: 'saxo', currency: 'CHF', currentBalance: 25 }).run();
});
afterEach(() => vi.useRealTimers());
afterAll(() => closeAndRemove(sqlite, testDir));

describe('syncSaxoPortfolio', () => {
  it('prepares valuations before replacing the same-day positions and cash', async () => {
    const before = stored();
    get.mockResolvedValueOnce(positions).mockResolvedValueOnce(accounts).mockResolvedValueOnce({ CashBalance: 35 });
    let duringConversion;
    vi.mocked(convertToChf).mockImplementationOnce(async () => {
      duringConversion = { inTransaction: sqlite.inTransaction, snapshot: stored() };
      return 80;
    });
    expect(await syncSaxoPortfolio()).toMatchObject({ positions: 1, totalValueChf: 80, accountsUpdated: 1 });
    expect(duringConversion).toEqual({ inTransaction: false, snapshot: before });
    expect(stored()).toMatchObject({
      holdings: [{ securityName: 'Saxo ABC', valuationChf: 80 }],
      accounts: [{ currentBalance: 35 }],
    });
  });

  it.each(['INSERT ON holdings', 'UPDATE ON accounts'])('rolls back when %s fails', async (stage) => {
    const before = stored();
    get.mockResolvedValueOnce(positions).mockResolvedValueOnce(accounts).mockResolvedValueOnce({ CashBalance: 35 });
    sqlite.exec(`CREATE TEMP TRIGGER fail_write BEFORE ${stage} BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    try {
      await expect(syncSaxoPortfolio()).rejects.toThrow();
      expect(stored()).toEqual(before);
    } finally {
      sqlite.exec('DROP TRIGGER fail_write');
    }
  });

  it('keeps existing positions when the response lacks a position list', async () => {
    const before = stored();
    get.mockResolvedValueOnce({});
    await expect(syncSaxoPortfolio()).rejects.toThrow();
    expect(stored()).toEqual(before);
  });

  it('records an explicitly empty portfolio and keeps prior cash if the balance lookup fails', async () => {
    get.mockResolvedValueOnce({ Data: [] })
      .mockResolvedValueOnce({ Data: [...accounts.Data, { ...accounts.Data[0], AccountKey: 'second' }] })
      .mockResolvedValueOnce({ CashBalance: 40 })
      .mockRejectedValueOnce(new Error('balance unavailable'));
    expect(await syncSaxoPortfolio()).toMatchObject({ positions: 0, accountsUpdated: 0 });
    expect(stored()).toMatchObject({
      holdings: [emptySnapshotRow('Saxo', date)],
      accounts: [{ currentBalance: 25 }],
    });
  });
});
