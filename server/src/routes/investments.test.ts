import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const { dir, pdfText } = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return { dir: createTempDbDir('investments-routes-test'), pdfText: { value: '' } };
});
vi.mock('pdf-parse', () => ({ default: async () => ({ text: pdfText.value }) }));
// Imports look up tickers in the background
vi.mock('../external/finnhub.client.js', () => ({ finnhubClient: { resolveISIN: async () => null } }));

import app from '../app.js';
import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';
import { SAXO_REPORT_2026, SAXO_STATEMENT, VIAC_STATEMENT, YUH_STATEMENT } from '../test-utils/statements.js';

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  vi.stubEnv('AUTH_USERNAME', undefined);
  vi.stubEnv('AUTH_PASSWORD', undefined);
});
afterAll(() => {
  vi.unstubAllEnvs();
  closeAndRemove(sqlite, dir);
});

function upload(path: string, text: string, fields: Record<string, string> = {}) {
  pdfText.value = text;
  return request(app).post(`/api/investments/${path}`).field(fields).attach('file', Buffer.from('%PDF-1.4'), 'statement.pdf');
}

function stored() {
  return {
    holdings: db.select().from(schema.holdings).all(),
    snapshots: db.select().from(schema.portfolioSnapshots).all(),
    accounts: db.select().from(schema.accounts).all(),
  };
}

const NOTHING = { holdings: [], snapshots: [], accounts: [] };

describe('broker PDF imports', () => {
  it('shows in the preview what a statement is missing', async () => {
    const res = await upload('preview/yuh', YUH_STATEMENT.replace("25'800.00", "42'800.00")).expect(200);
    expect(res.body.data.statementCheck).toEqual({
      complete: false,
      statedChf: 42800,
      readChf: 25700,
      skippedChf: 100,
      differenceChf: 17000,
    });
    expect(stored()).toEqual(NOTHING);
  });

  it.each([
    ['yuh', YUH_STATEMENT, "25'800.00", "25'900.00"],
    ['viac', VIAC_STATEMENT, '-176.00824.00', '-176.00924.00'],
    ['saxo', SAXO_STATEMENT, '10,800.0011,300.00\nHoldings', '10,900.0011,400.00\nHoldings'],
  ])('imports a %s statement only when it adds up or the gap is accepted', async (provider, statement, total, otherTotal) => {
    const incomplete = statement.replace(total, otherTotal);
    expect(incomplete).not.toBe(statement);

    const refused = await upload(`${provider}-pdf`, incomplete).expect(422);
    expect(refused.body.error.code).toBe('INCOMPLETE_STATEMENT');
    await upload(`${provider}-pdf`, incomplete, { acceptIncomplete: 'false' }).expect(422);
    expect(stored()).toEqual(NOTHING);

    await upload(`${provider}-pdf`, statement).expect(201);
    const imported = stored();
    expect(imported.holdings).toHaveLength(1);

    // A refused statement for the same date leaves the earlier import alone
    await upload(`${provider}-pdf`, incomplete).expect(422);
    expect(stored()).toEqual(imported);

    await upload(`${provider}-pdf`, incomplete, { acceptIncomplete: 'true' }).expect(201);
  });

  it('imports a statement that has no total to compare', async () => {
    const res = await upload('preview/saxo', SAXO_REPORT_2026).expect(200);
    expect(res.body.data.statementCheck).toMatchObject({ complete: true, statedChf: null, readChf: 88 });
    await upload('saxo-pdf', SAXO_REPORT_2026).expect(201);
  });
});
