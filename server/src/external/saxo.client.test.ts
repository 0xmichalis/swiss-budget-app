import { AxiosError, AxiosHeaders } from 'axios';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('saxo-client-test');
});
const post = vi.hoisted(() => vi.fn());
vi.mock('axios', async (original) => {
  const actual = await original<typeof import('axios')>();
  return { ...actual, default: Object.assign(actual.default, { create: () => ({ post, get: vi.fn() }) }) };
});

import { sqlite } from '../db/connection.js';
import { closeAndRemove } from '../test-utils/db.js';
import { safeError } from '../utils/safe-error.js';
import { saxoClient, SaxoTokenError } from './saxo.client.js';

const SENTINEL = 'sentinel-app-secret-0123456789';

/** The page Saxo's live token endpoint returned for a wrong secret, trimmed. */
const UNAUTHORIZED_PAGE = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"/>
<title>401 - Unauthorized: Access is denied due to invalid credentials.</title>
</head>
<body><h2>401 - Unauthorized: Access is denied due to invalid credentials.</h2></body>
</html>`;

function refusal(status: number, data: unknown): AxiosError {
  const headers = new AxiosHeaders({ Authorization: `Basic ${SENTINEL}` });
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', { headers }, null, {
    status, statusText: '', headers: {}, config: { headers }, data,
  });
}

async function exchangeError(): Promise<SaxoTokenError> {
  const err = await saxoClient.exchangeCode('code').catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SaxoTokenError);
  return err as SaxoTokenError;
}

beforeEach(() => {
  vi.stubEnv('SAXO_APP_KEY', 'app-key');
  vi.stubEnv('SAXO_APP_SECRET', SENTINEL);
  vi.stubEnv('SAXO_ENVIRONMENT', 'live');
});
afterEach(() => {
  post.mockReset();
  vi.unstubAllEnvs();
});
afterAll(() => closeAndRemove(sqlite, testDir));

it('reports the title of an HTML refusal with its status', async () => {
  post.mockRejectedValue(refusal(401, UNAUTHORIZED_PAGE));
  const err = await exchangeError();
  expect(err.status).toBe(401);
  expect(err.message).toBe(
    'Saxo token request failed: 401 401 - Unauthorized: Access is denied due to invalid credentials.'
  );
});

it('reports a JSON refusal as JSON', async () => {
  post.mockRejectedValue(refusal(400, { error: 'invalid_grant' }));
  const err = await exchangeError();
  expect(err.status).toBe(400);
  expect(err.message).toBe('Saxo token request failed: 400 {"error":"invalid_grant"}');
});

it('bounds a body without a title to 200 characters', async () => {
  post.mockRejectedValue(refusal(502, `${'x'.repeat(199)}yz${'<p>'.repeat(5000)}`));
  const err = await exchangeError();
  expect(err.message).toBe(`Saxo token request failed: 502 ${'x'.repeat(199)}y`);
});

it('reports a request that got no response', async () => {
  post.mockRejectedValue(new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED'));
  const err = await exchangeError();
  expect(err.status).toBeNull();
  expect(err.message).toBe('Saxo token request failed: no response timeout of 30000ms exceeded');
});

it('keeps the secret out of the error, also when Saxo echoes it', async () => {
  post.mockRejectedValue(refusal(401, { error: `unknown client ${SENTINEL}` }));
  const err = await exchangeError();
  expect(err.message).toBe('Saxo token request failed: 401 {"error":"unknown client [REDACTED]"}');
  expect(err.cause).toBeUndefined();
  expect(JSON.stringify(safeError(err))).not.toContain(SENTINEL);
});
