import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { readFile } from 'fs/promises';
import { unlink } from 'fs/promises';
import { upload } from '../middleware/upload.js';
import { validate } from '../middleware/validator.js';
import { AppError } from '../middleware/error-handler.js';
import { parseYuhPdf } from '../parsers/yuh-pdf.js';
import { parseViacPdf } from '../parsers/viac-pdf.js';
import { parseSaxoPdf, type SaxoTickerMapping } from '../parsers/saxo-pdf.js';
import type { YuhHolding } from '../parsers/yuh-pdf.js';
import { checkStatement, type StatementCheck } from '../parsers/statement-check.js';
import type { ParseResult } from '../parsers/types.js';
import {
  importHoldings,
  getHoldings,
  refreshPrices,
  resolveISIN,
  getISINMappings,
  setISINMapping,
  getQuote,
  getCandles,
  previewHoldingsImport,
  type InvestmentSource,
} from '../services/investment.service.js';
import { logger } from '../utils/logger.js';

const router = Router();

async function deleteUploadedFile(filePath: string): Promise<void> {
  await unlink(filePath).catch((err) => {
    logger.warn({ err, filePath }, 'Failed to delete uploaded investment file');
  });
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const isinMapBody = z.object({
  isin: z.string().regex(/^[A-Z]{2}[A-Z0-9]{10}$/, 'Invalid ISIN format'),
  ticker: z.string().min(1).max(20),
  exchange: z.string().optional(),
  securityName: z.string().optional(),
});

const candlesQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(7),
});

const investmentPdfProvider = z.enum(['yuh', 'viac', 'saxo']);

type InvestmentPdfProvider = z.infer<typeof investmentPdfProvider>;

interface ParsedInvestmentPdf {
  provider: InvestmentPdfProvider;
  source: InvestmentSource;
  holdings: YuhHolding[];
  summary: {
    totalValueChf?: number;
    absolutePerformance?: number;
    performanceMwr?: number;
  };
  parseErrors: Array<{ line: number; message: string }>;
  statementCheck: StatementCheck;
  tickerMappings: SaxoTickerMapping[];
}

function providerToSource(provider: InvestmentPdfProvider): InvestmentSource {
  if (provider === 'viac') return 'VIAC';
  if (provider === 'saxo') return 'Saxo';
  return 'Yuh';
}

function parseProviderParam(value: string | undefined): InvestmentPdfProvider {
  const parsed = investmentPdfProvider.safeParse(value);
  if (!parsed.success) {
    throw new AppError('INVALID_PROVIDER', 'Provider must be one of yuh, viac, or saxo', 400);
  }
  return parsed.data;
}

function providerDisplayName(provider: InvestmentPdfProvider): string {
  if (provider === 'viac') return 'VIAC Invest';
  if (provider === 'saxo') return 'Saxo transaction and balance';
  return 'Yuh portfolio';
}

async function parseInvestmentPdf(provider: InvestmentPdfProvider, buffer: Buffer): Promise<ParsedInvestmentPdf> {
  const parseResult =
    (provider === 'yuh'
      ? await parseYuhPdf(buffer)
      : provider === 'viac'
        ? await parseViacPdf(buffer)
        : await parseSaxoPdf(buffer)) as ParseResult & {
          holdings?: YuhHolding[];
          tickerMappings?: SaxoTickerMapping[];
        };

  const holdings = parseResult.holdings ?? [];
  if (holdings.length === 0) {
    throw new AppError(
      'PARSE_ERROR',
      `No holdings found in the PDF. Ensure you uploaded a ${providerDisplayName(provider)} statement.`,
      422,
    );
  }

  const summaryRaw = parseResult.summary;
  return {
    provider,
    source: providerToSource(provider),
    holdings,
    summary: {
      totalValueChf: summaryRaw?.totalValue,
      absolutePerformance: summaryRaw?.absolutePerformance,
      performanceMwr: summaryRaw?.performanceMwr,
    },
    parseErrors: parseResult.errors,
    statementCheck: checkStatement(holdings, parseResult.rowsTotal, parseResult.errors),
    tickerMappings: parseResult.tickerMappings ?? [],
  };
}

