import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sync = vi.hoisted(() => vi.fn());
vi.mock('../services/ibkr.service.js', () => ({ syncIbkrPortfolio: sync }));

import { errorHandler } from '../middleware/error-handler.js';
import { IbkrError } from '../parsers/ibkr-flex.js';
import { logger } from '../utils/logger.js';
import { safeError } from '../utils/safe-error.js';
import router from './ibkr.js';

const TOKEN = 'SENTINEL-FLEX-TOKEN';
const app = express().use('/api/ibkr', router).use(errorHandler);

beforeEach(() => {
  vi.stubEnv('IBKR_FLEX_TOKEN', TOKEN);
  vi.stubEnv('IBKR_FLEX_QUERY_ID', '1000001');
});
afterEach(() => {
  vi.restoreAllMocks();
  sync.mockReset();
  vi.unstubAllEnvs();
});

it('reports whether the sync is configured, without the credentials', async () => {
  const res = await request(app).get('/api/ibkr/status').expect(200);
  expect(res.body).toEqual({ success: true, data: { configured: true } });
});

it('refuses to sync until both settings are present', async () => {
  vi.stubEnv('IBKR_FLEX_TOKEN', '');
  const res = await request(app).post('/api/ibkr/sync').expect(400);
  expect(res.body.error.code).toBe('IBKR_NOT_CONFIGURED');
  expect(sync).not.toHaveBeenCalled();
});

it('explains a failed report', async () => {
  sync.mockRejectedValue(new IbkrError('Tick Summary'));
  const res = await request(app).post('/api/ibkr/sync').expect(502);
  expect(res.body.error).toEqual({ code: 'IBKR_SYNC_FAILED', message: 'Tick Summary' });
});

it('keeps the token out of the response and the log after an unexpected error', async () => {
  const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  sync.mockRejectedValue(new Error(`GET https://test.invalid/SendRequest?t=${TOKEN}&q=1`));
  const res = await request(app).post('/api/ibkr/sync').expect(500);
  expect(res.text).not.toContain(TOKEN);
  const { err } = log.mock.calls[0]![0] as unknown as { err: Error };
  expect(JSON.stringify(safeError(err))).not.toContain(TOKEN);
});
