import { getClient } from '../config/database.js';
import logger from './logger.js';
import { withConnectionRetry } from './databaseRetry.js';

export async function runInTransaction(operation, connect = getClient) {
  const client = await connect();
  let transactionStarted = false;

  try {
    await client.query('BEGIN');
    transactionStarted = true;

    const result = await operation(client);

    await client.query('COMMIT');
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        logger.error({ err: rollbackError }, 'Transaction rollback failed');
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function runInTransactionWithRetry(operation, {
  retries = 2,
  connect = getClient,
} = {}) {
  return withConnectionRetry(
    () => runInTransaction(operation, connect),
    { retries, delayMs: 250 }
  );
}
