// Side-effect module: load the project-root .env before any module that reads
// process.env at import time (e.g. db/connection.js reads DATABASE_PATH).
// The server and the CLI scripts run with cwd=server/, where a bare `dotenv/config` would look
// for server/.env and miss the real project-root .env. Must be the first
// import in src/index.ts, src/db/migrate.ts and each script.
import dotenv from 'dotenv';
import { resolve } from 'node:path';

dotenv.config({ path: resolve(import.meta.dirname, '../../../.env'), quiet: true });

// Surface invalid configuration up front instead of deep inside a run.
const { configProblems } = await import('../config.js');
const { readKeyFile } = await import('../utils/key-store.js');
for (const problem of configProblems()) console.warn(`Config: ${problem}`);
// Not a configProblem: the app runs without these keys, and Settings explains what is wrong.
const { problem: keyFileProblem, protection } = readKeyFile();
if (keyFileProblem) console.warn(`Config: ${keyFileProblem}`);
if (protection === 'locked') {
  console.warn('Config: The stored API keys are encrypted. The server can use them once you unlock them in the app; scripts cannot.');
}
