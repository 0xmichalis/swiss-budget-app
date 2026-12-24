/**
 * Characterization tests for networth.service — net worth roll-up, projection,
 * snapshot attribution and the per-item portfolio overview.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { createTempDbDir } = await import('../test-utils/db.js');
  return createTempDbDir('networth-service-test');
});

// Fictional FX: EUR and USD resolve, anything else (GBP...) is "unavailable".
vi.mock('../external/fx-rates.client.js', () => ({
  fetchRate: vi.fn(async (_date: string, from: string) => {
    const rates: Record<string, number> = { EUR: 0.95, USD: 0.8 };
    if (rates[from] === undefined) throw new Error(`no rate for ${from}`);
    return rates[from];
  }),
  fetchLatestRates: vi.fn(async () => ({})),
}));
vi.mock('../external/yahoo.client.js', () => ({ yahooClient: {} }));
vi.mock('../external/finnhub.client.js', () => ({ finnhubClient: {} }));

import { db, sqlite } from '../db/connection.js';
import * as schema from '../db/schema.js';
import {
  calculateNetWorth,
  getNetWorthAttribution,
  getNetWorthProjection,
  getPortfolioOverview,
  takeSnapshot,
} from './networth.service.js';
import { emptySnapshotRow } from './current-holdings.js';
import { clearAllTables, closeAndRemove, migrateTestDb } from '../test-utils/db.js';

beforeAll(() => migrateTestDb(db));
beforeEach(() => {
  clearAllTables(sqlite);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-15T10:00:00Z'));
});
afterEach(() => vi.useRealTimers());
afterAll(() => closeAndRemove(sqlite, testDir));

/**
 * Main household fixture (all fictional):
 *  cash   10,000 personal + 8,000 joint @50% + 1,000 EUR (@0.95) + 500 GBP (FX fails) + null balance
 *  card   -1,200 swisscard
 *  stocks Yuh latest 2026-06-01 = 1,100 + 2,100 + null; VIAC latest 2026-04-01 = 5,000; Saxo 3,000
 *  crypto wallet totals 1,500 + null + 500
 *  3a     20,000 (+15,000 excluded partner account, + null balance)
 *  home   1,000,000, mortgage 500,000 + 100,000, 50% share
 */
