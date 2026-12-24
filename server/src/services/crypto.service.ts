import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { eq, gt } from 'drizzle-orm';
import { config } from '../config.js';
import { AppError } from '../middleware/error-handler.js';
import { logger } from '../utils/logger.js';
import { getPortfolio as fetchZerionPortfolio, getPositions as fetchZerionPositions } from '../external/zerion.client.js';
import { isKrakenConfigured } from '../external/kraken.client.js';
import { getKraken, sumBalances, syncKraken } from './kraken.service.js';
import { fetchBitcoinPositions, isBitcoinKey, isSameKey, parseBitcoinKey } from './bitcoin.service.js';

export interface AddWalletData {
  address: string;
  label?: string;
}

export async function getWallets() {
  return db.select().from(schema.cryptoWallets).all();
}

export async function addWallet(data: AddWalletData) {
  const key = parseBitcoinKey(data.address);
  if (key && (await getWallets()).some((w) => isSameKey(key, w.address))) {
    throw new AppError('ALREADY_TRACKED', 'This Bitcoin key is already tracked, possibly in its xpub, ypub or zpub form.', 409);
  }

  const [row] = await db
    .insert(schema.cryptoWallets)
    .values({
      address: data.address,
      label: data.label,
      totalValueChf: 0,
      lastSynced: null,
    })
    .returning();

  return row;
}

export async function deleteWallet(id: number) {
  const existing = await db
    .select()
    .from(schema.cryptoWallets)
    .where(eq(schema.cryptoWallets.id, id))
    .get();

  if (!existing) {
    throw new AppError('NOT_FOUND', `Crypto wallet ${id} not found`, 404);
  }

  db.transaction((tx) => {
    tx.delete(schema.cryptoPositions).where(eq(schema.cryptoPositions.walletId, id)).run();
    tx.delete(schema.cryptoWallets).where(eq(schema.cryptoWallets.id, id)).run();
  });
  return { success: true };
}

function requireZerionKey(): void {
  if (!config().ZERION_API_KEY) {
    throw new AppError('ZERION_NOT_CONFIGURED', 'Zerion API key not set. See Settings → API Keys to add it.', 503);
  }
}

function upstreamError(provider: string, err: unknown, walletId: number): AppError {
  if (err instanceof AppError) return err;
  logger.error({ err, walletId }, `${provider} request failed — keeping last synced snapshot`);
  return new AppError('UPSTREAM_ERROR', `${provider} is unavailable or rate-limited; last synced values kept`, 502);
}

export async function syncWallet(id: number) {
  const wallet = await db
    .select()
    .from(schema.cryptoWallets)
    .where(eq(schema.cryptoWallets.id, id))
    .get();

  if (!wallet) {
    throw new AppError('NOT_FOUND', `Crypto wallet ${id} not found`, 404);
  }

  const bitcoinKey = parseBitcoinKey(wallet.address);
  if (!bitcoinKey) requireZerionKey();

  // Positions are the source of truth: the wallet total is their net sum
  // (loans negative), so the headline and the line items always agree.
  // A failed fetch throws before anything is written.
  let positions;
  try {
    positions = bitcoinKey ? await fetchBitcoinPositions(bitcoinKey) : await fetchZerionPositions(wallet.address);
  } catch (err) {
    throw upstreamError(bitcoinKey ? 'blockchain.info' : 'Zerion', err, id);
  }
  const kept = positions.filter((p) => Math.abs(p.valueChf ?? 0) >= 0.01);
  const totalValueChf = kept.reduce((sum, p) => sum + (p.valueChf ?? 0), 0);
  const now = new Date().toISOString();

  // Portfolio only adds the 1-day change shown on the Crypto page; optional.
  const portfolio = bitcoinKey ? null : await fetchZerionPortfolio(wallet.address).catch((err) => {
    logger.warn({ err, walletId: id }, 'Zerion portfolio summary unavailable');
    return null;
  });

  const updated = db.transaction((tx) => {
    const [row] = tx
      .update(schema.cryptoWallets)
      .set({ totalValueChf, lastSynced: now })
      .where(eq(schema.cryptoWallets.id, id))
      .returning()
      .all();
    tx.delete(schema.cryptoPositions).where(eq(schema.cryptoPositions.walletId, id)).run();
    if (kept.length > 0) {
      tx.insert(schema.cryptoPositions).values(
        kept.map((p) => ({
          walletId: id,
          name: p.name,
          symbol: p.symbol,
          quantity: p.quantity,
          valueChf: p.valueChf,
          priceChf: p.priceChf,
          positionType: p.positionType,
          chainId: p.chainId,
          protocol: p.protocol,
          syncedAt: now,
        })),
      ).run();
    }
    return row;
  });
  logger.info({ walletId: id, positions: kept.length }, 'Snapshotted crypto positions');

  return {
    wallet: updated,
    portfolio,
  };
}

