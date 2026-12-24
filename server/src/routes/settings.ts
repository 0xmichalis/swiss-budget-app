import { Router } from 'express';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { desc } from 'drizzle-orm';
import * as llm from '../services/llm.service.js';
import { annualLimitFor } from '../services/pillar3a.service.js';
import { apiKeyStatus, changeProtection, removeApiKey, setApiKey } from '../services/api-keys.service.js';
import { aiSettings, choicesSchema, saveChoices, type Choices } from '../services/ai-settings.service.js';
import { chatGptLoginCommand, chatGptModels, chatGptReady } from '../external/chatgpt.client.js';
import { AppError } from '../middleware/error-handler.js';
import { validate } from '../middleware/validator.js';
import { config } from '../config.js';
import { isKrakenConfigured } from '../external/kraken.client.js';

const router = Router();

router.get('/', async (_req, res) => {
  const c = config();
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
        zerionEnabled: !!c.ZERION_API_KEY,
        krakenEnabled: isKrakenConfigured(),
        finnhubEnabled: !!c.FINNHUB_API_KEY,
        ...model,
        aiModelListed,
        ollamaEnabled: ollama && model.aiEnabled,
        ollamaModel: c.OLLAMA_MODEL,
        ollamaLocalOnly: !c.OLLAMA_ALLOW_REMOTE,
        ollamaAvailable: ollama && aiModelListed,
      },
    },
  });
});

router.get('/keys', (_req, res) => {
  res.json({ success: true, data: apiKeyStatus() });
});

for (const action of ['encrypt', 'unlock', 'decrypt'] as const) {
  router.post(`/keys/${action}`, async (req, res) => {
    res.json({ success: true, data: await changeProtection(action, req.body?.password) });
  });
}

router.put('/keys/:name', (req, res) => {
  res.json({ success: true, data: setApiKey(req.params.name, req.body?.value) });
});

router.delete('/keys/:name', (req, res) => {
  res.json({ success: true, data: removeApiKey(req.params.name) });
});

async function aiChoices() {
  const settings = aiSettings();
  const usesChatGpt = settings.committeeProvider === 'chatgpt' || config().BUDGET_AI_PROVIDER === 'chatgpt';
  const [signedIn, models] = usesChatGpt ? await Promise.all([chatGptReady(), chatGptModels()]) : [false, []];
  return { ...settings, usesChatGpt, signedIn, models, loginCommand: chatGptLoginCommand() };
}

router.get('/ai', async (_req, res) => {
  res.json({ success: true, data: await aiChoices() });
});

router.put('/ai', validate(choicesSchema), async (req, res) => {
  const choices = req.body as Choices;
  if (choices.chatGptModel && !(await chatGptModels()).some((m) => m.id === choices.chatGptModel)) {
    throw new AppError('UNKNOWN_MODEL', 'Codex does not offer this model.', 400);
  }
  saveChoices(choices);
  res.json({ success: true, data: await aiChoices() });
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
