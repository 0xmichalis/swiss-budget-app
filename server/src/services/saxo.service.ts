/**
 * Saxo portfolio sync — positions and cash balances, read only.
 *
 * Replaces the quarterly-at-best PDF import as the source of holdings. That
 * matters beyond convenience: quantities only changed on a manual import, so a
 * corporate action (the CrowdStrike case) left the book quietly wrong for weeks
 * with no way to tell a stale quantity from a real price move. The broker is
 * the only authority on what is actually held.
 *
 * ── The ISIN problem ────────────────────────────────────────────────────────
 * Saxo identifies instruments by UIC and cannot distribute ISINs (licensing),
 * but `holdings`, `isin_ticker_map` and the whole agent layer key on ISIN. The
 * bridge is built in the one direction Saxo does allow — ISIN -> UIC, by
 * searching /ref/v1/instruments for an ISIN keyword — using the ISINs already
 * present from past PDF imports. Cached in `saxo_instruments`, so the lookups
 * happen once rather than every sync.
 *
 * A position whose UIC never resolves to an ISIN is still imported, keyed by
 * its Saxo symbol. It just won't join `isin_ticker_map` until the mapping is
 * filled in, which the sync reports rather than hides.
 */
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { eq, and, isNotNull, inArray } from 'drizzle-orm';
import { logger } from '../utils/logger.js';
import { saxoClient, loadSaxoConfig } from '../external/saxo.client.js';
import { convertToChf } from './fx.service.js';
import { replaceSnapshotHoldings } from './current-holdings.js';

/** Prefix used on `holdings.securityName` so Saxo rows stay identifiable. */
const SAXO_PREFIX = 'Saxo ';

/**
 * The simulation environment is a copy of live seeded with a fake $100k
 * account. Its positions are not the user's, so writing them would be
 * corruption, not a test: `currentHoldingsTotalChf` reads the newest row per
 * ISIN, so a sim snapshot dated today would silently become NAV and the
 * personas would start rating a book that doesn't exist.
 *
 * Sim is therefore barred from writing portfolio data at all. Its purpose is
 * proving the OAuth round-trip and the response parsing — `verifySaxoConnection`
 * does exactly that and writes nothing.
 *
 * Instrument mappings are withheld too: Saxo documents sim as a copy of live
 * but does not guarantee UICs are identical across environments, and a wrong
 * UIC→ISIN row would mis-key positions after the switch to live.
 */
export class SaxoSimWriteError extends Error {
  constructor() {
    super(
      'Refusing to write portfolio data from the SIM environment — its positions are a fake $100k account, ' +
        'not yours. Use verifySaxoConnection() / `saxo-sync.ts --verify` to test the connection, ' +
        'then set SAXO_ENVIRONMENT=live to sync for real.'
    );
    this.name = 'SaxoSimWriteError';
  }
}

function isSimulation(): boolean {
  return loadSaxoConfig()?.environment === 'sim';
}

interface SaxoNetPosition {
  NetPositionId?: string;
  NetPositionBase?: {
    Uic?: number;
    AssetType?: string;
    Amount?: number;
    AccountId?: string;
    Currency?: string;
    OpenPrice?: number;
    OpenPriceIncludingCosts?: number;
  };
  NetPositionView?: {
    CurrentPrice?: number;
    MarketValue?: number;
    MarketValueInBaseCurrency?: number;
    ProfitLossOnTrade?: number;
    ProfitLossOnTradeInBaseCurrency?: number;
    Exposure?: number;
    ExposureInBaseCurrency?: number;
  };
  DisplayAndFormat?: {
    Symbol?: string;
    Description?: string;
    Currency?: string;
  };
}

interface SaxoBalance {
  CashBalance?: number;
  TotalValue?: number;
  Currency?: string;
  NonMarginPositionsValue?: number;
}

interface SaxoInstrumentSummary {
  Identifier?: number;
  Symbol?: string;
  Description?: string;
  AssetType?: string;
  ExchangeId?: string;
  CurrencyCode?: string;
}

export interface SaxoSyncResult {
  positions: number;
  /** Positions whose UIC could not be mapped to a known ISIN. */
  unmappedPositions: string[];
  accountsUpdated: number;
  snapshotDate: string;
  totalValueChf: number | null;
  instrumentsResolved: number;
}

