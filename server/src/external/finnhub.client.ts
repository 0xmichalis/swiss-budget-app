import axios from 'axios';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

const FINNHUB_BASE = 'https://finnhub.io/api/v1';
const MIN_INTERVAL_MS = 1100; // ~55 req/min — stay safely under 60/min free tier
const RATE_LIMIT_BACKOFF_MS = 60_000;

export interface StockQuote {
  currentPrice: number;
  previousClose: number;
  dayHigh: number;
  dayLow: number;
  dayOpen: number;
  changePercent: number;
  /**
   * Currency the price is quoted in, when the source reports it. Yahoo returns
   * this; Finnhub's /quote does not, so it is null there. Without it there is
   * no way to tell a real price move from a listing quoted in another currency
   * than the broker reported — see `EQQQ.MI` (Milan, EUR) vs Saxo's USD price.
   */
  currency: string | null;
}

export interface Candle {
  date: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TickerMapping {
  isin: string;
  ticker: string;
  exchange: string;
  securityName: string;
}

class FinnhubClient {
  private lastRequestTime = 0;

  /** Read on each use, because the key can change while the server runs. Encoded for a query string. */
  private get apiKey(): string {
    return encodeURIComponent(config().FINNHUB_API_KEY ?? '');
  }

  /** Fetch live quote for a ticker symbol. */
  async getQuote(ticker: string): Promise<StockQuote | null> {
    if (!this.apiKey) {
      logger.warn('FINNHUB_API_KEY not set — returning null quote');
      return null;
    }

    try {
      const data = await this.throttledRequest<{
        c: number; // current price
        pc: number; // previous close
        h: number; // day high
        l: number; // day low
        o: number; // day open
        dp: number; // change percent
      }>(`${FINNHUB_BASE}/quote?symbol=${encodeURIComponent(ticker)}&token=${this.apiKey}`);

      if (!data || data.c === 0) return null;

      return {
        currentPrice: data.c,
        previousClose: data.pc,
        dayHigh: data.h,
        dayLow: data.l,
        dayOpen: data.o,
        changePercent: data.dp,
        currency: null, // /quote does not report it
      };
    } catch (err) {
      logger.error({ err, ticker }, 'Failed to fetch Finnhub quote');
      return null;
    }
  }

  /**
   * Fetch OHLCV candles for a ticker between two dates.
   * Finnhub free tier supports daily resolution ("D").
   */
  async getCandles(ticker: string, from: Date, to: Date): Promise<Candle[]> {
    if (!this.apiKey) {
      logger.warn('FINNHUB_API_KEY not set — returning empty candles');
      return [];
    }

    const fromTs = Math.floor(from.getTime() / 1000);
    const toTs = Math.floor(to.getTime() / 1000);
    const url = `${FINNHUB_BASE}/stock/candle?symbol=${encodeURIComponent(ticker)}&resolution=D&from=${fromTs}&to=${toTs}&token=${this.apiKey}`;

    try {
      const data = await this.throttledRequest<{
        s: string; // status: "ok" | "no_data"
        t: number[]; // timestamps
        o: number[];
        h: number[];
        l: number[];
        c: number[];
        v: number[];
      }>(url);

      if (!data || data.s !== 'ok' || !data.t) return [];

      return data.t.map((ts, idx) => ({
        date: new Date(ts * 1000),
        open: data.o[idx] ?? 0,
        high: data.h[idx] ?? 0,
        low: data.l[idx] ?? 0,
        close: data.c[idx] ?? 0,
        volume: data.v[idx] ?? 0,
      }));
    } catch (err) {
      logger.error({ err, ticker }, 'Failed to fetch Finnhub candles');
      return [];
    }
  }

  /**
   * Resolve an ISIN to a ticker symbol using the Finnhub ISIN→symbol lookup.
   * Returns null if not found or if the API key is missing.
   */
  async resolveISIN(isin: string): Promise<TickerMapping | null> {
    if (!this.apiKey) return null;

    const url = `${FINNHUB_BASE}/search?q=${encodeURIComponent(isin)}&token=${this.apiKey}`;

    try {
      const data = await this.throttledRequest<{
        count: number;
        result: Array<{
          description: string;
          displaySymbol: string;
          symbol: string;
          type: string;
        }>;
      }>(url);

      if (!data || !data.result || data.result.length === 0) return null;

      // Prefer the first result that looks like a stock/ETF
      const match = data.result.find(
        (r) => r.type === 'Common Stock' || r.type === 'ETP' || r.type === 'ETF',
      ) ?? data.result[0];

      if (!match) return null;

      // Extract exchange from symbol (e.g. "AAPL:US" → exchange "US")
      const parts = match.symbol.split(':');
      const exchange = parts.length > 1 ? (parts[1] ?? '') : '';
      const ticker = parts[0] ?? match.symbol;

      return {
        isin,
        ticker,
        exchange,
        securityName: match.description,
      };
    } catch (err) {
      logger.error({ err, isin }, 'Failed to resolve ISIN via Finnhub');
      return null;
    }
  }

