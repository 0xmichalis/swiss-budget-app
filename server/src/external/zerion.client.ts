import axios from 'axios';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config.js';

export interface ZerionPortfolio {
  totalValueChf: number;
  change1dChf: number;
  change1dPercent: number;
  distributionByType: {
    wallet: number;
    deposited: number;
    staked: number;
    locked: number;
    borrowed: number;
  };
}

export interface ZerionPosition {
  name: string;
  symbol: string;
  quantity: number;
  valueChf: number | null;
  priceChf: number | null;
  positionType: string;
  iconUrl: string | null;
  chainId: string | null;
  /** DeFi protocol for deposits/loans/rewards, e.g. "Aave V3"; null for plain wallet balances. */
  protocol: string | null;
}

interface ZerionPositionsResponse {
  links?: { next?: string | null };
  data: Array<{
    type: string;
    id: string;
    attributes: {
      position_type: string;
      quantity: {
        float: number;
      };
      value: number | null;
      price: number | null;
      protocol?: string | null;
      fungible_info: {
        name: string;
        symbol: string;
        icon: { url: string | null } | null;
        implementations: Array<{
          chain_id: string;
        }> | null;
      };
    };
    relationships?: { chain?: { data?: { id?: string } } };
  }>;
}

interface ZerionPortfolioResponse {
  data: {
    type: string;
    id: string;
    attributes: {
      positions_distribution_by_type: {
        wallet: number;
        deposited: number;
        borrowed: number;
        locked: number;
        staked: number;
      };
      total: {
        positions: number;
      };
      changes: {
        absolute_1d: number;
        percent_1d: number;
      };
    };
  };
}

// The demo tier allows one request per second. Bound pagination by the
// client's 30 s timeout, leaving about 8 s for latency at twenty pages.
const ORIGIN = 'https://api.zerion.io';
const MAX_PAGES = 20;
const SYNC_TIMEOUT_MS = 30_000;
const MIN_GAP_MS = 1100;
const MAX_RETRIES = 3;
let queue: Promise<unknown> = Promise.resolve();
let lastRequestAt = 0;

function authHeaders(): Record<string, string> {
  const apiKey = config().ZERION_API_KEY;
  if (!apiKey) throw new Error('ZERION_API_KEY not configured');
  return {
    Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`,
    Accept: 'application/json',
  };
}

async function zerionGet<T>(url: URL, signal: AbortSignal): Promise<T> {
  if (url.protocol !== 'https:' || url.origin !== ORIGIN || url.username || url.password) {
    throw new Error('Unexpected Zerion endpoint');
  }
  const run = async (): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const wait = lastRequestAt + MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait, undefined, { signal });
      signal.throwIfAborted();
      lastRequestAt = Date.now();
      try {
        const response = await axios.get<T>(url.href, {
          headers: authHeaders(), timeout: 15_000, signal, maxRedirects: 0,
        });
        signal.throwIfAborted();
        return response.data;
      } catch (err) {
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (status === 429 && attempt < MAX_RETRIES) {
          await sleep(MIN_GAP_MS * 2 ** (attempt + 1), undefined, { signal });
          continue;
        }
        // eslint-disable-next-line preserve-caught-error -- the original error contains the authenticated request.
        throw new Error(status ? `Zerion returned HTTP ${status}` : 'Zerion request failed');
      }
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** Zerion only supports simple (non-DeFi) positions for non-EVM addresses such as Solana. */
function positionsFilter(address: string): string {
  return address.startsWith('0x') ? 'no_filter' : 'only_simple';
}

export async function getPortfolio(address: string): Promise<ZerionPortfolio> {
  const url = new URL(`${ORIGIN}/v1/wallets/${encodeURIComponent(address)}/portfolio`);
  url.searchParams.set('currency', 'chf');
  url.searchParams.set('filter[positions]', positionsFilter(address));
  const data = await zerionGet<ZerionPortfolioResponse>(url, AbortSignal.timeout(SYNC_TIMEOUT_MS));
  const attrs = data.data.attributes;
  return {
    totalValueChf: attrs.total.positions,
    change1dChf: attrs.changes.absolute_1d,
    change1dPercent: attrs.changes.percent_1d,
    distributionByType: {
      wallet: attrs.positions_distribution_by_type.wallet,
      deposited: attrs.positions_distribution_by_type.deposited,
      staked: attrs.positions_distribution_by_type.staked,
      locked: attrs.positions_distribution_by_type.locked,
      borrowed: attrs.positions_distribution_by_type.borrowed,
    },
  };
}

/** All non-trash positions for a wallet. Loans are returned with a negative value. */
export async function getPositions(address: string): Promise<ZerionPosition[]> {
  const positions: ZerionPosition[] = [];
  let url = new URL(`${ORIGIN}/v1/wallets/${encodeURIComponent(address)}/positions/`);
  url.search = new URLSearchParams({
    currency: 'chf',
    'filter[positions]': positionsFilter(address),
    'filter[trash]': 'only_non_trash',
    sort: '-value',
  }).toString();

  const signal = AbortSignal.timeout(SYNC_TIMEOUT_MS);
  const seen = new Set<string>();
  while (seen.size < MAX_PAGES) {
    url.hash = '';
    if (seen.has(url.href)) throw new Error('Repeated Zerion positions page');
    seen.add(url.href);
    const page = await zerionGet<ZerionPositionsResponse>(url, signal);
    for (const item of page.data) {
      const attrs = item.attributes;
      const isLoan = attrs.position_type === 'loan' || attrs.position_type === 'borrowed';
      const sign = isLoan ? -1 : 1;
      positions.push({
        name: attrs.fungible_info.name,
        symbol: attrs.fungible_info.symbol,
        quantity: attrs.quantity.float * sign,
        valueChf: attrs.value == null ? null : Math.abs(attrs.value) * sign,
        priceChf: attrs.price,
        positionType: attrs.position_type,
        iconUrl: attrs.fungible_info.icon?.url ?? null,
        chainId: item.relationships?.chain?.data?.id ?? attrs.fungible_info.implementations?.[0]?.chain_id ?? null,
        protocol: attrs.protocol ?? null,
      });
    }
    const next = page.links?.next;
    if (next == null) return positions;
    const parsed = typeof next === 'string' && URL.parse(next);
    if (!parsed) throw new Error('Invalid Zerion positions link');
    url = parsed;
  }
  throw new Error('Too many Zerion positions pages');
}