/**
 * Build/extend the UIC ↔ ISIN bridge by searching Saxo for each ISIN we already
 * know about. Only ISINs missing from the cache are looked up.
 */
export async function resolveInstrumentsForKnownIsins(limit = 50): Promise<number> {
  if (isSimulation()) throw new SaxoSimWriteError();

  const known = await db
    .select({ isin: schema.isinTickerMap.isin, ticker: schema.isinTickerMap.ticker })
    .from(schema.isinTickerMap);

  const cached = await db.select({ isin: schema.saxoInstruments.isin }).from(schema.saxoInstruments);
  const haveIsin = new Set(cached.map((c) => c.isin).filter(Boolean) as string[]);

  const todo = known.filter((k) => !haveIsin.has(k.isin)).slice(0, limit);
  let resolved = 0;

  for (const { isin } of todo) {
    try {
      const res = await saxoClient.get<{ Data?: SaxoInstrumentSummary[] }>('/ref/v1/instruments', {
        Keywords: isin,
        $top: 25,
      });
      // One ISIN has a UIC per listing and asset type (e.g. IWDA:xams and
      // SWDA:xswx, stock vs CFD). Positions are matched by UIC, so keep every
      // hit — storing only the first left other listings unmapped.
      const hits = (res.Data ?? []).filter((h) => h.Identifier);
      if (hits.length === 0) {
        logger.info({ isin }, 'Saxo has no instrument matching this ISIN');
        continue;
      }
      for (const hit of hits) {
        await db
          .insert(schema.saxoInstruments)
          .values({
            uic: hit.Identifier!,
            assetType: hit.AssetType ?? 'Stock',
            symbol: hit.Symbol ?? null,
            description: hit.Description ?? null,
            isin,
            currency: hit.CurrencyCode ?? null,
            exchangeId: hit.ExchangeId ?? null,
            resolvedAt: new Date().toISOString(),
          })
          .onConflictDoUpdate({
            target: schema.saxoInstruments.uic,
            set: { isin, symbol: hit.Symbol ?? null, resolvedAt: new Date().toISOString() },
          });
      }
      resolved += 1;
    } catch (err) {
      logger.warn({ err, isin }, 'Saxo instrument lookup failed; continuing');
    }
  }

  if (resolved > 0) logger.info({ resolved }, 'Saxo instrument mappings resolved');
  return resolved;
}

/**
 * Pull current net positions and cash balances and write them into `holdings`
 * and `accounts`.
 *
 * Positions are written as a new dated snapshot rather than an update, matching
 * how the PDF import behaves and keeping history intact — `currentHoldingsTotalChf`
 * already reads the latest row per ISIN.
 */
