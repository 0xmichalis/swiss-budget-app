import { describe, expect, it, vi } from 'vitest';

const pdfText = vi.hoisted(() => ({ value: '' }));
vi.mock('pdf-parse', () => ({ default: async () => ({ text: pdfText.value }) }));

import { SAXO_REPORT_2026, SAXO_STATEMENT, VIAC_STATEMENT, YUH_STATEMENT } from '../test-utils/statements.js';
import { parseSaxoPdf } from './saxo-pdf.js';
import type { ParseResult } from './types.js';
import { parseViacPdf } from './viac-pdf.js';
import { parseYuhPdf, type YuhHolding } from './yuh-pdf.js';

async function parse(parser: (buffer: Buffer) => Promise<ParseResult>, text: string) {
  pdfText.value = text;
  const { errors, rowsTotal, ...rest } = await parser(Buffer.from(''));
  const values = (rest as unknown as { holdings: YuhHolding[] }).holdings.map((h) => h.valuationChf);
  return { values, rowsTotal, unread: errors.map((e) => e.message) };
}

describe('Yuh portfolio PDF', () => {
  it('reads every row and counts the SWQ row it leaves out', async () => {
    expect(await parse(parseYuhPdf, YUH_STATEMENT)).toEqual({
      values: [10000, 1900, 800, 13000],
      rowsTotal: { statedChf: 25800, skippedChf: 100 },
      unread: [],
    });
  });

  it('reports a row whose ISIN it does not recognise', async () => {
    const row = "50.0000Fund KKYG01719114280.00090.00002.01.202617'000.0039.72";
    const result = await parse(parseYuhPdf, YUH_STATEMENT.replace('Shares in CHF', `Shares in CHF\n${row}`));
    expect(result.values).toEqual([10000, 1900, 800, 13000]);
    expect(result.unread).toEqual([`Unable to parse Yuh holding row: ${row}`]);
  });

  // Rate decimals vary, so the value can only be found by checking amount × rate
  it.each([
    ['SWQPosition inSWQ5000.00.0234567117.280.39', 117.28],
    ['SWQPosition inSWQ5000.00.023456117.280.39', 117.28],
    ['SWQPosition inSWQ5000.00.02345117.250.39', 117.25],
    ["SWQPosition inSWQ1'234'567.80.020000024'691.360.39", 24691.36],
    ['SWQPosition inSWQ50.00.0200001.000', 1],
  ])('reads the value of %s', async (row, value) => {
    const text = YUH_STATEMENT.replace('SWQPosition inSWQ5000.00.0200000100.000.39', row);
    expect(await parse(parseYuhPdf, text)).toMatchObject({ rowsTotal: { skippedChf: value }, unread: [] });
  });

  it('reports an SWQ row whose value does not follow from amount and rate', async () => {
    const row = 'SWQPosition inSWQ5000.00.0200000999.000.39';
    const text = YUH_STATEMENT.replace('SWQPosition inSWQ5000.00.0200000100.000.39', row);
    expect(await parse(parseYuhPdf, text)).toMatchObject({
      rowsTotal: { skippedChf: 0 },
      unread: [`Unable to parse Yuh holding row: ${row}`],
    });
  });

  it('does not take a section subtotal for the statement total', async () => {
    const text = YUH_STATEMENT.replace("Total assets in CHF 25'800.00", "Total cash 12'700.00 CHF");
    expect((await parse(parseYuhPdf, text)).rowsTotal).toBeUndefined();
  });
});

describe('VIAC portfolio PDF', () => {
  it('reads every row and the balance they add up to', async () => {
    expect(await parse(parseViacPdf, VIAC_STATEMENT)).toEqual({
      values: [500, 324],
      rowsTotal: { statedChf: 824, skippedChf: 0 },
      unread: [],
    });
  });

  it.each([
    ['an unknown ISIN', 'Equity', 'GlobalUSD2.00Fund WorldIE00B4L5Y98350.0060.0020.00%10.00%120.00'],
    ['an unknown cash account', 'Liquidity', 'Transfer AccountCHF120.000.00%Interest10.00%120.00'],
    ['no asset class above it', 'in CHF', 'GlobalCHF2.00Bond FundCH000000000050.0060.0020.00%10.00%120.00'],
  ])('reports a row with %s', async (_case, after, row) => {
    const result = await parse(parseViacPdf, VIAC_STATEMENT.replace(`\n${after}\n`, `\n${after}\n${row}\n`));
    expect(result.values).toEqual([500, 324]);
    expect(result.unread).toEqual([`Unable to parse VIAC holding row: ${row}`]);
  });

  it('has no total when the balance row is missing', async () => {
    const text = VIAC_STATEMENT.replace(/^Total.*\n/m, '');
    expect((await parse(parseViacPdf, text)).rowsTotal).toBeUndefined();
  });
});

describe('Saxo portfolio PDF', () => {
  it('compares positions with the positions total, not the account value with cash', async () => {
    expect(await parse(parseSaxoPdf, SAXO_STATEMENT)).toEqual({
      values: [10800],
      rowsTotal: { statedChf: 10800, skippedChf: 0 },
      unread: [],
    });
  });

  it('has no total for the redesigned report, whose grand total may include cash', async () => {
    expect(await parse(parseSaxoPdf, SAXO_REPORT_2026)).toEqual({ values: [88], rowsTotal: undefined, unread: [] });
  });

  it('reports a row of the redesigned report in an unknown currency', async () => {
    const row = 'SEK100.08000100.00000110.0000010.00%80.00880.0050.00%';
    const text = SAXO_REPORT_2026.replace('Stocks\n', `Stocks\nExampleAB\n(ISIN:SE0000000000)\n${row}\n`);
    expect(await parse(parseSaxoPdf, text)).toMatchObject({ values: [88], unread: [`Unable to parse Saxo holding row: ${row}`] });
  });
});