async function seedMain() {
  await db.insert(schema.accounts).values([
    { name: 'Personal', source: 'yuh', currency: 'CHF', currentBalance: 10000, lastUpdated: '2026-06-10T08:00:00Z' },
    { name: 'Joint', source: 'zkb', currency: 'CHF', currentBalance: 8000, isJoint: true, personalShare: 0.5 },
    { name: 'Euro', source: 'revolut', currency: 'EUR', currentBalance: 1000 },
    { name: 'Sterling', source: 'revolut', currency: 'GBP', currentBalance: 500 },
    { name: 'Empty', source: 'plasma', currency: 'CHF', currentBalance: null },
    { name: 'Card', source: 'swisscard', currency: 'CHF', currentBalance: -1200 },
  ]);
  await db.insert(schema.holdings).values([
    { securityName: 'Alpha ETF', currency: 'CHF', valuationChf: 1000, snapshotDate: '2026-05-01' },
    { securityName: 'Beta ETF', currency: 'CHF', valuationChf: 2000, snapshotDate: '2026-05-01' },
    { securityName: 'Alpha ETF', currency: 'CHF', valuationChf: 1100, snapshotDate: '2026-06-01', quantity: 10, marketPrice: 110 },
    { securityName: 'Beta ETF', currency: 'CHF', valuationChf: 2100, snapshotDate: '2026-06-01' },
    { securityName: 'Gamma Fund', currency: 'CHF', valuationChf: null, snapshotDate: '2026-06-01' },
    { securityName: 'VIAC Global', currency: 'CHF', valuationChf: 4000, snapshotDate: '2026-03-01' },
    { securityName: 'VIAC Global', currency: 'CHF', valuationChf: 5000, snapshotDate: '2026-04-01' },
    { securityName: 'Saxo Widget Corp', currency: 'USD', valuationChf: 3000, snapshotDate: '2026-06-10' },
  ]);
  const [w1] = await db.insert(schema.cryptoWallets).values([
    { address: '0xaaaa000000000000000000000000000000001111', label: 'Main', totalValueChf: 1500, lastSynced: '2026-06-14T00:00:00Z' },
    { address: '0xbbbb000000000000000000000000000000002222', totalValueChf: null },
    { address: '0xcccc000000000000000000000000000000003333', totalValueChf: 500, lastSynced: '2026-06-01T00:00:00Z' },
  ]).returning();
  await db.insert(schema.cryptoPositions).values([
    { walletId: w1!.id, name: 'Ether', symbol: 'ETH', quantity: 0.5, valueChf: 1000, priceChf: 2000, positionType: 'wallet', chainId: 'eth', syncedAt: '2026-06-14T00:00:00Z' },
    { walletId: w1!.id, name: 'USD Coin', symbol: 'USDC', quantity: 600, valueChf: 600, priceChf: 1, positionType: 'deposited', chainId: 'eth', protocol: 'Aave V3', syncedAt: '2026-06-14T00:00:00Z' },
    { walletId: w1!.id, name: 'Dai', symbol: 'DAI', quantity: 100, valueChf: -100, priceChf: 1, positionType: 'borrowed', chainId: 'eth', protocol: 'Aave V3', syncedAt: '2026-06-14T00:00:00Z' },
  ]);
  await db.insert(schema.pillar3a).values([
    { provider: 'Frankly', currentBalance: 20000, strategy: 'Equity 95', lastUpdated: '2026-06-01' },
    { provider: 'PartnerBank', currentBalance: 15000, isExcluded: true },
    { provider: 'Dormant', currentBalance: null },
  ]);
  await db.insert(schema.mortgage).values([
    { tranche: 1, principal: 500000, interestRate: 0.015, fixedRateEndDate: '2030-01-01', startDate: '2020-01-01', propertyValue: 1_000_000, ownershipShare: 0.5 },
    { tranche: 2, principal: 100000, interestRate: 0.0125, startDate: '2020-01-01', ownershipShare: 0.5 },
  ]);
}

