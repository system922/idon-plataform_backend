import assert from 'node:assert/strict';
import test from 'node:test';
import { isTransientConnectionError, withConnectionRetry } from './databaseRetry.js';

test('retries transient PostgreSQL connection termination with exponential backoff', async () => {
  const delays = [];
  let attempts = 0;
  const result = await withConnectionRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error('Connection terminated unexpectedly');
    return 'connected';
  }, {
    sleep: async delay => delays.push(delay),
  });

  assert.equal(result, 'connected');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test('does not retry non-connection database errors', async () => {
  let attempts = 0;
  await assert.rejects(
    withConnectionRetry(async () => {
      attempts += 1;
      throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
    }, { sleep: async () => {} }),
    /relation does not exist/
  );
  assert.equal(attempts, 1);
  assert.equal(isTransientConnectionError({ code: '08006' }), true);
});
