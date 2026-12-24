import './load-env.js';
import Database from 'better-sqlite3';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from '../config.js';

// Use SQLite's online backup so committed pages still in the WAL are included.
const source = resolve(config().DATABASE_PATH);
const db = new Database(source, { readonly: true });
try {
  // A private, unique directory keeps simultaneous runs and older backups separate.
  const dir = mkdtempSync(join(dirname(source), 'backup-'));
  const partial = join(dir, 'budget.db.partial');
  const destination = join(dir, 'budget.db');
  try {
    await db.backup(partial);
    renameSync(partial, destination);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  console.log(destination);
} finally {
  db.close();
}
