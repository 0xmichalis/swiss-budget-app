import { z } from 'zod';
import { config, openToNetwork } from '../config.js';
import { db } from '../db/connection.js';
import { saxoClient } from '../external/saxo.client.js';
import { AppError } from '../middleware/error-handler.js';
import { logger } from '../utils/logger.js';
import {
  API_KEYS, API_KEY_NAMES, KEY_MAX_LENGTH,
  encryptKeyFile, isSetByEnvironment, keyValue, openKeyFile, readKeyFile, storedKeys, writeStoredKey, type ApiKeyName,
} from '../utils/key-store.js';

const OPEN_TO_NETWORK = 'Keys cannot be changed here while the server accepts other machines without a password. '
  + 'Set AUTH_USERNAME and AUTH_PASSWORD, or HOST=127.0.0.1, and restart.';

/** Which keys are set and where, never their values. */
export function apiKeyStatus() {
  const stored = storedKeys();
  const { problem, protection } = readKeyFile();
  return {
    /** Why no key can be changed right now, or null. */
    blocked: openToNetwork(config()) ? OPEN_TO_NETWORK : problem,
    /** While locked, which keys are stored is unknown and none is used. */
    protection,
    keys: API_KEY_NAMES.map((name) => ({
      name,
      ...API_KEYS[name],
      source: isSetByEnvironment(name) ? 'environment' as const : stored[name] ? 'app' as const : null,
    })),
  };
}

function changeKey(name: string, value: string | null): void {
  // Error messages leave out the name and value, in case a key was pasted in the wrong place.
  if (!Object.hasOwn(API_KEYS, name)) throw new AppError('UNKNOWN_KEY', 'This key cannot be set in the app.', 404);
  const key = name as ApiKeyName;
  if (isSetByEnvironment(key)) {
    throw new AppError('KEY_SET_BY_ENVIRONMENT', `${key} is set by the environment (.env or .env.docker). Change it there.`, 409);
  }
  if ((storedKeys()[key] ?? null) === value) return;

  // Undo the disconnect if the file cannot be written.
  db.transaction(() => {
    if (key === 'SAXO_APP_KEY' || key === 'SAXO_APP_SECRET') saxoClient.disconnect();
    writeStoredKey(key, value);
  });
  logger.info({ key }, value === null ? 'API key removed' : 'API key saved');
}

function requireUsableFile() {
  if (openToNetwork(config())) throw new AppError('OPEN_TO_NETWORK', OPEN_TO_NETWORK, 403);
  const { problem, protection } = readKeyFile();
  if (problem) throw new AppError('KEY_FILE_UNUSABLE', problem, 409);
  return protection;
}

function guarded(change: () => void) {
  if (requireUsableFile() === 'locked') throw new AppError('KEYS_LOCKED', 'The stored API keys are locked. Unlock them first.', 409);
  change();
  return apiKeyStatus();
}

export function setApiKey(name: string, input: unknown) {
  return guarded(() => {
    const value = keyValue.safeParse(input);
    if (!value.success) {
      throw new AppError('INVALID_KEY', `A key has 1 to ${KEY_MAX_LENGTH} letters, digits or symbols, without spaces.`, 400);
    }
    changeKey(name, value.data);
  });
}

export function removeApiKey(name: string) {
  return guarded(() => changeKey(name, null));
}

export const PASSWORD_MIN_LENGTH = 12;
const newPassword = z.string().min(PASSWORD_MIN_LENGTH).max(1024);
const anyPassword = z.string().min(1).max(1024);
/** Each attempt takes 128 MiB, so allow one at a time. */
let checkingPassword = false;

/** Turn encryption on (encrypt) or off (decrypt), or unlock an encrypted file until the next restart. */
export async function changeProtection(action: 'encrypt' | 'unlock' | 'decrypt', input: unknown) {
  const encrypted = requireUsableFile() !== 'none';
  if (encrypted === (action === 'encrypt')) {
    throw new AppError('WRONG_PROTECTION', encrypted ? 'The stored API keys are already encrypted.' : 'The stored API keys are not encrypted.', 409);
  }
  const password = (action === 'encrypt' ? newPassword : anyPassword).safeParse(input);
  if (!password.success) {
    throw new AppError('INVALID_PASSWORD', `The password must have ${action === 'encrypt' ? PASSWORD_MIN_LENGTH : 1} to 1024 characters.`, 400);
  }
  if (checkingPassword) throw new AppError('PASSWORD_BUSY', 'Another password is being checked. Try again in a moment.', 429);

  checkingPassword = true;
  try {
    const done = action === 'encrypt' ? await encryptKeyFile(password.data) : await openKeyFile(password.data, action);
    if (!done) {
      if (action === 'encrypt') throw new AppError('WRONG_PROTECTION', 'The key file changed. Reload the page and try again.', 409);
      // Not 401: the browser would take that as a wrong password for the app itself.
      throw new AppError('WRONG_PASSWORD', 'Wrong password, or the key file is damaged.', 403);
    }
  } finally {
    checkingPassword = false;
  }
  logger.info({ action }, 'API key protection changed');
  return apiKeyStatus();
}
