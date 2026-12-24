/**
 * ether.fi Cash — transaction history (.xlsx until Oct 2026, .csv since).
 *
 * A crypto-funded Visa card. The export is a single flat table mixing two very
 * different kinds of row, and conflating them is the main hazard:
 *
 *   card_spend / card_refund   real merchant activity — this is spending
 *   membership_purchase        the ether.fi membership fee — also spending
 *   topup, chf_onramp,         moving crypto or fiat onto the card's balance
 *     due_on_ramp
 *   completed_withdrawal       moving funds back out to the user's wallet
 *   liquid_deposit             moving funds into the ether.fi Liquid vault
 *   swap                       converting one token to another
 *   cashback_claim             claiming cashback already earned on card rows
 *
 * Everything below the first two never leaves the user's own funds, so it is typed
 * `transfer` and categorised as Internal Transfer. Any type not listed is treated the
 * same way: an unknown row must never silently become spending. Importing them as spending
 * would roughly triple the apparent outgoings — the export's own
 * "Total Amount (USD)" header sums all four and is not a spending figure.
 *
 * Sign convention is inverted relative to ours: a positive `amount` is money
 * leaving the card. Refunds arrive already negative.
 *
 * Settlement is always USD; `original amount` / `original currency` carry the
 * merchant's local amount, which we keep as the foreign-currency pair.
 */
import type { ParseResult } from './types.js';
import type { ParsedTransaction, ParseError } from '../types/index.js';
import Papa from 'papaparse';
import { readXlsxSheet } from '../utils/xlsx.js';

/** Row kinds that represent money actually leaving or returning to the user. */
const SPEND_TYPES = new Set(['card_spend', 'card_refund']);

/** Paid from the card balance to ether.fi itself. Real cost, but not a card row. */
const MEMBERSHIP_TYPE = 'membership_purchase';

/**
 * Card rows carry a status; only cleared ones happened. A declined or
 * cancelled authorisation never moved money and must not reach the ledger.
 */
const NON_EVENT_STATUSES = new Set(['DECLINED', 'CANCELLED', 'REVERSED', 'FAILED']);

/**
 * Map ether.fi's MCC description to an internal category. Mirrors the
 * Swisscard mapping — same MCC vocabulary, so the two cards categorise
 * consistently. Returns undefined to let the AI categoriser decide.
 */
function mapMerchantCategory(mcc: string): { category: string; confidence: number } | undefined {
  const lower = mcc.toLowerCase();
  if (
    lower.includes('grocery') ||
    lower.includes('supermarket') ||
    lower.includes('food store') ||
    lower.includes('miscellaneous food')
  ) {
    return { category: 'Groceries', confidence: 0.9 };
  }
  if (
    lower.includes('restaurant') ||
    lower.includes('eating place') ||
    lower.includes('dining') ||
    lower.includes('fast food') ||
    lower.includes('bar') ||
    lower.includes('caterer') ||
    lower.includes('bakery')
  ) {
    return { category: 'Dining Out', confidence: 0.9 };
  }
  if (
    lower.includes('taxi') ||
    lower.includes('limousine') ||
    lower.includes('parking') ||
    lower.includes('car rental') ||
    lower.includes('automobile rental') ||
    lower.includes('fuel') ||
    lower.includes('service station') ||
    lower.includes('transportation') ||
    lower.includes('transit')
  ) {
    return { category: 'Transport', confidence: 0.85 };
  }
  if (
    lower.includes('lodging') ||
    lower.includes('hotel') ||
    lower.includes('air carrier') ||
    lower.includes('airline') ||
    lower.includes('travel') ||
    lower.includes('cruise') ||
    lower.includes('duty free')
  ) {
    return { category: 'Travel', confidence: 0.85 };
  }
  if (
    lower.includes('pharmac') ||
    lower.includes('drug store') ||
    lower.includes('health') ||
    lower.includes('medical') ||
    lower.includes('doctor') ||
    lower.includes('dental') ||
    lower.includes('beauty') ||
    lower.includes('barber')
  ) {
    return { category: 'Health & Beauty', confidence: 0.85 };
  }
  if (
    lower.includes('computer network') ||
    lower.includes('information services') ||
    lower.includes('digital goods') ||
    lower.includes('software') ||
    lower.includes('telecommunication') ||
    lower.includes('cable') ||
    lower.includes('subscription')
  ) {
    return { category: 'Subscriptions', confidence: 0.8 };
  }
  if (
    lower.includes('entertainment') ||
    lower.includes('cinema') ||
    lower.includes('motion picture') ||
    lower.includes('theatrical') ||
    lower.includes('amusement') ||
    lower.includes('recreation') ||
    lower.includes('sporting')
  ) {
    return { category: 'Entertainment', confidence: 0.85 };
  }
  if (
    lower.includes('clothing') ||
    lower.includes('apparel') ||
    lower.includes('shoe') ||
    lower.includes('electronics') ||
    lower.includes('book') ||
    lower.includes('jewelry') ||
    lower.includes('department store') ||
    lower.includes('gift')
  ) {
    return { category: 'Shopping', confidence: 0.85 };
  }
  return undefined;
}

