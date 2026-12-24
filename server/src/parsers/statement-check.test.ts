import { describe, expect, it } from 'vitest';
import { checkStatement, looksLikeRow } from './statement-check.js';

const rows = (...values: (number | null)[]) => values.map((valuationChf) => ({ valuationChf }));
const unread = [{ line: 7, message: 'Unable to parse row' }];

describe('checkStatement', () => {
  it('allows one Rappen of rounding per row and one for the total, in both directions', () => {
    const complete = (statedChf: number) => checkStatement(rows(100, 200), { statedChf, skippedChf: 0 }, []).complete;
    expect(complete(300.03)).toBe(true);
    expect(complete(299.97)).toBe(true);
    expect(complete(300.04)).toBe(false);
    expect(complete(299.96)).toBe(false);
  });

  it('adds up amounts that floating point cannot represent', () => {
    const check = checkStatement(rows(0.1, 0.2), { statedChf: 0.3, skippedChf: 0 }, []);
    expect(check).toEqual({ complete: true, statedChf: 0.3, readChf: 0.3, skippedChf: 0, differenceChf: 0 });
  });

  it('counts rows left out on purpose', () => {
    expect(checkStatement(rows(900), { statedChf: 1000, skippedChf: 100 }, [])).toMatchObject({ complete: true, differenceChf: 0 });
  });

  it.each([null, NaN])('treats a row valued %s as missing its value', (value) => {
    expect(checkStatement(rows(100, value), { statedChf: 300, skippedChf: 0 }, [])).toMatchObject({
      complete: false,
      readChf: 100,
      differenceChf: 200,
    });
  });

  it('trusts a matching total over a line that only looked like a row', () => {
    expect(checkStatement(rows(100), { statedChf: 100, skippedChf: 0 }, unread).complete).toBe(true);
  });

  it('relies on unread rows when there is no total', () => {
    expect(checkStatement(rows(100), undefined, [])).toMatchObject({ complete: true, statedChf: null, differenceChf: null });
    expect(checkStatement(rows(100), undefined, unread).complete).toBe(false);
  });
});

describe('looksLikeRow', () => {
  it.each([
    ["50.0000Fund KKYG01719114280.00090.00002.01.202617'000.0056.67", true],
    ["Total shares13'000.0050.39", false],
    ['Period 01.11.2026 to 30.11.2026', false],
    ['100.0000Fund whose name wraps onto', false],
    ['SecurityISINQuantityPrice', false],
    ['', false],
  ])('%j is %s', (line, expected) => {
    expect(looksLikeRow(line)).toBe(expected);
  });
});
