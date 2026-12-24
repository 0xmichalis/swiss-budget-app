/**
 * Text that pdf-parse returns for broker statements, with columns run together.
 * All accounts, holdings and amounts are invented.
 */

/** Cash 12'700 + shares 13'000 + SWQ 100, which is not imported */
export const YUH_STATEMENT = [
  'Portfolio per 30.11.2026',
  "Total assets in CHF 25'800.00",
  'Cash',
  'Account numberNameValueExchange rateValuation CHFWeight',
  "CHF100000001Current Account (CHF)10'000.001.0000010'000.0038.76",
  "EUR100000002Current Account (EUR)2'000.000.950001'900.007.36",
  "USD100000003Current Account (USD)1'000.000.80000800.003.10",
  "Total cash12'700.0049.22",
  'Shares in CHF',
  "100.0000iSh SMI CH CHF DCH0008899764120.000130.00002.01.202613'000.0050.39",
  "Total shares13'000.0050.39",
  'Cryptocurrency',
  'SWQPosition inSWQ5000.00.0200000100.000.39',
  'Total cryptocurrency100.000.39',
].join('\n');

/** Invest account 500 + fund 324 */
export const VIAC_STATEMENT = [
  'Reporting as of 30.11.2026',
  "Total1'000.000.00-17.60%-176.00824.00",
  'Asset classFXQuantityNameISINInitial pricePriceReturnShareShare',
  'in CHF',
  'Liquidity',
  'Invest AccountCHF500.000.00%Interest60.68%500.00',
  'Equity',
  'SwitzerlandCHF3.00VIAC Equity SwitzerlandCH1336969154110.00108.00-1.82%39.32%324.00',
  'Securities overview',
].join('\n');

/** Positions 10,800 + cash 500, which is not read */
export const SAXO_STATEMENT = [
  'Asof30-Nov-2026',
  '12345/001CHF1,000.000.000.000.00500.000.0010,800.0011,300.00',
  'Total-CHF1,000.000.000.000.00500.000.0010,800.0011,300.00',
  'Holdings-Demo(12345/001),CHF',
  'InstrumentSymbolPositionID',
  'ExampleFund',
  '(ISIN:IE00B4L5Y983)',
  'EXMP:xswx1234567890CHF2-Jan-20261001.000090.0000108.000020.00%1,800.0010,800.00',
  'Transactions-Demo',
].join('\n');

/** The redesigned report: one share worth 88, with a grand total that includes more than the positions */
export const SAXO_REPORT_2026 = [
  '01-Nov-2026-30-Nov-2026',
  'ProductUnrealizedP/LMarketValueMarketValue%',
  'Stocks8.0088.0014.97%',
  'Exchangetradedproducts(ETF,ETC,ETN)0.000.000.00%',
  'Cash500.0085.03%',
  'GrandTotal8.00588.00100.00%',
  'Stocks',
  'ExampleHoldingsInc.',
  '(ISIN:US0378331005)',
  'USD10.80000100.00000110.0000010.00%8.0088.0014.97%',
  'Cash',
].join('\n');