/** "2026-07-24 08:52:17 UTC" → "2026-07-24". */
function parseTimestamp(raw: string): string | null {
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function toNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw.replace(/[',]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Merchant strings are space-padded to a fixed width in the export. */
function clean(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

export interface EtherfiParseResult extends ParseResult {
  /** Rows deliberately not imported, so the caller can report rather than hide them. */
  skipped: {
    declined: number;
    cancelled: number;
  };
  /** Cashback earned over the file's period, in USD. Reported, not imported. */
  cashbackUsd: number;
  /** Card rows still pending at export time. Imported at the authorised amount. */
  pending: number;
}

type Cell = string | null | undefined;

/** ether.fi exports: a zip container (xlsx) through Oct 2026, plain CSV afterwards. */
export function parseEtherfi(buffer: Buffer): EtherfiParseResult {
  const isZip = buffer.length > 1 && buffer[0] === 0x50 && buffer[1] === 0x4b; // "PK"
  return isZip ? parseEtherfiXlsx(buffer) : parseEtherfiCsv(buffer.toString('utf-8'));
}

export function parseEtherfiCsv(content: string): EtherfiParseResult {
  const parsed = Papa.parse<string[]>(content.replace(/^\uFEFF/, ''), { skipEmptyLines: true });
  return parseEtherfiRows(parsed.data);
}

export function parseEtherfiXlsx(buffer: Buffer): EtherfiParseResult {
  let rows;
  try {
    // The other sheets re-list subsets of these transactions.
    rows = readXlsxSheet(buffer, /all transactions/i);
  } catch (err) {
    return {
      transactions: [],
      errors: [
        {
          line: 0,
          message: `Could not read the XLSX file: ${err instanceof Error ? err.message : 'unknown error'}`,
        },
      ],
      skipped: { declined: 0, cancelled: 0 },
      cashbackUsd: 0,
      pending: 0,
    };
  }

  return parseEtherfiRows(rows);
}

/** Shared by both containers: the columns are the same, only the wrapping changed. */
function parseEtherfiRows(rows: Cell[][]): EtherfiParseResult {
  const transactions: ParsedTransaction[] = [];
  const errors: ParseError[] = [];
  const skipped = { declined: 0, cancelled: 0 };
  let cashbackUsd = 0;
  let pending = 0;

  // The xlsx sheet opens with a summary block of unpredictable height, so locate the
  // header by content rather than assuming a fixed offset.
  const headerIndex = rows.findIndex(
    (r) => r.some((c) => clean(c).toLowerCase() === 'timestamp') && r.some((c) => clean(c).toLowerCase() === 'type')
  );
  if (headerIndex === -1) {
    return {
      transactions,
      errors: [
        {
          line: 0,
          message:
            'Could not find the header row (expected columns "timestamp" and "type"). Is this an ether.fi transaction history export?',
        },
      ],
      skipped,
      cashbackUsd,
      pending,
    };
  }

  const header = rows[headerIndex]!.map((c) => clean(c).toLowerCase());
  const col = (name: string): number => header.indexOf(name);

  const iTimestamp = col('timestamp');
  const iType = col('type');
  const iDescription = col('description');
  const iStatus = col('status');
  const iAmount = col('amount');
  const iCurrency = col('currency');
  const iCard = col('card');
  const iOrigAmount = col('original amount');
  const iOrigCurrency = col('original currency');
  const iCashback = col('cashback earned');
  const iCategory = col('category');

  for (let r = headerIndex + 1; r < rows.length; r++) {
    const row = rows[r]!;
    const lineNumber = r + 1; // 1-based, matching what a spreadsheet shows

    const timestampRaw = clean(row[iTimestamp]);
    if (!timestampRaw) continue; // trailing blank rows

    const rawType = clean(row[iType]).toLowerCase();
    if (!rawType) {
      errors.push({ line: lineNumber, column: 'type', message: 'Missing transaction type' });
      continue;
    }

    const date = parseTimestamp(timestampRaw);
    if (!date) {
      errors.push({
        line: lineNumber,
        column: 'timestamp',
        message: `Unrecognised timestamp: ${timestampRaw}`,
        value: timestampRaw,
      });
      continue;
    }

    const status = clean(row[iStatus]).toUpperCase();
    if (NON_EVENT_STATUSES.has(status)) {
      if (status === 'DECLINED') skipped.declined += 1;
      else if (status === 'CANCELLED') skipped.cancelled += 1;
      continue; // never moved money
    }

    const isSpendRow = SPEND_TYPES.has(rawType);
    const isMembership = rawType === MEMBERSHIP_TYPE;
    const origCurrencyRaw = clean(row[iOrigCurrency]).toUpperCase();
    const origAmountRaw = toNumber(row[iOrigAmount] ?? null);

    // Fiat on-ramps can arrive without a settled USD amount; the fiat leg is then the amount.
    let rawAmount = toNumber(row[iAmount] ?? null);
    let currency = clean(row[iCurrency]).toUpperCase() || 'USD';
    if (rawAmount === null && !isSpendRow && !isMembership && origAmountRaw !== null && /^[A-Z]{3}$/.test(origCurrencyRaw)) {
      rawAmount = origAmountRaw;
      currency = origCurrencyRaw;
    }
    if (rawAmount === null) {
      errors.push({
        line: lineNumber,
        column: 'amount',
        message: 'Missing or unparseable amount',
        value: clean(row[iAmount]),
      });
      continue;
    }

    // Only card rows earn cashback. A cashback_claim repeats the same money in the same
    // column, so counting it too would double the total.
    const cashback = toNumber(row[iCashback] ?? null);
    if (cashback !== null && isSpendRow) cashbackUsd += cashback;
    if (isSpendRow && status === 'PENDING') pending += 1;

    const description = clean(row[iDescription]) || rawType;
    const mccCategory = clean(row[iCategory]);

    let amount: number;
    let transactionType: string;
    let category: string | undefined;
    let categorySource: string | undefined;
    let categoryConfidence: number | undefined;
    let merchant: string | undefined;

    if (isSpendRow) {
      // Inverted convention: positive means money left the card.
      amount = rawType === 'card_refund' ? Math.abs(rawAmount) : -Math.abs(rawAmount);
      // A refund nets off spending in its category; it is not income.
      transactionType = rawType === 'card_refund' ? 'refund' : 'spending';
      merchant = description;
      const mapped = mccCategory ? mapMerchantCategory(mccCategory) : undefined;
      if (mapped) {
        category = mapped.category;
        categoryConfidence = mapped.confidence;
        categorySource = 'etherfi';
      }
    } else if (isMembership) {
      amount = -Math.abs(rawAmount);
      transactionType = 'spending';
      merchant = 'ether.fi membership';
      category = 'Memberships';
      categoryConfidence = 0.95;
      categorySource = 'etherfi';
    } else {
      // topup / on-ramp / withdrawal / liquid_deposit / swap / cashback_claim — the user's own funds moving between
      // their own places. Typed transfer so spending totals stay honest.
      amount = -Math.abs(rawAmount);
      transactionType = 'transfer';
      category = 'Internal Transfer';
      categoryConfidence = 0.95;
      categorySource = 'etherfi';
    }

    const origCurrency = origCurrencyRaw;
    const origAmount = origAmountRaw;

    const parsed: ParsedTransaction = {
      date,
      description: isSpendRow
        ? description
        : isMembership
          ? 'ether.fi membership'
          : `${rawType.replace(/_/g, ' ')} — ${description}`,
      amount,
      currency,
      transactionType,
      rawType,
    };

    if (merchant) parsed.merchant = merchant;
    if (category) {
      parsed.category = category;
      parsed.categorySource = categorySource;
      parsed.categoryConfidence = categoryConfidence;
    }
    // Only record a foreign pair when it genuinely differs from settlement.
    if (origCurrency && origCurrency !== currency && origAmount !== null) {
      parsed.foreignCurrency = origCurrency;
      parsed.foreignAmount = Math.abs(origAmount);
    }
    const card = clean(row[iCard]);
    if (card) parsed.cardNumber = card;

    transactions.push(parsed);
  }

  return { transactions, errors, skipped, cashbackUsd: Math.round(cashbackUsd * 100) / 100, pending };
}
