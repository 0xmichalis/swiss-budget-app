import axios, { AxiosError, AxiosHeaders } from 'axios';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('kraken');
});

import app from '../app.js';
import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { signRequest } from '../external/kraken.client.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';
import { logger } from '../utils/logger.js';
import { getSourceFreshness } from './freshness.service.js';
import { getKraken, syncKraken, valueBalances } from './kraken.service.js';
import { calculateNetWorth, getPortfolioOverview, takeSnapshot } from './networth.service.js';

const KEY = 'sentinel-kraken-key';
const SECRET = Buffer.from('sentinel-kraken-secret').toString('base64');

const NAMES = {
  XXBT: 'XBT', XETH: 'ETH', ETH2: 'ETH2', 'ETH2.S': 'ETH2.S', DOT: 'DOT', 'DOT28.S': 'DOT28.S', C98: 'C98', C: 'C',
  XXDG: 'XDG', MNT: 'MNT', ZEUR: 'EUR', ZUSD: 'USD', ZJPY: 'JPY', CHF: 'CHF', NOPE: 'NOPE',
};
const PRICES = {
  'BTC/CHF': 50_000, 'BTC/USD': 1, 'ETH/CHF': 2_000, 'DOT/USD': 5, 'C98/EUR': 0.1, 'C/USD': 900, 'DOGE/USD': 0.2,
  'MNT/USD': 1, 'USD/CHF': 0.8, 'EUR/CHF': 0.9, 'USD/JPY': 160, 'NOPE/USD': 0,
};
const ok = (result: unknown) => ({ data: { error: [], result } });

function mockKraken(balances: Record<string, unknown>, prices: Record<string, number> = PRICES) {
  const result = Object.fromEntries(Object.entries(balances).map(([asset, b]) =>
    [asset, typeof b === 'object' ? b : { balance: String(b), hold_trade: '0' }]));
  const post = vi.spyOn(axios, 'post').mockResolvedValue(ok(result));
  vi.spyOn(axios, 'get').mockImplementation(async (url) => url.includes('/Assets')
    ? ok(Object.fromEntries(Object.entries(NAMES).map(([code, altname]) => [code, { altname }])))
    : ok(Object.fromEntries(Object.entries(prices).map(([pair, p]) => [pair, { c: [String(p), '1'] }]))));
  return post;
}

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  vi.stubEnv('KRAKEN_API_KEY', KEY);
  vi.stubEnv('KRAKEN_API_SECRET', SECRET);
  vi.stubEnv('ZERION_API_KEY', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => closeAndRemove(sqlite, dir));

describe('valueBalances', () => {
  const value = (balances: Record<string, number>) => valueBalances(
    new Map(Object.entries(balances)), new Map(Object.entries(NAMES)),
    new Map(Object.entries(PRICES).filter(([, p]) => p > 0)),
  );

  it.each([
    ['XXBT', 'BTC', 50_000], ['XBT.F', 'BTC', 50_000], ['XBT.B', 'BTC', 50_000], ['XBT.M', 'BTC', 50_000],
    ['XETH', 'ETH', 2_000], ['ETH2.S', 'ETH', 2_000], ['DOT.P', 'DOT', 4], ['DOT.S', 'DOT', 4], ['DOT28.S', 'DOT', 4],
    ['XXDG', 'DOGE', 0.16], ['MNT', 'MNT', 0.8],
    // C98 is a coin of its own, not 98-day bonded C
    ['C98.S', 'C98', 0.09],
  ])('prices %s as %s', (asset, symbol, price) => {
    const [row] = value({ [asset]: 2 });
    expect(row).toMatchObject({ asset, symbol, kind: 'crypto', quantity: 2 });
    expect(row!.priceChf).toBeCloseTo(price, 10);
    expect(row!.valueChf).toBeCloseTo(2 * price, 10);
  });

  it.each([['CHF', 1], ['ZEUR', 0.9], ['USD.M', 0.8], ['ZJPY', 0.005]])('counts %s as cash', (asset, price) => {
    const [row] = value({ [asset]: 100 });
    expect(row!.kind).toBe('cash');
    expect(row!.priceChf).toBeCloseTo(price, 10);
  });

  it.each(['NOPE', 'BRANDNEW', 'XBT.T', 'XBT.WHAT'])('leaves %s unpriced', (asset) => {
    expect(value({ [asset]: 1e-9 })).toEqual([expect.objectContaining({ asset, priceChf: null, valueChf: null })]);
  });

  it('skips empty balances and priced dust, up to one centime', () => {
    expect(value({ XXBT: 0, NOPE: 0, CHF: 0.0099 })).toEqual([]);
    expect(value({ CHF: 0.01 })).toHaveLength(1);
  });
});