/** Refuse a statement with missing or misread rows unless the user accepted the gap shown in the preview. */
function requireCompleteStatement(parsed: ParsedInvestmentPdf, req: Request): void {
  const accepted = (req.body as { acceptIncomplete?: unknown } | undefined)?.acceptIncomplete === 'true';
  if (parsed.statementCheck.complete || accepted) return;
  throw new AppError(
    'INCOMPLETE_STATEMENT',
    'Nothing was imported because some of this statement could not be read. Preview it to see the difference.',
    422,
  );
}

async function resolveImportedIsins(holdings: YuhHolding[], source: InvestmentSource): Promise<void> {
  const isinsToResolve = holdings
    .map((h) => h.isin)
    .filter((isin): isin is string => isin !== null);

  void Promise.allSettled(isinsToResolve.map((isin) => resolveISIN(isin))).then((results) => {
    const resolved = results.filter(
      (r): r is PromiseFulfilledResult<NonNullable<Awaited<ReturnType<typeof resolveISIN>>>> =>
        r.status === 'fulfilled' && r.value !== null,
    ).length;
    logger.info({ source, resolved, total: isinsToResolve.length }, 'Background ISIN resolution complete');
  });
}

async function persistTickerMappings(mappings: SaxoTickerMapping[]): Promise<void> {
  for (const mapping of mappings) {
    await setISINMapping(
      mapping.isin,
      mapping.ticker,
      mapping.exchange ?? undefined,
      mapping.securityName,
    );
  }
}