  /**
   * Dated company news headlines. Free-tier endpoint; reliable for US-listed
   * symbols, returns [] for most European listings and unknown tickers.
   */
  async getCompanyNews(
    ticker: string,
    fromDate: string,
    toDate: string
  ): Promise<Array<{ date: string; headline: string; source: string }>> {
    if (!this.apiKey) return [];
    try {
      const data = await this.throttledRequest<
        Array<{ datetime?: number; headline?: string; source?: string }>
      >(
        `${FINNHUB_BASE}/company-news?symbol=${encodeURIComponent(ticker)}&from=${fromDate}&to=${toDate}&token=${this.apiKey}`
      );
      if (!Array.isArray(data)) return [];
      return data
        .filter((n) => n.headline && n.datetime)
        .map((n) => ({
          date: new Date(n.datetime! * 1000).toISOString().slice(0, 10),
          headline: n.headline!,
          source: n.source ?? 'unknown',
        }));
    } catch (err) {
      logger.error({ err, ticker }, 'Failed to fetch Finnhub company news');
      return [];
    }
  }

  /** Next earnings date for a symbol within the coming window, if any. */
  async getNextEarningsDate(ticker: string, daysAhead = 60): Promise<string | null> {
    if (!this.apiKey) return null;
    try {
      const from = new Date().toISOString().slice(0, 10);
      const to = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const data = await this.throttledRequest<{
        earningsCalendar?: Array<{ date?: string }>;
      }>(
        `${FINNHUB_BASE}/calendar/earnings?from=${from}&to=${to}&symbol=${encodeURIComponent(ticker)}&token=${this.apiKey}`
      );
      const dates = (data.earningsCalendar ?? [])
        .map((e) => e.date)
        .filter((d): d is string => !!d)
        .sort();
      return dates[0] ?? null;
    } catch (err) {
      logger.error({ err, ticker }, 'Failed to fetch Finnhub earnings calendar');
      return null;
    }
  }

  /**
   * Company profile — industry + country of listing. Free-tier endpoint.
   * Returns null for ETFs/funds (Finnhub has no look-through), unknown
   * tickers, and when the key is missing — callers must handle null.
   */
  async getProfile(ticker: string): Promise<{ industry: string | null; country: string | null } | null> {
    if (!this.apiKey) {
      logger.warn('FINNHUB_API_KEY not set — returning null profile');
      return null;
    }
    try {
      const data = await this.throttledRequest<{ country?: string; finnhubIndustry?: string }>(
        `${FINNHUB_BASE}/stock/profile2?symbol=${encodeURIComponent(ticker)}&token=${this.apiKey}`
      );
      if (!data || Object.keys(data).length === 0) return null;
      return {
        industry: data.finnhubIndustry ?? null,
        country: data.country ?? null,
      };
    } catch (err) {
      logger.error({ err, ticker }, 'Failed to fetch Finnhub company profile');
      return null;
    }
  }

  /** Throttle outgoing requests to at most one every MIN_INTERVAL_MS milliseconds. */
  private async throttledRequest<T>(url: string): Promise<T> {
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < MIN_INTERVAL_MS) {
      await sleep(MIN_INTERVAL_MS - elapsed);
    }
    this.lastRequestTime = Date.now();

    try {
      const response = await axios.get<T>(url, { timeout: 10_000 });
      return response.data;
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 429) {
        logger.warn('Finnhub rate limit hit — backing off 60 s');
        await sleep(RATE_LIMIT_BACKOFF_MS);
        // Retry once after backoff
        const retryResponse = await axios.get<T>(url, { timeout: 10_000 });
        return retryResponse.data;
      }
      throw err;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Export a singleton instance
export const finnhubClient = new FinnhubClient();
