import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validator.js';
import {
  getWallets,
  addWallet,
  deleteWallet,
  syncWallet,
  syncAllWallets,
  getPortfolio,
  getWalletPositions,
} from '../services/crypto.service.js';
import { deleteKraken, getKraken, syncKraken } from '../services/kraken.service.js';

const router = Router();

const addWalletSchema = z.object({
  address: z.string().trim().min(10),
  label: z.string().optional(),
});

router.get('/wallets', async (_req, res, next) => {
  try {
    const data = await getWallets();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/wallets', validate(addWalletSchema), async (req, res, next) => {
  try {
    const data = await addWallet(req.body);
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.delete('/wallets/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const data = await deleteWallet(id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/sync-all', async (_req, res, next) => {
  try {
    const data = await syncAllWallets();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/sync/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const data = await syncWallet(id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get('/wallets/:id/positions', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const data = await getWalletPositions(id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get('/kraken', (_req, res) => {
  res.json({ success: true, data: getKraken() });
});

router.post('/kraken/sync', async (_req, res) => {
  res.json({ success: true, data: await syncKraken() });
});

router.delete('/kraken', async (_req, res) => {
  await deleteKraken();
  res.json({ success: true, data: { success: true } });
});

router.get('/portfolio', async (_req, res, next) => {
  try {
    const data = await getPortfolio();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

export default router;
