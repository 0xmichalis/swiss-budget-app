/**
 * API keys entered in Settings.
 *
 * They live in a JSON file next to the database, readable only by the server's user (the same
 * protection as .env). The file is read on each use, so a change reaches the running server and
 * separately started scripts without a restart.
 *
 * The user can choose to encrypt the file with a password. The derived key is held only in this
 * process's memory, so the file is locked again after a restart, and always to other processes.
 *
 * The logger redacts these keys, so this module must not import it.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config.js';

/**
 * The only settings that can be changed in the app; Settings shows them in this order.
 * Never add a URL, model or access setting: a changed URL could send a key to another host.
 */
export const API_KEYS = {
  FINNHUB_API_KEY: { label: 'Finnhub', note: 'Share prices. Yahoo is used without it.' },
  ZERION_API_KEY: { label: 'Zerion', note: 'Crypto wallets. Zerion receives your wallet addresses.' },
  KRAKEN_API_KEY: { label: 'Kraken API key', note: 'Balances. Give the key only "Funds permissions - Query".' },
  KRAKEN_API_SECRET: { label: 'Kraken API secret', note: 'Shown once by Kraken when you create the key.' },
  ANTHROPIC_API_KEY: { label: 'Anthropic', note: 'Portfolio committee. Ratings send holding details to Anthropic and are billed to this key.' },
  OPENAI_COMPATIBLE_API_KEY: { label: 'OpenAI-compatible model', note: 'Budget AI, only if your model server asks for a key.' },
  SAXO_APP_KEY: { label: 'Saxo app key', note: 'Changing it disconnects Saxo, and you need to connect again.' },
  SAXO_APP_SECRET: { label: 'Saxo app secret', note: 'Changing it disconnects Saxo, and you need to connect again.' },
  IBKR_FLEX_TOKEN: { label: 'Interactive Brokers Flex token', note: 'Positions and cash, read-only. The token expires.' },
  IBKR_FLEX_QUERY_ID: { label: 'Interactive Brokers Flex query ID', note: 'The Activity Flex Query to fetch (see the README).' },
} satisfies Partial<Record<keyof Config, { label: string; note: string }>>;

export type ApiKeyName = keyof typeof API_KEYS;
export const API_KEY_NAMES = Object.keys(API_KEYS) as ApiKeyName[];

export const KEY_FILE = 'api-keys.json';
/** Leaves room for JWT bearer tokens while staying well below common 8 KiB header limits. */
export const KEY_MAX_LENGTH = 4096;
const FILE_MAX_BYTES = 256 * 1024;

/** Visible ASCII only: HTTP headers accept it, and anything else is a copying mistake. */
export const keyValue = z.string().trim().min(1).max(KEY_MAX_LENGTH).regex(/^[\x21-\x7e]+$/);

/** Names from a newer version are kept, so a rollback does not lose them. */
const fileSchema = z.record(z.string(), z.string()).refine(
  (entries) => API_KEY_NAMES.every((name) => !Object.hasOwn(entries, name) || keyValue.safeParse(entries[name]).success),
);

const base64 = (bytes: number) => z.base64().refine((v) => Buffer.from(v, 'base64').length === bytes);
/** The version fixes the algorithms and their cost, so a changed file cannot weaken or inflate them. */
const encryptedSchema = z.strictObject({
  encrypted: z.strictObject({
    version: z.literal(1), salt: base64(16), nonce: base64(12), tag: base64(16), data: z.base64(),
  }),
});
type Encrypted = z.infer<typeof encryptedSchema>['encrypted'];
interface DerivedKey { salt: string; key: Buffer }

let unlocked: DerivedKey | null = null;

/** scrypt with N=2^17, r=8, p=1 uses 128 MiB. Callers must not run several at once. */
function deriveKey(password: string, salt: string): Promise<DerivedKey> {
  return new Promise((resolve, reject) => {
    // The same password can be typed as different code points on another keyboard.
    scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64'), 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve({ salt, key })));
  });
}

function encrypt(entries: Record<string, string>, { salt, key }: DerivedKey): { encrypted: Encrypted } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const data = Buffer.concat([cipher.update(JSON.stringify(entries), 'utf8'), cipher.final()]).toString('base64');
  return { encrypted: { version: 1, salt, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data } };
}

