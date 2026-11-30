import express, { type Request, type Response } from 'express';
import { createServer } from 'node:http';
import cors from 'cors';
import helmet from 'helmet';
import 'dotenv/config';

import { env } from './config/env';
import { logger } from './logger';
import { pool, testConnection } from './db';
import { redis, testRedis, closeRedis } from './utils/redis';
import { testS3 } from './utils/s3';
import { requestId } from './middleware/requestId';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { generalLimiter, authLimiter } from './middleware/rateLimit';
import { authRoutes } from './modules/auth/auth.routes';
import { legacyDashboardRoutes } from './modules/legacy-dashboard/legacy-dashboard.routes';
import { processPushQueue } from './utils/push';
import { branchesRoutes, circleConfigurationsRoutes, tenantsRoutes, usersRoutes, contributionsRoutes, payoutsRoutes, kycRoutes, poolAccountsRoutes, ledgerRoutes, notificationsRoutes, receiptsRoutes, statsRoutes, platformSettingsRoutes, renewalsRoutes, pushSubscriptionsRoutes, memberDataRoutes, superAdminRoutes, branchOperationsRoutes, consentsRoutes } from './modules';

const app = express();

app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGINS_LIST, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(requestId);
app.use(generalLimiter);

app.use((req: Request, res: Response, next) => {
  const start = Date.now();
  res.on('finish', () => {
    req.log.info(
      { method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - start },
      'request',
    );
  });
  next();
});

app.get('/health', async (_req: Request, res: Response) => {
  const [db, cache, storage] = await Promise.all([testConnection(), testRedis(), testS3()]);
  const ok = db.ok && cache.ok && storage.ok;
  res.status(ok ? 200 : 503).json({
    ok,
    service: 'rosca-backend',
    version: '0.1.0',
    time: new Date().toISOString(),
    database: db,
    redis: cache,
    storage,
  });
});

app.get('/', (_req: Request, res: Response) => {
  res.json({ service: 'rosca-backend', message: 'ROSCA ledger API is running', health: '/health' });
});

app.use('/api/auth', authLimiter, authRoutes);
app.use('/api', legacyDashboardRoutes);
app.use('/api/branches', branchesRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/consents', consentsRoutes);
app.use('/api/kyc', kycRoutes);
app.use('/api/branch-admin/kyc', kycRoutes);
app.use('/api/circle-configurations', circleConfigurationsRoutes);
app.use('/api/branch-admin/circle-configurations', circleConfigurationsRoutes);
app.use('/api/platform-settings', platformSettingsRoutes);
app.use('/api/tenants', tenantsRoutes);
app.use('/api/contributions', contributionsRoutes);
app.use('/api/branch-admin/payouts', payoutsRoutes);
app.use('/api/branch-admin/pool-account', poolAccountsRoutes);
app.use('/api/branch-admin/ledger', ledgerRoutes);
app.use('/api/branch-admin/stats', statsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/receipts', receiptsRoutes);
app.use('/api/branch-admin/tenants', tenantsRoutes);
app.use('/api/branch-admin/operations', branchOperationsRoutes);
app.use('/api/saver', memberDataRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/renewals', renewalsRoutes);
app.use('/api/push-subscriptions', pushSubscriptionsRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

const httpServer = createServer(app);

async function shutdown(signal: string): Promise<void> {
  logger.info(`Received ${signal}, shutting down...`);
  httpServer.close();
  await Promise.allSettled([pool.end(), closeRedis()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

httpServer.listen(env.PORT, () => {
  logger.info(`ROSCA backend listening on http://localhost:${env.PORT}`);
  void processPushQueue();
  const pushWorker = setInterval(() => void processPushQueue(), 15000);
  pushWorker.unref();
  logger.info(`Health check: http://localhost:${env.PORT}/health`);
});

void redis;
