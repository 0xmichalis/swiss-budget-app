import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('settings-keys');
});
const saxoPost = vi.hoisted(() => vi.fn());
vi.mock('axios', async (original) => {
  const actual = await original<typeof import('axios')>();
  // Only the Saxo client makes its own instance.
  return { ...actual, default: Object.assign(actual.default, { create: () => ({ post: saxoPost, get: vi.fn() }) }) };
});

import app from '../app.js';
import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { finnhubClient } from '../external/finnhub.client.js';
import { saxoClient } from '../external/saxo.client.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';
import { API_KEY_NAMES } from '../utils/key-store.js';
import { logger } from '../utils/logger.js';

const SENTINEL = 'sentinel-key-0123456789';
const file = join(dir, 'api-keys.json');
const spies = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level));
/** Everything the server answered or logged during a test. */
let output: string[];

async function send(method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object | string) {
  const req = request(app)[method](path);
  const res = await (body === undefined ? req : req.type('json').send(body));
  output.push(res.text, JSON.stringify(res.headers));
  return res;
}
const put = (name: string, value: unknown) => send('put', `/api/settings/keys/${name}`, { value });
const remove = (name: string) => send('delete', `/api/settings/keys/${name}`);
const status = async (name: string) => {
  const { body } = await send('get', '/api/settings/keys');
  return body.data.keys.find((k: { name: string }) => k.name === name)?.source;
};

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  output = [];
  clearAllTables(sqlite);
  rmSync(file, { force: true });
  for (const name of [...API_KEY_NAMES, 'AUTH_USERNAME', 'AUTH_PASSWORD', 'AUTH_DISABLED', 'HOST', 'OPENAI_COMPATIBLE_BASE_URL', 'OPENAI_COMPATIBLE_MODEL', 'OLLAMA_URL']) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  for (const spy of spies) {
    output.push(JSON.stringify(spy.mock.calls, (_key, v) => (v instanceof Error ? `${v.message} ${v.stack} ${String(v.cause)}` : v)));
    spy.mockClear();
  }
  saxoPost.mockReset();
  vi.unstubAllEnvs();
  expect(output.join('\n')).not.toContain('sentinel');
});
afterAll(() => {
  vi.restoreAllMocks();
  closeAndRemove(sqlite, dir);
});

