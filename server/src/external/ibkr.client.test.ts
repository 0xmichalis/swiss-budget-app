import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const waits = vi.hoisted(() => [] as number[]);
vi.mock('node:timers/promises', () => ({ setTimeout: async (ms: number) => { waits.push(ms); } }));

import { accepted, failure, report, statement } from '../test-utils/ibkr.js';
import { fetchFlexReport, isIbkrConfigured } from './ibkr.client.js';

const TOKEN = 'SENTINEL-FLEX-TOKEN';
const adapter = axios.defaults.adapter;
let requests: InternalAxiosRequestConfig[];

/** Answers each request with the next reply and repeats the last one. */
function reply(...replies: Array<string | number | Error>) {
  axios.defaults.adapter = async (config) => {
    requests.push(config);
    const next = replies.length > 1 ? replies.shift()! : replies[0]!;
    if (next instanceof Error) throw next;
    if (typeof next === 'string') return { data: next, status: 200, statusText: 'OK', headers: {}, config };
    const response = { data: axios.getUri(config), status: next, statusText: axios.getUri(config), headers: {}, config };
    throw new AxiosError(`Failed: ${axios.getUri(config)}`, 'ERR_BAD_RESPONSE', config, {}, response);
  };
}

async function failureOf(run: Promise<unknown>): Promise<Error> {
  return run.then(() => { throw new Error('expected a failure'); }, (err: Error) => err);
}

beforeEach(() => {
  requests = [];
  waits.length = 0;
  vi.stubEnv('IBKR_FLEX_TOKEN', TOKEN);
  vi.stubEnv('IBKR_FLEX_QUERY_ID', '1000001');
});
afterEach(() => {
  axios.defaults.adapter = adapter;
  vi.unstubAllEnvs();
});

describe('fetchFlexReport', () => {
  it('requests the report and polls while it is generated', async () => {
    reply(accepted, failure('1019', 'Example', 'Warn'), report(statement()));
    expect(await fetchFlexReport()).toMatchObject({ date: '2026-05-29' });

    const base = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
    expect(requests.map((r) => axios.getUri(r))).toEqual([
      `${base}/SendRequest?t=${TOKEN}&q=1000001&v=3`,
      `${base}/GetStatement?t=${TOKEN}&q=1234567890&v=3`,
      `${base}/GetStatement?t=${TOKEN}&q=1234567890&v=3`,
    ]);
    expect(requests[0]).toMatchObject({ maxRedirects: 0 });
    expect(String(requests[0]!.headers['User-Agent'])).toMatch(/^Node\.js\/\d/);
  });

  it('retries a busy service before it has a reference', async () => {
    reply(failure('1009'), accepted, report(statement()));
    await fetchFlexReport();
    expect(requests.map((r) => r.url!.split('/').at(-1))).toEqual(['SendRequest', 'SendRequest', 'GetStatement']);
  });

  it('stops after eight requests, within the limit of ten per minute', async () => {
    reply(accepted, failure('1019', 'Example', 'Warn'));
    expect((await failureOf(fetchFlexReport())).message).toContain('not ready');
    expect(requests).toHaveLength(8);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(1_000);
  });

  it.each(['1003', '1012', '1015', '9999'])('does not retry error %s', async (code) => {
    reply(failure(code));
    expect((await failureOf(fetchFlexReport())).message).toContain(code);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['an HTTP error', 500],
    ['a redirect', 302],
    ['a network error', new Error(`connect failed for ?t=${TOKEN}`)],
    ['a rejected token', failure('1015', `Token ${TOKEN} is invalid`)],
    ['an unreadable reply', `<${TOKEN}`],
  ])('keeps the token out of the error after %s', async (_, response) => {
    reply(response);
    const err = await failureOf(fetchFlexReport());
    expect(`${err.message} ${err.stack} ${JSON.stringify(err)}`).not.toContain(TOKEN);
    expect(err.cause).toBeUndefined();
  });

  it('needs both settings', async () => {
    expect(isIbkrConfigured()).toBe(true);
    vi.stubEnv('IBKR_FLEX_QUERY_ID', ' ');
    expect(isIbkrConfigured()).toBe(false);
    await expect(fetchFlexReport()).rejects.toThrow('IBKR_FLEX_QUERY_ID');
  });
});
