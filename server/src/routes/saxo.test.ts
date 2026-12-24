import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const saxo = vi.hoisted(() => ({ exchangeCode: vi.fn(), sync: vi.fn(), verify: vi.fn() }));
vi.mock('../external/saxo.client.js', () => ({
  saxoClient: {
    isConfigured: () => true,
    buildAuthorizationUrl: (state: string) => `https://test.invalid/consent?state=${state}`,
    exchangeCode: saxo.exchangeCode,
  },
}));
vi.mock('../services/saxo.service.js', () => ({
  syncSaxoPortfolio: saxo.sync,
  verifySaxoConnection: saxo.verify,
}));

let app: express.Express;
beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('SAXO_REDIRECT_URI', 'http://localhost:3001/api/saxo/callback');
  vi.stubEnv('SAXO_ENVIRONMENT', 'live');
  const router = (await import('./saxo.js')).default;
  const { errorHandler } = await import('../middleware/error-handler.js');
  app = express().use('/api/saxo', router).use(errorHandler);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function connect() {
  const res = await request(app).get('/api/saxo/connect').expect(302);
  const state = new URL(res.headers.location).searchParams.get('state')!;
  const header = res.headers['set-cookie'][0];
  return { state, header, cookie: header.split(';')[0] };
}

const callback = (state: string) => request(app).get('/api/saxo/callback').query({ state, code: 'test' });

it('binds one-time consent to the initiating browser and escapes live symbols', async () => {
  const { state, cookie, header } = await connect();
  expect(header).toContain('HttpOnly');
  expect(header).toContain('SameSite=Lax');
  expect(header).toContain('Path=/api/saxo/callback');
  expect(header).not.toContain('Secure');
  expect(header).not.toContain(state);
  await callback(state).expect(400);
  await callback(state).set('Cookie', (await connect()).cookie).expect(400);
  expect(saxo.exchangeCode).not.toHaveBeenCalled();

  saxo.sync.mockResolvedValue({ positions: 1, totalValueChf: 12, accountsUpdated: 1, unmappedPositions: ['A&<B>'] });
  const result = await callback(state).set('Cookie', 'other=abc; ' + cookie).expect(200);
  expect(result.headers['set-cookie'][0]).toContain('saxo-consent=;');
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.text).toContain('A&amp;&lt;B&gt;');
  await callback(state).set('Cookie', cookie).expect(400);
  expect(saxo.exchangeCode).toHaveBeenCalledTimes(1);
});

it('sets Secure behind a TLS proxy and escapes simulation details', async () => {
  vi.stubEnv('SAXO_REDIRECT_URI', 'https://test.invalid/api/saxo/callback');
  vi.stubEnv('SAXO_ENVIRONMENT', 'sim');
  saxo.verify.mockResolvedValue({ clientName: '<Test>', cashCurrency: '<CHF>', positionCount: 1 });
  const { state, cookie, header } = await connect();
  expect(header).toContain('Secure');
  const result = await callback(state).set('Cookie', cookie).expect(200);
  expect(result.text).toContain('&lt;Test&gt;');
  expect(result.text).toContain('&lt;CHF&gt;');
  expect(saxo.sync).not.toHaveBeenCalled();
});

it('expires pending states and releases capacity after ten minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const first = await connect();
  for (let i = 1; i < 10; i++) await connect();
  await request(app).get('/api/saxo/connect').expect(429);
  vi.setSystemTime(Date.now() + 600_000);
  await callback(first.state).set('Cookie', first.cookie).expect(400);
  expect(saxo.exchangeCode).not.toHaveBeenCalled();
  await connect();
});

it('keeps upstream details out of denial, exchange and sync messages', async () => {
  const marker = 'private-test-marker';
  const denied = await connect();
  const response = await callback(denied.state).set('Cookie', denied.cookie).query({ error: marker }).expect(400);
  expect(response.text).not.toContain(marker);
  expect(saxo.exchangeCode).not.toHaveBeenCalled();
  const failed = await connect();
  saxo.exchangeCode.mockRejectedValueOnce(new Error(marker));
  const result = await callback(failed.state).set('Cookie', failed.cookie).expect(502);
  expect(result.text).not.toContain(marker);
  const connected = await connect();
  saxo.sync.mockRejectedValueOnce(new Error(marker));
  const summary = await callback(connected.state).set('Cookie', connected.cookie).expect(200);
  expect(summary.text).toContain('sync failed');
  expect(summary.text).not.toContain(marker);
});
