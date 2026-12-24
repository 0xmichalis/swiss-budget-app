import { Router, type Request, type Response, type NextFunction } from 'express';
import { readFileSync } from 'fs';
import { unlink } from 'fs/promises';
import { createHash, randomUUID } from 'crypto';
import { upload } from '../middleware/upload.js';
import { AppError } from '../middleware/error-handler.js';
import { parseYuhCsv } from '../parsers/yuh-csv.js';
import { parseRevolutCsv } from '../parsers/revolut-csv.js';
import { parseSwisscardCsv } from '../parsers/swisscard-csv.js';
import { parseZkbCsv, type ZkbParseResult } from '../parsers/zkb-csv.js';
import { parseEtherfi } from '../parsers/etherfi-xlsx.js';
import { parsePlasmaOneCsv } from '../parsers/plasma-one-csv.js';
import { findDuplicates } from '../services/dedup.service.js';
import { importFromSource } from '../services/transaction.service.js';
import { convertImportToChf } from '../services/fx.service.js';
import { autoCategorize, type AutoCategorizeResult } from '../services/categorization.service.js';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { and, eq } from 'drizzle-orm';
import { logger } from '../utils/logger.js';
import { markJointTopUps } from '../utils/joint-account.js';
import type { ImportResult, ParsedTransaction } from '../types/index.js';

const router = Router();

interface MulterRequest extends Request {
  file?: Express.Multer.File;
}

type ImportSource = 'yuh' | 'yuh-joint' | 'revolut' | 'swisscard' | 'zkb' | 'zkb-joint' | 'etherfi' | 'plasma-one';

/** Household accounts funded equally by both partners; their costs count at 50%. */
const JOINT_ACCOUNT_NAMES: Partial<Record<ImportSource, string>> = {
  'zkb-joint': 'ZKB Joint (household)',
  'yuh-joint': 'Yuh Joint (household)',
};

/** Extra detail a parser can surface for the import summary. */
interface ImportNotes {
  skippedDeclined?: number;
  skippedCancelled?: number;
  cashbackUsd?: number;
  /** Card authorisations not yet cleared at export time (etherfi); imported at the authorised amount. */
  pendingCardRows?: number;
  /** Property-purchase capital movements deliberately excluded (zkb-joint). */
  skippedCapitalEvents?: Array<{ date: string; description: string; amount: string }>;
  /** FX fees split into their own rows (plasma-one), in USD. */
  fxFeeUsd?: number;
  /** Account balance taken from the statement (zkb, zkb-joint). */
  balanceUpdated?: { date: string; balance: number };
  /** Statement balance not applied because a newer balance is already stored. */
  balanceSkipped?: { date: string; balance: number; storedAsOf: string };
}

/**
 * Shared import handler for all CSV sources.
 */
