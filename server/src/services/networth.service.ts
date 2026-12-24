import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { desc } from 'drizzle-orm';
import { ANNUAL_LIMIT } from './pillar3a.service.js';
import { convertToChf } from './fx.service.js';
import { getHoldings, inferHoldingSource } from './investment.service.js';
import { currentHoldings } from './current-holdings.js';
import { getKraken, sumBalances } from './kraken.service.js';
import { today } from '../utils/date.js';
import { logger } from '../utils/logger.js';

export interface NetWorthSummary {
  bankAccountsChf: number;
  investmentsChf: number;
  cryptoChf: number;
  pillar3aChf: number;
  propertyEquity: number;       // your share of (property value − mortgage)
  propertyValueTotal: number;   // full property value (for display)
  ownershipShare: number;       // e.g. 0.5
  mortgageOutstanding: number;  // full mortgage outstanding
  mortgageYourShare: number;    // your share of mortgage
  creditCardBalance: number;
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  /** Held on an exchange but without a price, so missing from every total above. */
  unpricedAssets: string[];
}

export async function calculateNetWorth(): Promise<NetWorthSummary> {
  // Bank accounts (non-swisscard) — balances are stored in the account's own
  // currency, so convert to CHF before summing
  const accountRows = await db.select().from(schema.accounts).all();
  const asOf = today();
  // Joint accounts count at the owner's personal share (0.5 on the household account).
  const balanceInChf = async (a: { currentBalance: number | null; currency: string; name: string; personalShare: number | null }) => {
    const balance = (a.currentBalance ?? 0) * (a.personalShare ?? 1);
    if (balance === 0 || a.currency === 'CHF') return balance;
    try {
      return await convertToChf(balance, a.currency, asOf);
    } catch (err) {
      logger.warn(
        { err, account: a.name, currency: a.currency },
        'FX unavailable — counting account balance at face value',
      );
      return balance;
    }
  };

  let bankAccountsChf = 0;
  for (const a of accountRows.filter((a) => a.source !== 'swisscard')) {
    bankAccountsChf += await balanceInChf(a);
  }

  // Exchange balances were valued in CHF when they were synced
  const exchange = getKraken().balances;
  bankAccountsChf += sumBalances(exchange, 'cash');

  // Credit card liability: a negative card balance is money owed; a positive one (overpaid)
  // is a credit that reduces the liability — same sign handling as the portfolio overview.
  let creditCardBalance = 0;
  for (const a of accountRows.filter((a) => a.source === 'swisscard')) {
    creditCardBalance -= await balanceInChf(a);
  }

  // Investments: the latest snapshot of each source, same rows as the Investments page
  const investmentsChf = (await currentHoldings()).reduce((sum, h) => sum + (h.valuationChf ?? 0), 0);

  // Crypto
  const cryptoRows = await db.select().from(schema.cryptoWallets).all();
  const cryptoChf = cryptoRows.reduce((sum, w) => sum + (w.totalValueChf ?? 0), 0)
    + sumBalances(exchange, 'crypto');

  // Pillar 3a (exclude accounts flagged as excluded, e.g. partner's)
  const p3aRows = await db.select().from(schema.pillar3a).all();
  const pillar3aChf = p3aRows
    .filter((a) => !a.isExcluded)
    .reduce((sum, a) => sum + (a.currentBalance ?? 0), 0);

  // Mortgage & Property
  const mortgageRows = await db.select().from(schema.mortgage).all();
  const mortgageOutstanding = mortgageRows.reduce((sum, m) => sum + m.principal, 0);
  const propertyValueTotal = mortgageRows.find((m) => m.propertyValue)?.propertyValue ?? 0;
  const ownershipShare = mortgageRows.find((m) => m.ownershipShare != null)?.ownershipShare ?? 1.0;

  // Your equity = your share of (property value − total mortgage)
  const propertyEquity = Math.max(0, (propertyValueTotal - mortgageOutstanding) * ownershipShare);
  const mortgageYourShare = mortgageOutstanding * ownershipShare;

  // Assets include your property equity (not the full property value)
  const totalAssets =
    bankAccountsChf + investmentsChf + cryptoChf + pillar3aChf + propertyEquity;
  // Liabilities: only your share of the mortgage
  const totalLiabilities = creditCardBalance;
  // Net worth = assets − liabilities (equity already accounts for mortgage)
  const netWorth = totalAssets - totalLiabilities;

  return {
    bankAccountsChf,
    investmentsChf,
    cryptoChf,
    pillar3aChf,
    propertyEquity,
    propertyValueTotal,
    ownershipShare,
    mortgageOutstanding,
    mortgageYourShare,
    creditCardBalance,
    totalAssets,
    totalLiabilities,
    netWorth,
    unpricedAssets: exchange.filter((b) => b.valueChf === null).map((b) => b.asset),
  };
}

