import { describe, expect, it } from 'vitest';
import { accepted, cashRow, failure, position, report, statement } from '../test-utils/ibkr.js';
import { IbkrError, parseFlexReply } from './ibkr-flex.js';

function parseReport(xml: string) {
  const reply = parseFlexReply(xml);
  if (reply.kind !== 'report') throw new Error('expected a report');
  return reply.report;
}

describe('parseFlexReply', () => {
  it('reads positions, cash and the report date', () => {
    expect(parseReport(report(statement()))).toEqual({
      date: '2026-05-29',
      positions: [{
        symbol: 'EXMP', description: 'EXAMPLE & CO', isin: 'US0000000001', assetCategory: 'STK', currency: 'USD',
        quantity: 10, markPrice: 50, value: 500, costBasisPrice: 40,
      }],
      cash: new Map([['CHF', 200], ['USD', 100]]),
    });
  });

  it('reads the control replies', () => {
    expect(parseFlexReply(accepted)).toEqual({ kind: 'accepted', reference: '1234567890' });
    expect(parseFlexReply(failure('1019', 'Example', 'Warn'))).toEqual({ kind: 'error', code: '1019' });
  });

  it('counts a position once when the report has summary and lot rows', () => {
    const lots = position({ levelOfDetail: 'LOT', position: '4' }) + position({ levelOfDetail: 'LOT', position: '6' });
    expect(parseReport(report(statement({ positions: position() + lots }))).positions).toMatchObject([{ quantity: 10 }]);
    expect(() => parseReport(report(statement({ positions: lots })))).toThrow('Tick Summary');
  });

  it('accepts dashed dates, short positions and blank optional values', () => {
    const positions = position({ reportDate: '2026-05-29', position: '-2', positionValue: '-100', isin: '', costBasisPrice: '', description: '' });
    expect(parseReport(report(statement({ toDate: '2026-05-29', positions })))).toMatchObject({
      date: '2026-05-29',
      positions: [{ quantity: -2, value: -100, isin: null, costBasisPrice: null, description: 'EXMP' }],
    });
  });

  it('reads an account without positions or cash', () => {
    const empty = report(statement({ positions: '', cash: cashRow('BASE_SUMMARY', '0') }));
    expect(parseReport(empty)).toMatchObject({ positions: [], cash: new Map() });
  });

  it('adds up the accounts of a multi-account report', () => {
    const result = parseReport(report(statement(), statement({ account: 'U0000002', cash: cashRow('USD', '-30') })));
    expect(result.positions).toHaveLength(2);
    expect(result.cash).toEqual(new Map([['CHF', 200], ['USD', 70]]));
  });

  it.each([
    ['truncated', report(statement()).slice(0, -20)],
    ['not XML', 'Service unavailable'],
    ['empty', ''],
    ['an HTML page', '<html><body>Maintenance</body></html>'],
    ['a document type', `<!DOCTYPE FlexQueryResponse>${report(statement())}`],
    ['no statements', report()],
    ['fewer statements than announced', report(statement()).replace('count="1"', 'count="2"')],
    ['accepted without a reference', accepted.replace('1234567890', '')],
    ['a failure without a code', failure('')],
    ['no Open Positions section', report(statement({ positions: null }))],
    ['no Cash Report section', report(statement({ cash: null }))],
    ['only the cash total', report(statement({ cash: cashRow('BASE_SUMMARY', '280') }))],
    ['an empty Cash Report', report(statement({ cash: '' }))],
    ['the same currency twice', report(statement({ cash: cashRow('USD', '1') + cashRow('USD', '1') }))],
    ['the same account twice', report(statement(), statement())],
    ['one statement per day', report(statement(), statement({ account: 'U0000002', toDate: '20260528' }))],
    ['positions of another day', report(statement({ positions: position({ reportDate: '20260528' }) }))],
    ['an ambiguous date', report(statement({ toDate: '05/06/2026', positions: '' }))],
    ['an impossible date', report(statement({ toDate: '20260231', positions: '' }))],
    ['an unknown level of detail', report(statement({ positions: position({ levelOfDetail: 'OTHER' }) }))],
    ['an invalid currency', report(statement({ positions: position({ currency: '../x' }) }))],
    ['an invalid number', report(statement({ positions: position({ positionValue: '1,000' }) }))],
    ['a blank value', report(statement({ positions: position({ positionValue: '' }) }))],
    ...['levelOfDetail', 'symbol', 'isin', 'assetCategory', 'currency', 'position', 'markPrice', 'positionValue', 'costBasisPrice']
      .map((field) => [`no ${field}`, report(statement({ positions: position({ [field]: undefined }) }))]),
  ])('rejects a reply with %s', (_, xml) => {
    expect(() => parseFlexReply(xml!)).toThrow(IbkrError);
  });
});
