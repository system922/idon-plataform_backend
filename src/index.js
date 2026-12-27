// Must be set before any Date usage — Render runs UTC, SRI requires Ecuador time
process.env.TZ = 'America/Guayaquil';

import { createServer } from 'http';
import app from './app.js';
import pool from './config/database.js';
import env from './config/env.js';
import logger from './utils/logger.js';
import { migrateControlPlane } from './db/migrate.js';
import { initSocket } from './socket.js';
import { startInboxJobs } from './jobs/inboxJobs.js';

const PORT = env.port;
let httpServer;
let shutdownStarted = false;

const startServer = async () => {
  try {
    // Test database connection
    const result = await pool.query('SELECT NOW()');
    logger.info('Database connection successful');

    // Run control-plane migrations
    logger.info('Running control-plane migrations...');
    await migrateControlPlane();
    logger.info('Control-plane migrations completed');
    const securityEventsCheck = await pool.query(`
      SELECT to_regclass('public.security_events') AS table_name,
             count(*) AS index_count
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'security_events'
    `);
    const securityEvents = securityEventsCheck.rows[0];
    if (
      !securityEvents.table_name ||
      Number(securityEvents.index_count) < 4
    ) {
      throw new Error('Security events table or required indexes are missing');
    }
    logger.info('Security events table and indexes verified');

    logger.info('Tenant migrations are not run at application startup');

    // Attach Socket.io to the HTTP server
    httpServer = createServer(app);
    initSocket(httpServer);
    startInboxJobs();

    // Start server
    httpServer.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
      logger.info(`Environment: ${env.environment}`);
      logger.info(`CORS allowed origins: ${env.corsOrigin.join(', ')}`);
      // Keep-alive ping para evitar que Render (free tier) duerma el servicio
      if (env.environment === 'production' && process.env.RENDER_EXTERNAL_URL) {
        const pingUrl = `${process.env.RENDER_EXTERNAL_URL}/health`;
        setInterval(() => {
          fetch(pingUrl).catch(() => {});
        }, 14 * 60 * 1000); // cada 14 min
      }
    });
  } catch (error) {
    logger.error('Failed to start server:', error);
    console.error(error);
    process.exit(1);
  }
};

process.on('uncaughtException', err => {
  logger.error({ err }, '[PROCESS] uncaughtException — servidor sigue corriendo');
  console.error('[PROCESS] uncaughtException:', err);
});

process.on('unhandledRejection', reason => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  logger.error({ err: error }, '[PROCESS] unhandledRejection — servidor sigue corriendo');
  console.error('[PROCESS] unhandledRejection:', reason);
});

const shutdown = signal => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  logger.info({ signal }, 'Shutting down gracefully...');

  const closeHttpServer = httpServer?.listening
    ? new Promise(resolve => httpServer.close(resolve))
    : Promise.resolve();

  closeHttpServer
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch(error => {
      logger.error({ err: error }, 'Graceful shutdown failed');
      process.exit(1);
    });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer();
