/**
 * Interactive Brokers Flex Web Service, version 3. A reporting API that cannot place orders.
 *
 * SendRequest starts the report and returns a reference; GetStatement returns the report once it
 * is generated. The token is part of the URL, so errors raised here never carry the request.
 *
 * https://www.ibkrguides.com/clientportal/performanceandstatements/flex3.htm
 */
import axios from 'axios';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config.js';
import { IbkrError, parseFlexReply, type FlexReport } from '../parsers/ibkr-flex.js';

const BASE_URL = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';

/**
 * Waits between requests, for at most eight per sync. IBKR allows one request per second and ten
 * per minute for each token.
 */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 10_000, 10_000, 10_000, 10_000];
const REQUEST_TIMEOUT_MS = 20_000;
/** Leaves time for one last wait and the exchange rates before the browser gives up (100 s). */
const SYNC_TIMEOUT_MS = 80_000;
/** Roughly 20,000 position rows at 1 KB each. */
const MAX_REPORT_BYTES = 20 * 1024 * 1024;

/** Documented as "Please try again shortly". 1019 is a report still being generated. */
const RETRYABLE = new Set(['1001', '1004', '1005', '1006', '1007', '1008', '1009', '1018', '1019', '1021']);

/** https://www.ibkrguides.com/clientportal/performanceandstatements/flex3error.htm */
const ERROR_HINTS: Record<string, string> = {
  '1010': 'legacy Flex queries are not supported, create an Activity Flex Query',
  '1011': 'the service account is inactive',
  '1012': 'the Flex token has expired, generate a new one',
  '1013': 'the Flex token is restricted to another IP address',
  '1014': 'the Flex query is invalid, check IBKR_FLEX_QUERY_ID',
  '1015': 'the Flex token is invalid, check IBKR_FLEX_TOKEN',
  '1016': 'the account is invalid',
  '1020': 'the request was rejected, check IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID',
};

export function isIbkrConfigured(): boolean {
  const { IBKR_FLEX_TOKEN, IBKR_FLEX_QUERY_ID } = config();
  return Boolean(IBKR_FLEX_TOKEN && IBKR_FLEX_QUERY_ID);
}

/** Generate and download the configured report. */
export async function fetchFlexReport(): Promise<FlexReport> {
  const { IBKR_FLEX_TOKEN: token, IBKR_FLEX_QUERY_ID: queryId } = config();
  if (!token || !queryId) throw new IbkrError('Set IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID first');

  const signal = AbortSignal.timeout(SYNC_TIMEOUT_MS);
  let reference: string | null = null;
  for (let attempt = 0; ; attempt++) {
    const reply = parseFlexReply(
      reference === null
        ? await flexGet('SendRequest', token, queryId, signal)
        : await flexGet('GetStatement', token, reference, signal),
    );
    if (reply.kind === 'report') return reply.report;
    if (reply.kind === 'accepted') {
      if (reference !== null) throw new IbkrError('IBKR sent an unexpected reply');
      reference = reply.reference;
    } else if (!RETRYABLE.has(reply.code)) {
      throw new IbkrError(`IBKR error ${reply.code}: ${ERROR_HINTS[reply.code] ?? 'the report is not available'}`);
    }

    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) throw new IbkrError('The IBKR report is not ready yet. Try again in a few minutes');
    await sleep(delay);
  }
}

async function flexGet(endpoint: 'SendRequest' | 'GetStatement', token: string, q: string, signal: AbortSignal): Promise<string> {
  try {
    const response = await axios.get<string>(`${BASE_URL}/${endpoint}`, {
      params: { t: token, q, v: 3 },
      // Required by IBKR, in the form Technology/Version.
      headers: { 'User-Agent': `Node.js/${process.versions.node}` },
      responseType: 'text',
      timeout: REQUEST_TIMEOUT_MS,
      signal,
      maxRedirects: 0,
      maxContentLength: MAX_REPORT_BYTES,
    });
    return response.data;
  } catch (err) {
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;
    // The original error contains the token, so it is not attached as the cause.
    throw new IbkrError(status ? `IBKR returned HTTP ${status}` : 'The request to IBKR failed');
  }
}