export async function syncSaxoPortfolio(): Promise<SaxoSyncResult> {
  // Guarded before any fetch: nothing about a sim run should reach the DB.
  if (isSimulation()) throw new SaxoSimWriteError();

  const snapshotDate = new Date().toISOString().slice(0, 10);

  // Fill any gaps in the bridge first, so this run can map as much as possible.
  const instrumentsResolved = await resolveInstrumentsForKnownIsins();

  const positionsResponse = await saxoClient.get<{ Data?: SaxoNetPosition[] }>(
    '/port/v1/netpositions/me',
    { FieldGroups: 'NetPositionBase,NetPositionView,DisplayAndFormat' }
  );
  const positions = positionsResponse.Data;
  if (!Array.isArray(positions)) throw new Error('Saxo response missing the position list');

  // uic -> isin, for joining Saxo's identifiers onto our model.
  const bridge = await db
    .select()
    .from(schema.saxoInstruments)
    .where(isNotNull(schema.saxoInstruments.isin));
  const isinByUic = new Map(bridge.map((b) => [b.uic, b.isin!]));

  // Complete the remote lookups before starting the SQLite transaction.
  const rows: (typeof schema.holdings.$inferInsert)[] = [];
  const unmapped: string[] = [];
  let totalValueChf = 0;

  for (const p of positions) {
    const base = p.NetPositionBase ?? {};
    const view = p.NetPositionView ?? {};
    const display = p.DisplayAndFormat ?? {};

    const uic = base.Uic;
    const quantity = base.Amount ?? null;
    if (quantity === null || quantity === 0) continue; // closed/flat

    const symbol = display.Symbol ?? (uic !== undefined ? `UIC:${uic}` : 'UNKNOWN');
    const isin = uic !== undefined ? (isinByUic.get(uic) ?? null) : null;
    if (!isin) unmapped.push(symbol);

    const currency = display.Currency ?? base.Currency ?? 'USD';
    const marketPrice = view.CurrentPrice ?? null;
    const marketValue = view.MarketValue ?? null;

    // Saxo reports a base-currency figure, but the account base currency is not
    // guaranteed to be CHF — convert explicitly rather than assume.
    let valuationChf: number | null = null;
    if (marketValue !== null) {
      try {
        valuationChf = await convertToChf(marketValue, currency, snapshotDate);
      } catch (err) {
        logger.warn({ err, symbol, currency }, 'FX conversion failed for Saxo position');
      }
    }
    if (valuationChf !== null) totalValueChf += valuationChf;

    rows.push({
      securityName: `${SAXO_PREFIX}${display.Description ?? symbol}`,
      isin,
      assetClass: base.AssetType ?? null,
      currency,
      quantity,
      averagePrice: base.OpenPrice ?? null,
      marketPrice,
      valuationOriginal: marketValue,
      valuationChf,
      snapshotDate,
      createdAt: new Date().toISOString(),
    });
  }

  // ── Cash balances ─────────────────────────────────────────────────────────
  // /balances/me reports ALL cash converted into the base currency, so storing
  // it on the CHF account double-counted any USD held separately. Read each
  // sub-account's balance instead and keep one app account per currency.
  const cashByCurrency = new Map<string, number>();
  try {
    const subAccounts = await saxoClient.get<{ Data?: Array<{ AccountKey: string; ClientKey: string; Currency: string }> }>(
      '/port/v1/accounts/me'
    );
    for (const acc of subAccounts.Data ?? []) {
      const bal = await saxoClient.get<SaxoBalance>('/port/v1/balances', {
        AccountKey: acc.AccountKey,
        ClientKey: acc.ClientKey,
      });
      const currency = bal.Currency ?? acc.Currency;
      if (bal.CashBalance === undefined || !currency) continue;
      cashByCurrency.set(currency, (cashByCurrency.get(currency) ?? 0) + bal.CashBalance);
    }
  } catch (err) {
    // Balances are optional. Never apply partial currency totals from an interrupted fetch.
    cashByCurrency.clear();
    logger.warn({ err }, 'Saxo balance lookup failed; keeping existing balances');
  }

  db.transaction((tx) => {
    replaceSnapshotHoldings(tx, 'Saxo', snapshotDate, rows);
    const now = new Date().toISOString();
    for (const [currency, cash] of cashByCurrency) {
      const existing = tx.select({ id: schema.accounts.id })
        .from(schema.accounts)
        .where(and(eq(schema.accounts.source, 'saxo'), eq(schema.accounts.currency, currency)))
        .get();
      const balance = { currentBalance: cash, lastUpdated: now };
      if (existing) {
        tx.update(schema.accounts).set(balance).where(eq(schema.accounts.id, existing.id)).run();
      } else {
        tx.insert(schema.accounts).values({ name: `Saxo ${currency}`, source: 'saxo', currency, ...balance }).run();
      }
    }
  });

  const written = rows.length;

  logger.info(
    { positions: written, unmapped: unmapped.length, snapshotDate },
    'Saxo portfolio synced'
  );

  return {
    positions: written,
    unmappedPositions: unmapped,
    accountsUpdated: cashByCurrency.size,
    snapshotDate,
    totalValueChf: written > 0 ? totalValueChf : null,
    instrumentsResolved,
  };
}

export interface SaxoVerifyResult {
  environment: string;
  clientName: string | null;
  positionCount: number;
  /** What a live sync *would* write, so the mapping can be eyeballed first. */
  positions: Array<{
    symbol: string;
    description: string | null;
    uic: number | null;
    quantity: number | null;
    currency: string;
    marketValue: number | null;
  }>;
  cashBalance: number | null;
  cashCurrency: string | null;
}

