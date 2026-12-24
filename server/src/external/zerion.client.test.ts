import axios from 'axios';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const dir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('zerion');
});
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));

import { getPositions } from './zerion.client.js';
import { db, sqlite } from '../db/connection.js';
import { cryptoPositions, cryptoWallets } from '../db/schema.js';
import { syncWallet } from '../services/crypto.service.js';
import { closeAndRemove, migrateTestDb } from '../test-utils/db.js';

const address = '0xexample';
const next = 'https://api.zerion.io/v1/wallets/0xexample/positions/?page=2';
const page = (next: string | null) => ({ data: { data: [], links: { next } } });

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  vi.stubEnv('ZERION_API_KEY', 'private-test-marker');
  vi.spyOn(axios, 'get').mockResolvedValue(page(null));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => closeAndRemove(sqlite, dir));

it.each(['http://api.zerion.io', 'https://test.invalid', 'https://user@api.zerion.io', 'invalid'])(
  'rejects unexpected page destinations before requesting them (%s)', async (url) => {
    vi.mocked(axios.get).mockResolvedValueOnce(page(url));
    await expect(getPositions(address)).rejects.toThrow('Zerion');
    expect(axios.get).toHaveBeenCalledTimes(1);
  },
);

it('disables redirects and stops when the same page recurs', async () => {
  vi.mocked(axios.get).mockResolvedValueOnce(page(next)).mockResolvedValueOnce(page(next + '#two'));
  await expect(getPositions(address)).rejects.toThrow('Repeated');
  expect(axios.get).toHaveBeenCalledTimes(2);
  for (const [, options] of vi.mocked(axios.get).mock.calls) expect(options?.maxRedirects).toBe(0);
});

it.each([20, 21])('bounds a %i-page response without returning partial results', async (pages) => {
  let n = 0;
  vi.mocked(axios.get).mockImplementation(async () => page(++n === pages ? null : next + n));
  const result = getPositions(address);
  if (pages === 20) await expect(result).resolves.toEqual([]);
  else await expect(result).rejects.toThrow('Too many');
  expect(n).toBe(20);
});

it('uses one deadline for all pages and keeps the previous snapshot on timeout', async () => {
  const wallet = db.insert(cryptoWallets).values({ address, totalValueChf: 10 }).returning().get();
  const position = db.insert(cryptoPositions).values({
    walletId: wallet.id, name: 'Test', symbol: 'T', quantity: 1, valueChf: 10, positionType: 'wallet', syncedAt: '2026-01-01',
  }).returning().get();
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  vi.mocked(axios.get).mockResolvedValueOnce(page(next)).mockImplementationOnce(async () => {
    controller.abort();
    return page(null);
  });
  await expect(syncWallet(wallet.id)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
  for (const [, options] of vi.mocked(axios.get).mock.calls) expect(options?.signal).toBe(controller.signal);
  expect(db.select().from(cryptoWallets).all()).toEqual([wallet]);
  expect(db.select().from(cryptoPositions).all()).toEqual([position]);
});

it('does not propagate credential-bearing HTTP errors', async () => {
  vi.mocked(axios.get).mockRejectedValueOnce(new Error(process.env.ZERION_API_KEY));
  await expect(getPositions(address)).rejects.toThrow(/^Zerion request failed$/);
});
