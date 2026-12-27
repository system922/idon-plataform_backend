import pg from 'pg';
import env from './env.js';
import { withConnectionRetry } from '../utils/databaseRetry.js';

const { Pool } = pg;

const pool = new Pool({
  connectionString: env.database.connectionString,
  ssl: env.database.ssl,
  options: '-c timezone=America/Guayaquil',
  max: 20,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 60000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  query_timeout: 30000,
});

pool.on('error', (err) => {
  console.error('Pool idle client error:', err);
});

export default pool;

export const query = async (text, params) => {
  const queryCallsite = new Error().stack;
  try {
    const result = await withConnectionRetry(
      () => pool.query(text, params),
      { retries: 2, delayMs: 250 }
    );
    return result;
  } catch (error) {
    if (error.code === '42P18') {
      console.error('Database error:', error.message, {
        code: error.code,
        callsite: queryCallsite,
      });
    } else if (
      error.message?.includes('timeout exceeded when trying to connect') ||
      error.message?.includes('Cannot use a pool after calling end')
    ) {
      console.error('Database pool unavailable:', {
        message: error.message,
        totalConnections: pool.totalCount,
        idleConnections: pool.idleCount,
        waitingRequests: pool.waitingCount,
      });
    } else {
      console.error('Database error:', error.message);
    }
    throw error;
  }
};

export const queryWithConnectionRetry = (text, params) => (
  withConnectionRetry(() => query(text, params))
);

export const getClient = async () => {
  return withConnectionRetry(
    () => pool.connect(),
    { retries: 2, delayMs: 250 }
  );
};