it('signs requests as in the example Kraken documents', () => {
  // The published example key from https://docs.kraken.com/api/docs/guides/spot-rest-auth
  const secret = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';
  const body = 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25';
  expect(signRequest('/0/private/AddOrder', '1616492376594', body, secret))
    .toBe('4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
});

describe('syncKraken', () => {
  it('counts coins as crypto and fiat as cash, once, in every total', async () => {
    db.insert(schema.cryptoWallets).values({ address: '0xexample', totalValueChf: 100 }).run();
    db.insert(schema.accounts).values({ name: 'Bank', source: 'zkb', currency: 'CHF', currentBalance: 10 }).run();
    mockKraken({ XXBT: 0.01, 'XBT.F': 0.02, ZEUR: 100, NOPE: 7 });
    await syncKraken();
    await syncKraken();

    expect(await calculateNetWorth()).toMatchObject({
      cryptoChf: 1600, bankAccountsChf: 100, netWorth: 1700, unpricedAssets: ['NOPE'],
    });
    const overview = await getPortfolioOverview();
    expect(overview.netWorth).toBe(1700);
    expect(overview.byClass).toMatchObject({ crypto: 1600, cash: 100 });
    const items = overview.items.filter((i) => i.source === 'Kraken');
    expect(items.map((i) => [i.name, i.detail, i.valueChf, i.unpriced])).toEqual([
      ['BTC', 'XBT.F', 1000, false], ['BTC', null, 500, false], ['Kraken EUR', null, 90, false], ['NOPE', null, 0, true],
    ]);
    expect(items[2]).toMatchObject({ assetClass: 'cash', currency: 'EUR', valueOriginal: 100 });
    expect(items[3]!.note).toContain('No price');
    expect(await takeSnapshot()).toMatchObject({ cryptoChf: 1600, bankAccountsChf: 100, netWorth: 1700 });

    const portfolio = await request(app).get('/api/crypto/portfolio').expect(200);
    expect(portfolio.body.data).toMatchObject({ totalValueChf: 1600, walletCount: 1 });
    const fresh = (await getSourceFreshness()).filter((s) => s.source.includes('Kraken'));
    expect(fresh).toEqual([expect.objectContaining({ group: 'Crypto', status: 'ok', ageDays: 0 })]);
  });

  it('replaces the previous balances, down to an empty account', async () => {
    mockKraken({ XXBT: 1, ZEUR: 5 });
    await syncKraken();
    mockKraken({ XETH: 1 });
    expect((await syncKraken()).balances.map((b) => b.asset)).toEqual(['XETH']);
    mockKraken({});
    const { balances, lastSynced } = await syncKraken();
    expect(balances).toEqual([]);
    expect(lastSynced).not.toBeNull();
    expect((await calculateNetWorth()).netWorth).toBe(0);
  });

  it('reads numeric amounts and takes off used credit', async () => {
    mockKraken({ CHF: { balance: 1000, hold_trade: 200, credit: '500', credit_used: '300' } });
    expect((await syncKraken()).balances).toEqual([expect.objectContaining({ quantity: 700, valueChf: 700 })]);
  });

  it('sends a signed form request with a rising nonce', async () => {
    const post = mockKraken({});
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000_000_000);
    await syncKraken();
    await syncKraken();
    const nonces = post.mock.calls.map(([url, body, options]) => {
      expect(url).toBe('https://api.kraken.com/0/private/BalanceEx');
      expect(options).toMatchObject({ maxRedirects: 0, headers: { 'API-Key': KEY } });
      const nonce = new URLSearchParams(body as string).get('nonce')!;
      expect(options!.headers!['API-Sign']).toBe(signRequest('/0/private/BalanceEx', nonce, body as string, SECRET));
      return Number(nonce);
    });
    expect(nonces[1]).toBeGreaterThan(nonces[0]!);
  });

  it('shares one request between concurrent syncs', async () => {
    const post = mockKraken({ CHF: 1 });
    await Promise.all([syncKraken(), syncKraken()]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  describe('failures', () => {
    const cases: Array<[string, () => void, string]> = [
      ['a rejected key', () => { vi.mocked(axios.post).mockResolvedValue({ data: { error: ['EAPI:Invalid key'] } }); }, 'KRAKEN_REJECTED'],
      ['a missing permission', () => { vi.mocked(axios.post).mockResolvedValue({ data: { error: ['EGeneral:Permission denied'] } }); }, 'KRAKEN_REJECTED'],
      ['a rate limit', () => { vi.mocked(axios.post).mockResolvedValue({ data: { error: ['EAPI:Rate limit exceeded'] } }); }, 'UPSTREAM_ERROR'],
      ['an error next to a result', () => { vi.mocked(axios.post).mockResolvedValue({ data: { error: ['EService:Unavailable'], result: {} } }); }, 'UPSTREAM_ERROR'],
      ['an error echoing the credentials', () => { vi.mocked(axios.post).mockResolvedValue({ data: { error: [`EAPI:Bad ${KEY} ${SECRET}`] } }); }, 'UPSTREAM_ERROR'],
      ['a malformed balance', () => { vi.mocked(axios.post).mockResolvedValue(ok({ XXBT: { balance: 'n/a' } })); }, 'UPSTREAM_ERROR'],
      ['a missing result', () => { vi.mocked(axios.post).mockResolvedValue({ data: { error: [] } }); }, 'UPSTREAM_ERROR'],
      ['a ticker without CHF rates', () => { mockKraken({ XXBT: 1 }, { 'BTC/CHF': 1 }); }, 'UPSTREAM_ERROR'],
      ['a failed ticker', () => { vi.mocked(axios.get).mockRejectedValue(new Error('down')); }, 'UPSTREAM_ERROR'],
      ['a transport error holding the signed request', () => {
        const config = { headers: new AxiosHeaders({ 'API-Key': KEY, 'API-Sign': SECRET }) };
        vi.mocked(axios.post).mockRejectedValue(new AxiosError(`${KEY} ${SECRET}`, 'ERR', config));
      }, 'UPSTREAM_ERROR'],
    ];

    it.each(cases)('keeps the last balances and leaks nothing after %s', async (_name, fail, code) => {
      mockKraken({ XXBT: 1, ZEUR: 5 });
      await syncKraken();
      const before = getKraken();
      const logged: unknown[] = [];
      for (const level of ['error', 'warn', 'info'] as const) {
        vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => { logged.push(...args); });
      }

      fail();
      const res = await request(app).post('/api/crypto/kraken/sync').expect(502);

      expect(res.body.error.code).toBe(code);
      expect(getKraken()).toEqual(before);
      expect(logged.length).toBeGreaterThan(0);
      const text = JSON.stringify(logged, (_k, v: unknown) =>
        v instanceof Error ? { ...v, message: v.message, stack: v.stack, cause: v.cause } : v) + JSON.stringify(res.body);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(SECRET);
    });

    it('rolls back when storing the new balances fails', async () => {
      mockKraken({ XXBT: 1 });
      await syncKraken();
      const before = getKraken();
      mockKraken({ XETH: 1, CHF: 1 });
      sqlite.exec("CREATE TRIGGER fail_chf BEFORE INSERT ON exchange_balances WHEN NEW.asset = 'CHF' BEGIN SELECT RAISE(ABORT, 'test'); END");
      try {
        await expect(syncKraken()).rejects.toThrow();
      } finally {
        sqlite.exec('DROP TRIGGER fail_chf');
      }
      expect(getKraken()).toEqual(before);
    });
  });
});

describe('Kraken routes', () => {
  it('needs both the key and the secret', async () => {
    vi.stubEnv('KRAKEN_API_SECRET', ' ');
    const post = mockKraken({ CHF: 1 });
    const res = await request(app).post('/api/crypto/kraken/sync').expect(503);
    expect(res.body.error.code).toBe('KRAKEN_NOT_CONFIGURED');
    expect((await request(app).post('/api/crypto/sync-all').expect(200)).body.data).toEqual([]);
    expect(post).not.toHaveBeenCalled();
    expect((await getSourceFreshness()).some((s) => s.source === 'Kraken')).toBe(false);
  });

  it('syncs together with the wallets and reports a failure by name', async () => {
    mockKraken({ XXBT: 1, CHF: 5 });
    const good = await request(app).post('/api/crypto/sync-all').expect(200);
    expect(good.body.data).toEqual([{ id: null, label: 'Kraken', ok: true, totalValueChf: 50_000 }]);
    vi.mocked(axios.post).mockRejectedValue(new Error('down'));
    const bad = await request(app).post('/api/crypto/sync-all').expect(200);
    expect(bad.body.data).toEqual([expect.objectContaining({ label: 'Kraken', ok: false, error: expect.stringContaining('kept') })]);
  });

  it('keeps counting stored balances without a key until they are removed', async () => {
    mockKraken({ CHF: 5 });
    await syncKraken();
    vi.stubEnv('KRAKEN_API_KEY', undefined);
    expect((await calculateNetWorth()).netWorth).toBe(5);
    expect((await request(app).get('/api/crypto/kraken').expect(200)).body.data).toMatchObject({ configured: false, balances: [{ asset: 'CHF' }] });
    await request(app).delete('/api/crypto/kraken').expect(200);
    expect(getKraken()).toEqual({ configured: false, lastSynced: null, balances: [] });
    expect((await calculateNetWorth()).netWorth).toBe(0);
  });

  it('never returns the credentials', async () => {
    mockKraken({ CHF: 5 });
    const sync = await request(app).post('/api/crypto/kraken/sync').expect(200);
    const settings = await request(app).get('/api/settings').expect(200);
    expect(settings.body.data.features.krakenEnabled).toBe(true);
    expect(sync.text + settings.text).not.toMatch(/sentinel/);
    expect(sync.text + settings.text).not.toContain(SECRET);
  });
});