export async function takeSnapshot() {
  const summary = await calculateNetWorth();
  const date = new Date().toISOString().split('T')[0];

  const [row] = await db
    .insert(schema.netWorthSnapshots)
    .values({
      date,
      bankAccountsChf: summary.bankAccountsChf,
      investmentsChf: summary.investmentsChf,
      cryptoChf: summary.cryptoChf,
      pillar3aChf: summary.pillar3aChf,
      propertyValue: summary.propertyEquity, // stores your share of equity
      mortgageOutstanding: summary.mortgageYourShare, // stores your share
      creditCardBalance: summary.creditCardBalance,
      totalAssets: summary.totalAssets,
      totalLiabilities: summary.totalLiabilities,
      netWorth: summary.netWorth,
    })
    .returning();

  return row;
}

export interface NetWorthProjectionPoint {
  year: number;
  bankAccounts: number;
  investments: number;
  crypto: number;
  pillar3a: number;
  propertyEquity: number;
  mortgageOutstanding: number;
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
}

export interface ProjectionParams {
  years: number;
  investmentReturn: number;
  propertyGrowth: number;
  inflationRate: number;
}

/**
 * Year-by-year projection in nominal CHF. `inflationRate` is accepted but not applied (the
 * client never sends it); values are not deflated to today's francs.
 */
export async function getNetWorthProjection(params: ProjectionParams): Promise<NetWorthProjectionPoint[]> {
  const { years, investmentReturn, propertyGrowth } = params;
  const summary = await calculateNetWorth();

  // The 3a limit is per person, however many accounts it is split over
  const p3aRows = await db.select().from(schema.pillar3a).all();
  const activeAccounts = p3aRows.filter((a) => !a.isExcluded);
  const annualP3aContribution = activeAccounts.length > 0 ? ANNUAL_LIMIT : 0;

  // Property data from mortgage tranches
  const mortgageRows = await db.select().from(schema.mortgage).all();
  const propertyValueTotal = mortgageRows.find((t) => t.propertyValue)?.propertyValue ?? 0;
  const ownershipShare = mortgageRows.find((t) => t.ownershipShare != null)?.ownershipShare ?? 1.0;
  const mortgagePrincipalTotal = mortgageRows.reduce((s, t) => s + t.principal, 0);

  const currentYear = new Date().getFullYear();
  const investRate = investmentReturn / 100;
  const propRate = propertyGrowth / 100;
  const points: NetWorthProjectionPoint[] = [];

  let investmentsBalance = summary.investmentsChf;
  let pillar3aBalance = summary.pillar3aChf;
  let propertyValue = propertyValueTotal;

  for (let i = 0; i <= years; i++) {
    const year = currentYear + i;

    // Amortisation is indirect: 3a contributions are pledged, not paid to the lender, so the debt
    // stays at today's principal while the 3a balance (an asset, grown below) builds up. Using the
    // mortgage page's "effective outstanding" here counted every 3a franc twice.
    const mortgageOutstandingTotal = mortgagePrincipalTotal;
    const mortgageOutstanding = mortgageOutstandingTotal * ownershipShare;

    // Property equity = (property value - total mortgage outstanding) * ownership share
    const propertyEquity = Math.max(0, (propertyValue - mortgageOutstandingTotal) * ownershipShare);

    const bankAccounts = summary.bankAccountsChf;
    const crypto = summary.cryptoChf;

    const totalAssets = bankAccounts + investmentsBalance + crypto + pillar3aBalance + propertyEquity;
    const totalLiabilities = summary.creditCardBalance; // held at 0 effectively
    const netWorth = totalAssets - totalLiabilities;

    points.push({
      year,
      bankAccounts,
      investments: investmentsBalance,
      crypto,
      pillar3a: pillar3aBalance,
      propertyEquity,
      mortgageOutstanding,
      totalAssets,
      totalLiabilities,
      netWorth,
    });

    // Grow for next year (compound at end of year)
    investmentsBalance *= (1 + investRate);
    pillar3aBalance = (pillar3aBalance + annualP3aContribution) * (1 + investRate);
    propertyValue *= (1 + propRate);
  }

  return points;
}

