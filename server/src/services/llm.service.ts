import axios from 'axios';
import { logger } from '../utils/logger.js';
import { askChatGpt, chatGptReady } from '../external/chatgpt.client.js';
import { AppError } from '../middleware/error-handler.js';
import { config } from '../config.js';
import { aiSettings } from './ai-settings.service.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']);
// Node's global agents can use environment proxies independently of Axios.
const DIRECT = { proxy: false, httpAgent: false, httpsAgent: false } as const;
const TIMEOUT_MS = 90_000;
const DISCOVERY_MS = 5_000;
// Allow room for model catalogues while bounding buffered, decompressed responses.
const MAX_RESPONSE_BYTES = 1024 * 1024;

type ChatOptions = {
  temperature?: number;
  maxTokens?: number;
  disableReasoning?: boolean;
  responseSchema?: Record<string, unknown>;
};
type Message = { role: 'system' | 'user' | 'assistant'; content: string };

function endpoint() {
  const c = config();
  // Never send the same financial prompt to a second provider on failure.
  const compatible = Boolean(c.OPENAI_COMPATIBLE_BASE_URL || c.OPENAI_COMPATIBLE_MODEL);
  const base = compatible ? c.OPENAI_COMPATIBLE_BASE_URL : c.OLLAMA_URL;
  const model = compatible ? c.OPENAI_COMPATIBLE_MODEL : c.OLLAMA_MODEL;
  const allowRemote = compatible ? c.OPENAI_COMPATIBLE_ALLOW_REMOTE : c.OLLAMA_ALLOW_REMOTE;
  const provider = compatible ? 'openai-compatible' : 'ollama';
  const url = base && URL.canParse(base) ? new URL(base) : null;

  if (!model || !url || !['https:', 'http:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) {
    return { provider, model, request: null };
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (!local && (!allowRemote || (compatible && url.protocol !== 'https:'))) {
    logger.warn({ host: url.hostname }, 'Remote model endpoint blocked');
    return { provider, model, request: null };
  }
  const key = compatible && c.OPENAI_COMPATIBLE_API_KEY;
  const request = {
    baseURL: url.href,
    maxRedirects: 0,
    maxContentLength: MAX_RESPONSE_BYTES,
    ...(local ? DIRECT : {}),
    ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}),
  };
  return { provider, model, request };
}

function usesChatGpt(): boolean {
  return config().BUDGET_AI_PROVIDER === 'chatgpt';
}

export function isEnabled(): boolean {
  return usesChatGpt() || endpoint().request !== null;
}

export function generate(prompt: string, options?: ChatOptions): Promise<string | null> {
  return chat([{ role: 'user', content: prompt }], options);
}

/** ChatGPT has no setting for temperature or answer length; the prompts ask for short answers. */
async function chatWithChatGpt(messages: Message[], schema?: Record<string, unknown>): Promise<string | null> {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const turns = messages.filter((m) => m.role !== 'system');
  // One prompt per call, so earlier turns go in as a transcript.
  const user = turns.length === 1 ? turns[0]!.content
    : `The conversation so far, as JSON. Answer the last user message.\n${JSON.stringify(turns)}`;
  try {
    const { text } = await askChatGpt({
      model: aiSettings().chatGptModel,
      system: system || 'Answer the request directly, in the format it asks for.', user, schema, effort: 'low', timeoutMs: TIMEOUT_MS,
    });
    return text;
  } catch (err) {
    logger.warn({ provider: 'chatgpt', code: err instanceof AppError ? err.code : undefined }, 'Model chat request failed');
    return null;
  }
}

/** Return null so callers can fall back to rules without exposing HTTP errors. */
export async function chat(messages: Message[], options?: ChatOptions): Promise<string | null> {
  if (usesChatGpt()) return chatWithChatGpt(messages, options?.responseSchema);
  const { provider, model, request } = endpoint();
  if (!request) return null;

  const maxTokens = options?.maxTokens ?? 1024;
  const schema = options?.responseSchema;
  const common = { model, messages, stream: false };
  const http = { ...request, timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) };
  try {
    let content: unknown;
    if (provider === 'openai-compatible') {
      const { data } = await axios.post<{ choices?: { message?: { content?: unknown } }[] }>(
        '/chat/completions',
        {
          ...common, max_completion_tokens: maxTokens,
          ...(options?.disableReasoning && { reasoning_effort: 'none' }),
          ...(schema && { response_format: { type: 'json_schema', json_schema: { name: 'selection', strict: true, schema } } }),
        },
        http,
      );
      content = data.choices?.[0]?.message?.content;
    } else {
      const { data } = await axios.post<{ message?: { content?: unknown } }>(
        '/api/chat',
        {
          ...common, think: false, ...(schema && { format: schema }),
          options: { temperature: options?.temperature ?? 0.3, num_predict: maxTokens },
        },
        http,
      );
      content = data.message?.content;
    }
    return typeof content === 'string' ? content.trim() || null : null;
  } catch (err) {
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;
    logger.warn({ provider, status }, 'Model chat request failed');
    return null;
  }
}

/** Some compatible servers support chat without publishing a model catalogue. */
export async function isAvailable(): Promise<boolean> {
  if (usesChatGpt()) return chatGptReady();
  const { provider, model, request } = endpoint();
  if (!request) return false;
  const http = { ...request, timeout: DISCOVERY_MS, signal: AbortSignal.timeout(DISCOVERY_MS) };
  try {
    if (provider === 'openai-compatible') {
      const { data } = await axios.get<{ data: { id: string }[] }>('/models', http);
      return data.data.some((m) => m.id === model);
    }
    const { data } = await axios.get<{ models: { name: string }[] }>('/api/tags', http);
    return data.models.some((m) => m.name === model || m.name === `${model}:latest`);
  } catch {
    return false;
  }
}

export function modelSettings() {
  if (usesChatGpt()) return { aiProvider: 'chatgpt', aiModel: aiSettings().chatGptModel, aiEnabled: true };
  const { provider, model, request } = endpoint();
  return { aiProvider: provider, aiModel: model ?? null, aiEnabled: request !== null };
}