describe('changing keys', () => {
  it('sets, replaces and removes a key without a restart', async () => {
    const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: { c: 1, pc: 1, h: 1, l: 1, o: 1, dp: 0 } });
    const enabled = async () => (await send('get', '/api/settings')).body.data.features.finnhubEnabled;
    expect(await finnhubClient.getQuote('TEST')).toBeNull();
    expect(await enabled()).toBe(false);

    expect((await put('FINNHUB_API_KEY', `${SENTINEL}&a`)).status).toBe(200);
    expect(await status('FINNHUB_API_KEY')).toBe('app');
    expect(await enabled()).toBe(true);
    await finnhubClient.getQuote('TEST');
    expect(get.mock.lastCall?.[0]).toMatch(/token=sentinel-key-0123456789%26a$/);

    await put('FINNHUB_API_KEY', `${SENTINEL}-2`);
    await finnhubClient.getQuote('TEST');
    expect(get.mock.lastCall?.[0]).toMatch(/token=sentinel-key-0123456789-2$/);

    expect((await remove('FINNHUB_API_KEY')).status).toBe(200);
    expect(await status('FINNHUB_API_KEY')).toBeNull();
    expect(await enabled()).toBe(false);
    expect(await finnhubClient.getQuote('TEST')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
    get.mockRestore();
  });

  it('turns on Kraken and Interactive Brokers once both of their values are set', async () => {
    const kraken = async () => (await send('get', '/api/settings')).body.data.features.krakenEnabled;
    const ibkr = async () => (await send('get', '/api/ibkr/status')).body.data.configured;
    await put('KRAKEN_API_KEY', SENTINEL);
    await put('IBKR_FLEX_TOKEN', SENTINEL);
    expect([await kraken(), await ibkr()]).toEqual([false, false]);
    await put('KRAKEN_API_SECRET', SENTINEL);
    await put('IBKR_FLEX_QUERY_ID', '123456');
    expect([await kraken(), await ibkr()]).toEqual([true, true]);
  });

  it('reaches separately started scripts', async () => {
    const saxoStatus = () => execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/saxo-sync.ts', '--status'], {
      env: { ...process.env, SAXO_APP_KEY: '', SAXO_APP_SECRET: '' }, encoding: 'utf8', timeout: 10_000,
    });
    expect(saxoStatus()).toMatch(/configured .*NO/);
    await put('SAXO_APP_KEY', SENTINEL);
    await put('SAXO_APP_SECRET', SENTINEL);
    const text = saxoStatus();
    expect(text).toMatch(/configured .*yes/);
    output.push(text);
  }, 25_000);

  it('does not change a key set by the environment', async () => {
    await put('ZERION_API_KEY', SENTINEL);
    const before = readFileSync(file, 'utf8');
    vi.stubEnv('ZERION_API_KEY', 'sentinel-from-environment');
    expect(await status('ZERION_API_KEY')).toBe('environment');
    for (const res of [await put('ZERION_API_KEY', `${SENTINEL}-2`), await remove('ZERION_API_KEY')]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('KEY_SET_BY_ENVIRONMENT');
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

describe('refusals', () => {
  it.each(['HOST', 'OPENAI_COMPATIBLE_BASE_URL', 'constructor', '__proto__', 'zerion_api_key'])('rejects the name %s', async (name) => {
    expect((await put(name, SENTINEL)).body.error.code).toBe('UNKNOWN_KEY');
    expect((await remove(name)).status).toBe(404);
    expect(existsSync(file)).toBe(false);
  });

  it('rejects unusable values and bodies without repeating them', async () => {
    for (const value of [' ', SENTINEL.padEnd(4097, 'x'), `${SENTINEL}\u0000x`, { [SENTINEL]: 1 }, null, undefined]) {
      const res = await put('ZERION_API_KEY', value);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_KEY');
    }
    expect((await send('put', '/api/settings/keys/ZERION_API_KEY', `{"value":"${SENTINEL}`)).status).toBe(400);
    expect((await send('put', '/api/settings/keys/ZERION_API_KEY')).status).toBe(400);
    expect(existsSync(file)).toBe(false);
    expect((await put('ZERION_API_KEY', SENTINEL.padEnd(4096, 'x'))).status).toBe(200);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses changes on an open listener without a password, and allows them with one', async () => {
    vi.stubEnv('HOST', '0.0.0.0');
    vi.stubEnv('AUTH_DISABLED', 'true');
    for (const res of [await put('ZERION_API_KEY', SENTINEL), await remove('ZERION_API_KEY')]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('OPEN_TO_NETWORK');
    }
    expect(existsSync(file)).toBe(false);
    expect((await send('get', '/api/settings/keys')).body.data.blocked).toContain('AUTH_PASSWORD');

    vi.stubEnv('AUTH_USERNAME', 'demo');
    vi.stubEnv('AUTH_PASSWORD', 'demo-pass');
    const path = '/api/settings/keys/ZERION_API_KEY';
    await request(app).put(path).send({ value: SENTINEL }).expect(401);
    await request(app).put(path).auth('demo', 'demo-pass').send({ value: SENTINEL }).expect(200);
  });

  it('refuses changes started by another website', async () => {
    const res = await request(app).put('/api/settings/keys/ZERION_API_KEY').set('Sec-Fetch-Site', 'cross-site').send({ value: SENTINEL });
    expect(res.status).toBe(403);
    expect(existsSync(file)).toBe(false);
  });

  it('reports a damaged file and leaves it alone', async () => {
    const damaged = `{"ZERION_API_KEY":"${SENTINEL}`;
    writeFileSync(file, damaged);
    expect((await send('get', '/api/settings')).status).toBe(200);
    expect((await send('get', '/api/settings/keys')).body.data.blocked).toContain('api-keys.json');
    for (const res of [await put('FINNHUB_API_KEY', SENTINEL), await remove('ZERION_API_KEY')]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('KEY_FILE_UNUSABLE');
    }
    expect(readFileSync(file, 'utf8')).toBe(damaged);
  });
});

describe('encryption', () => {
  const PASSWORD = 'sentinel-password';
  const protect = (action: string, password: unknown) => send('post', `/api/settings/keys/${action}`, { password });

  it('turns on, stays usable, and turns off with the password', async () => {
    await put('ZERION_API_KEY', SENTINEL);
    expect((await protect('unlock', PASSWORD)).body.error.code).toBe('WRONG_PROTECTION');
    for (const bad of ['x'.repeat(7), 'x'.repeat(1025), null]) {
      expect((await protect('encrypt', bad)).body.error.code).toBe('INVALID_PASSWORD');
    }
    const shortest = 'x'.repeat(8);
    expect((await protect('encrypt', shortest)).status).toBe(200);
    expect((await protect('decrypt', shortest)).status).toBe(200);
    expect((await protect('encrypt', PASSWORD)).body.data.protection).toBe('unlocked');
    expect((await protect('encrypt', PASSWORD)).status).toBe(409);
    expect(readFileSync(file, 'utf8')).not.toContain('sentinel');
    expect(await status('ZERION_API_KEY')).toBe('app');
    expect((await put('ZERION_API_KEY', `${SENTINEL}-2`)).status).toBe(200);

    // Not 401, which would make the browser ask for the app's own login again.
    expect((await protect('decrypt', 'wrong')).status).toBe(403);
    expect((await protect('decrypt', PASSWORD)).body.data.protection).toBe('none');
    expect(readFileSync(file, 'utf8')).toContain(`${SENTINEL}-2`);
  });

  it('refuses changes while locked, checks one password at a time and unlocks', async () => {
    await put('ZERION_API_KEY', SENTINEL);
    // Encrypted by another process, so this one has no key for it.
    execFileSync(process.execPath, ['--import', 'tsx', '-e',
      `import('./src/utils/key-store.ts').then((s) => s.encryptKeyFile('${PASSWORD}'))`], { env: process.env, timeout: 10_000 });
    const { body } = await send('get', '/api/settings/keys');
    expect(body.data).toMatchObject({ protection: 'locked', blocked: null });
    expect((await send('get', '/api/settings')).body.data.features.zerionEnabled).toBe(false);
    for (const res of [await put('ZERION_API_KEY', SENTINEL), await remove('ZERION_API_KEY')]) {
      expect(res.body.error.code).toBe('KEYS_LOCKED');
    }
    const codes = (await Promise.all([protect('unlock', 'wrong'), protect('unlock', 'wrong')])).map((r) => r.status);
    expect(codes.sort()).toEqual([403, 429]);
    expect((await protect('unlock', PASSWORD)).body.data.protection).toBe('unlocked');
    expect(await status('ZERION_API_KEY')).toBe('app');
  }, 25_000);

  it('refuses passwords on an open listener without a login', async () => {
    vi.stubEnv('HOST', '0.0.0.0');
    vi.stubEnv('AUTH_DISABLED', 'true');
    for (const action of ['encrypt', 'unlock', 'decrypt']) {
      expect((await protect(action, PASSWORD)).body.error.code).toBe('OPEN_TO_NETWORK');
    }
    expect(existsSync(file)).toBe(false);
  });
});

describe('Saxo credentials', () => {
  const connect = () => db.insert(schema.saxoTokens).values({
    id: 1, accessToken: 'old', refreshToken: 'old', accessTokenExpiresAt: '2020-01-01T00:00:00Z', environment: 'live', updatedAt: '2020-01-01',
  }).run();
  const tokens = () => db.select().from(schema.saxoTokens).all();

  beforeEach(async () => {
    await put('SAXO_APP_KEY', SENTINEL);
    await put('SAXO_APP_SECRET', SENTINEL);
    connect();
  });

  it('disconnects when the key or secret changes, but not when it stays the same', async () => {
    await put('SAXO_APP_SECRET', SENTINEL);
    await put('ZERION_API_KEY', SENTINEL);
    expect(tokens()).toHaveLength(1);
    await put('SAXO_APP_SECRET', `${SENTINEL}-2`);
    expect(tokens()).toEqual([]);
    connect();
    await remove('SAXO_APP_KEY');
    expect(tokens()).toEqual([]);
    expect((await send('get', '/api/saxo/connect')).body.error.message).toContain('Settings');
  });

  it('starts the sign-in on the host Saxo returns to', async () => {
    const connectUrl = async () => (await send('get', '/api/saxo/status')).body.data.connectUrl;
    vi.stubEnv('SAXO_REDIRECT_URI', undefined);
    expect(await connectUrl()).toBe('http://localhost:3001/api/saxo/connect');
    vi.stubEnv('SAXO_REDIRECT_URI', 'https://budget.test/app/api/saxo/callback');
    expect(await connectUrl()).toBe('https://budget.test/app/api/saxo/connect');
    vi.stubEnv('SAXO_REDIRECT_URI', 'not a url');
    expect(await connectUrl()).toBeNull();
    vi.stubEnv('SAXO_REDIRECT_URI', undefined);
    await remove('SAXO_APP_KEY');
    expect(await connectUrl()).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('stays connected when the key cannot be saved', async () => {
    chmodSync(dir, 0o500);
    try {
      expect((await put('SAXO_APP_KEY', `${SENTINEL}-2`)).status).toBe(500);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(tokens()).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).not.toContain('-2');
  });

  it('does not store tokens issued to the previous app', async () => {
    saxoPost.mockImplementation(async () => {
      await put('SAXO_APP_KEY', `${SENTINEL}-2`);
      return { data: { access_token: 'a', refresh_token: 'r', expires_in: 60, refresh_token_expires_in: 60 } };
    });
    await expect(saxoClient.get('/port/v1/positions')).rejects.toThrow('changed during the request');
    expect(tokens()).toEqual([]);
  });

  it('keeps credentials repeated by Saxo out of errors and the stored status', async () => {
    const headers = new AxiosHeaders({ Authorization: SENTINEL });
    saxoPost.mockRejectedValue(new AxiosError('failed', 'ERR', { headers }, null, {
      status: 401, statusText: '', headers: {}, config: { headers }, data: { error: `unknown client ${SENTINEL}` },
    }));
    const res = await send('get', '/api/saxo/verify');
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('[REDACTED]');
    expect((await send('get', '/api/saxo/status')).body.data.lastError).toContain('[REDACTED]');
  });
});