/** Sync every wallet one after another (the Zerion client enforces its rate limit), then Kraken if it is set up. */
export async function syncAllWallets() {
  const wallets = await getWallets();
  const results: Array<{ id: number | null; label: string | null; ok: boolean; totalValueChf?: number; error?: string }> = [];
  for (const w of wallets) {
    try {
      const { wallet } = await syncWallet(w.id);
      results.push({ id: w.id, label: w.label, ok: true, totalValueChf: wallet?.totalValueChf ?? 0 });
    } catch (err) {
      results.push({ id: w.id, label: w.label, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (isKrakenConfigured()) {
    const kraken = { id: null, label: 'Kraken' };
    try {
      const { balances } = await syncKraken();
      results.push({ ...kraken, ok: true, totalValueChf: sumBalances(balances, 'crypto') });
    } catch (err) {
      results.push({ ...kraken, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

export async function getWalletPositions(id: number) {
  const wallet = await db
    .select()
    .from(schema.cryptoWallets)
    .where(eq(schema.cryptoWallets.id, id))
    .get();

  if (!wallet) {
    throw new AppError('NOT_FOUND', `Crypto wallet ${id} not found`, 404);
  }

  if (isBitcoinKey(wallet.address)) {
    // The last sync has the whole answer; asking again would repeat the address scan.
    const rows = await db.select().from(schema.cryptoPositions).where(eq(schema.cryptoPositions.walletId, id)).all();
    return rows.map((row) => ({ ...row, iconUrl: null }));
  }

  requireZerionKey();
  try {
    return await fetchZerionPositions(wallet.address);
  } catch (err) {
    throw upstreamError('Zerion', err, id);
  }
}

export async function getPortfolio() {
  const wallets = await getWallets();
  const totalValueChf = wallets.reduce((sum, w) => sum + (w.totalValueChf ?? 0), 0)
    + sumBalances(getKraken().balances, 'crypto');

  return {
    wallets,
    totalValueChf,
    walletCount: wallets.length,
  };
}

/** Return a summary of crypto positions for use in AI insights context. */
export async function getCryptoSummaryForInsights(): Promise<string | null> {
  const wallets = await getWallets();
  if (wallets.length === 0) return null;

  const totalValueChf = wallets.reduce((sum, w) => sum + (w.totalValueChf ?? 0), 0);
  if (totalValueChf === 0) return null;

  // Get all snapshotted positions with value > 0, sorted by value
  const positions = await db
    .select()
    .from(schema.cryptoPositions)
    .where(gt(schema.cryptoPositions.valueChf, 0))
    .orderBy(schema.cryptoPositions.valueChf);

  if (positions.length === 0) {
    return `Crypto portfolio: CHF ${Math.round(totalValueChf).toLocaleString('de-CH')} total across ${wallets.length} wallet(s). No position breakdown available (sync wallets first).`;
  }

  // Sort descending by value
  positions.sort((a, b) => (b.valueChf ?? 0) - (a.valueChf ?? 0));

  // Build a concise summary
  const lines: string[] = [];
  lines.push(`Crypto portfolio: CHF ${Math.round(totalValueChf).toLocaleString('de-CH')} total across ${wallets.length} wallet(s).`);
  lines.push('Top holdings:');

  // Show top positions (up to 15) with position type context
  const topN = positions.slice(0, 15);
  for (const p of topN) {
    const pct = totalValueChf > 0 ? ((p.valueChf ?? 0) / totalValueChf * 100).toFixed(1) : '0';
    const typeLabel = p.positionType !== 'wallet' ? ` [${p.positionType}]` : '';
    lines.push(`- ${p.name} (${p.symbol}): CHF ${Math.round(p.valueChf ?? 0).toLocaleString('de-CH')} (${pct}%)${typeLabel}`);
  }

  if (positions.length > 15) {
    const remaining = positions.slice(15);
    const remainingValue = remaining.reduce((s, p) => s + (p.valueChf ?? 0), 0);
    lines.push(`- ...and ${remaining.length} more positions totalling CHF ${Math.round(remainingValue).toLocaleString('de-CH')}`);
  }

  // Add type distribution
  const byType: Record<string, number> = {};
  for (const p of positions) {
    const t = p.positionType;
    byType[t] = (byType[t] ?? 0) + (p.valueChf ?? 0);
  }
  const typeBreakdown = Object.entries(byType)
    .sort(([, a], [, b]) => b - a)
    .map(([type, val]) => `${type}: CHF ${Math.round(val).toLocaleString('de-CH')}`)
    .join(', ');
  lines.push(`Position types: ${typeBreakdown}`);

  const lastSync = wallets
    .map((w) => w.lastSynced)
    .filter(Boolean)
    .sort()
    .pop();
  if (lastSync) {
    lines.push(`Last synced: ${lastSync.split('T')[0]}`);
  }

  return lines.join('\n');
}
