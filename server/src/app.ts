import { resolve } from 'path';
import { existsSync } from 'fs';
import express from 'express';
import cors from 'cors';
import { AppError, errorHandler } from './middleware/error-handler.js';
import { basicAuth } from './middleware/auth.js';
import { localHostOnly, sameOriginWrites } from './middleware/request-guard.js';
import monthlyRoutes from './routes/monthly.js';
import budgetRoutes from './routes/budgets.js';
import aiRoutes from './routes/ai.js';
import importRoutes from './routes/import.js';
import transactionRoutes from './routes/transactions.js';
import accountRoutes from './routes/accounts.js';
import investmentRoutes from './routes/investments.js';
import mortgageRoutes from './routes/mortgage.js';
import pillar3aRoutes from './routes/pillar3a.js';
import cryptoRoutes from './routes/crypto.js';
import networthRoutes from './routes/networth.js';
import settingsRoutes from './routes/settings.js';
import analyticsRoutes from './routes/analytics.js';
import subscriptionRoutes from './routes/subscriptions.js';
import insightsRoutes from './routes/insights.js';
import workExpensesRoutes from './routes/work-expenses.js';
import reportRoutes from './routes/reports.js';
import reviewRoutes from './routes/review.js';
import reconciliationRoutes from './routes/reconciliation.js';
import archiveRoutes from './routes/archive.js';
import dataQualityRoutes from './routes/data-quality.js';
import committeeRoutes from './routes/committee.js';
import saxoRoutes from './routes/saxo.js';
import ibkrRoutes from './routes/ibkr.js';
import { config } from './config.js';

const app = express();

// Check Host before CORS can answer a preflight.
app.use(localHostOnly);
app.use(cors({
  origin: config().CLIENT_URL ?? 'http://localhost:5173',
  credentials: true,
}));
app.use(basicAuth);
app.use(sameOriginWrites);
app.use(express.json({ limit: '10mb' }));

// Serve static frontend in production
const clientDist = resolve('../client/dist');
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    success: true,
    data: {
      status: 'ok',
      version: '1.0.0',
      database: 'connected',
      uptime: process.uptime(),
    },
  });
});

// Feature routes
app.use('/api/monthly', monthlyRoutes);
app.use('/api/budgets', budgetRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/import', importRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/accounts', accountRoutes);

// Investment routes (holdings, prices, ISIN mappings, broker PDF imports)
app.use('/api/investments', investmentRoutes);

// New domain routes
app.use('/api/mortgage', mortgageRoutes);
app.use('/api/pillar3a', pillar3aRoutes);
app.use('/api/crypto', cryptoRoutes);
app.use('/api/saxo', saxoRoutes);
app.use('/api/ibkr', ibkrRoutes);
app.use('/api/networth', networthRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/insights', insightsRoutes);
app.use('/api/work-expenses', workExpensesRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/review', reviewRoutes);
app.use('/api/reconciliation', reconciliationRoutes);
app.use('/api/archive', archiveRoutes);
app.use('/api/data-quality', dataQualityRoutes);
app.use('/api/committee', committeeRoutes);

// Unknown API paths are errors, not the SPA
app.use('/api', (req, _res, next) => {
  next(new AppError('NOT_FOUND', `No such endpoint: ${req.method} ${req.originalUrl.split('?')[0]}`, 404));
});

// SPA fallback — serve index.html for non-API routes
if (existsSync(clientDist)) {
  app.get('/{*splat}', (_req, res) => {
    res.sendFile('index.html', { root: clientDist });
  });
}

// Error handler (must be last)
app.use(errorHandler);

export default app;
