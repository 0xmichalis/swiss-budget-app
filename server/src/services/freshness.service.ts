/**
 * Source freshness — when each data feed last updated, and whether that is overdue.
 *
 * Every number in the app is only as current as its oldest input. This lists each
 * input (bank accounts, broker snapshots, wallets, 3a, prices, FX, net-worth history) with its own expected cadence, so a stale feed is visible at a glance
 * instead of silently skewing totals.
 */
import { max, sql } from 'drizzle-orm';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { getKraken } from './kraken.service.js';
import { holdingSourceGroup } from '../utils/holding-source.js';
import { isBitcoinKey } from './bitcoin.service.js';

export type FreshnessStatus = 'ok' | 'stale' | 'missing';

export interface SourceFreshness {
  group: 'Bank & cards' | 'Investments' | 'Crypto' | 'Pension' | 'Market data' | 'Derived';
  source: string;
  /** ISO date or timestamp of the latest data point, null if never updated. */
  lastUpdated: string | null;
  ageDays: number | null;
  /** How often this source is expected to update; older than this = stale. */
  expectedEveryDays: number;
  status: FreshnessStatus;
  hint: string;
}

type Input = Omit<SourceFreshness, 'ageDays' | 'status'>;

/** Pure: classify inputs against `now`. Exported for tests. */
export function classifyFreshness(inputs: Input[], now: Date): SourceFreshness[] {
  return inputs.map((i) => {
    if (!i.lastUpdated) return { ...i, ageDays: null, status: 'missing' as const };
    const t = Date.parse(i.lastUpdated.length === 10 ? `${i.lastUpdated}T00:00:00Z` : i.lastUpdated);
    const ageDays = Number.isNaN(t) ? null : Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
    const status: FreshnessStatus = ageDays === null ? 'missing' : ageDays > i.expectedEveryDays ? 'stale' : 'ok';
    return { ...i, ageDays, status };
  });
}

export async function getSourceFreshness(now = new Date()): Promise<SourceFreshness[]> {
  const inputs: Input[] = [];

  // Bank & card accounts: newest imported transaction per account.
  const accountRows = await db
    .select({ name: schema.accounts.name, balanceUpdated: schema.accounts.lastUpdated, last: max(schema.transactions.date) })
    .from(schema.accounts)
    .leftJoin(schema.transactions, sql`${schema.transactions.accountId} = ${schema.accounts.id}`)
    .groupBy(schema.accounts.id);
  for (const a of accountRows) {
    // Currency sub-accounts (e.g. Yuh EUR, Saxo USD) never get their own imports: judge them by
    // their balance update, and leave out accounts that have neither.
    const last = a.last ?? a.balanceUpdated ?? null;
    if (!last) continue;
    inputs.push({ group: 'Bank & cards', source: a.name, lastUpdated: last, expectedEveryDays: 35, hint: 'Import the latest statement (Import page).' });
  }

  // Broker snapshots, per provider.
  const holdingRows = await db.select({ name: schema.holdings.securityName, date: schema.holdings.snapshotDate }).from(schema.holdings);
  const latestByProvider = new Map<string, string>();
  for (const h of holdingRows) {
    const g = holdingSourceGroup(h.name);
    if (!latestByProvider.has(g) || h.date > latestByProvider.get(g)!) latestByProvider.set(g, h.date);
  }
  const providerHint: Record<string, [string, number, string]> = {
    saxo: ['Saxo', 7, 'Re-authorise at /api/saxo/connect, then sync.'],
    ibkr: ['IBKR', 7, 'Sync IBKR on the Investments page.'],
    viac: ['VIAC', 45, 'Upload the latest VIAC PDF (Investments page).'],
    yuh: ['Yuh', 45, 'Upload the latest Yuh PDF (Investments page).'],
  };
  for (const [g, [label, every, hint]] of Object.entries(providerHint)) {
    if (latestByProvider.has(g)) inputs.push({ group: 'Investments', source: label, lastUpdated: latestByProvider.get(g)!, expectedEveryDays: every, hint });
  }

  for (const w of await db.select().from(schema.cryptoWallets)) {
    inputs.push({ group: 'Crypto', source: w.label || `${w.address.slice(0, 6)}…`, lastUpdated: w.lastSynced ?? null, expectedEveryDays: 7, hint: `Sync wallets (Crypto page).${isBitcoinKey(w.address) ? '' : ' Zerion demo tier: 300 calls/day.'}` });
  }

  const kraken = getKraken();
  if (kraken.configured || kraken.lastSynced) {
    inputs.push({ group: 'Crypto', source: 'Kraken', lastUpdated: kraken.lastSynced, expectedEveryDays: 7, hint: 'Sync Kraken (Crypto page).' });
  }

  for (const p of await db.select().from(schema.pillar3a)) {
    if (p.isExcluded) continue; // a partner's account: not yours to keep current
    inputs.push({ group: 'Pension', source: `3a ${p.provider}`, lastUpdated: p.lastUpdated ?? null, expectedEveryDays: 45, hint: 'Update the balance on the Pillar 3a page.' });
  }

  const [prices] = await db.select({ last: max(schema.priceCache.fetchedAt) }).from(schema.priceCache);
  inputs.push({ group: 'Market data', source: 'Market prices', lastUpdated: prices?.last ?? null, expectedEveryDays: 3, hint: 'Refresh on the Investments page.' });
  const [fx] = await db.select({ last: max(schema.exchangeRates.date) }).from(schema.exchangeRates);
  inputs.push({ group: 'Market data', source: 'FX rates', lastUpdated: fx?.last ?? null, expectedEveryDays: 4, hint: 'Fetched on demand from Frankfurter (ECB).' });

  const [nw] = await db.select({ last: max(schema.netWorthSnapshots.date) }).from(schema.netWorthSnapshots);
  inputs.push({ group: 'Derived', source: 'Net-worth snapshot', lastUpdated: nw?.last ?? null, expectedEveryDays: 8, hint: 'Use "Take snapshot" on the dashboard.' });

  return classifyFreshness(inputs, now);
}
