/**
 * The committee's provider and the ChatGPT model, which can be chosen in Settings.
 *
 * Choices are in a JSON file next to the database and apply at once. A value in the environment wins.
 * Budget AI's provider is not here: changing it sends far more data, so it stays in the environment.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { config } from '../config.js';
import { AppError } from '../middleware/error-handler.js';

const FILE = 'ai-settings.json';
const DEFAULT_MODEL = 'gpt-6.2-sol';

export const choicesSchema = z.strictObject({
  committeeProvider: z.enum(['anthropic', 'chatgpt']).optional(),
  chatGptModel: z.string().max(100).regex(/^[a-z0-9][\w.-]*$/i).optional(),
});
export type Choices = z.infer<typeof choicesSchema>;

const filePath = () => resolve(dirname(config().DATABASE_PATH), FILE);

function readChoices(): Choices {
  const path = filePath();
  if (!existsSync(path)) return {};
  try {
    return choicesSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    // Falling back to a default could send a holding to a provider the user did not choose.
    throw new AppError('AI_SETTINGS_UNREADABLE', `${FILE} next to the database cannot be read. Delete it and choose again in Settings.`, 409);
  }
}

export function aiSettings() {
  const { COMMITTEE_PROVIDER: envProvider, CHATGPT_MODEL: envModel } = config();
  const stored = envProvider && envModel ? {} : readChoices();
  return {
    committeeProvider: envProvider || stored.committeeProvider || 'anthropic',
    chatGptModel: envModel ?? stored.chatGptModel ?? DEFAULT_MODEL,
    /** Set by the environment, so not changeable in the app */
    fixed: { committeeProvider: envProvider !== '', chatGptModel: envModel !== undefined },
  };
}

export function saveChoices(choices: Choices): void {
  const { fixed } = aiSettings();
  if ((choices.committeeProvider && fixed.committeeProvider) || (choices.chatGptModel && fixed.chatGptModel)) {
    throw new AppError('SET_BY_ENVIRONMENT', 'This is set by the environment (.env or .env.docker). Change it there.', 409);
  }
  const path = filePath();
  // Replaced in one step, so a crash cannot leave half a file.
  writeFileSync(`${path}.partial`, `${JSON.stringify({ ...readChoices(), ...choices }, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.partial`, path);
}