export async function getHistory() {
  return db
    .select()
    .from(schema.netWorthSnapshots)
    .orderBy(desc(schema.netWorthSnapshots.date))
    .all();
}

export async function getNetWorthAttribution() {
  const history = await getHistory();
  const [current, previous] = history;

  if (!current || !previous) {
    return {
      current: current ?? null,
      previous: previous ?? null,
      totalChange: 0,
      components: [],
    };
  }

  const components = [
    { key: 'bankAccountsChf', label: 'Cash', current: current.bankAccountsChf ?? 0, previous: previous.bankAccountsChf ?? 0 },
    { key: 'investmentsChf', label: 'Investments', current: current.investmentsChf ?? 0, previous: previous.investmentsChf ?? 0 },
    { key: 'cryptoChf', label: 'Crypto', current: current.cryptoChf ?? 0, previous: previous.cryptoChf ?? 0 },
    { key: 'pillar3aChf', label: 'Pillar 3a', current: current.pillar3aChf ?? 0, previous: previous.pillar3aChf ?? 0 },
    { key: 'propertyValue', label: 'Property equity', current: current.propertyValue ?? 0, previous: previous.propertyValue ?? 0 },
    { key: 'creditCardBalance', label: 'Credit card liability', current: -(current.creditCardBalance ?? 0), previous: -(previous.creditCardBalance ?? 0) },
  ].map((item) => ({
    ...item,
    change: Math.round((item.current - item.previous) * 100) / 100,
  })).sort((a, b) => Math.abs(b.change) - Math.abs(a.change));

  return {
    current,
    previous,
    totalChange: Math.round(((current.netWorth ?? 0) - (previous.netWorth ?? 0)) * 100) / 100,
    components,
  };
}

// ---------------------------------------------------------------------------
// Portfolio overview — every asset and liability as a line item
// ---------------------------------------------------------------------------

export type PortfolioAssetClass = 'cash' | 'stocks' | 'crypto' | 'pension' | 'property' | 'liabilities';

export interface PortfolioItem {
  id: string;
  assetClass: PortfolioAssetClass;
  name: string;
  /** Secondary label: ticker, wallet/chain/protocol, provider, "50% of joint". */
  detail: string | null;
  /** Where it is held: Yuh, Saxo, ZKB, wallet label, Frankly... */
  source: string;
  quantity: number | null;
  price: number | null;
  currency: string;
  /** Value in the native currency, at full face value (before personal share). */
  valueOriginal: number | null;
  /** Your value in CHF. Negative for liabilities and loans. */
  valueChf: number;
  /** Date the value was last updated (snapshot, sync, or manual entry). */
  asOf: string | null;
  changePercent: number | null;
  note: string | null;
  /** No price was found: `valueChf` is 0 only to keep the item out of the totals. */
  unpriced?: boolean;
}

export interface PortfolioOverview {
  netWorth: number;
  totalAssets: number;
  totalLiabilities: number;
  byClass: Record<PortfolioAssetClass, number>;
  items: PortfolioItem[];
  generatedAt: string;
}

const HOLDING_PREFIX = /^(Saxo|VIAC|IBKR) /;

