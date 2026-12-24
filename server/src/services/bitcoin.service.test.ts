import axios from 'axios';
import request from 'supertest';
import { HDKey } from '@scure/bip32';
import { p2wpkh } from '@scure/btc-signer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('bitcoin');
});

import app from '../app.js';
import { db, sqlite } from '../db/connection.js';
import { cryptoPositions, cryptoWallets } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';

// Account keys of the public "abandon ... about" test phrase, with the first receiving and change
// address of each. The last two pairs are the published vectors of BIP 84 and BIP 86.
const LEGACY = 'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj';
const YPUB = 'ypub6Ww3ibxVfGzLrAH1PNcjyAWenMTbbAosGNB6VvmSEgytSER9azLDWCxoJwW7Ke7icmizBMXrzBx9979FfaHxHcrArf3zbeJJJUZPf663zsP';
const ZPUB = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const TAPROOT = 'xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ';
const ACCOUNTS: Array<[name: string, key: string, receiving: string, change: string]> = [
  ['legacy xpub', LEGACY, '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA', '1J3J6EvPrv8q6AC3VCjWV45Uf3nssNMRtH'],
  ['ypub', YPUB, '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf', '34K56kSjgUCUSD8GTtuF7c9Zzwokbs6uZ7'],
  ['zpub', ZPUB, 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el'],
  ['taproot xpub', TAPROOT, 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', 'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7'],
];
const ZPUB_VERSIONS = { public: 0x04b24746, private: 0x04b2430c };
/** The account key of ZPUB, written as an xpub. */
const ZPUB_AS_XPUB = new HDKey({
  ...pick(HDKey.fromExtendedKey(ZPUB, ZPUB_VERSIONS)), versions: { public: 0x0488b21e, private: 0x0488ade4 },
}).publicExtendedKey;

function pick({ depth, index, parentFingerprint, chainCode, publicKey }: HDKey) {
  return { depth, index, parentFingerprint, chainCode: chainCode!, publicKey: publicKey! };
}

const receivingAt = (index: number) =>
  p2wpkh(HDKey.fromExtendedKey(ZPUB, ZPUB_VERSIONS).deriveChild(0).deriveChild(index).publicKey!).address!;

/** Balance in sats of every used address; the rest of the chain is unused. */
let ledger: Map<string, number>;
const batches = () => vi.mocked(axios.get).mock.calls
  .map(([url]) => new URL(url).searchParams.get('active')?.split('|')).filter((batch) => batch !== undefined);

function answer(url: string): unknown {
  const { origin, pathname, searchParams } = new URL(url);
  expect(origin).toBe('https://blockchain.info');
  if (pathname === '/ticker') return { CHF: { last: 50_000 } };
  return Object.fromEntries(searchParams.get('active')!.split('|').map((address) =>
    [address, { final_balance: ledger.get(address) ?? 0, n_tx: ledger.has(address) ? 1 : 0 }]));
}

const add = (address: string) => request(app).post('/api/crypto/wallets').send({ address });
const sync = (id: number) => request(app).post(`/api/crypto/sync/${id}`);
const stored = () => ({ wallets: db.select().from(cryptoWallets).all(), positions: db.select().from(cryptoPositions).all() });

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  ledger = new Map();
  vi.stubEnv('ZERION_API_KEY', undefined);
  vi.spyOn(axios, 'get').mockImplementation(async (url) => ({ data: answer(url) }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => closeAndRemove(sqlite, dir));

describe('syncing a Bitcoin key', () => {
  it.each(ACCOUNTS)('adds up receiving and change addresses of a %s without a Zerion key', async (_name, key, receiving, change) => {
    ledger = new Map([[receiving, 150_000_000], [change, 1]]);
    const { body } = await add(`  ${key}\n`).expect(201);
    expect(body.data.address).toBe(key);

    const res = await sync(body.data.id).expect(200);
    expect(res.body.data.portfolio).toBeNull();
    expect(res.body.data.wallet.totalValueChf).toBeCloseTo(75_000.0005, 6);

    const requests = vi.mocked(axios.get).mock.calls.length;
    const positions = await request(app).get(`/api/crypto/wallets/${body.data.id}/positions`).expect(200);
    expect(positions.body.data).toEqual([expect.objectContaining({
      symbol: 'BTC', quantity: 1.50000001, priceChf: 50_000, positionType: 'wallet', chainId: 'bitcoin', iconUrl: null,
    })]);
    // Holdings come from the last sync.
    expect(axios.get).toHaveBeenCalledTimes(requests);
  });

  it('never sends the key and disables redirects', async () => {
    ledger.set(receivingAt(0), 1);
    const { body } = await add(ZPUB).expect(201);
    await sync(body.data.id).expect(200);
    for (const [url, options] of vi.mocked(axios.get).mock.calls) {
      expect(url).not.toContain('pub');
      expect(options).toMatchObject({ maxRedirects: 0, signal: expect.any(AbortSignal) });
      expect(options?.headers).toBeUndefined();
    }
  });

  it('asks only for the address types the key can have', async () => {
    ledger.set(receivingAt(0), 1);
    const { body } = await add(ZPUB).expect(201);
    await sync(body.data.id).expect(200);
    expect(batches()[0]).toHaveLength(40);
    expect(batches().flat().every((address) => address.startsWith('bc1q'))).toBe(true);
  });

  it('continues while a window of 20 addresses has a used one, then stops', async () => {
    // 39 is 20 after 19. 60 is behind the unused window 40 to 59, a longer gap than wallets search.
    ledger = new Map([[receivingAt(19), 1_000], [receivingAt(39), 10_000], [receivingAt(60), 100_000]]);
    const { body } = await add(ZPUB).expect(201);
    await sync(body.data.id).expect(200);
    expect(batches().map((batch) => batch.length)).toEqual([40, 20, 20]);
    expect(stored().positions[0]!.quantity).toBe(11_000 / 1e8);
  });

  it('replaces the position when the coins are spent', async () => {
    ledger.set(receivingAt(0), 1_000_000);
    const { body } = await add(ZPUB).expect(201);
    await sync(body.data.id).expect(200);
    ledger.set(receivingAt(0), 0);
    await sync(body.data.id).expect(200);
    expect(stored()).toMatchObject({ wallets: [{ totalValueChf: 0 }], positions: [] });
  });
});

describe('a failed Bitcoin sync keeps the last values', () => {
  async function syncedWallet() {
    ledger.set(receivingAt(0), 1_000_000);
    const { body } = await add(ZPUB).expect(201);
    await sync(body.data.id).expect(200);
    vi.mocked(axios.get).mockClear();
    return { id: body.data.id as number, before: stored() };
  }

  it.each<[string, (url: string) => unknown]>([
    ['the request fails', (url) => { throw new Error(url); }],
    ['an address is missing', (url) => Object.fromEntries(Object.entries(answer(url) as object).slice(1))],
    ['a balance is not a number', () => ({ [receivingAt(0)]: { final_balance: '1', n_tx: 1 } })],
    ['there is no CHF price', (url) => url.endsWith('/ticker') ? { USD: { last: 1 } } : answer(url)],
    ['the price is zero', (url) => url.endsWith('/ticker') ? { CHF: { last: 0 } } : answer(url)],
  ])('when %s, without logging addresses', async (_case, respond) => {
    const { id, before } = await syncedWallet();
    const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.mocked(axios.get).mockImplementation(async (url) => ({ data: respond(url) }));

    const res = await sync(id).expect(502);
    expect(res.body.error).toMatchObject({ code: 'UPSTREAM_ERROR', message: expect.stringContaining('blockchain.info') });
    expect(stored()).toEqual(before);
    const [{ err }] = log.mock.calls[0] as unknown as [{ err: Error }];
    expect(`${err.message}${err.stack}${res.text}`).not.toMatch(/bc1|zpub/);
  });

  it('when no address was ever used, which also happens with a key from the wrong level', async () => {
    const { id, before } = await syncedWallet();
    ledger.clear();
    const res = await sync(id).expect(422);
    expect(res.body.error.code).toBe('NO_BITCOIN_ACTIVITY');
    expect(stored()).toEqual(before);
  });

  it.each([[49, 200], [50, 422]])('when %i windows of receiving addresses are used: HTTP %i', async (windows, status) => {
    const { id } = await syncedWallet();
    let round = 0;
    vi.mocked(axios.get).mockImplementation(async (url) => {
      if (url.endsWith('/ticker')) return { data: answer(url) };
      const usedCount = round++ < windows ? 1 : 0;
      const addresses = new URL(url).searchParams.get('active')!.split('|');
      // Receiving addresses come first; the change chain stays unused and ends after one window.
      return { data: Object.fromEntries(addresses.map((address, i) => [address, { final_balance: 1, n_tx: i < 20 ? usedCount : 0 }])) };
    });
    await sync(id).expect(status);
    expect(batches()).toHaveLength(50);
  }, 20_000);
});

describe('adding a Bitcoin key', () => {
  it.each([
    ['private key', 'PRIVATE_KEY', 'zprvAdG4iTXWBoARxkkzNpNh8r6Qag3irQB8PzEMkAFeTRXxHpbF9z4QgEvBRmfvqWvGp42t42nvgGpNgYSJA9iefm1yYNZKEm7z6qUWCroSQnE'],
    ['private key in a descriptor', 'PRIVATE_KEY', 'wpkh([73c5da0a/84h/0h/0h]zprvAdG4iTXWBoARxkkzNpNh8r6Qag3irQB8PzEMkAFeTRXxHpbF9z4QgEvBRmfvqWvGp42t42nvgGpNgYSJA9iefm1yYNZKEm7z6qUWCroSQnE/0/*)'],
    ['recovery phrase', 'INVALID_BITCOIN_KEY', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'],
    ['descriptor', 'INVALID_BITCOIN_KEY', `wpkh([73c5da0a/84h/0h/0h]${ZPUB}/0/*)`],
    ['multisig key', 'INVALID_BITCOIN_KEY', 'Zpub739WFCnqb8H6bozqRWNgL4NwrVvUUDaa5UodTovoPXuLnoVJTvkwKA6b5ioUif4ntuhU53ob9LUdZ66F3uNGoX8S6gzjGa1yvYFtkDRknR2'],
    ['testnet key', 'INVALID_BITCOIN_KEY', 'tpubDCxX2sYFS5bDkSe5GKKYHjBW7tgyN1R3UchpLJvdbf54ohxeGRtd8MbDUe1cguVHe4vnK68DsuD5MXjxi9EXx16rb9EnNsaF5KT99CinaJz'],
    ['mistyped key', 'INVALID_BITCOIN_KEY', `${ZPUB.slice(0, -1)}t`],
    ['shortened key', 'INVALID_BITCOIN_KEY', ZPUB.slice(0, 60)],
  ])('rejects a %s without storing or repeating it', async (_name, code, text) => {
    const log = vi.spyOn(logger, 'warn');
    const res = await add(text).expect(400);
    expect(res.body.error.code).toBe(code);
    expect(stored().wallets).toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
    for (const output of [res.text, JSON.stringify(log.mock.calls)]) expect(output).not.toContain(text.slice(-12));
  });

  it('accepts a public key that contains "prv" by chance', async () => {
    const key = 'xpub6ELHKXNimKc3woyB6DpRV5kxAX9jbuNeB6bLoA2Pc4C2eEoYhusP7QUj48CMTT2Sh18Erbk7r5uHVcfVWUkEu39yH4KcE8vwyC6SY5fgnz2';
    expect(key).toMatch(/[a-z]prv/i);
    await add(key).expect(201);
  });

  it('counts a key only once, also when it is written differently', async () => {
    // Older versions stored any text as an address.
    db.insert(cryptoWallets).values({ address: 'x'.repeat(60) }).run();
    await add(ZPUB).expect(201);
    for (const same of [ZPUB, ZPUB_AS_XPUB]) {
      const res = await add(same).expect(409);
      expect(res.body.error.code).toBe('ALREADY_TRACKED');
    }
    await add(LEGACY).expect(201);
    expect(stored().wallets).toHaveLength(3);
  });

  it('leaves addresses up to 44 characters to Zerion', async () => {
    const { body } = await add('S'.repeat(44)).expect(201);
    const res = await sync(body.data.id).expect(503);
    expect(res.body.error.code).toBe('ZERION_NOT_CONFIGURED');
  });
});

it('syncs Bitcoin together with wallets that need a missing Zerion key', async () => {
  ledger.set(receivingAt(0), 1_000_000);
  await add(ZPUB).expect(201);
  await add('0xexample00').expect(201);
  const res = await request(app).post('/api/crypto/sync-all').expect(200);
  expect(res.body.data).toEqual([
    expect.objectContaining({ ok: true, totalValueChf: 500 }),
    expect.objectContaining({ ok: false, error: expect.stringContaining('Zerion API key') }),
  ]);
});
