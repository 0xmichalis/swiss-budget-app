import { Router } from 'express';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { desc } from 'drizzle-orm';
import * as llm from '../services/llm.service.js';
import { annualLimitFor } from '../services/pillar3a.service.js';
import { config } from '../config.js';
import { isKrakenConfigured } from '../external/kraken.client.js';

const router = Router();

router.get('/', async (_req, res) => {
  const model = llm.modelSettings();
  const aiModelListed = await llm.isAvailable();
  const ollama = model.aiProvider === 'ollama';
  res.json({
    success: true,
    data: {
      appVersion: '1.0.0',
      pillar3aAnnualLimit: annualLimitFor(new Date().getFullYear()).limit,
      baseCurrency: 'CHF',
      features: {
        zerionEnabled: !!process.env.ZERION_API_KEY,
        krakenEnabled: isKrakenConfigured(),
        finnhubEnabled: !!process.env.FINNHUB_API_KEY,
        ...model,
        aiModelListed,
        ollamaEnabled: ollama && model.aiEnabled,
        ollamaModel: config().OLLAMA_MODEL,
        ollamaLocalOnly: !config().OLLAMA_ALLOW_REMOTE,
        ollamaAvailable: ollama && aiModelListed,
      },
    },
  });
});

// Exchange rates endpoint — also mounted at /api/fx/rates via the fx prefix
router.get('/rates', async (_req, res, next) => {
  try {
    const rates = await db
      .select()
      .from(schema.exchangeRates)
      .orderBy(desc(schema.exchangeRates.date))
      .limit(50)
      .all();

    // Group by currency pair and take latest
    const latestRates: Record<string, (typeof rates)[0]> = {};
    for (const rate of rates) {
      const key = `${rate.baseCurrency}-${rate.targetCurrency}`;
      if (!latestRates[key]) {
        latestRates[key] = rate;
      }
    }

    res.json({ success: true, data: Object.values(latestRates) });
  } catch (err) {
    next(err);
  }
});

export default router;
