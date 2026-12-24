/** Runs a fake Codex CLI, so the process handling is real and nothing is sent. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { askChatGpt, askChatGptForJson, chatGptLoginCommand, chatGptModels, chatGptReady } from './chatgpt.client.js';

const FAKE = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = __dirname;
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
if (args[0] === 'login') {
  console.error(plan.status);
  process.exit(plan.status.startsWith('Logged in') ? 0 : 1);
}
if (args[0] === 'debug') {
  process.stdout.write(plan.models);
  process.exit(0);
}
const read = (file) => fs.readFileSync(file, 'utf8');
const setting = args.find((a) => a.startsWith('model_instructions_file='));
const schema = args.indexOf('--output-schema');
fs.writeFileSync(path.join(dir, 'call.json'), JSON.stringify({
  args, env: process.env, cwd: process.cwd(), input: read(0),
  system: read(JSON.parse(setting.slice(setting.indexOf('=') + 1))),
  schema: schema < 0 ? null : JSON.parse(read(args[schema + 1])),
}));
if (plan.hang) setInterval(() => {}, 1000);
else if (plan.flood) process.stdout.write('x'.repeat(5 * 1024 * 1024));
else for (const event of plan.events) console.log(typeof event === 'string' ? event : JSON.stringify(event));
`;

const DONE = { type: 'turn.completed', usage: {} };
const says = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });
const failed = (message: string) => ({ type: 'turn.failed', error: { message } });
const request = { model: 'test-gpt', system: 'Private rules', user: 'Private question', effort: 'low' as const, timeoutMs: 10_000 };

let dir: string;
const plan = (p: Record<string, unknown>) => writeFileSync(join(dir, 'plan.json'), JSON.stringify({ status: 'Logged in using ChatGPT', events: [says('Hi'), DONE], ...p }));
const call = () => JSON.parse(readFileSync(join(dir, 'call.json'), 'utf8'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-codex-'));
  const bin = join(dir, 'codex.cjs');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  vi.stubEnv('CODEX_PATH', bin);
  vi.stubEnv('DATABASE_PATH', join(dir, 'budget.db'));
  plan({});
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('chatGptReady', () => {
  it.each([
    ['Logged in using ChatGPT', true],
    ['Logged in using an API key - sk-***', false],
    ['Not logged in', false],
  ])('%s: %s', async (status, ready) => {
    plan({ status });
    expect(await chatGptReady()).toBe(ready);
  });

  it('is false without the CLI', async () => {
    vi.stubEnv('CODEX_PATH', join(dir, 'missing'));
    expect(await chatGptReady()).toBe(false);
  });
});

describe('chatGptModels', () => {
  const model = (slug: string, priority: number, visibility = 'list') => ({ slug, display_name: slug.toUpperCase(), visibility, priority });

  it('lists the offered models, best first', async () => {
    plan({ models: JSON.stringify({ models: [model('b', 2), model('hidden', 0, 'hide'), model('a', 1)] }) });
    expect(await chatGptModels()).toEqual([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  });

  it.each(['', 'unknown command', '{"models":[{"slug":1}]}'])('is empty for unexpected output (%s)', async (models) => {
    plan({ models });
    expect(await chatGptModels()).toEqual([]);
  });
});

it('quotes the sign-in command for a shell', () => {
  vi.stubEnv('CODEX_PATH', 'codex');
  vi.stubEnv('DATABASE_PATH', "/data/it's mine/budget.db");
  const home = `'/data/it'\\''s mine/codex'`;
  expect(chatGptLoginCommand()).toBe(`mkdir -p ${home} && CODEX_HOME=${home} 'codex' login`);
});

describe('askChatGpt', () => {
  it('passes private text in files and stdin, and leaves nothing behind', async () => {
    expect(await askChatGpt(request)).toEqual({ text: 'Hi', modelId: 'test-gpt' });
    const { args, input, system, cwd } = call();
    expect({ input, system }).toEqual({ input: 'Private question', system: 'Private rules' });
    expect(args.join(' ')).not.toContain('Private');
    expect(existsSync(cwd)).toBe(false);
  });

  it('keeps API keys and the personal Codex setup away from the CLI', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'invented');
    vi.stubEnv('CODEX_API_KEY', 'invented');
    vi.stubEnv('CODEX_HOME', '/invented');
    await askChatGpt(request);
    const { args, env } = call();
    expect(JSON.stringify(env)).not.toContain('invented');
    expect(env).toMatchObject({ CODEX_HOME: join(dir, 'codex'), HOME: join(dir, 'codex') });
    for (const feature of ['code_mode_host', 'shell_tool', 'hooks']) expect(args[args.indexOf(feature) - 1]).toBe('--disable');
    expect(args).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', 'web_search="disabled"']));
  });

  it('returns the last message of the turn', async () => {
    plan({ events: [says('Let me think'), says('Final'), DONE] });
    expect((await askChatGpt(request)).text).toBe('Final');
  });

  it.each([
    ['an API key login', { status: 'Logged in using an API key - sk-***' }, 'CHATGPT_LOGIN'],
    ['the usage limit', { events: [failed("You've hit your usage limit.")] }, 'CHATGPT_LIMIT'],
    ['an unknown model', { events: [failed("The 'x' model is not supported when using Codex with a ChatGPT account.")] }, 'CHATGPT_MODEL'],
    ['any other failure', { events: [says('Partial'), failed('Invented')] }, 'CHATGPT_ERROR'],
    ['an unfinished turn', { events: [says('Partial')] }, 'CHATGPT_BAD_ANSWER'],
    ['an empty answer', { events: [says(' '), DONE] }, 'CHATGPT_BAD_ANSWER'],
    ['broken output', { events: ['{"type":'] }, 'CHATGPT_BAD_ANSWER'],
    ['endless output', { flood: true }, 'CHATGPT_BAD_ANSWER'],
  ])('reports %s', async (_name, p, code) => {
    plan(p);
    await expect(askChatGpt(request)).rejects.toMatchObject({ code });
  });

  it('stops a call that takes too long', async () => {
    plan({ hang: true });
    await expect(askChatGpt({ ...request, timeoutMs: 1_000 })).rejects.toMatchObject({ code: 'CHATGPT_TIMEOUT' });
  });

  it('runs eight calls at once, refuses the ninth, and recovers', async () => {
    const calls = await Promise.allSettled(Array.from({ length: 9 }, () => askChatGpt(request)));
    expect(calls.map((c) => c.status)).toEqual([...Array(8).fill('fulfilled'), 'rejected']);
    expect(calls[8]).toMatchObject({ reason: { code: 'CHATGPT_BUSY' } });
    expect((await askChatGpt(request)).text).toBe('Hi');
  });
});

describe('askChatGptForJson', () => {
  const schema = z.object({ score: z.number().min(0).max(10) });
  const ask = () => askChatGptForJson({ model: 'test-gpt', system: 'Rules', user: 'Rate', schema });

  it('asks for the schema and returns the checked answer', async () => {
    plan({ events: [says('{"score":7}'), DONE] });
    expect(await ask()).toEqual({ value: { score: 7 }, modelId: 'test-gpt' });
    expect(call().schema).toMatchObject({ properties: { score: { type: 'number' } }, required: ['score'], additionalProperties: false });
  });

  it.each(['{"score":11}', '{}', 'seven'])('rejects %s', async (text) => {
    plan({ events: [says(text), DONE] });
    await expect(ask()).rejects.toMatchObject({ code: 'CHATGPT_BAD_ANSWER' });
  });
});
