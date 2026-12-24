/**
 * Interactive Brokers Flex Web Service replies: the control envelope and the Activity report.
 *
 * A Flex query only emits the sections and fields ticked in Client Portal, so a missing one is a
 * setup mistake, not an empty account. Every such gap is an error: an import built on a partial
 * report would clear positions the user still holds.
 *
 * Fields: https://www.ibkrguides.com/reportingreference/reportguide/open%20positionsfq.htm
 *         https://www.ibkrguides.com/reportingreference/reportguide/cash%20reportfq.htm
 */
import { SaxesParser } from 'saxes';

/** Safe to show to the user: never contains the request or text received from IBKR. */
export class IbkrError extends Error {
  override name = 'IbkrError';
}

export interface FlexPosition {
  symbol: string;
  description: string;
  isin: string | null;
  assetCategory: string;
  currency: string;
  quantity: number;
  markPrice: number;
  value: number;
  costBasisPrice: number | null;
}

export interface FlexReport {
  /** Last day the report covers (YYYY-MM-DD). */
  date: string;
  positions: FlexPosition[];
  /** Ending cash per currency, over all accounts in the report. */
  cash: Map<string, number>;
}

export type FlexReply =
  | { kind: 'accepted'; reference: string }
  | { kind: 'error'; code: string }
  | { kind: 'report'; report: FlexReport };

type Attributes = Record<string, string>;

interface RawStatement {
  attributes: Attributes;
  /** Null when the section is not part of the query. */
  positions: Attributes[] | null;
  cash: Attributes[] | null;
}

export function parseFlexReply(xml: string): FlexReply {
  let root = '';
  let element = '';
  let statementCount: string | undefined;
  const envelope: Record<string, string> = {};
  const statements: RawStatement[] = [];

  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('Unexpected DOCTYPE'); });
  parser.on('opentag', ({ name, attributes }) => {
    root ||= name;
    element = name;
    const current = statements.at(-1);
    if (name === 'FlexStatements') statementCount = attributes.count;
    else if (name === 'FlexStatement') statements.push({ attributes, positions: null, cash: null });
    else if (current && name === 'OpenPositions') current.positions ??= [];
    else if (current && name === 'CashReport') current.cash ??= [];
    else if (name === 'OpenPosition') current?.positions?.push(attributes);
    else if (name === 'CashReportCurrency') current?.cash?.push(attributes);
  });
  parser.on('closetag', () => { element = ''; });
  parser.on('text', (text) => {
    if (root === 'FlexStatementResponse' && element) envelope[element] = (envelope[element] ?? '') + text.trim();
  });
  try {
    // Strict: a truncated or malformed document throws instead of yielding the rows read so far.
    parser.write(xml).close();
  } catch {
    // Parser errors can quote the document, so the original is not attached as the cause.
    throw new IbkrError('IBKR sent a reply that could not be read');
  }

  if (root === 'FlexStatementResponse') return readEnvelope(envelope);
  if (root !== 'FlexQueryResponse') throw new IbkrError('IBKR sent an unexpected reply');
  if (statements.length === 0 || (statementCount !== undefined && Number(statementCount) !== statements.length)) {
    throw new IbkrError('The IBKR report is incomplete: it lacks account statements');
  }
  return { kind: 'report', report: readReport(statements) };
}

function readEnvelope(envelope: Record<string, string>): FlexReply {
  const { Status: status, ReferenceCode: reference = '', ErrorCode: code = '' } = envelope;
  if (status === 'Success' && /^\w{1,64}$/.test(reference)) return { kind: 'accepted', reference };
  if (status !== 'Success' && /^\d{1,5}$/.test(code)) return { kind: 'error', code };
  throw new IbkrError('IBKR sent an unexpected reply');
}

function readReport(statements: RawStatement[]): FlexReport {
  const date = readDate(statements[0]!.attributes, 'toDate');
  const accounts = new Set<string>();
  const positions: FlexPosition[] = [];
  const cash = new Map<string, number>();

  for (const statement of statements) {
    if (readDate(statement.attributes, 'toDate') !== date) {
      throw new IbkrError('The IBKR report covers several end dates. Turn off the daily breakout in the Flex query');
    }
    // Two statements for one account would count its positions and cash twice.
    const account = required(statement.attributes, 'accountId', 'account statement');
    if (accounts.has(account)) throw new IbkrError('The IBKR report lists the same account twice');
    accounts.add(account);

    if (!statement.positions) throw new IbkrError('Add the Open Positions section to the Flex query');
    if (!statement.cash) throw new IbkrError('Add the Cash Report section to the Flex query');
    positions.push(...readPositions(statement.positions, date));
    for (const [currency, amount] of readCash(statement.cash)) {
      cash.set(currency, (cash.get(currency) ?? 0) + amount);
    }
  }
  return { date, positions, cash };
}

