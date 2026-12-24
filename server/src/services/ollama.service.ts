import axios from 'axios';
import { logger } from '../utils/logger.js';
import { config } from '../config.js';

const OLLAMA_URL = config().OLLAMA_URL ?? 'http://localhost:11434';
const OLLAMA_MODEL = config().OLLAMA_MODEL;
const OLLAMA_ALLOW_REMOTE = config().OLLAMA_ALLOW_REMOTE;
const TIMEOUT_MS = 90_000;

interface OllamaChatResponse {
  message: { role: string; content: string };
  done: boolean;
}

export function isLocalEndpoint(): boolean {
  try {
    const { hostname } = new URL(OLLAMA_URL);
    return ['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(hostname);
  } catch {
    return false;
  }
}

function canSendPrompts(): boolean {
  if (isLocalEndpoint() || OLLAMA_ALLOW_REMOTE) return true;
  logger.warn({ url: OLLAMA_URL }, 'Skipping Ollama request because remote endpoints are disabled by default');
  return false;
}

/**
 * Send a prompt to Ollama via the chat API and return the text response.
 * Uses think:false to disable reasoning mode for Gemma 4+ models.
 * Returns null if Ollama is unreachable or errors out.
 */
export async function generate(prompt: string, options?: { temperature?: number; maxTokens?: number }): Promise<string | null> {
  if (!OLLAMA_URL) return null;
  if (!canSendPrompts()) return null;

  try {
    const { data } = await axios.post<OllamaChatResponse>(
      `${OLLAMA_URL}/api/chat`,
      {
        model: OLLAMA_MODEL,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
        think: false,
        options: {
          temperature: options?.temperature ?? 0.3,
          num_predict: options?.maxTokens ?? 1024,
        },
      },
      { timeout: TIMEOUT_MS },
    );

    return data.message?.content?.trim() || null;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err: message, model: OLLAMA_MODEL }, 'Ollama request failed');
    return null;
  }
}

/**
 * Multi-turn chat with Ollama. Accepts a messages array with system/user/assistant roles.
 * Returns null if Ollama is unreachable or errors out.
 */
export async function chat(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  options?: { temperature?: number; maxTokens?: number; responseSchema?: Record<string, unknown> },
): Promise<string | null> {
  if (!OLLAMA_URL) return null;
  if (!canSendPrompts()) return null;

  try {
    const { data } = await axios.post<OllamaChatResponse>(
      `${OLLAMA_URL}/api/chat`,
      {
        model: OLLAMA_MODEL,
        messages,
        ...(options?.responseSchema && { format: options.responseSchema }),
        stream: false,
        think: false,
        options: {
          temperature: options?.temperature ?? 0.3,
          num_predict: options?.maxTokens ?? 1024,
        },
      },
      { timeout: TIMEOUT_MS },
    );

    return data.message?.content?.trim() || null;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err: message, model: OLLAMA_MODEL }, 'Ollama chat request failed');
    return null;
  }
}

/**
 * Check if Ollama is reachable and the configured model is available.
 */
export async function isAvailable(): Promise<boolean> {
  if (!canSendPrompts()) return false;

  try {
    const { data } = await axios.get(`${OLLAMA_URL}/api/tags`, { timeout: 5000 });
    const models = data?.models ?? [];
    return models.some((m: { name: string }) => m.name === OLLAMA_MODEL || m.name === `${OLLAMA_MODEL}:latest`);
  } catch {
    return false;
  }
}
