/**
 * Bitcoin accounts tracked by their extended public key. The addresses are derived here, so the
 * key itself, which reveals every past and future address, never leaves this machine.
 */
import { HDKey } from '@scure/bip32';
import { p2pkh, p2sh, p2tr, p2wpkh } from '@scure/btc-signer';
import { getBalances, getBitcoinPriceChf } from '../external/blockchain-info.client.js';
import type { ZerionPosition } from '../external/zerion.client.js';
import { AppError } from '../middleware/error-handler.js';

type AddressEncoder = (publicKey: Uint8Array) => string | undefined;

const legacy: AddressEncoder = (key) => p2pkh(key).address;
const nestedSegwit: AddressEncoder = (key) => p2sh(p2wpkh(key)).address;
const nativeSegwit: AddressEncoder = (key) => p2wpkh(key).address;
const taproot: AddressEncoder = (key) => p2tr(key.slice(1)).address;

/** Version bytes: https://github.com/satoshilabs/slips/blob/master/slip-0132.md */
const KEY_TYPES: Record<string, { version: number; encoders: AddressEncoder[] }> = {
  // Many wallets export every account type as xpub, so the address type is unknown.
  xpub: { version: 0x0488b21e, encoders: [legacy, nestedSegwit, nativeSegwit, taproot] },
  ypub: { version: 0x049d7cb2, encoders: [nestedSegwit] },
  zpub: { version: 0x04b24746, encoders: [nativeSegwit] },
};

/** Wallets stop looking after this many unused addresses in a row (BIP 44). */
const GAP_LIMIT = 20;
/** For receiving and for change addresses each. Reaching it takes 50 requests. */
const MAX_ADDRESSES_PER_CHAIN = 1000;
/** One deadline for the whole sync, inside the browser client's 30 s timeout. */
const SYNC_TIMEOUT_MS = 25_000;
const SATS_PER_BTC = 100_000_000;

export interface BitcoinKey {
  node: HDKey;
  encoders: AddressEncoder[];
}

/** Zerion's addresses have at most 44 characters (Solana). Anything longer must not be sent there. */
export function isBitcoinKey(address: string): boolean {
  return address.length > 44;
}

/** Null for an address that Zerion handles. Errors never repeat the input: it may be a private key. */
export function parseBitcoinKey(address: string): BitcoinKey | null {
  if (!isBitcoinKey(address)) return null;
  // The word boundary keeps a chance match inside a public key from counting.
  if (/\b[a-z]prv/i.test(address)) {
    throw new AppError('PRIVATE_KEY', 'This is a private key: anyone who has it can spend your coins. It was not saved. Use the xpub, ypub or zpub instead.');
  }
  const type = KEY_TYPES[address.slice(0, 4)];
  if (type) {
    try {
      // No private version is accepted, so a private key under a public prefix fails too.
      return { node: HDKey.fromExtendedKey(address, { public: type.version, private: 0 }), encoders: type.encoders };
    } catch {
      // Falls through to the error below, without the library's message.
    }
  }
  throw new AppError('INVALID_BITCOIN_KEY', 'Not a valid Bitcoin key. Paste only the xpub, ypub or zpub of a single-signature mainnet account.');
}

/** Whether a stored address is this key, which can be written as xpub, ypub and zpub. */
export function isSameKey(key: BitcoinKey, address: string): boolean {
  const id = ({ node }: BitcoinKey) => [node.publicKey, node.chainCode].map((part) => Buffer.from(part!).toString('hex')).join();
  try {
    const other = parseBitcoinKey(address);
    return other !== null && id(other) === id(key);
  } catch {
    // Older versions stored any text as an address.
    return false;
  }
}

function deriveAddress(chain: HDKey, encode: AddressEncoder, index: number): string {
  const address = encode(chain.deriveChild(index).publicKey!);
  if (!address) throw new Error('Could not derive a Bitcoin address');
  return address;
}

/** Sums every address up to the first full window of unused ones, per address type and chain. */
async function scanBalance(key: BitcoinKey, signal: AbortSignal): Promise<{ sats: number; used: boolean }> {
  const [receiving, change] = [key.node.deriveChild(0), key.node.deriveChild(1)];
  let branches = key.encoders.flatMap((encode) => [{ chain: receiving, encode }, { chain: change, encode }]);
  let sats = 0;
  let used = false;
  for (let start = 0; branches.length > 0; start += GAP_LIMIT) {
    if (start >= MAX_ADDRESSES_PER_CHAIN) {
      throw new AppError('TOO_MANY_ADDRESSES', `This Bitcoin key uses too many addresses. The limit is ${MAX_ADDRESSES_PER_CHAIN} receiving and ${MAX_ADDRESSES_PER_CHAIN} change addresses. Last synced values kept.`, 422);
    }
    const addresses = branches.flatMap(({ chain, encode }) =>
      Array.from({ length: GAP_LIMIT }, (_, i) => deriveAddress(chain, encode, start + i)));
    const balances = await getBalances(addresses, signal);
    sats += balances.reduce((sum, b) => sum + b.sats, 0);
    branches = branches.filter((_, i) => balances.slice(i * GAP_LIMIT, (i + 1) * GAP_LIMIT).some((b) => b.used));
    used ||= branches.length > 0;
  }
  return { sats, used };
}

export async function fetchBitcoinPositions(key: BitcoinKey): Promise<ZerionPosition[]> {
  const signal = AbortSignal.timeout(SYNC_TIMEOUT_MS);
  const { sats, used } = await scanBalance(key, signal);
  // A key from the wrong level of the wallet is valid too, and would look like an empty account.
  if (!used) {
    throw new AppError('NO_BITCOIN_ACTIVITY', 'No transactions found for this Bitcoin key. Check that it belongs to the account itself, not to the whole wallet. Last synced values kept.', 422);
  }
  if (sats === 0) return [];
  const priceChf = await getBitcoinPriceChf(signal);
  const quantity = sats / SATS_PER_BTC;
  return [{
    name: 'Bitcoin', symbol: 'BTC', quantity, valueChf: quantity * priceChf, priceChf,
    positionType: 'wallet', iconUrl: null, chainId: 'bitcoin', protocol: null,
  }];
}
