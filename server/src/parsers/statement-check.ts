import type { ParseError } from '../types/index.js';
import type { ParseResult } from './types.js';
import type { YuhHolding } from './yuh-pdf.js';

/** How the rows read from a broker statement compare with the total printed on it. */
export interface StatementCheck {
  /** False when rows are missing or misread, so importing them would store a wrong portfolio. */
  complete: boolean;
  /** Null when the statement has no total that covers the same rows. */
  statedChf: number | null;
  readChf: number;
  /** Value of rows the parser leaves out on purpose. */
  skippedChf: number;
  /** Stated total minus everything accounted for. Null without a stated total. */
  differenceChf: number | null;
}

/** Whole Rappen, so sums and comparisons are exact. */
function toRappen(chf: number | null): number {
  return chf !== null && Number.isFinite(chf) ? Math.round(chf * 100) : 0;
}

export function checkStatement(
  holdings: Pick<YuhHolding, 'valuationChf'>[],
  rowsTotal: ParseResult['rowsTotal'],
  errors: ParseError[],
): StatementCheck {
  const read = holdings.reduce((sum, h) => sum + toRappen(h.valuationChf), 0);
  if (!rowsTotal) {
    return { complete: errors.length === 0, statedChf: null, readChf: read / 100, skippedChf: 0, differenceChf: null };
  }

  const stated = toRappen(rowsTotal.statedChf);
  const skipped = toRappen(rowsTotal.skippedChf);
  const difference = stated - read - skipped;
  // Every row and the total are rounded separately, so allow one Rappen for each. When the
  // total agrees nothing is missing, even if a line looked like a row and could not be read.
  return {
    complete: Math.abs(difference) <= holdings.length + 1,
    statedChf: stated / 100,
    readChf: read / 100,
    skippedChf: skipped / 100,
    differenceChf: difference / 100,
  };
}

/** Whether a line the parser could not read holds a position: at least two amounts, and not a total. */
export function looksLikeRow(line: string): boolean {
  if (/^Total/i.test(line)) return false;
  const amounts = line.replace(/\d{2}\.\d{2}\.\d{4}/g, ' ').match(/\d\.\d{2}/g);
  return amounts !== null && amounts.length >= 2;
}
