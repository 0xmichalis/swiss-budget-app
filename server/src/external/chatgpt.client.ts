/**
 * The only place that talks to ChatGPT. Calls go through the Codex CLI, which OpenAI supports for
 * use with a ChatGPT plan, and count towards the plan's limits.
 *
 * Codex is a coding agent. It runs here without a shell, web search or access to the user's own
 * Codex setup, so text in a transaction or a note cannot make it do anything but answer.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { config } from '../config.js';
import { AppError } from '../middleware/error-handler.js';

const STATUS_TIMEOUT_MS = 5_000;
const MODELS_TIMEOUT_MS = 15_000;
/** The model list alone is 1 MiB. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Two holdings being rated at once. Each call is a process of its own. */
const MAX_RUNNING = 8;

// code_mode_host is what runs model-written code. Without it, every tool that touches files fails.
const DISABLED_FEATURES = [
  'code_mode_host', 'shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2',
  'image_generation', 'browser_use', 'computer_use', 'in_app_browser', 'view_image', 'memories',
];
const SETTINGS = [
  'web_search="disabled"', 'approval_policy="never"', 'project_doc_max_bytes=0',
  'skills.include_instructions=false', 'include_environment_context=false', 'include_permissions_instructions=false',
];

export interface ChatGptRequest {
  model: string;
  system: string;
  user: string;
  effort: 'low' | 'medium';
  timeoutMs: number;
  /** JSON Schema the answer must match */
  schema?: Record<string, unknown>;
}

/** A login of its own: the personal one brings its AGENTS.md, hooks and skills into every prompt. */
function codexHome(): string {
  return resolve(dirname(config().DATABASE_PATH), 'codex');
}

function runCodex(args: string[], options: { cwd?: string; input?: string; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(config().CODEX_PATH, args, {
      cwd: options.cwd,
      // Nothing else is passed on: an API key in the environment would be billed instead of the plan.
      env: { PATH: process.env.PATH, HOME: codexHome(), CODEX_HOME: codexHome() },
      // A process group, so that a timeout also stops what the CLI started.
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let bytes = 0;
    let stopped: AppError | null = null;
    const stop = (error: AppError) => {
      stopped ??= error;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone
      }
    };
    const timer = setTimeout(() => stop(new AppError('CHATGPT_TIMEOUT', 'ChatGPT took too long to answer. Try again.', 504)), options.timeoutMs);
    for (const name of ['stdout', 'stderr'] as const) {
      child[name].on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) stop(badAnswer());
        else output[name].push(chunk);
      });
    }
    child.on('error', () => {
      clearTimeout(timer);
      fail(new AppError('CHATGPT_NO_CODEX', 'Could not start the Codex CLI. Install it or set CODEX_PATH.', 502));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stopped) fail(stopped);
      else done({ code, stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() });
    });
    // The process can exit before it has read everything; its exit code says why.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

const badAnswer = () => new AppError('CHATGPT_BAD_ANSWER', 'ChatGPT gave an answer that could not be read. Try again.', 502);

/** Signed in with a ChatGPT plan. False for an API key login, which is billed per use. Sends no prompt. */
export async function chatGptReady(): Promise<boolean> {
  try {
    const { code, stdout, stderr } = await runCodex(['login', 'status'], { timeoutMs: STATUS_TIMEOUT_MS });
    return code === 0 && /^Logged in using ChatGPT$/m.test(stdout + stderr);
  } catch {
    return false;
  }
}

const modelsSchema = z.object({
  models: z.array(z.object({ slug: z.string(), display_name: z.string(), visibility: z.string(), priority: z.number() })),
});

/** Models Codex offers, best first. Empty when it cannot say. Sends no prompt. */
export async function chatGptModels(): Promise<{ id: string; name: string }[]> {
  try {
    const { stdout } = await runCodex(['debug', 'models'], { timeoutMs: MODELS_TIMEOUT_MS });
    return modelsSchema.parse(JSON.parse(stdout)).models
      .filter((m) => m.visibility === 'list')
      .sort((a, b) => a.priority - b.priority)
      .map((m) => ({ id: m.slug, name: m.display_name }));
  } catch {
    return [];
  }
}

/** For the user's terminal: signing in needs a browser. */
export function chatGptLoginCommand(): string {
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const home = quote(codexHome());
  return `mkdir -p ${home} && CODEX_HOME=${home} ${quote(config().CODEX_PATH)} login`;
}

function toAppError(message: string): AppError {
  if (/usage limit|rate limit/i.test(message)) return new AppError('CHATGPT_LIMIT', 'Your ChatGPT plan has reached its usage limit. Try again later.', 503);
  if (/model/i.test(message) && /not supported|not found|does not exist/i.test(message)) {
    return new AppError('CHATGPT_MODEL', 'Your ChatGPT plan does not offer this model. Choose another one in Settings.', 502);
  }
  return new AppError('CHATGPT_ERROR', 'ChatGPT returned an error. Try again.', 502);
}

/** The final message of a finished turn in `codex exec --json` output. */
function readAnswer(stdout: string): string {
  let answer: string | null = null;
  let finished = false;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: { type?: string; item?: { type?: string; text?: unknown }; error?: { message?: unknown } };
    try {
      event = JSON.parse(line);
    } catch {
      throw badAnswer();
    }
    if (event.type === 'turn.failed') throw toAppError(String(event.error?.message ?? ''));
    if (event.type === 'turn.completed') finished = true;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') answer = event.item.text;
  }
  if (!finished || !answer?.trim()) throw badAnswer();
  return answer.trim();
}

let running = 0;

export async function askChatGpt(req: ChatGptRequest): Promise<{ text: string; modelId: string }> {
  if (running >= MAX_RUNNING) throw new AppError('CHATGPT_BUSY', 'Too many questions to ChatGPT at once. Try again in a few minutes.', 503);
  running++;
  let dir: string | null = null;
  try {
    if (!await chatGptReady()) throw new AppError('CHATGPT_LOGIN', 'The app is not signed in to ChatGPT. Settings has the sign-in command.', 409);
    // Files, not arguments: other users of this machine can see the arguments of a process.
    dir = await mkdtemp(join(tmpdir(), 'swiss-budget-chatgpt-'));
    const systemFile = join(dir, 'system.md');
    const schemaFile = join(dir, 'schema.json');
    await writeFile(systemFile, req.system);
    if (req.schema) await writeFile(schemaFile, JSON.stringify(req.schema));
    const settings = [...SETTINGS, `model_reasoning_effort="${req.effort}"`, `model_instructions_file=${JSON.stringify(systemFile)}`];
    const { stdout } = await runCodex([
      'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only',
      '--model', req.model,
      ...DISABLED_FEATURES.flatMap((f) => ['--disable', f]),
      ...settings.flatMap((s) => ['-c', s]),
      ...(req.schema ? ['--output-schema', schemaFile] : []),
      '-',
    ], { cwd: dir, input: req.user, timeoutMs: req.timeoutMs });
    return { text: readAnswer(stdout), modelId: req.model };
  } finally {
    running--;
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/** Ask for an answer that matches `schema`. */
export async function askChatGptForJson<T extends z.ZodType>(req: { model: string; system: string; user: string; schema: T }): Promise<{ value: z.infer<T>; modelId: string }> {
  const { text, modelId } = await askChatGpt({
    model: req.model, system: req.system, user: req.user, schema: z.toJSONSchema(req.schema), effort: 'medium', timeoutMs: 4 * 60_000,
  });
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw badAnswer();
  }
  const parsed = req.schema.safeParse(json);
  if (!parsed.success) throw badAnswer();
  return { value: parsed.data, modelId };
}
