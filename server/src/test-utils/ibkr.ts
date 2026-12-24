/** Invented Interactive Brokers Flex replies. No real account, holding or amount. */
type Fields = Record<string, string | undefined>;

const element = (name: string, fields: Fields) =>
  `<${name} ${Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}="${v}"`).join(' ')} />`;

/** 10 shares at USD 50. Pass `undefined` to leave a field out of the query. */
export const position = (fields: Fields = {}) => element('OpenPosition', {
  accountId: 'U0000001', currency: 'USD', assetCategory: 'STK', symbol: 'EXMP', description: 'EXAMPLE &amp; CO',
  isin: 'US0000000001', reportDate: '20260529', position: '10', markPrice: '50', positionValue: '500',
  costBasisPrice: '40', levelOfDetail: 'SUMMARY', ...fields,
});

export const cashRow = (currency: string, endingCash: string) =>
  element('CashReportCurrency', { accountId: 'U0000001', currency, endingCash });

export const DEFAULT_CASH = cashRow('BASE_SUMMARY', '280') + cashRow('CHF', '200') + cashRow('USD', '100');

export function statement({ account = 'U0000001', toDate = '20260529', positions = position(), cash = DEFAULT_CASH }: {
  account?: string; toDate?: string;
  /** Null leaves the section out of the query. */
  positions?: string | null; cash?: string | null;
} = {}): string {
  return `<FlexStatement accountId="${account}" fromDate="${toDate}" toDate="${toDate}">` +
    (positions === null ? '' : `<OpenPositions>${positions}</OpenPositions>`) +
    (cash === null ? '' : `<CashReport>${cash}</CashReport>`) +
    '</FlexStatement>';
}

export const report = (...statements: string[]) =>
  `<FlexQueryResponse queryName="Example" type="AF"><FlexStatements count="${statements.length}">${statements.join('')}</FlexStatements></FlexQueryResponse>`;

export const accepted = '<FlexStatementResponse timestamp="29 May, 2026 10:37 AM EDT">\n<Status>Success</Status>\n<ReferenceCode>1234567890</ReferenceCode>\n<Url>https://test.invalid/GetStatement</Url>\n</FlexStatementResponse>';

export const failure = (code: string, message = 'Example', status = 'Fail') =>
  `<FlexStatementResponse><Status>${status}</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>${message}</ErrorMessage></FlexStatementResponse>`;
