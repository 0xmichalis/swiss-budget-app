/**
 * Read-only Kraken sync. Balances live in their own tables rather than in `accounts` or
 * `crypto_wallets`: they have no statements to import or reconcile and no address, and a
 * manual account named Kraken must never be overwritten.
 */
import { eq } from 'drizzle-orm';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import {
  getAssetNames, getBalances, getPrices, isKrakenConfigured, KrakenError, KRAKEN_SYNC_TIMEOUT_MS,
} from '../external/kraken.client.js';
import { AppError } from '../middleware/error-handler.js';
import { logger } from '../utils/logger.js';

const KRAKEN = 'Kraken';

/** An explicit list: MNT is a coin on Kraken as well as a currency code. */
const FIAT = new Set([
  'AED', 'ARS', 'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'COP', 'DKK', 'EUR', 'GBP', 'GEL', 'GHS', 'JPY', 'LKR', 'MXN',
  'PLN', 'SEK', 'UGX', 'USD', 'VND', 'XOF',
]);

/** Balances still using Kraken's older names; its prices use the common ones. */
const DISPLAY_NAMES: Record<string, string> = { XBT: 'BTC', XDG: 'DOGE' };

/**
 * Suffixes for the same asset held in a staking or rewards product. Any other suffix, such as
 * .T for tokenized assets, is left unpriced instead of guessing what it is worth.
 */
const SAME_ASSET_SUFFIXES = new Set(['B', 'F', 'M', 'P', 'S']);

export interface KrakenBalance {
  asset: string;
  symbol: string;
  kind: 'crypto' | 'cash';
  quantity: number;
  priceChf: number | null;
  valueChf: number | null;
}

function resolveAsset(asset: string, names: Map<string, string>, shortNames: Set<string>) {
  const dot = asset.indexOf('.');
  let base = dot === -1 ? asset : asset.slice(0, dot);
  const suffix = dot === -1 ? null : asset.slice(dot + 1);
  if (suffix === 'S') {
    // Staked codes can carry the bonding days (DOT28.S). ETH2.S is staked ETH.
    if (base === 'ETH2') base = 'ETH';
    else if (!names.has(base) && !shortNames.has(base)) base = base.replace(/\d{2}$/, '');
  }
  const short = names.get(base) ?? base;
  return {
    symbol: DISPLAY_NAMES[short] ?? short,
    sameAsset: suffix === null || SAME_ASSET_SUFFIXES.has(suffix),
  };
}

function priceInChf(symbol: string, prices: Map<string, number>): number | null {
  if (symbol === 'CHF') return 1;
  const direct = prices.get(`${symbol}/CHF`);
  if (direct !== undefined) return direct;
  for (const via of ['USD', 'EUR']) {
    const toChf = prices.get(`${via}/CHF`);
    if (toChf === undefined) continue;
    const price = prices.get(`${symbol}/${via}`);
    if (price !== undefined) return price * toChf;
    // Some currencies are only quoted the other way round, such as USD/JPY.
    const inverse = prices.get(`${via}/${symbol}`);
    if (inverse !== undefined) return toChf / inverse;
  }
  return null;
}

/** Pure: value each balance in CHF. A null value means no price was found. */
export function valueBalances(
  balances: Map<string, number>, names: Map<string, string>, prices: Map<string, number>,
): KrakenBalance[] {
  const shortNames = new Set(names.values());
  const rows: KrakenBalance[] = [];
  for (const [asset, quantity] of balances) {
    if (quantity === 0) continue;
    const { symbol, sameAsset } = resolveAsset(asset, names, shortNames);
    const priceChf = sameAsset ? priceInChf(symbol, prices) : null;
    const valueChf = priceChf === null ? null : quantity * priceChf;
    if (valueChf !== null && Math.abs(valueChf) < 0.01) continue; // dust, as for wallets
    rows.push({ asset, symbol, kind: FIAT.has(symbol) ? 'cash' : 'crypto', quantity, priceChf, valueChf });
  }
  return rows;
}

async function fetchAndStore() {
  let rows: KrakenBalance[];
  try {
    const signal = AbortSignal.timeout(KRAKEN_SYNC_TIMEOUT_MS);
    const [balances, names, prices] = await Promise.all([getBalances(signal), getAssetNames(signal), getPrices(signal)]);
    // Nearly every price goes through these. Without them the ticker is incomplete, not the asset unpriced.
    if (!prices.has('USD/CHF') || !prices.has('EUR/CHF')) throw new KrakenError('Kraken ticker has no CHF rates');
    rows = valueBalances(balances, names, prices);
  } catch (err) {
    logger.error({ err }, 'Kraken sync failed, keeping the last synced balances');
    if (err instanceof KrakenError && err.credentialsRejected) {
      throw new AppError(
        'KRAKEN_REJECTED',
        'Kraken rejected the API key. Check the key, the secret and its "Funds permissions - Query" permission; last synced values kept',
        502,
      );
    }
    throw new AppError('UPSTREAM_ERROR', 'Kraken is unavailable or rate-limited; last synced values kept', 502);
  }

  const lastSynced = new Date().toISOString();
  db.transaction((tx) => {
    const account = tx.insert(schema.exchangeAccounts)
      .values({ exchange: KRAKEN, lastSynced })
      .onConflictDoUpdate({ target: schema.exchangeAccounts.exchange, set: { lastSynced } })
      .returning().get();
    tx.delete(schema.exchangeBalances).where(eq(schema.exchangeBalances.accountId, account.id)).run();
    // One row per statement stays below SQLite's parameter limit however many assets there are.
    for (const row of rows) tx.insert(schema.exchangeBalances).values({ accountId: account.id, ...row }).run();
  });
  logger.info({ balances: rows.length, unpriced: rows.filter((r) => r.valueChf === null).length }, 'Kraken balances synced');
  return getKraken();
}

let running: ReturnType<typeof fetchAndStore> | null = null;

/** Callers during a sync share it, so an older response cannot replace a newer one. */
export async function syncKraken() {
  if (!isKrakenConfigured()) {
    throw new AppError('KRAKEN_NOT_CONFIGURED', 'Kraken API key or secret not set. See Settings → API Keys to add them.', 503);
  }
  running ??= fetchAndStore().finally(() => { running = null; });
  return running;
}

export function getKraken() {
  const account = db.select().from(schema.exchangeAccounts).where(eq(schema.exchangeAccounts.exchange, KRAKEN)).get();
  return {
    configured: isKrakenConfigured(),
    lastSynced: account?.lastSynced ?? null,
    balances: account
      ? db.select().from(schema.exchangeBalances).where(eq(schema.exchangeBalances.accountId, account.id)).all()
      : [],
  };
}

/** Forget the stored balances, for when the key is no longer used. */
export async function deleteKraken(): Promise<void> {
  // A sync already in flight would put them back.
  await running?.catch(() => undefined);
  db.transaction((tx) => {
    const account = tx.select().from(schema.exchangeAccounts).where(eq(schema.exchangeAccounts.exchange, KRAKEN)).get();
    if (!account) return;
    tx.delete(schema.exchangeBalances).where(eq(schema.exchangeBalances.accountId, account.id)).run();
    tx.delete(schema.exchangeAccounts).where(eq(schema.exchangeAccounts.id, account.id)).run();
  });
}

export function sumBalances(balances: Pick<KrakenBalance, 'kind' | 'valueChf'>[], kind: KrakenBalance['kind']): number {
  return balances.reduce((sum, b) => sum + (b.kind === kind ? b.valueChf ?? 0 : 0), 0);
}