describe('calculateNetWorth', () => {
  it('rolls up the main fixture', async () => {
    await seedMain();
    const nw = await calculateNetWorth();
    expect(nw).toEqual({
      // 10,000 + 8,000×0.5 + 1,000 EUR×0.95 + 500 GBP at face value (FX failed) + 0
      bankAccountsChf: 15450,
      // Yuh latest (1,100 + 2,100 + null) + VIAC latest 5,000 + Saxo 3,000
      investmentsChf: 11200,
      cryptoChf: 2000,
      pillar3aChf: 20000,
      propertyEquity: 200000, // (1,000,000 − 600,000) × 0.5
      propertyValueTotal: 1_000_000,
      ownershipShare: 0.5,
      mortgageOutstanding: 600000,
      mortgageYourShare: 300000,
      creditCardBalance: 1200,
      totalAssets: 248650,
      // Mortgage is not a liability here; it is netted into propertyEquity.
      totalLiabilities: 1200,
      netWorth: 247450,
      unpricedAssets: [],
    });
  });

  it('counts a foreign balance at face value when FX is unavailable', async () => {
    // NOTE(bug?): 500 GBP is silently added as 500 CHF when FX fails (only a
    // log warning) — net worth is wrong by the FX difference with no UI signal.
    await db.insert(schema.accounts).values({ name: 'Sterling', source: 'revolut', currency: 'GBP', currentBalance: 500 });
    expect((await calculateNetWorth()).bankAccountsChf).toBe(500);
  });

  it('applies the joint personal share before FX conversion', async () => {
    await db.insert(schema.accounts).values({ name: 'Joint EUR', source: 'zkb', currency: 'EUR', currentBalance: 1001, personalShare: 0.5 });
    // 1001 × 0.5 = 500.5 EUR → 475.475 → rounded 475.48
    expect((await calculateNetWorth()).bankAccountsChf).toBe(475.48);
  });

  it('nets an overpaid (positive) card balance against card debt', async () => {
    // −200 owed on one card, +300 credit on another: net 100 in your favour.
    await db.insert(schema.accounts).values([
      { name: 'Card A', source: 'swisscard', currency: 'CHF', currentBalance: -200 },
      { name: 'Card B', source: 'swisscard', currency: 'CHF', currentBalance: 300 },
    ]);
    const nw = await calculateNetWorth();
    expect(nw.creditCardBalance).toBe(-100);
    expect(nw.netWorth).toBe(100);
  });

  it('clamps underwater property equity at 0', async () => {
    await db.insert(schema.mortgage).values({ tranche: 1, principal: 900000, interestRate: 0.01, startDate: '2020-01-01', propertyValue: 800000, ownershipShare: 0.5 });
    const nw = await calculateNetWorth();
    expect(nw.propertyEquity).toBe(0);
    expect(nw.mortgageYourShare).toBe(450000);
    expect(nw.netWorth).toBe(0);
  });

  it('uses the first tranche with a non-null ownershipShare / truthy propertyValue', async () => {
    await db.insert(schema.mortgage).values([
      { tranche: 1, principal: 100000, interestRate: 0.01, startDate: '2020-01-01', propertyValue: null, ownershipShare: null },
      { tranche: 2, principal: 100000, interestRate: 0.01, startDate: '2020-01-01', propertyValue: 600000, ownershipShare: 0.25 },
      { tranche: 3, principal: 100000, interestRate: 0.01, startDate: '2020-01-01', propertyValue: 999999, ownershipShare: 1 },
    ]);
    const nw = await calculateNetWorth();
    expect(nw).toMatchObject({ propertyValueTotal: 600000, ownershipShare: 0.25, mortgageOutstanding: 300000, propertyEquity: 75000 });
  });

  it('defaults to zero property and share 1 with no mortgage rows', async () => {
    const nw = await calculateNetWorth();
    expect(nw).toMatchObject({ propertyEquity: 0, propertyValueTotal: 0, ownershipShare: 1, mortgageOutstanding: 0, netWorth: 0 });
  });

  it('takes the latest snapshot per holding source independently', async () => {
    await db.insert(schema.holdings).values([
      { securityName: 'Saxo Old', currency: 'CHF', valuationChf: 100, snapshotDate: '2026-01-01' },
      { securityName: 'Saxo New', currency: 'CHF', valuationChf: 200, snapshotDate: '2026-02-01' },
      { securityName: 'Yuh Thing', currency: 'CHF', valuationChf: 50, snapshotDate: '2026-01-15' },
    ]);
    // Saxo 2026-02-01 (200) + Yuh 2026-01-15 (50); the older Saxo snapshot is dropped.
    expect((await calculateNetWorth()).investmentsChf).toBe(250);
  });
});

describe('holding source bucketing: calculateNetWorth vs getPortfolioOverview', () => {
  it('both use the same rows, so the totals agree', async () => {
    await db.insert(schema.holdings).values([
      { securityName: 'Alpha ETF', currency: 'CHF', valuationChf: 1000, snapshotDate: '2026-06-01' },
      { securityName: 'viac lowercase fund', currency: 'CHF', valuationChf: 700, snapshotDate: '2026-05-01' },
    ]);
    expect((await calculateNetWorth()).investmentsChf).toBe(1000);
    expect((await getPortfolioOverview()).byClass.stocks).toBe(1000);
  });
});

describe('a fully sold portfolio', () => {
  it('stops counting once a later statement shows no positions', async () => {
    await db.insert(schema.holdings).values([
      { securityName: 'Saxo Widget Corp', currency: 'CHF', valuationChf: 3000, snapshotDate: '2026-05-01' },
      { securityName: 'Alpha ETF', currency: 'CHF', valuationChf: 1000, snapshotDate: '2026-05-01' },
      emptySnapshotRow('Saxo', '2026-06-01'),
    ]);
    expect((await calculateNetWorth()).investmentsChf).toBe(1000);
    const ov = await getPortfolioOverview();
    expect(ov.items.filter((i) => i.assetClass === 'stocks').map((i) => i.name)).toEqual(['Alpha ETF']);
  });
});

