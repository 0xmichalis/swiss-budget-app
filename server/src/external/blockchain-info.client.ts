import axios from 'axios';
import { z } from 'zod';

const ORIGIN = 'https://blockchain.info';
/** The largest response, for one full batch of addresses, is about 25 KB. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** blockchain.info accepted 250 addresses in one URL and answered HTTP 414 for 400. */
export const MAX_BATCH = 160;

const balancesSchema = z.record(
  z.string(),
  z.object({ final_balance: z.number().int().nonnegative(), n_tx: z.number().int().nonnegative() }),
);
const tickerSchema = z.object({ CHF: z.object({ last: z.number().positive() }) });

async function get<T>(url: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
  let data: unknown;
  try {
    ({ data } = await axios.get(url, { signal, maxRedirects: 0, maxContentLength: MAX_RESPONSE_BYTES }));
  } catch (err) {
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;
    // eslint-disable-next-line preserve-caught-error -- the original error contains the wallet's addresses.
    throw new Error(status ? `blockchain.info returned HTTP ${status}` : 'blockchain.info request failed');
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error('Unexpected blockchain.info response');
  return parsed.data;
}

export interface AddressBalance {
  sats: number;
  used: boolean;
}

/** Balance of each address, in the order given. */
export async function getBalances(addresses: string[], signal: AbortSignal): Promise<AddressBalance[]> {
  if (addresses.length > MAX_BATCH) throw new Error('Too many Bitcoin addresses in one request');
  const query = new URLSearchParams({ active: addresses.join('|') });
  const balances = await get(`${ORIGIN}/balance?${query}`, balancesSchema, signal);
  return addresses.map((address) => {
    const balance = balances[address];
    // Treating a missing address as empty would understate the wallet.
    if (!balance) throw new Error('Incomplete blockchain.info response');
    return { sats: balance.final_balance, used: balance.n_tx > 0 };
  });
}

export async function getBitcoinPriceChf(signal: AbortSignal): Promise<number> {
  return (await get(`${ORIGIN}/ticker`, tickerSchema, signal)).CHF.last;
}
