import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

const folder = mkdtempSync(join(tmpdir(), 'budget-backup-'));
const path = join(folder, 'custom.db');
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function backup(source = path) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/backup.ts'], {
    env: { DATABASE_PATH: source, NODE_ENV: 'test' },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 10_000,
  }).trim();
}

it('restores committed WAL data, preserves earlier backups and leaves out API keys', () => {
  const db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE entries (amount INTEGER)');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('INSERT INTO entries VALUES (42)');
    writeFileSync(join(folder, 'api-keys.json'), '{}');
    const first = backup();
    expect(readdirSync(dirname(first))).toEqual(['budget.db']);
    db.exec('INSERT INTO entries VALUES (10)');
    const second = backup();
    expect(second).not.toBe(first);
    for (const [file, sum] of [[first, 42], [second, 52]] as const) {
      const restored = new Database(file, { readonly: true });
      try {
        expect(restored.prepare('SELECT sum(amount) FROM entries').pluck().get()).toBe(sum);
      } finally {
        restored.close();
      }
    }
  } finally {
    db.close();
  }
}, 25_000);

it('fails without creating a missing source database', () => {
  const missing = join(folder, 'missing.db');
  expect(() => backup(missing)).toThrow();
  expect(existsSync(missing)).toBe(false);
});
