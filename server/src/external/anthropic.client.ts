/** The only place that talks to Anthropic. Every call is billed to ANTHROPIC_API_KEY. */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { z } from 'zod';
import { config } from '../config.js';
import { AppError } from '../middleware/error-handler.js';

export function anthropicEnabled(): boolean {
  return Boolean(config().ANTHROPIC_API_KEY);
}

function toAppError(err: unknown): unknown {
  if (err instanceof AppError) return err;
  // Not 401: the browser would take that as a wrong password for this app.
  if (err instanceof Anthropic.AuthenticationError) return new AppError('ANTHROPIC_AUTH', 'Anthropic rejected the API key. Check it under API Keys in Settings.', 502);
  if (err instanceof Anthropic.RateLimitError) return new AppError('ANTHROPIC_RATE_LIMIT', 'Anthropic rate limit reached. Try again in a few minutes.', 503);
  if (err instanceof Anthropic.APIConnectionError) return new AppError('ANTHROPIC_UNREACHABLE', 'Could not reach Anthropic.', 502);
  if (err instanceof Anthropic.APIError) return new AppError('ANTHROPIC_ERROR', `Anthropic returned an error: ${err.message}`, 502);
  if (err instanceof Anthropic.AnthropicError) return new AppError('ANTHROPIC_BAD_ANSWER', 'The model gave an answer that could not be read. Try again.', 502);
  return err;
}

/** Ask for an answer that matches `schema`. */
export async function askForJson<T extends z.ZodType>(req: { system: string; user: string; schema: T }): Promise<{ value: z.infer<T>; modelId: string }> {
  const { ANTHROPIC_API_KEY: apiKey, COMMITTEE_MODEL: model } = config();
  if (!apiKey) throw new AppError('COMMITTEE_DISABLED', 'Add an Anthropic key under API Keys in Settings to use the committee.', 409);
  try {
    const response = await new Anthropic({ apiKey }).beta.messages.parse({
      model,
      max_tokens: 16000,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      output_config: { effort: 'medium', format: betaZodOutputFormat(req.schema) },
      // If a safety filter wrongly declines, Anthropic retries on another Claude model within the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (response.stop_reason !== 'end_turn' || response.parsed_output === null) {
      throw new AppError('ANTHROPIC_BAD_ANSWER', `The model gave no usable answer (${response.stop_reason}). Try again.`, 502);
    }
    return { value: response.parsed_output as z.infer<T>, modelId: response.model };
  } catch (err) {
    throw toAppError(err);
  }
}