export async function getPortfolioOverview(): Promise<PortfolioOverview> {
  const asOfToday = today();
  const items: PortfolioItem[] = [];
  const unconverted = new Set<string>();
  const toChf = async (amount: number, currency: string) => {
    if (amount === 0 || currency === 'CHF') return amount;
    try {
      return await convertToChf(amount, currency, asOfToday);
    } catch (err) {
      logger.warn({ err, currency }, 'FX unavailable — counting at face value');
      unconverted.add(currency);
      return amount;
    }
  };

  // Cash & cards
  for (const a of await db.select().from(schema.accounts).all()) {
    const share = a.personalShare ?? 1;
    // Cards: negative = owed, positive = overpaid (a credit), as in calculateNetWorth
    const isCard = a.source === 'swisscard';
    const balance = a.currentBalance;
    const chf = balance == null ? 0 : (await toChf(balance, a.currency)) * share;
    items.push({
      id: `account-${a.id}`,
      assetClass: isCard ? 'liabilities' : 'cash',
      name: a.name,
      detail: [a.source === 'saxo' || a.source === 'ibkr' ? 'Broker cash' : null, share < 1 ? `${Math.round(share * 100)}% of joint` : null]
        .filter(Boolean).join(' · ') || null,
      source: a.source,
      quantity: null,
      price: null,
      currency: a.currency,
      valueOriginal: balance,
      valueChf: chf,
      asOf: a.lastUpdated?.slice(0, 10) ?? null,
      changePercent: null,
      note: balance == null
        ? 'No balance recorded'
        : balance !== 0 && unconverted.has(a.currency) ? 'No exchange rate, counted at face value' : null,
    });
  }

  // Stocks & ETFs — latest snapshot per source, same set as the Investments page
  for (const h of await getHoldings()) {
    const source = inferHoldingSource(h.securityName);
    const quantityValue = h.quantity != null && h.marketPrice != null ? h.quantity * h.marketPrice : null;
    items.push({
      id: `holding-${h.id}`,
      assetClass: 'stocks',
      name: h.securityName.replace(HOLDING_PREFIX, ''),
      detail: [h.ticker, h.assetClass].filter(Boolean).join(' · ') || null,
      source,
      quantity: h.quantity,
      price: h.marketPrice,
      currency: h.currency,
      // Quantity times price is wrong for IBKR options and bonds, so use the reported value.
      valueOriginal: source === 'IBKR' ? h.valuationOriginal : quantityValue,
      valueChf: h.valuationChf ?? 0,
      asOf: h.snapshotDate,
      changePercent: h.changePercent,
      note: h.valuationChf === null ? 'No CHF value, counted as 0' : null,
    });
  }

  // Crypto — synced positions per wallet; loans are negative
  const wallets = await db.select().from(schema.cryptoWallets).all();
  const positions = await db.select().from(schema.cryptoPositions).all();
  for (const w of wallets) {
    const walletLabel = w.label || `${w.address.slice(0, 6)}…${w.address.slice(-4)}`;
    const own = positions.filter((p) => p.walletId === w.id);
    if (own.length === 0 && (w.totalValueChf ?? 0) !== 0) {
      items.push({
        id: `wallet-${w.id}`,
        assetClass: 'crypto',
        name: walletLabel,
        detail: 'Wallet total',
        source: walletLabel,
        quantity: null,
        price: null,
        currency: 'CHF',
        valueOriginal: w.totalValueChf,
        valueChf: w.totalValueChf ?? 0,
        asOf: w.lastSynced?.slice(0, 10) ?? null,
        changePercent: null,
        note: 'Positions not synced — refresh crypto',
      });
      continue;
    }
    for (const p of own) {
      items.push({
        id: `crypto-${p.id}`,
        assetClass: 'crypto',
        name: p.symbol,
        detail: [p.name, p.chainId, p.protocol, p.positionType !== 'wallet' ? p.positionType : null]
          .filter(Boolean).join(' · '),
        source: walletLabel,
        quantity: p.quantity,
        price: p.priceChf,
        currency: 'CHF',
        valueOriginal: p.valueChf,
        valueChf: p.valueChf ?? 0,
        asOf: p.syncedAt.slice(0, 10),
        changePercent: null,
        note: null,
      });
    }
  }

  // Kraken: coins are crypto, fiat balances are cash
  const kraken = getKraken();
  for (const b of kraken.balances) {
    const isCash = b.kind === 'cash';
    const unpriced = b.valueChf === null;
    items.push({
      id: `exchange-${b.id}`,
      assetClass: isCash ? 'cash' : 'crypto',
      name: isCash ? `Kraken ${b.symbol}` : b.symbol,
      detail: b.asset.includes('.') ? b.asset : null,
      source: 'Kraken',
      quantity: isCash ? null : b.quantity,
      price: isCash ? null : b.priceChf,
      currency: isCash ? b.symbol : 'CHF',
      valueOriginal: isCash ? b.quantity : b.valueChf,
      valueChf: b.valueChf ?? 0,
      asOf: kraken.lastSynced?.slice(0, 10) ?? null,
      changePercent: null,
      note: unpriced ? 'No price found, so it is missing from the totals' : null,
      unpriced,
    });
  }

  // Pension (Pillar 3a) — excluded accounts (e.g. partner's) left out
  for (const p of (await db.select().from(schema.pillar3a).all()).filter((a) => !a.isExcluded)) {
    items.push({
      id: `pillar3a-${p.id}`,
      assetClass: 'pension',
      name: `Pillar 3a — ${p.provider}`,
      detail: p.strategy,
      source: p.provider,
      quantity: null,
      price: null,
      currency: 'CHF',
      valueOriginal: p.currentBalance,
      valueChf: p.currentBalance ?? 0,
      asOf: p.lastUpdated,
      changePercent: null,
      note: null,
    });
  }

  // Property and mortgage at your ownership share
  const mortgageRows = await db.select().from(schema.mortgage).all();
  if (mortgageRows.length > 0) {
    const share = mortgageRows.find((m) => m.ownershipShare != null)?.ownershipShare ?? 1;
    const propertyValue = mortgageRows.find((m) => m.propertyValue)?.propertyValue ?? 0;
    const shareLabel = `${Math.round(share * 100)}% share`;
    if (propertyValue > 0) {
      items.push({
        id: 'property',
        assetClass: 'property',
        name: 'Home',
        detail: shareLabel,
        source: 'Property',
        quantity: null,
        price: null,
        currency: 'CHF',
        valueOriginal: propertyValue,
        valueChf: propertyValue * share,
        asOf: null,
        changePercent: null,
        note: null,
      });
    }
    for (const m of mortgageRows) {
      items.push({
        id: `mortgage-${m.id}`,
        assetClass: 'liabilities',
        name: m.tranche ? `Mortgage tranche ${m.tranche}` : 'Mortgage',
        detail: [shareLabel, m.interestRate ? `${(m.interestRate * 100).toFixed(2)}%` : null, m.fixedRateEndDate ? `fixed to ${m.fixedRateEndDate}` : null]
          .filter(Boolean).join(' · '),
        source: 'Mortgage',
        quantity: null,
        price: null,
        currency: 'CHF',
        valueOriginal: -m.principal,
        valueChf: -m.principal * share,
        asOf: null,
        changePercent: null,
        note: null,
      });
    }
  }

  const byClass: Record<PortfolioAssetClass, number> = {
    cash: 0, stocks: 0, crypto: 0, pension: 0, property: 0, liabilities: 0,
  };
  for (const item of items) byClass[item.assetClass] += item.valueChf;
  const totalLiabilities = -byClass.liabilities;
  const totalAssets = byClass.cash + byClass.stocks + byClass.crypto + byClass.pension + byClass.property;

  return {
    netWorth: totalAssets - totalLiabilities,
    totalAssets,
    totalLiabilities,
    byClass,
    items: items.sort((a, b) => Math.abs(b.valueChf) - Math.abs(a.valueChf)),
    generatedAt: new Date().toISOString(),
  };
}
