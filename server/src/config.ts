/**
 * Single source of truth for environment configuration.
 *
 * Every variable the server and CLI scripts read is declared here
 * with its type, default and meaning. Values are parsed lazily on each `config()` call
 * rather than frozen at import time: tests and CLI scripts set process.env before
 * (or after) importing modules, and must keep working.
 *
 * load-env reports configuration errors for CLI scripts. The server checks them
 * again before opening a listener and refuses to start on invalid settings.
 */
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');
const int = (def: number) => z.coerce.number().int().positive().default(def);
const optionalString = z.string().trim().min(1).optional().catch(undefined);

const schema = z.object({
  // ── Server ──────────────────────────────────────────────────────────────
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  /** Address to listen on. Keep it local unless a password is set. */
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: int(3001),
  DATABASE_PATH: z.string().default('./data/budget.db'),
  CLIENT_URL: optionalString,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // ── Auth (required in production unless AUTH_DISABLED=true) ─────────────
  AUTH_USERNAME: optionalString,
  AUTH_PASSWORD: optionalString,
  AUTH_DISABLED: bool,

  // ── LLM ─────────────────────────────────────────────────────────────────
  /** A missing or blank URL disables all Ollama requests, including availability checks. */
  OLLAMA_URL: optionalString.pipe(z.url({ protocol: /^https?$/ }).optional()),
  OLLAMA_MODEL: z.string().default('gemma4:e4b'),
  OLLAMA_ALLOW_REMOTE: bool,

  // Dedicated names prevent unrelated OpenAI credentials from enabling financial prompts.
  OPENAI_COMPATIBLE_BASE_URL: optionalString,
  OPENAI_COMPATIBLE_MODEL: optionalString,
  OPENAI_COMPATIBLE_API_KEY: optionalString,
  OPENAI_COMPATIBLE_ALLOW_REMOTE: bool,

  /** Turns on the portfolio committee. Rating a holding sends its details to Anthropic and is billed to this key. */
  ANTHROPIC_API_KEY: optionalString,
  COMMITTEE_MODEL: z.string().trim().min(1).default('claude-opus-5-6'),

  // ── Market / account data ───────────────────────────────────────────────
  FINNHUB_API_KEY: optionalString,
  ZERION_API_KEY: optionalString,
  KRAKEN_API_KEY: optionalString,
  KRAKEN_API_SECRET: optionalString,
  SAXO_APP_KEY: optionalString,
  SAXO_APP_SECRET: optionalString,
  SAXO_ENVIRONMENT: z.enum(['live', 'sim']).default('live'),
  SAXO_REDIRECT_URI: optionalString,
  /** Both turn on the Interactive Brokers sync. The token only reads reports. */
  IBKR_FLEX_TOKEN: optionalString,
  IBKR_FLEX_QUERY_ID: optionalString,

  // ── Personal identifiers (real values only in .env) ─────────────────────
  /** Comma-separated case-insensitive regex sources for self-transfer detection. */
  SELF_NAME_PATTERNS: optionalString,
  /** Comma-separated case-insensitive regex sources for your employer(s): matching credits are salary. */
  SALARY_PATTERNS: optionalString,
});

export type Config = z.infer<typeof schema>;

/** Parsed view of the current environment. Invalid values fall back to defaults; see configProblems. */
export function config(): Config {
  const parsed = schema.safeParse(process.env);
  if (parsed.success) return parsed.data;
  // Drop only the invalid keys so one bad value doesn't take down unrelated features.
  const bad = new Set(parsed.error.issues.map((i) => String(i.path[0])));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !bad.has(k)));
  return schema.parse(env);
}

/** Problems with the current environment, as human-readable lines. Empty = OK. */
export function configProblems(): string[] {
  const problems: string[] = [];
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      problems.push(`${issue.path.join('.')}: ${issue.message}`);
    }
  }
  const c = config();
  if (c.NODE_ENV === 'production' && !c.AUTH_DISABLED && (!c.AUTH_USERNAME || !c.AUTH_PASSWORD)) {
    problems.push('AUTH_USERNAME/AUTH_PASSWORD missing in production');
  }
  return problems;
}

export function isLoopbackBind(host: string): boolean {
  return ['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase());
}

/** Do not rely on a request's Host header to limit access to the local machine. */
export function serverConfig(): Config {
  // load-env already printed the individual configuration problems.
  if (configProblems().length) throw new Error('Invalid server configuration');
  const c = config();
  if (!isLoopbackBind(c.HOST) && !c.AUTH_DISABLED && (!c.AUTH_USERNAME || !c.AUTH_PASSWORD)) {
    throw new Error('Set AUTH_USERNAME and AUTH_PASSWORD before listening outside loopback');
  }
  return c;
}