async function handleImport(
  req: MulterRequest,
  res: Response,
  _next: NextFunction,
  source: ImportSource,
) {
  if (!req.file) {
    throw new AppError('MISSING_FILE', 'No file uploaded', 400);
  }

  const filePath = req.file.path;
  const fileName = req.file.originalname;

  try {
    // Read as a Buffer: xlsx is a binary (zip) format and decoding it as UTF-8
    // would corrupt it. CSV parsers get the same bytes decoded to text below.
    let raw: Buffer;
    try {
      raw = readFileSync(filePath);
    } catch {
      throw new AppError('FILE_READ_ERROR', 'Failed to read uploaded file', 500);
    }

    // SHA-256 hash of file content for idempotency
    const fileHash = createHash('sha256').update(raw).digest('hex');

    // Check if this exact file was already imported into this source. The same file under
    // another source is a correction of a wrong choice, not a repeat.
    const sameUpload = and(eq(schema.importBatches.fileHash, fileHash), eq(schema.importBatches.source, source));
    const existing = await db
      .select()
      .from(schema.importBatches)
      .where(sameUpload)
      .limit(1);

    if (existing.length > 0) {
      const prev = existing[0]!;
      // Only trust cached result if it actually imported something.
      // A cached 0-row result likely means the parser was broken; allow re-import.
      if ((prev.transactionCount ?? 0) > 0) {
        logger.info({ fileHash, batchId: prev.batchId }, 'Duplicate import detected — returning previous result');
        const result: ImportResult = {
          batchId: prev.batchId,
          source: prev.source,
          fileName: prev.fileName,
          total: prev.transactionCount ?? 0,
          imported: (prev.transactionCount ?? 0) - (prev.duplicateCount ?? 0),
          duplicates: prev.duplicateCount ?? 0,
          errors: [],
        };
        res.json({ success: true, data: result });
        return;
      }
      // Stale 0-row batch — delete it so we re-import
      await db.delete(schema.importBatches).where(sameUpload);
      logger.info({ fileHash }, 'Cleared stale 0-row import batch, re-importing');
    }

    // Parse the file
    let parseResult;
    let closingBalance: ZkbParseResult['closingBalance'];
    const notes: ImportNotes = {};
    try {
      if (source === 'etherfi') {
        // xlsx (binary) until Oct 2026, csv since — detected from the bytes, not the file name.
        const etherfi = parseEtherfi(raw);
        // A file-level failure must not create an empty account or completed batch.
        if (etherfi.errors[0]?.line === 0) throw new Error(etherfi.errors[0].message);
        parseResult = etherfi;
        notes.skippedDeclined = etherfi.skipped.declined;
        notes.skippedCancelled = etherfi.skipped.cancelled;
        notes.cashbackUsd = etherfi.cashbackUsd;
        if (etherfi.pending > 0) notes.pendingCardRows = etherfi.pending;
      } else {
        const content = raw.toString('utf-8');
        switch (source) {
          case 'yuh':
            parseResult = parseYuhCsv(content);
            break;
          case 'yuh-joint': {
            // Same Yuh export; a distinct source so the shared account gets its own
            // `accounts` row with a 50% personal share.
            const joint = parseYuhCsv(content);
            parseResult = { ...joint, transactions: markJointTopUps(joint.transactions) };
            break;
          }
          case 'revolut':
            parseResult = parseRevolutCsv(content);
            break;
          case 'swisscard':
            parseResult = parseSwisscardCsv(content);
            break;
          case 'zkb': {
            const zkb = parseZkbCsv(content);
            parseResult = zkb;
            closingBalance = zkb.closingBalance;
            break;
          }
          case 'plasma-one': {
            const plasma = parsePlasmaOneCsv(content);
            parseResult = plasma;
            // Plasma charges the FX fee on top of the converted amount, so the
            // parser emits it as its own `fee` row. Surface the total.
            if (plasma.fxFeeUsd > 0) notes.fxFeeUsd = plasma.fxFeeUsd;
            if (plasma.cashbackUsd > 0) notes.cashbackUsd = plasma.cashbackUsd;
            break;
          }
          case 'zkb-joint': {
            // Same ZKB format; a distinct source so the household account keeps
            // its own `accounts` row rather than merging with the personal one.
            const joint = parseZkbCsv(content);
            parseResult = joint;
            closingBalance = joint.closingBalance;
            if (joint.skippedCapitalEvents.length > 0) {
              notes.skippedCapitalEvents = joint.skippedCapitalEvents;
            }
            break;
          }
        }
      }
    } catch (err) {
      throw new AppError(
        'PARSE_ERROR',
        `Failed to parse ${source} file: ${err instanceof Error ? err.message : 'unknown error'}`,
        422,
      );
    }

    const { transactions: parsedTransactions, errors: parseErrors } = parseResult;

    // Deduplication
    const { duplicateIndices } = await findDuplicates(parsedTransactions, source);

    const toImport: ParsedTransaction[] = [];
    for (let i = 0; i < parsedTransactions.length; i++) {
      if (!duplicateIndices.has(i)) {
        toImport.push(parsedTransactions[i]!);
      }
    }

    // Enrich with CHF amounts before opening the write transaction.
    const enriched = await convertImportToChf(toImport);

    // Generate batch ID
    const batchId = randomUUID();
    let importedCount = 0;
    let accountId: number | null = null;

    try {
      db.transaction((tx) => {
        const accounts = tx
          .select()
          .from(schema.accounts)
          .where(eq(schema.accounts.source, source))
          .orderBy(schema.accounts.id)
          .all();

        if (accounts.length > 0) {
          accountId = accounts[0]!.id;
        } else {
          // Default is the capitalised source id; override where that reads badly.
          const SOURCE_DISPLAY_NAMES: Partial<Record<ImportSource, string>> = {
            'plasma-one': 'Plasma One',
          };
          const sourceName =
            SOURCE_DISPLAY_NAMES[source] ?? source.charAt(0).toUpperCase() + source.slice(1);
          const currencyCounts = new Map<string, number>();
          for (const txRow of enriched) {
            const c = txRow.currency || 'CHF';
            currencyCounts.set(c, (currencyCounts.get(c) ?? 0) + 1);
          }
          const primaryCurrency = [...currencyCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'CHF';

          const jointName = JOINT_ACCOUNT_NAMES[source];
          const isJoint = jointName !== undefined;
          const [inserted] = tx.insert(schema.accounts).values({
            name: isJoint ? `${jointName} ${primaryCurrency}` : `${sourceName} ${primaryCurrency}`,
            source,
            currency: primaryCurrency,
            isJoint,
            // Joint costs are split 50/50 (see migration 0012).
            personalShare: isJoint ? 0.5 : 1.0,
          }).returning({ id: schema.accounts.id }).all();
          if (inserted) {
            accountId = inserted.id;
            logger.info({ accountId, source, currency: primaryCurrency }, 'Auto-created account for import source');
          }
        }

        // A source can hold one account per currency (Yuh CHF/EUR/USD). Currencies without
        // their own account stay on the source's first one.
        const accountIdFor = (currency: string) =>
          accounts.find((a) => a.currency === currency)?.id ?? accountId;
        importedCount = importFromSource(tx, source, accountIdFor, enriched, batchId);

        // Keep the account balance current from the statement — unless a newer
        // balance (e.g. one entered by hand) is already stored.
        if (closingBalance && accountId !== null) {
          const [account] = tx.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).all();
          const storedAsOf = account?.lastUpdated?.slice(0, 10) ?? '';
          if (closingBalance.date >= storedAsOf) {
            tx.update(schema.accounts)
              .set({ currentBalance: closingBalance.balance, lastUpdated: `${closingBalance.date}T23:59:59.000Z` })
              .where(eq(schema.accounts.id, accountId))
              .run();
            notes.balanceUpdated = closingBalance;
          } else {
            notes.balanceSkipped = { ...closingBalance, storedAsOf };
          }
        }

        tx.insert(schema.importBatches).values({
          batchId,
          source,
          fileName,
          fileHash,
          transactionCount: parsedTransactions.length,
          duplicateCount: duplicateIndices.size,
          status: 'completed',
          createdAt: new Date().toISOString(),
        }).run();

        tx.delete(schema.monthlySummaries).run();
      });
      logger.info('Cleared monthly_summaries cache after import');
    } catch (err) {
      logger.error({ err, batchId }, 'Failed to import transactions');
      throw new AppError('IMPORT_ERROR', 'Failed to save transactions to database', 500);
    }

    // Label the new rows from rules and merchant history so the month is usable straight away.
    // A failure here must not fail the import: the rows are saved and can be categorised later.
    let categorization: AutoCategorizeResult | undefined;
    try {
      categorization = await autoCategorize({ batchId });
    } catch (err) {
      logger.warn({ err, batchId }, 'Auto-categorisation after import failed');
    }

    const result: ImportResult = {
      batchId,
      source,
      fileName,
      total: parsedTransactions.length,
      imported: importedCount,
      duplicates: duplicateIndices.size,
      errors: parseErrors,
    };

    logger.info(
      {
        batchId,
        source,
        total: result.total,
        imported: result.imported,
        duplicates: result.duplicates,
      },
      'Import completed',
    );

    res.json({ success: true, data: { ...result, ...notes, categorization } });
  } finally {
    await unlink(filePath).catch((err) => {
      logger.warn({ err, filePath }, 'Failed to delete uploaded import file');
    });
  }
}

router.post('/yuh', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'yuh');
  } catch (err) {
    next(err);
  }
});

router.post('/yuh-joint', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'yuh-joint');
  } catch (err) {
    next(err);
  }
});

router.post('/revolut', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'revolut');
  } catch (err) {
    next(err);
  }
});

router.post('/swisscard', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'swisscard');
  } catch (err) {
    next(err);
  }
});

router.post('/plasma-one', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'plasma-one');
  } catch (err) {
    next(err);
  }
});

router.post('/zkb-joint', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'zkb-joint');
  } catch (err) {
    next(err);
  }
});

router.post('/etherfi', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'etherfi');
  } catch (err) {
    next(err);
  }
});

router.post('/zkb', upload.single('file'), async (req, res, next) => {
  try {
    await handleImport(req as MulterRequest, res, next, 'zkb');
  } catch (err) {
    next(err);
  }
});

export default router;