describe('getNetWorthProjection', () => {
  async function seedProjection() {
    await db.insert(schema.accounts).values({ name: 'Personal', source: 'yuh', currency: 'CHF', currentBalance: 10000 });
    await db.insert(schema.holdings).values({ securityName: 'Alpha ETF', currency: 'CHF', valuationChf: 100000, snapshotDate: '2026-06-01' });
    await db.insert(schema.pillar3a).values([
      { provider: 'Frankly', currentBalance: 20000 },
      { provider: 'Partner', currentBalance: 99999, isExcluded: true },
    ]);
    await db.insert(schema.mortgage).values([
      { tranche: 1, principal: 400000, interestRate: 0.015, startDate: '2020-01-01', propertyValue: 1_000_000, ownershipShare: 0.5 },
      { tranche: 2, principal: 20000, interestRate: 0.015, startDate: '2020-01-01', ownershipShare: 0.5 },
    ]);
  }

  it('compounds investments and 3a, grows property, and holds the (indirectly amortised) mortgage flat', async () => {
    await seedProjection();
    const points = await getNetWorthProjection({ years: 3, investmentReturn: 10, propertyGrowth: 2, inflationRate: 1 });
    expect(points.map((p) => p.year)).toEqual([2026, 2027, 2028, 2029]);

    const expected = [
      // Equity = (property value growing 2%/yr − 420,000 principal) × 50%.
      { investments: 100000, pillar3a: 20000, propertyEquity: 290000, mortgageOutstanding: 210000, totalAssets: 420000 },
      { investments: 110000, pillar3a: 29983.8, propertyEquity: 300000, mortgageOutstanding: 210000, totalAssets: 449983.8 },
      { investments: 121000, pillar3a: 40965.98, propertyEquity: 310200, mortgageOutstanding: 210000, totalAssets: 482165.98 },
      { investments: 133100, pillar3a: 53046.378, propertyEquity: 320604, mortgageOutstanding: 210000, totalAssets: 516750.378 },
    ];
    points.forEach((p, i) => {
      const e = expected[i]!;
      expect(p.bankAccounts).toBe(10000); // cash is held flat
      expect(p.crypto).toBe(0);
      expect(p.totalLiabilities).toBe(0);
      expect(p.investments).toBeCloseTo(e.investments, 6);
      // 3a: (balance + 1 active account × 7,258) × 1.10 each year; excluded account ignored
      expect(p.pillar3a).toBeCloseTo(e.pillar3a, 6);
      expect(p.propertyEquity).toBeCloseTo(e.propertyEquity, 6);
      expect(p.mortgageOutstanding).toBeCloseTo(e.mortgageOutstanding, 6);
      expect(p.totalAssets).toBeCloseTo(e.totalAssets, 6);
      expect(p.netWorth).toBeCloseTo(e.totalAssets, 6);
    });
  });

  it('allows one yearly 3a contribution per person, however many accounts it is split over', async () => {
    await seedProjection();
    await db.insert(schema.pillar3a).values({ provider: 'Second', currentBalance: 0 });
    const points = await getNetWorthProjection({ years: 1, investmentReturn: 0, propertyGrowth: 0, inflationRate: 0 });
    expect(points[1]!.pillar3a).toBeCloseTo(27258, 6);
  });

  it('counts a 3a contribution once: as 3a growth, not also as mortgage reduction', async () => {
    // Indirect amortisation: the 3a is pledged, the debt is unchanged until payout.
    await seedProjection();
    const [y0, y1] = await getNetWorthProjection({ years: 1, investmentReturn: 0, propertyGrowth: 0, inflationRate: 0 });
    expect(y1!.pillar3a - y0!.pillar3a).toBe(7258);
    expect(y1!.propertyEquity - y0!.propertyEquity).toBe(0);
  });

  it('ignores inflationRate entirely', async () => {
    await seedProjection();
    const a = await getNetWorthProjection({ years: 2, investmentReturn: 5, propertyGrowth: 1, inflationRate: 0 });
    const b = await getNetWorthProjection({ years: 2, investmentReturn: 5, propertyGrowth: 1, inflationRate: 50 });
    expect(b).toEqual(a);
  });

  it('with no mortgage, outstanding falls back to the (zero) current summary', async () => {
    await db.insert(schema.accounts).values({ name: 'Personal', source: 'yuh', currency: 'CHF', currentBalance: 1000 });
    const points = await getNetWorthProjection({ years: 1, investmentReturn: 5, propertyGrowth: 1, inflationRate: 0 });
    expect(points).toHaveLength(2);
    expect(points.every((p) => p.mortgageOutstanding === 0 && p.propertyEquity === 0 && p.netWorth === 1000)).toBe(true);
  });
});

