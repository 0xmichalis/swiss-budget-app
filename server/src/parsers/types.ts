import type { ParsedTransaction, ParseError } from '../types/index.js';

export interface ParseResult {
  transactions: ParsedTransaction[];
  errors: ParseError[];
  summary?: {
    totalValue?: number;
    performanceMwr?: number;
    absolutePerformance?: number;
  };
  /**
   * The total a broker statement prints for the rows the parser reads, plus the value of any it
   * leaves out on purpose. Absent when no printed total covers exactly those rows.
   */
  rowsTotal?: { statedChf: number; skippedChf: number };
}