// ---------------------------------------------------------------------------
// GET /api/investments/holdings
// ---------------------------------------------------------------------------
router.get('/holdings', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const holdings = await getHoldings();
    res.json({ success: true, data: holdings });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/investments/refresh
// ---------------------------------------------------------------------------
router.post('/refresh', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await refreshPrices();
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /api/investments/quote/:ticker
// ---------------------------------------------------------------------------
router.get('/quote/:ticker', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ticker = String(req.params.ticker ?? '');
    if (!ticker) throw new AppError('INVALID_PARAM', 'Ticker is required', 400);
    const quote = await getQuote(ticker);
    if (!quote) throw new AppError('NOT_FOUND', `No quote data for ${ticker}`, 404);
    res.json({ success: true, data: quote });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /api/investments/candles/:ticker
// ---------------------------------------------------------------------------
router.get(
  '/candles/:ticker',
  validate(candlesQuery, 'query'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ticker = String(req.params.ticker ?? '');
      if (!ticker) throw new AppError('INVALID_PARAM', 'Ticker is required', 400);
      const days = Number((req.query as Record<string, string>).days ?? 7);
      const candles = await getCandles(ticker, days);
      res.json({ success: true, data: candles });
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/investments/isin-map
// ---------------------------------------------------------------------------
router.post(
  '/isin-map',
  validate(isinMapBody),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { isin, ticker, exchange, securityName } = req.body as z.infer<typeof isinMapBody>;
      const mapping = await setISINMapping(isin, ticker, exchange, securityName);
      res.status(201).json({ success: true, data: mapping });
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// GET /api/investments/isin-map
// ---------------------------------------------------------------------------
router.get('/isin-map', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const mappings = await getISINMappings();
    res.json({ success: true, data: mappings });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/import/preview/:provider
// Parse a PDF and return import impact without writing to the database.
// ---------------------------------------------------------------------------
router.post(
  '/preview/:provider',
  (req: Request, _res: Response, next: NextFunction) => {
    // Before the upload, so a bad provider leaves no file behind
    parseProviderParam(String(req.params.provider ?? ''));
    next();
  },
  upload.single('file'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw new AppError('NO_FILE', 'No PDF file uploaded', 400);
      }

      const provider = parseProviderParam(String(req.params.provider ?? ''));
      const filePath = req.file.path;
      try {
        logger.info({ filePath, provider }, 'Previewing investment PDF upload');

        const buffer = await readFile(filePath);
        const parsed = await parseInvestmentPdf(provider, buffer);
        const snapshotDate = parsed.holdings[0]?.snapshotDate ?? new Date().toISOString().slice(0, 10);
        const impact = await previewHoldingsImport(parsed.holdings, snapshotDate, parsed.source);

        res.json({
          success: true,
          data: {
            provider,
            source: parsed.source,
            snapshotDate,
            summary: parsed.summary,
            impact,
            parseErrors: parsed.parseErrors,
            statementCheck: parsed.statementCheck,
            tickerMappings: parsed.tickerMappings,
          },
        });
      } finally {
        await deleteUploadedFile(filePath);
      }
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/import/yuh-pdf
// Handled inside the same router — mounted at /api/import/yuh-pdf in index.ts
// ---------------------------------------------------------------------------
router.post(
  '/yuh-pdf',
  upload.single('file'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw new AppError('NO_FILE', 'No PDF file uploaded', 400);
      }

      const filePath = req.file.path;
      try {
        logger.info({ filePath }, 'Processing Yuh PDF upload');

        const buffer = await readFile(filePath);
        const parsed = await parseInvestmentPdf('yuh', buffer);
        requireCompleteStatement(parsed, req);

        // Use the first holding's snapshotDate (all share the same date)
        const snapshotDate = parsed.holdings[0]?.snapshotDate ?? new Date().toISOString().slice(0, 10);
        const importResult = await importHoldings(parsed.holdings, snapshotDate, parsed.summary, parsed.source);

        await resolveImportedIsins(parsed.holdings, parsed.source);

        res.status(201).json({
          success: true,
          data: {
            imported: importResult.imported,
            snapshotDate,
            snapshotId: importResult.snapshotId,
            summary: parsed.summary,
            cashAccounts: importResult.cashAccounts,
            parseErrors: parsed.parseErrors,
          },
        });
      } finally {
        await deleteUploadedFile(filePath);
      }
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/import/viac-pdf
// ---------------------------------------------------------------------------
router.post(
  '/viac-pdf',
  upload.single('file'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw new AppError('NO_FILE', 'No PDF file uploaded', 400);
      }

      const filePath = req.file.path;
      try {
        logger.info({ filePath }, 'Processing VIAC PDF upload');

        const buffer = await readFile(filePath);
        const parsed = await parseInvestmentPdf('viac', buffer);
        requireCompleteStatement(parsed, req);
        const snapshotDate = parsed.holdings[0]?.snapshotDate ?? new Date().toISOString().slice(0, 10);
        const importResult = await importHoldings(parsed.holdings, snapshotDate, parsed.summary, parsed.source);

        await resolveImportedIsins(parsed.holdings, parsed.source);

        res.status(201).json({
          success: true,
          data: {
            imported: importResult.imported,
            snapshotDate,
            snapshotId: importResult.snapshotId,
            summary: parsed.summary,
            cashAccounts: importResult.cashAccounts,
            parseErrors: parsed.parseErrors,
          },
        });
      } finally {
        await deleteUploadedFile(filePath);
      }
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/import/saxo-pdf
// ---------------------------------------------------------------------------
router.post(
  '/saxo-pdf',
  upload.single('file'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw new AppError('NO_FILE', 'No PDF file uploaded', 400);
      }

      const filePath = req.file.path;
      try {
        logger.info({ filePath }, 'Processing Saxo PDF upload');

        const buffer = await readFile(filePath);
        const parsed = await parseInvestmentPdf('saxo', buffer);
        requireCompleteStatement(parsed, req);
        const snapshotDate = parsed.holdings[0]?.snapshotDate ?? new Date().toISOString().slice(0, 10);
        const importResult = await importHoldings(parsed.holdings, snapshotDate, parsed.summary, parsed.source);

        await persistTickerMappings(parsed.tickerMappings);
        await resolveImportedIsins(parsed.holdings, parsed.source);

        res.status(201).json({
          success: true,
          data: {
            imported: importResult.imported,
            snapshotDate,
            snapshotId: importResult.snapshotId,
            summary: parsed.summary,
            cashAccounts: importResult.cashAccounts,
            parseErrors: parsed.parseErrors,
          },
        });
      } finally {
        await deleteUploadedFile(filePath);
      }
    } catch (err) {
      next(err);
    }
  },
);

export default router;