describe('takeSnapshot / getNetWorthAttribution', () => {
  it('takeSnapshot stores your equity share in propertyValue and your mortgage share in mortgageOutstanding', async () => {
    await seedMain();
    const row = await takeSnapshot();
    expect(row).toMatchObject({
      date: '2026-06-15',
      propertyValue: 200000,
      mortgageOutstanding: 300000,
      creditCardBalance: 1200,
      netWorth: 247450,
    });
  });

  it('returns zero change and no components with fewer than two snapshots', async () => {
    expect(await getNetWorthAttribution()).toEqual({ current: null, previous: null, totalChange: 0, components: [] });
    await db.insert(schema.netWorthSnapshots).values({ date: '2026-06-01', netWorth: 100 });
    const one = await getNetWorthAttribution();
    expect(one.current).toMatchObject({ date: '2026-06-01' });
    expect(one).toMatchObject({ previous: null, totalChange: 0, components: [] });
  });

  it('diffs the two latest snapshots, negates the card liability, rounds to cents and sorts by |change|', async () => {
    await db.insert(schema.netWorthSnapshots).values([
      { date: '2026-04-01', netWorth: 1, bankAccountsChf: 1 },
      { date: '2026-05-01', bankAccountsChf: 10000, investmentsChf: 50000, cryptoChf: 3000, pillar3aChf: 20000, propertyValue: 200000, creditCardBalance: 500, netWorth: 282500 },
      { date: '2026-06-01', bankAccountsChf: 9000.111, investmentsChf: 55000, cryptoChf: null, pillar3aChf: 20000, propertyValue: 201000, creditCardBalance: 800, netWorth: 284200.115 },
    ]);
    const attr = await getNetWorthAttribution();
    expect(attr.current!.date).toBe('2026-06-01');
    expect(attr.previous!.date).toBe('2026-05-01');
    // 1700.115 rounds *down* to 1700.11 — binary float, Math.round(x*100)/100.
    expect(attr.totalChange).toBe(1700.11);
    expect(attr.components.map((c) => [c.key, c.change])).toEqual([
      ['investmentsChf', 5000],
      ['cryptoChf', -3000],
      ['propertyValue', 1000],
      ['bankAccountsChf', -999.89],
      ['creditCardBalance', -300],
      ['pillar3aChf', 0],
    ]);
    expect(attr.components.find((c) => c.key === 'creditCardBalance')).toMatchObject({ current: -800, previous: -500 });
  });
});

