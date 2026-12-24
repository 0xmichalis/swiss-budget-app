/** Settings for the committee's provider and the ChatGPT model, with a fake Codex. */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('settings-ai-test');
});
const codex = vi.hoisted(() => ({
  chatGptReady: vi.fn(async () => true),
  chatGptModels: vi.fn(async () => [{ id: 'gpt-a', name: 'A' }, { id: 'gpt-b', name: 'B' }]),
  chatGptLoginCommand: () => 'codex login',
}));
vi.mock('../external/chatgpt.client.js', () => codex);

import app from '../app.js';
import { db, sqlite } from '../db/connection.js';
import { closeAndRemove, migrateTestDb } from '../test-utils/db.js';

const file = join(dir, 'ai-settings.json');
const get = async () => (await request(app).get('/api/settings/ai').expect(200)).body.data;
const put = (body: object) => request(app).put('/api/settings/ai').send(body);

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  rmSync(file, { force: true });
  vi.unstubAllEnvs();
  for (const key of ['HOST', 'AUTH_USERNAME', 'AUTH_PASSWORD', 'BUDGET_AI_PROVIDER', 'COMMITTEE_PROVIDER', 'CHATGPT_MODEL']) vi.stubEnv(key, undefined);
  vi.stubEnv('DATABASE_PATH', join(dir, 'budget.db'));
  vi.clearAllMocks();
});
afterAll(() => {
  vi.unstubAllEnvs();
  closeAndRemove(sqlite, dir);
});

describe('/api/settings/ai', () => {
  it('starts with Anthropic and does not start Codex for it', async () => {
    expect(await get()).toMatchObject({ committeeProvider: 'anthropic', usesChatGpt: false, fixed: { committeeProvider: false, chatGptModel: false } });
    expect(codex.chatGptReady).not.toHaveBeenCalled();
  });

  it('applies each choice at once and keeps the other', async () => {
    await put({ committeeProvider: 'chatgpt' }).expect(200);
    const { body } = await put({ chatGptModel: 'gpt-b' }).expect(200);
    expect(body.data).toMatchObject({ committeeProvider: 'chatgpt', chatGptModel: 'gpt-b', usesChatGpt: true, signedIn: true });
    const committee = await request(app).get('/api/committee').expect(200);
    expect(committee.body.data).toMatchObject({ provider: 'chatgpt', model: 'gpt-b', enabled: true });
  });

  it.each([{ chatGptModel: 'gpt-unknown' }, { chatGptModel: '--config' }, { committeeProvider: 'other' }, { BUDGET_AI_PROVIDER: 'chatgpt' }])('refuses %j', async (body) => {
    await put(body).expect(400);
    expect(existsSync(file)).toBe(false);
  });

  it('lets the environment win and refuses to change it', async () => {
    await put({ committeeProvider: 'chatgpt', chatGptModel: 'gpt-a' }).expect(200);
    const saved = readFileSync(file, 'utf8');
    vi.stubEnv('COMMITTEE_PROVIDER', 'anthropic');
    vi.stubEnv('CHATGPT_MODEL', 'gpt-env');
    expect(await get()).toMatchObject({ committeeProvider: 'anthropic', chatGptModel: 'gpt-env', fixed: { committeeProvider: true, chatGptModel: true } });
    await put({ committeeProvider: 'chatgpt' }).expect(409);
    await put({ chatGptModel: 'gpt-b' }).expect(409);
    expect(readFileSync(file, 'utf8')).toBe(saved);
  });

  it('does not guess a provider when the file is damaged', async () => {
    writeFileSync(file, '{"committeeProvider":');
    for (const path of ['/api/settings/ai', '/api/committee']) {
      const { body } = await request(app).get(path).expect(409);
      expect(body.error.code).toBe('AI_SETTINGS_UNREADABLE');
    }
  });
});
