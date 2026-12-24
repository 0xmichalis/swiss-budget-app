import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validator.js';
import { monthlyReport } from '../services/report.service.js';
import { reportInsights } from '../services/report-insights.js';

const router = Router();
const period = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
});

const chat = z.object({
  question: z.string().trim().min(1).max(1000),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(4096),
  })).max(6).optional().default([]),
});

router.get('/:year/:month', validate(period, 'params'), async (req, res, next) => {
  try {
    const { year, month } = req.params as unknown as z.infer<typeof period>;
    const report = await monthlyReport(year, month);
    const commentary = await reportInsights(report);
    res.json({ success: true, data: { ...report, commentary } });
  } catch (err) {
    next(err);
  }
});

router.post('/:year/:month/chat', validate(period, 'params'), validate(chat, 'body'), async (req, res, next) => {
  try {
    const { year, month } = req.params as unknown as z.infer<typeof period>;
    const report = await monthlyReport(year, month);
    const lines = await reportInsights(report, req.body as z.infer<typeof chat>);
    res.json({ success: true, data: { answer: lines.join(' ') } });
  } catch (err) {
    next(err);
  }
});

export default router;