describe('getPortfolioOverview', () => {
  it('lists every asset/liability line and totals by class', async () => {
    await seedMain();
    const ov = await getPortfolioOverview();

    expect(ov.byClass).toEqual({
      cash: 15450,
      stocks: 11200,
      crypto: 2000,
      pension: 20000,
      property: 500000, // gross property × share — mortgage is listed separately
      liabilities: -301200, // card 1,200 + mortgage (500k + 100k) × 0.5
    });
    expect(ov.totalAssets).toBe(548650);
    expect(ov.totalLiabilities).toBe(301200);
    expect(ov.netWorth).toBe(247450);
    expect(ov.netWorth).toBe((await calculateNetWorth()).netWorth);
    expect(ov.generatedAt).toBe('2026-06-15T10:00:00.000Z');

    // Sorted by |valueChf| descending
    const abs = ov.items.map((i) => Math.abs(i.valueChf));
    expect(abs).toEqual([...abs].sort((a, b) => b - a));

    const byId = new Map(ov.items.map((i) => [i.id, i]));
    expect(byId.get('account-2')).toMatchObject({ assetClass: 'cash', detail: '50% of joint', valueOriginal: 8000, valueChf: 4000 });
    expect(byId.get('account-1')).toMatchObject({ asOf: '2026-06-10', detail: null });
    expect(byId.get('account-3')).toMatchObject({ currency: 'EUR', valueOriginal: 1000, valueChf: 950 });
    expect(byId.get('account-4')).toMatchObject({ currency: 'GBP', valueChf: 500 }); // FX failed → face value
    expect(byId.get('account-5')).toMatchObject({ valueChf: 0, valueOriginal: null, note: 'No balance recorded' });
    expect(byId.get('account-6')).toMatchObject({ assetClass: 'liabilities', valueChf: -1200 });

    const stocks = ov.items.filter((i) => i.assetClass === 'stocks');
    expect(stocks.map((s) => [s.name, s.source, s.valueChf, s.asOf]).sort()).toEqual([
      ['Alpha ETF', 'Yuh', 1100, '2026-06-01'],
      ['Beta ETF', 'Yuh', 2100, '2026-06-01'],
      ['Gamma Fund', 'Yuh', 0, '2026-06-01'],
      ['Global', 'VIAC', 5000, '2026-04-01'],
      ['Widget Corp', 'Saxo', 3000, '2026-06-10'],
    ]);
    expect(stocks.find((s) => s.name === 'Alpha ETF')!.valueOriginal).toBe(1100);

    const crypto = ov.items.filter((i) => i.assetClass === 'crypto');
    expect(crypto.map((c) => [c.name, c.source, c.valueChf, c.detail]).sort()).toEqual([
      ['0xcccc…3333', '0xcccc…3333', 500, 'Wallet total'],
      ['DAI', 'Main', -100, 'Dai · eth · Aave V3 · borrowed'],
      ['ETH', 'Main', 1000, 'Ether · eth'],
      ['USDC', 'Main', 600, 'USD Coin · eth · Aave V3 · deposited'],
    ]);

    expect(ov.items.filter((i) => i.assetClass === 'pension').map((p) => [p.name, p.valueChf])).toEqual(
      expect.arrayContaining([['Pillar 3a — Frankly', 20000], ['Pillar 3a — Dormant', 0]]),
    );
    expect(ov.items.some((i) => i.name.includes('PartnerBank'))).toBe(false);

    expect(byId.get('property')).toMatchObject({ valueOriginal: 1_000_000, valueChf: 500000, detail: '50% share' });
    expect(byId.get('mortgage-1')).toMatchObject({
      name: 'Mortgage tranche 1',
      valueOriginal: -500000,
      valueChf: -250000,
      detail: '50% share · 1.50% · fixed to 2030-01-01',
    });
    expect(byId.get('mortgage-2')).toMatchObject({ valueChf: -50000, detail: '50% share · 1.25%' });
  });

  it('shows an overpaid card as money in your favour, as calculateNetWorth does', async () => {
    await db.insert(schema.accounts).values({ name: 'Card', source: 'swisscard', currency: 'CHF', currentBalance: 300 });
    expect((await getPortfolioOverview()).netWorth).toBe(300);
    expect((await calculateNetWorth()).netWorth).toBe(300);
  });

  it('does not clamp underwater property, unlike calculateNetWorth', async () => {
    await db.insert(schema.mortgage).values({ tranche: 1, principal: 900000, interestRate: 0.01, startDate: '2020-01-01', propertyValue: 800000, ownershipShare: 0.5 });
    const ov = await getPortfolioOverview();
    expect(ov.netWorth).toBe(-50000);
    expect((await calculateNetWorth()).netWorth).toBe(0);
  });

  it('crypto uses position values when present, so it can diverge from the wallet total used by calculateNetWorth', async () => {
    const [w] = await db.insert(schema.cryptoWallets).values({ address: '0xdddd000000000000000000000000000000004444', label: 'Stale', totalValueChf: 1500 }).returning();
    await db.insert(schema.cryptoPositions).values({ walletId: w!.id, name: 'Ether', symbol: 'ETH', quantity: 1, valueChf: 1400, positionType: 'wallet', syncedAt: '2026-06-14' });
    expect((await getPortfolioOverview()).byClass.crypto).toBe(1400);
    expect((await calculateNetWorth()).cryptoChf).toBe(1500);
  });
});