/**
 * Fetch and report, writing nothing.
 *
 * This is the safe way to exercise the whole path — OAuth, gateway, response
 * parsing — without any risk to stored data, and it is the only sync operation
 * permitted against the simulation environment. Run it against live too before
 * the first real sync, to see what would land.
 */
export async function verifySaxoConnection(): Promise<SaxoVerifyResult> {
  const environment = loadSaxoConfig()?.environment ?? 'unknown';

  let clientName: string | null = null;
  try {
    const client = await saxoClient.get<{ Name?: string }>('/port/v1/clients/me');
    clientName = client.Name ?? null;
  } catch (err) {
    logger.warn({ err }, 'Saxo client lookup failed during verify');
  }

  const positionsResponse = await saxoClient.get<{ Data?: SaxoNetPosition[] }>(
    '/port/v1/netpositions/me',
    { FieldGroups: 'NetPositionBase,NetPositionView,DisplayAndFormat' }
  );
  const raw = positionsResponse.Data ?? [];

  const positions = raw.map((p) => ({
    symbol: p.DisplayAndFormat?.Symbol ?? `UIC:${p.NetPositionBase?.Uic ?? '?'}`,
    description: p.DisplayAndFormat?.Description ?? null,
    uic: p.NetPositionBase?.Uic ?? null,
    quantity: p.NetPositionBase?.Amount ?? null,
    currency: p.DisplayAndFormat?.Currency ?? p.NetPositionBase?.Currency ?? 'USD',
    marketValue: p.NetPositionView?.MarketValue ?? null,
  }));

  let cashBalance: number | null = null;
  let cashCurrency: string | null = null;
  try {
    const balance = await saxoClient.get<SaxoBalance>('/port/v1/balances/me');
    cashBalance = balance.CashBalance ?? null;
    cashCurrency = balance.Currency ?? null;
  } catch (err) {
    logger.warn({ err }, 'Saxo balance lookup failed during verify');
  }

  return {
    environment,
    clientName,
    positionCount: positions.length,
    positions,
    cashBalance,
    cashCurrency,
  };
}

/**
 * Compare Saxo's live quantities against the newest stored snapshot, without
 * writing anything. This is the check that would have caught the CrowdStrike
 * discrepancy — a quantity that changed with no import to explain it.
 */
export async function diffSaxoAgainstStored(): Promise<
  Array<{ symbol: string; isin: string | null; storedQty: number | null; liveQty: number | null }>
> {
  const positionsResponse = await saxoClient.get<{ Data?: SaxoNetPosition[] }>(
    '/port/v1/netpositions/me',
    { FieldGroups: 'NetPositionBase,DisplayAndFormat' }
  );
  const positions = positionsResponse.Data ?? [];

  const bridge = await db
    .select()
    .from(schema.saxoInstruments)
    .where(isNotNull(schema.saxoInstruments.isin));
  const isinByUic = new Map(bridge.map((b) => [b.uic, b.isin!]));

  const isins = [...isinByUic.values()];
  const stored = isins.length
    ? await db.select().from(schema.holdings).where(inArray(schema.holdings.isin, isins))
    : [];

  // Latest stored row per ISIN.
  const latest = new Map<string, (typeof stored)[number]>();
  for (const h of stored) {
    if (!h.isin) continue;
    const prev = latest.get(h.isin);
    if (!prev || (h.snapshotDate ?? '') > (prev.snapshotDate ?? '')) latest.set(h.isin, h);
  }

  const out: Array<{
    symbol: string;
    isin: string | null;
    storedQty: number | null;
    liveQty: number | null;
  }> = [];

  for (const p of positions) {
    const uic = p.NetPositionBase?.Uic;
    const isin = uic !== undefined ? (isinByUic.get(uic) ?? null) : null;
    const symbol = p.DisplayAndFormat?.Symbol ?? `UIC:${uic ?? '?'}`;
    const liveQty = p.NetPositionBase?.Amount ?? null;
    const storedQty = isin ? (latest.get(isin)?.quantity ?? null) : null;
    if (storedQty !== liveQty) out.push({ symbol, isin, storedQty, liveQty });
  }

  return out;
}
