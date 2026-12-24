import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validator.js';
import { getCommittee, rateHolding } from '../services/committee.service.js';

const router = Router();

// GET /api/committee
router.get('/', async (_req, res, next) => {
  try {
    res.json({ success: true, data: await getCommittee() });
  } catch (err) {
    next(err);
  }
});

const rateSchema = z.object({
  key: z.string().min(1).max(200),
  notes: z.string().trim().max(10_000).default(''),
});

// POST /api/committee/rate: five model calls, can take a few minutes
router.post('/rate', validate(rateSchema), async (req, res, next) => {
  try {
    const { key, notes } = req.body as z.infer<typeof rateSchema>;
    await rateHolding(key, notes);
    res.json({ success: true, data: await getCommittee() });
  } catch (err) {
    next(err);
  }
});

export default router;
