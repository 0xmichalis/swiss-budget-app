import axios from 'axios';
import { logger } from '../utils/logger.js';
import type { StockQuote } from './finnhub.client.js';

const YAHOO_BASE = 'https://query2.finance.yahoo.com/v8/finance/chart';
const YAHOO_SEARCH = 'https://query2.finance.yahoo.com/v1/finance/search';

/** Listings quoted in a hundredth of a currency, such as London shares in pence. */
const MINOR_UNITS: Record<string, string> = { GBp: 'GBP', GBX: 'GBP', ZAc: 'ZAR', ILA: 'ILS' };

class YahooClient {
  /**
   * Find the ticker Yahoo lists for an ISIN, in the form `getQuote` takes (`NESN.SW`).
   * Returns null when Yahoo knows none and throws when the request fails.
   */
  async findTicker(isin: string): Promise<string | null> {
    const response = await axios.get(YAHOO_SEARCH, {
      params: { q: isin, quotesCount: 1, newsCount: 0 },
      timeout: 10_000,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const symbol: unknown = response.data?.quotes?.[0]?.symbol;
    return typeof symbol === 'string' && /^[A-Z0-9.-]{1,20}$/.test(symbol) ? symbol : null;
  }

  /** Fetch a live quote from Yahoo Finance (free, no API key). */
  async getQuote(ticker: string): Promise<StockQuote | null> {
    try {
      const url = `${YAHOO_BASE}/${encodeURIComponent(ticker)}?range=1d&interval=1d`;
      const response = await axios.get(url, {
        timeout: 10_000,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });

      const result = response.data?.chart?.result?.[0];
      if (!result) return null;

      const meta = result.meta;
      if (!meta || !meta.regularMarketPrice) return null;

      const majorCurrency = MINOR_UNITS[meta.currency];
      const unit = majorCurrency ? 100 : 1;

      return {
        currentPrice: meta.regularMarketPrice / unit,
        previousClose: (meta.chartPreviousClose ?? meta.previousClose ?? 0) / unit,
        dayHigh: (meta.regularMarketDayHigh ?? 0) / unit,
        dayLow: (meta.regularMarketDayLow ?? 0) / unit,
        dayOpen: (meta.regularMarketOpen ?? 0) / unit,
        changePercent:
          meta.chartPreviousClose && meta.chartPreviousClose > 0
            ? ((meta.regularMarketPrice - meta.chartPreviousClose) / meta.chartPreviousClose) * 100
            : 0,
        currency: majorCurrency ?? (typeof meta.currency === 'string' ? meta.currency.toUpperCase() : null),
      };
    } catch (err) {
      logger.error({ err, ticker }, 'Failed to fetch Yahoo Finance quote');
      return null;
    }
  }
}

export const yahooClient = new YahooClient();
