import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askChatGpt, chatGptReady } from '../external/chatgpt.client.js';
import { AppError } from '../middleware/error-handler.js';
import { logger } from '../utils/logger.js';
import { chat, generate, isAvailable, isEnabled, modelSettings } from './llm.service.js';

vi.mock('../external/chatgpt.client.js', () => ({ askChatGpt: vi.fn(), chatGptReady: vi.fn() }));

const marker = 'private-test-marker';
const messages = [{ role: 'user' as const, content: 'Test' }];

beforeEach(() => {
  vi.stubEnv('BUDGET_AI_PROVIDER', undefined);
  vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', undefined);
  vi.stubEnv('OPENAI_COMPATIBLE_MODEL', undefined);
  vi.stubEnv('OPENAI_COMPATIBLE_API_KEY', undefined);
  vi.stubEnv('OPENAI_COMPATIBLE_ALLOW_REMOTE', undefined);
  vi.stubEnv('OLLAMA_URL', 'http://localhost:11434');
  vi.stubEnv('OLLAMA_ALLOW_REMOTE', 'false');
  vi.stubEnv('OLLAMA_MODEL', 'test-model');
  vi.spyOn(axios, 'get').mockResolvedValue({ data: { models: [{ name: 'test-model:latest' }] } });
  vi.spyOn(axios, 'post').mockResolvedValue({ data: { message: { content: 'OK' } } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Ollama', () => {
  it.each([undefined, '', 'not-a-url', 'https://remote.invalid'])('makes no requests when disabled (%s)', async (url) => {
    vi.stubEnv('OLLAMA_URL', url);
    expect(await generate('Test')).toBeNull();
    expect(await chat(messages)).toBeNull();
    expect(await isAvailable()).toBe(false);
    expect(isEnabled()).toBe(false);
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'])('keeps requests to %s local', async (host) => {
    const baseURL = `http://${host}:11434/`;
    vi.stubEnv('OLLAMA_URL', baseURL);
    expect(isEnabled()).toBe(true);
    expect(await isAvailable()).toBe(true);
    expect(await generate('Test')).toBe('OK');
    expect(await chat(messages)).toBe('OK');

    const direct = expect.objectContaining({ baseURL, proxy: false, httpAgent: false, httpsAgent: false, maxRedirects: 0 });
    expect(axios.get).toHaveBeenCalledWith('/api/tags', direct);
    expect(axios.post).toHaveBeenCalledTimes(2);
    for (const [, body, config] of vi.mocked(axios.post).mock.calls) {
      expect(body).toMatchObject({ model: 'test-model', messages });
      expect(config).toEqual(direct);
    }
  });

  it('passes the requested response schema to Ollama without changing its chat options', async () => {
    const responseSchema = { type: 'object', properties: { picks: { type: 'array' } } };
    await chat(messages, { responseSchema, maxTokens: 512 });
    expect(axios.post).toHaveBeenCalledWith('/api/chat', {
      model: 'test-model', messages, stream: false, think: false,
      format: responseSchema, options: { temperature: 0.3, num_predict: 512 },
    }, expect.anything());
  });

  it('only uses a remote model after explicit opt-in and keeps URLs out of warnings', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.stubEnv('OLLAMA_URL', `https://remote.invalid/${marker}`);
    expect(await generate('Test')).toBeNull();
    expect(axios.post).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    vi.stubEnv('OLLAMA_ALLOW_REMOTE', 'true');
    expect(isEnabled()).toBe(true);
    expect(await generate('Test')).toBe('OK');
    vi.mocked(axios.post).mockRejectedValueOnce(new Error(`Request failed for ${process.env.OLLAMA_URL}`));
    expect(await generate('Test')).toBeNull();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
  });
});

describe('OpenAI-compatible models', () => {
  const local = 'http://127.0.0.1:8080/v1/';
  const remote = 'https://remote.invalid/models/v1';

  beforeEach(() => {
    vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', local);
    vi.stubEnv('OPENAI_COMPATIBLE_MODEL', 'test-chat');
    vi.mocked(axios.get).mockResolvedValue({ data: { data: [{ id: 'test-chat' }] } });
    vi.mocked(axios.post).mockResolvedValue({ data: { choices: [{ message: { content: ' Groceries ' } }] } });
  });

  it('uses the selected model, direct connections and the caller’s token budget', async () => {
    vi.stubEnv('OPENAI_COMPATIBLE_DISABLE_CATEGORY_REASONING', 'true');
    vi.stubEnv('OPENAI_COMPATIBLE_DISABLE_REPORT_RANKING_REASONING', 'true');
    expect(await isAvailable()).toBe(true);
    expect(await generate('Test', { temperature: 0.1, maxTokens: 30 })).toBe('Groceries');
    const direct = expect.objectContaining({
      baseURL: local, proxy: false, httpAgent: false, httpsAgent: false, maxRedirects: 0,
    });
    expect(axios.get).toHaveBeenCalledWith('/models', direct);
    expect(axios.post).toHaveBeenCalledWith('/chat/completions', {
      model: 'test-chat', messages, stream: false, max_completion_tokens: 30,
    }, direct);
    expect(vi.mocked(axios.post).mock.calls[0]?.[2]?.headers).toBeUndefined();
  });

  it('preserves the selection schema when report ranking opts out of reasoning', async () => {
    const schema = { type: 'object', properties: { picks: { type: 'array' } } };
    await chat(messages, { responseSchema: schema, maxTokens: 512, disableReasoning: true });
    expect(axios.post).toHaveBeenCalledWith('/chat/completions', {
      model: 'test-chat', messages, stream: false, max_completion_tokens: 512, reasoning_effort: 'none',
      response_format: { type: 'json_schema', json_schema: { name: 'selection', strict: true, schema } },
    }, expect.anything());
  });

  it('can reserve the completion budget for the answer without retrying rejected requests', async () => {
    const options = { maxTokens: 30, disableReasoning: true };
    expect(await generate('Test', options)).toBe('Groceries');
    expect(axios.post).toHaveBeenCalledWith('/chat/completions', {
      model: 'test-chat', messages, stream: false, max_completion_tokens: 30, reasoning_effort: 'none',
    }, expect.anything());

    vi.mocked(axios.post).mockRejectedValueOnce(new Error('Unsupported reasoning effort'));
    expect(await generate('Test', options)).toBeNull();
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  it.each([
    [undefined, 'test-chat'],
    [local, ''],
    ['bad-url', 'test-chat'],
    ['file:///tmp/test', 'test-chat'],
    ['http://name@localhost/v1', 'test-chat'],
    [local + '?key=' + marker, 'test-chat'],
    [local + '#fragment', 'test-chat'],
    [remote, 'test-chat'],
  ])('does not fall back to Ollama for incomplete or blocked configuration (case %#)', async (base, model) => {
    vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', base);
    vi.stubEnv('OPENAI_COMPATIBLE_MODEL', model);
    vi.stubEnv('OLLAMA_ALLOW_REMOTE', 'true');
    expect(isEnabled()).toBe(false);
    expect(await isAvailable()).toBe(false);
    expect(await chat(messages)).toBeNull();
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('requires HTTPS for remote opt-in and protects credentials on failure', async () => {
    vi.stubEnv('OPENAI_COMPATIBLE_ALLOW_REMOTE', 'true');
    vi.stubEnv('OPENAI_COMPATIBLE_API_KEY', marker);
    vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', 'http://remote.invalid/v1');
    expect(await generate('Test')).toBeNull();
    expect(axios.post).not.toHaveBeenCalled();

    vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', remote);
    const warn = vi.spyOn(logger, 'warn');
    vi.mocked(axios.post).mockRejectedValueOnce(new Error(marker));
    expect(await isAvailable()).toBe(true);
    expect(await generate('Test')).toBeNull();
    const authenticated = expect.objectContaining({
      baseURL: remote, headers: { Authorization: `Bearer ${marker}` }, maxRedirects: 0,
    });
    expect(axios.get).toHaveBeenCalledWith('/models', authenticated);
    expect(axios.post).toHaveBeenCalledWith('/chat/completions', expect.anything(), authenticated);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
  });

  it('treats missing models and malformed completions as unavailable', async () => {
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { data: [{ id: 'other' }] } });
    expect(await isAvailable()).toBe(false);
    for (const data of [{}, { choices: [] }, { choices: [{ message: { content: [] } }] }]) {
      vi.mocked(axios.post).mockResolvedValueOnce({ data });
      expect(await chat(messages)).toBeNull();
    }
  });
});

describe('ChatGPT plan', () => {
  beforeEach(() => {
    vi.stubEnv('BUDGET_AI_PROVIDER', 'chatgpt');
    vi.stubEnv('CHATGPT_MODEL', 'test-gpt');
    vi.mocked(askChatGpt).mockReset().mockResolvedValue({ text: 'OK', modelId: 'test-gpt' });
    vi.mocked(chatGptReady).mockReset().mockResolvedValue(true);
  });

  it('replaces the other providers', async () => {
    expect(isEnabled()).toBe(true);
    expect(await isAvailable()).toBe(true);
    expect(modelSettings()).toEqual({ aiProvider: 'chatgpt', aiModel: 'test-gpt', aiEnabled: true });
    expect(await generate('Test')).toBe('OK');
    expect(askChatGpt).toHaveBeenCalledWith(expect.objectContaining({ model: 'test-gpt', user: 'Test' }));
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('keeps the system prompt apart from the conversation and passes on the response schema', async () => {
    const turns = [{ role: 'user' as const, content: 'One' }, { role: 'assistant' as const, content: 'Two' }, { role: 'user' as const, content: 'Three' }];
    const responseSchema = { type: 'object' };
    await chat([{ role: 'system', content: 'Rules' }, ...turns], { responseSchema });
    const sent = vi.mocked(askChatGpt).mock.calls[0]![0];
    expect(sent.schema).toBe(responseSchema);
    expect(sent.system).toBe('Rules');
    expect(sent.user).toContain(JSON.stringify(turns));
  });

  it('returns null on failure without trying another provider or logging the prompt', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.mocked(askChatGpt).mockRejectedValue(new AppError('CHATGPT_LIMIT', marker, 503));
    expect(await generate(marker)).toBeNull();
    expect(axios.post).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith({ provider: 'chatgpt', code: 'CHATGPT_LIMIT' }, expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
  });
});
