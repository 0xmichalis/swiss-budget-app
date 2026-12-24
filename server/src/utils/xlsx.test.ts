import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readXlsxSheet } from './xlsx.js';

// Build the ZIP records in memory so tests only use invented statement data.
function zip(parts: Record<string, string>, compressed = false): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, xml] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const data = Buffer.from(xml);
    const stored = compressed ? deflateRawSync(data, { level: 1 }) : data;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(compressed ? 8 : 0, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(stored.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    files.push(header, name, stored);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += header.length + name.length + stored.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, central, end]);
}

const workbook = '<sheet name="Renamed"/>';
const parts = (sheet: string) => ({ 'xl/workbook.xml': workbook, 'xl/worksheets/sheet1.xml': sheet });
const read = (file: Buffer) => readXlsxSheet(file, /all transactions/i);

describe('statement workbook limits', () => {
  it('only reads the selected worksheet, with shared strings and sparse columns', () => {
    const file = zip({
      'xl/workbook.xml': '<sheet name="Summary"/><sheet name="All Transactions" r:id="r2"/>',
      'xl/_rels/workbook.xml.rels': '<Relationship Id="r2" Target="worksheets/data.xml"/>',
      'xl/sharedStrings.xml': '<si><t>Merchant</t></si>',
      'xl/worksheets/sheet1.xml': '<row><c r="BM1"><v>1</v></c></row>',
      'xl/worksheets/data.xml': '<row><c t="s"><v>0</v></c><c r="C1"><v>10</v></c></row>',
    }, true);
    expect(read(file)).toEqual([['Merchant', null, '10']]);
  });

  it('counts unused entries without extracting them', () => {
    const extra = Object.fromEntries(Array.from({ length: 254 }, (_, i) => [`notes/${i}`, 'unused']));
    const files = { ...parts('<row></row>'), ...extra };
    expect(read(zip(files))).toEqual([[]]);
    expect(() => read(zip({ ...files, extra: '' }))).toThrow(/archive entries/);
  });

  it('charges actual inflated bytes against the remaining workbook budget', () => {
    const sheet = '<row></row>'.padEnd(32 * 1024 * 1024 - workbook.length);
    expect(read(zip(parts(sheet), true))).toEqual([[]]);
    expect(() => read(zip(parts(sheet + ' '), true))).toThrow(/larger than|too large/i);
  });

  it('accepts 20,000 rows and rejects the next row', () => {
    const rows = '<row></row>'.repeat(20_000);
    expect(read(zip(parts(rows)))).toHaveLength(20_000);
    expect(() => read(zip(parts(rows + '<row></row>')))).toThrow(/rows/);
  });

  it('bounds explicit and implicit columns before padding gaps', () => {
    const readRow = (cells: string) => read(zip(parts(`<row>${cells}</row>`)));
    expect(readRow('<c r="BL1"/>')[0]).toHaveLength(64);
    expect(() => readRow('<c r="BM1"/>')).toThrow(/columns/);
    expect(() => readRow('<c/>'.repeat(65))).toThrow(/columns/);
  });
});
