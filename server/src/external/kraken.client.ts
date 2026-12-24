import { createHash, createHmac } from 'node:crypto';
import axios from 'axios';
import { z } from 'zod';
import { config } from '../config.js';

const ORIGIN = 'https://api.kraken.com';
const BALANCE_PATH = '/0/private/BalanceEx';
/** One deadline for the whole sync, inside the browser client's 30 s timeout. */
export const KRAKEN_SYNC_TIMEOUT_MS = 25_000;
/** The largest response, the ticker for every pair, is about 0.4 MB. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** The message is safe to log: it never holds request data or Kraken's free text. */
export class KrakenError extends Error {
  constructor(message: string, public credentialsRejected = false) {
    super(message);
    this.name = 'KrakenError';
  }
}

function credentials(): { key: string; secret: string } | null {
  const { KRAKEN_API_KEY: key, KRAKEN_API_SECRET: secret } = config();
  return key && secret ? { key, secret } : null;
}

export function isKrakenConfigured(): boolean {
  return credentials() !== null;
}

/** https://docs.kraken.com/api/docs/guides/spot-rest-auth */
export function signRequest(path: string, nonce: string, body: string, secret: string): string {
  const digest = createHash('sha256').update(nonce + body).digest();
  return createHmac('sha512', Buffer.from(secret, 'base64')).update(path).update(digest).digest('base64');
}

// Kraken rejects a nonce that is not above the previous one for the same key.
let lastNonce = 0;
function nextNonce(): string {
  lastNonce = Math.max(Date.now(), lastNonce + 1);
  return String(lastNonce);
}

const CREDENTIAL_ERRORS = ['EAPI:Invalid key', 'EAPI:Invalid signature', 'EGeneral:Permission denied'];

// A failed request has no result.
const envelope = z.object({ error: z.array(z.string()), result: z.unknown().optional() });

async function request<T>(result: z.ZodType<T>, send: () => Promise<{ data: unknown }>): Promise<T> {
  let data: unknown;
  try {
    ({ data } = await send());
  } catch (err) {
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;
    // Drop the original error: it contains the signed request.
    throw new KrakenError(status ? `Kraken returned HTTP ${status}` : 'Kraken request failed');
  }
  const body = envelope.safeParse(data);
  if (!body.success) throw new KrakenError('Unexpected Kraken response');
  // Kraken reports failures with HTTP 200. Warnings count too: the result may be incomplete.
  const [error] = body.data.error;
  if (error !== undefined) {
    const code = /^[A-Z][A-Za-z]{1,20}:[A-Za-z ]{1,60}/.exec(error)?.[0] ?? 'unknown error';
    throw new KrakenError(`Kraken error ${code}`, CREDENTIAL_ERRORS.some((e) => error.startsWith(e)));
  }
  const parsed = result.safeParse(body.data.result);
  if (!parsed.success) throw new KrakenError('Unexpected Kraken response');
  return parsed.data;
}

const requestOptions = (signal: AbortSignal) =>
  ({ signal, timeout: KRAKEN_SYNC_TIMEOUT_MS, maxRedirects: 0, maxContentLength: MAX_RESPONSE_BYTES });

function getPublic<T>(path: string, result: z.ZodType<T>, signal: AbortSignal): Promise<T> {
  return request(result, () => axios.get(ORIGIN + path, requestOptions(signal)));
}

// Documented as strings, while the documented example shows numbers.
const amount = z.union([z.number(), z.string().trim().min(1)]).pipe(z.coerce.number());
const balancesSchema = z.record(z.string(), z.object({ balance: amount, credit_used: amount.optional() }));

/** Amount held per Kraken asset code, such as XXBT or XBT.F. Orders on hold are included. */
export async function getBalances(signal: AbortSignal): Promise<Map<string, number>> {
  const auth = credentials();
  if (!auth) throw new KrakenError('Kraken API key not configured');
  const nonce = nextNonce();
  const body = new URLSearchParams({ nonce }).toString();
  const result = await request(balancesSchema, () => axios.post(ORIGIN + BALANCE_PATH, body, {
    ...requestOptions(signal),
    headers: {
      'API-Key': auth.key,
      'API-Sign': signRequest(BALANCE_PATH, nonce, body, auth.secret),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  }));
  // Kraken adds credit to the balance and takes off what is used, so used credit is owed.
  return new Map(Object.entries(result).map(([asset, b]) => [asset, b.balance - (b.credit_used ?? 0)]));
}

/** Kraken asset code to its short name: XXBT to XBT, ZEUR to EUR. */
export async function getAssetNames(signal: AbortSignal): Promise<Map<string, string>> {
  const result = await getPublic('/0/public/Assets', z.record(z.string(), z.object({ altname: z.string() })), signal);
  return new Map(Object.entries(result).map(([code, a]) => [code, a.altname]));
}

/** Last traded price of every pair, keyed BASE/QUOTE with display names such as BTC/CHF. */
export async function getPrices(signal: AbortSignal): Promise<Map<string, number>> {
  const ticker = z.record(z.string(), z.object({ c: z.tuple([amount], z.unknown()) }));
  const result = await getPublic('/0/public/Ticker?assetVersion=1', ticker, signal);
  // A pair that has never traded reports a price of zero.
  return new Map(Object.entries(result).map(([pair, t]) => [pair, t.c[0]] as const).filter(([, price]) => price > 0));
}