/** Throws when the key is wrong or the file was changed. */
function decrypt({ nonce, tag, data }: Encrypted, { key }: DerivedKey): Record<string, string> {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const text = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  return fileSchema.parse(JSON.parse(text));
}

interface KeyFile {
  /** Empty while locked. */
  entries: Record<string, string>;
  protection: 'none' | 'locked' | 'unlocked';
  /** Why the file is unusable, without its contents. */
  problem: string | null;
}

function keyFilePath(): string {
  return join(dirname(resolve(process.env.DATABASE_PATH || './data/budget.db')), KEY_FILE);
}

function unusable(reason: string): KeyFile {
  return { entries: {}, protection: 'none', problem: `${KEY_FILE} next to the database ${reason}. Its keys are not used. Repair or delete the file.` };
}

export function readKeyFile(): KeyFile {
  const { encrypted, ...file } = loadKeyFile();
  if (!encrypted) return file;
  // Another salt means that the file was replaced, for example by a restored copy.
  if (unlocked?.salt !== encrypted.salt) return { ...file, protection: 'locked' };
  try {
    return { ...file, protection: 'unlocked', entries: decrypt(encrypted, unlocked) };
  } catch {
    return unusable('is not a valid key file');
  }
}

function loadKeyFile(): KeyFile & { encrypted?: Encrypted } {
  const path = keyFilePath();
  let text: string;
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return { entries: {}, protection: 'none', problem: null };
    if (!stat.isFile() || stat.size > FILE_MAX_BYTES) return unusable('is not a valid key file');
    text = readFileSync(path, 'utf8');
  } catch {
    return unusable('cannot be read');
  }
  try {
    const json: unknown = JSON.parse(text);
    const parsed = encryptedSchema.safeParse(json);
    if (parsed.success) return { entries: {}, protection: 'locked', problem: null, encrypted: parsed.data.encrypted };
    return { entries: fileSchema.parse(json), protection: 'none', problem: null };
  } catch {
    // The parser's own message quotes the file.
    return unusable('is not a valid key file');
  }
}

export function isSetByEnvironment(name: ApiKeyName): boolean {
  return Boolean(process.env[name]?.trim());
}

/** Stored keys that apply, which excludes those set by the environment. */
export function storedKeys(): Partial<Record<ApiKeyName, string>> {
  const { entries } = readKeyFile();
  return Object.fromEntries(
    API_KEY_NAMES.filter((name) => Object.hasOwn(entries, name) && !isSetByEnvironment(name)).map((name) => [name, entries[name]]),
  );
}

/** Store a checked value, or remove the key when it is null. Refuses to replace a file it cannot read. */
export function writeStoredKey(name: ApiKeyName, value: string | null): void {
  const { entries, problem, protection } = readKeyFile();
  if (problem || protection === 'locked') throw new Error(problem ?? 'The stored API keys are locked');
  if (value === null) delete entries[name];
  else entries[name] = keyValue.parse(value);
  replaceFile(protection === 'unlocked' ? encrypt(entries, unlocked!) : entries);
}

/** Encrypt the file and leave it unlocked. Returns false if it is no longer a readable plain file. */
export async function encryptKeyFile(password: string): Promise<boolean> {
  const derived = await deriveKey(password, randomBytes(16).toString('base64'));
  // Read after the wait, so that a key saved in the meantime is kept.
  const { entries, problem, protection } = readKeyFile();
  if (problem || protection !== 'none') return false;
  replaceFile(encrypt(entries, derived));
  unlocked = derived;
  return true;
}

/** Unlock the file until this process ends, or store it unencrypted again. Returns false for a wrong password. */
export async function openKeyFile(password: string, mode: 'unlock' | 'decrypt'): Promise<boolean> {
  const salt = loadKeyFile().encrypted?.salt;
  if (!salt) return false;
  const derived = await deriveKey(password, salt);
  const { encrypted } = loadKeyFile();
  if (encrypted?.salt !== salt) return false;
  let entries: Record<string, string>;
  try {
    entries = decrypt(encrypted, derived);
  } catch {
    return false;
  }
  if (mode === 'decrypt') replaceFile(entries);
  unlocked = mode === 'decrypt' ? null : derived;
  return true;
}

function replaceFile(content: object): void {
  const path = keyFilePath();
  // Only the server writes this file, and synchronously, so a leftover is from a crash.
  const partial = `${path}.partial`;
  rmSync(partial, { force: true });
  try {
    writeFileSync(partial, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(partial, path);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}
