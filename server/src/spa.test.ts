import { afterAll, expect, it, vi } from 'vitest';
import request from 'supertest';

// The app finds the built client relative to the working directory, so install it
// under a dot-folder (as in ~/.local/opt) before the app is imported.
const { dir, cwd } = await vi.hoisted(async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { createTempDbDir } = await import('./test-utils/db.js');
  const dir = createTempDbDir('spa-test');
  const install = join(dir, '.local', 'app');
  mkdirSync(join(install, 'server'), { recursive: true });
  mkdirSync(join(install, 'client', 'dist'), { recursive: true });
  writeFileSync(join(install, 'client', 'dist', 'index.html'), '<title>Budget</title>');
  const cwd = process.cwd();
  process.chdir(join(install, 'server'));
  return { dir, cwd };
});

import app from './app.js';
import { sqlite } from './db/connection.js';
import { closeAndRemove } from './test-utils/db.js';

afterAll(() => {
  process.chdir(cwd);
  closeAndRemove(sqlite, dir);
});

it('serves pages opened directly when installed under a dot-folder', async () => {
  const page = await request(app).get('/crypto').expect(200);
  expect(page.text).toContain('<title>Budget</title>');
  await request(app).get('/api/nope').expect(404);
});
