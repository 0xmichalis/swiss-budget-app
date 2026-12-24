/** Interactive Brokers sync. Read only: Flex reports cannot place orders. */
import { Router } from 'express';
import { isIbkrConfigured } from '../external/ibkr.client.js';
import { AppError } from '../middleware/error-handler.js';
import { IbkrError } from '../parsers/ibkr-flex.js';
import { syncIbkrPortfolio } from '../services/ibkr.service.js';

const router = Router();

router.get('/status', (_req, res) => {
  res.json({ success: true, data: { configured: isIbkrConfigured() } });
});

/** Fetch the report and replace the snapshot of its date. Takes up to 90 seconds. */
router.post('/sync', async (_req, res, next) => {
  try {
    if (!isIbkrConfigured()) {
      throw new AppError('IBKR_NOT_CONFIGURED', 'The IBKR Flex token or query ID is not set. See Settings → API Keys to add them.', 400);
    }
    res.json({ success: true, data: await syncIbkrPortfolio() });
  } catch (err) {
    next(err instanceof IbkrError ? new AppError('IBKR_SYNC_FAILED', err.message, 502) : err);
  }
});

export default router;
