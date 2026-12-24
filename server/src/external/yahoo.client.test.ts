import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { yahooClient } from './yahoo.client.js';

const get = vi.spyOn(axios, 'get');
afterEach(() => get.mockReset());

describe('findTicker', () => {
  it.each([
    [{ quotes: [{ symbol: 'EXMP.SW' }] }, 'EXMP.SW'],
    [{ quotes: [] }, null],
    [{ quotes: [{ symbol: 'A/../B' }] }, null],
    [{ quotes: [{ symbol: 'A'.repeat(21) }] }, null],
    ['unexpected', null],
  ])('reads %j as %s', async (data, ticker) => {
    get.mockResolvedValue({ data });
    expect(await yahooClient.findTicker('CH0000000001')).toBe(ticker);
  });

  it('throws when the request fails, unlike an unknown ISIN', async () => {
    get.mockRejectedValue(new Error('unavailable'));
    await expect(yahooClient.findTicker('CH0000000001')).rejects.toThrow('unavailable');
  });
});

describe('getQuote', () => {
  it.each([['GBp', 5, 'GBP'], ['GBP', 500, 'GBP'], ['USD', 500, 'USD']])('reads a price of 500 %s', async (currency, price, major) => {
    get.mockResolvedValue({ data: { chart: { result: [{ meta: { currency, regularMarketPrice: 500, chartPreviousClose: 400 } }] } } });
    expect(await yahooClient.getQuote('EXMP.L')).toMatchObject({
      currentPrice: price, previousClose: price * 0.8, currency: major, changePercent: 25,
    });
  });
});
