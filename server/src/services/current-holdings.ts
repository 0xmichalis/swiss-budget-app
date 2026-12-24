/** Dated snapshots shared by broker imports and the current portfolio. */
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { holdingSourceGroup } from '../utils/holding-source.js';

export type HoldingRow = typeof schema.holdings.$inferSelect;
export type InvestmentSource = 'Yuh' | 'VIAC' | 'Saxo' | 'IBKR';

/**
 * Name of the marker row a snapshot gets when the source holds nothing. Without it a fully sold
 * portfolio would leave no rows for that date, and the previous snapshot would count for ever.
 */
export const NO_POSITIONS = 'No open positions';

/** The marker row to store for a source that was read on `snapshotDate` and held nothing. */
export function emptySnapshotRow(source: InvestmentSource, snapshotDate: string): typeof schema.holdings.$inferInsert {
  return {
    securityName: source === 'Yuh' ? NO_POSITIONS : `${source} ${NO_POSITIONS}`,
    currency: 'CHF',
    quantity: 0,
    valuationChf: 0,
    snapshotDate,
  };
}

/** Replace one broker's positions within the transaction that also stores its balances. */
export function replaceSnapshotHoldings(
  tx: Pick<typeof db, 'select' | 'delete' | 'insert'>,
  source: InvestmentSource,
  snapshotDate: string,
  rows: (typeof schema.holdings.$inferInsert)[],
): void {
  const { holdings } = schema;
  const group = source.toLowerCase();
  const ids = tx.select({ id: holdings.id, name: holdings.securityName })
    .from(holdings)
    .where(eq(holdings.snapshotDate, snapshotDate))
    .all()
    .filter((row) => holdingSourceGroup(row.name) === group)
    .map((row) => row.id);

  // Keep multi-row statements below SQLite's parameter limit, as in transaction imports.
  const batchSize = 200;
  for (let i = 0; i < ids.length; i += batchSize) {
    tx.delete(holdings).where(inArray(holdings.id, ids.slice(i, i + batchSize))).run();
  }
  if (rows.length === 0) {
    tx.insert(holdings).values(emptySnapshotRow(source, snapshotDate)).run();
  }
  for (let i = 0; i < rows.length; i += batchSize) {
    tx.insert(holdings).values(rows.slice(i, i + batchSize)).run();
  }
}

/**
 * Only the rows from each source's most recent snapshot — the positions
 * actually held now. The holdings table keeps every historical snapshot, so
 * iterating it raw resurrects long-sold positions.
 */
export async function currentHoldings(): Promise<HoldingRow[]> {
  const rows = await db.select().from(schema.holdings);
  const latestBySource = new Map<string, string>();
  for (const r of rows) {
    const group = holdingSourceGroup(r.securityName);
    const latest = latestBySource.get(group);
    if (!latest || r.snapshotDate > latest) latestBySource.set(group, r.snapshotDate);
  }
  return rows.filter(
    (r) =>
      r.snapshotDate === latestBySource.get(holdingSourceGroup(r.securityName)) &&
      !r.securityName.endsWith(NO_POSITIONS),
  );
}
