import { describe, expect, it } from 'vitest';
import { csvCell } from './csv';

describe('spreadsheet exports', () => {
  it.each(['=1+1', '+1', '-1', '@name', '\tname', '\rname'])('protects text starting with %j', (text) => {
    expect(csvCell(text)).toContain("'" + text);
  });

  it('quotes CSV delimiters and leaves numbers and empty cells intact', () => {
    expect(csvCell('A, "B"\nC')).toBe('"A, ""B""\nC"');
    expect(csvCell(-12.5)).toBe('-12.5');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });
});