function readPositions(rows: Attributes[], date: string): FlexPosition[] {
  const levels = rows.map((row) => required(row, 'levelOfDetail', 'Open Positions').toUpperCase());
  if (levels.some((level) => level !== 'SUMMARY' && level !== 'LOT')) {
    throw new IbkrError('The Open Positions section has an unknown level of detail');
  }
  // Lots repeat the quantity of the summary row they belong to, so only summary rows are read.
  const summaries = rows.filter((_, i) => levels[i] === 'SUMMARY');
  if (rows.length > 0 && summaries.length === 0) {
    throw new IbkrError('Tick Summary in the Open Positions options of the Flex query');
  }

  return summaries.map((row) => {
    if (row.reportDate && readDate(row, 'reportDate') !== date) {
      throw new IbkrError('IBKR positions are not from the last day of the report. Set the query period to Last Business Day');
    }
    const symbol = required(row, 'symbol', 'Open Positions');
    return {
      symbol,
      description: row.description?.trim() || symbol,
      // Blank for instruments without an ISIN, such as options.
      isin: selected(row, 'isin', 'Open Positions') || null,
      assetCategory: required(row, 'assetCategory', 'Open Positions'),
      currency: readCurrency(row, 'Open Positions'),
      quantity: readNumber(row, 'position', 'Open Positions'),
      markPrice: readNumber(row, 'markPrice', 'Open Positions'),
      value: readNumber(row, 'positionValue', 'Open Positions'),
      costBasisPrice: selected(row, 'costBasisPrice', 'Open Positions') === ''
        ? null
        : readNumber(row, 'costBasisPrice', 'Open Positions'),
    };
  });
}

function readCash(rows: Attributes[]): Map<string, number> {
  const cash = new Map<string, number>();
  let total: number | null = null;
  for (const row of rows) {
    const amount = readNumber(row, 'endingCash', 'Cash Report');
    // Totals the other rows in the account's base currency.
    if (row.currency === 'BASE_SUMMARY') {
      total = amount;
      continue;
    }
    const currency = readCurrency(row, 'Cash Report');
    if (cash.has(currency)) throw new IbkrError(`The Cash Report lists ${currency} twice for one account`);
    cash.set(currency, amount);
  }
  // Without the breakout only the total arrives, and its currency is unknown. Zero needs none.
  if (cash.size === 0 && total !== 0) {
    throw new IbkrError('Tick Currency Breakout in the Cash Report options of the Flex query');
  }
  return cash;
}

/** The attribute's value, which may be blank. Absent means the field is not ticked in the query. */
function selected(row: Attributes, field: string, section: string): string {
  const value = row[field];
  if (value === undefined) throw new IbkrError(`The IBKR report lacks the field ${field} (${section})`);
  return value.trim();
}

function required(row: Attributes, field: string, section: string): string {
  const value = selected(row, field, section);
  if (!value) throw new IbkrError(`The IBKR report has a blank ${field} (${section})`);
  return value;
}

function readNumber(row: Attributes, field: string, section: string): number {
  const value = Number(required(row, field, section));
  if (!Number.isFinite(value)) throw new IbkrError(`The IBKR report has an invalid ${field} (${section})`);
  return value;
}

function readCurrency(row: Attributes, section: string): string {
  const currency = required(row, 'currency', section);
  if (!/^[A-Z]{3}$/.test(currency)) throw new IbkrError(`The IBKR report has an invalid currency (${section})`);
  return currency;
}

/** yyyyMMdd or yyyy-MM-dd. Other formats offered by the query settings are ambiguous. */
function readDate(row: Attributes, field: string): string {
  const [, year, month, day] = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(row[field] ?? '') ?? [];
  const date = `${year}-${month}-${day}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new IbkrError(`The IBKR report has no readable ${field}. Set the date format of the Flex query to yyyyMMdd`);
  }
  return date;
}
