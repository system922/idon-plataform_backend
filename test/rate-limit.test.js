import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireLock,
  consumeEmailQuota,
  consumeToken,
  hashIdentifier,
  releaseLock,
} from '../src/utils/rateLimit.js';

function createRedisStub() {
  const values = new Map();
  const expirations = new Map();

  return {
    values,
    expirations,
    async eval(script, keys, args) {
      const key = keys[0];
      if (script.includes("redis.call('INCR'")) {
        const current = (values.get(key) || 0) + 1;
        values.set(key, current);
        if (current === 1) expirations.set(key, Number(args[1]));
        return [current > Number(args[0]) ? 0 : 1, current, expirations.get(key)];
      }
      if (script.includes("'NX', 'EX'")) {
        if (values.has(key)) return 0;
        values.set(key, args[0]);
        expirations.set(key, Number(args[1]));
        return 1;
      }
      if (script.includes("redis.call('GET'")) {
        if (values.get(key) !== args[0]) return 0;
        values.delete(key);
        expirations.delete(key);
        return 1;
      }
      throw new Error('Unexpected script');
    },
  };
}

test('consumeToken enforces an atomic limit and returns retry time', async () => {
  const redisClient = createRedisStub();
  const key = 'ratelimit:test';

  assert.equal((await consumeToken(key, 2, 60, redisClient)).allowed, true);
  assert.equal((await consumeToken(key, 2, 60, redisClient)).allowed, true);

  const blocked = await consumeToken(key, 2, 60, redisClient);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.count, 3);
  assert.equal(blocked.retryAfterSeconds, 60);
});

test('acquireLock and releaseLock require the owner token', async () => {
  const redisClient = createRedisStub();
  const key = 'lock:test';
  const first = await acquireLock(key, 30, redisClient);
  const second = await acquireLock(key, 30, redisClient);

  assert.equal(first.acquired, true);
  assert.equal(second.acquired, false);
  assert.equal(await releaseLock(key, second.ownerId, redisClient), false);
  assert.equal(await releaseLock(key, first.ownerId, redisClient), true);
  assert.equal((await acquireLock(key, 30, redisClient)).acquired, true);
});

test('Redis failures allow requests and operations without blocking', async () => {
  const failingRedis = {
    async eval() {
      throw new Error('Redis unavailable');
    },
  };

  assert.deepEqual(
    await consumeToken('ratelimit:failing', 1, 60, failingRedis),
    { allowed: true, count: 0, retryAfterSeconds: 0, redisAvailable: false }
  );
  const lock = await acquireLock('lock:failing', 30, failingRedis);
  assert.equal(lock.acquired, true);
  assert.equal(lock.redisAvailable, false);
});

test('hashIdentifier produces stable non-reversible keys', () => {
  assert.equal(hashIdentifier('User@Example.com'), hashIdentifier('user@example.com'));
  assert.notEqual(hashIdentifier('user@example.com'), 'user@example.com');
});

test('consumeEmailQuota enforces burst and daily limits', async () => {
  const redisClient = createRedisStub();
  const options = {
    type: 'campaign',
    tenantId: 'tenant-a',
    userId: 'user-a',
    burstLimit: 1,
    burstWindowSeconds: 60,
    dailyLimit: 2,
    redisClient,
  };

  assert.equal((await consumeEmailQuota(options)).allowed, true);
  assert.equal((await consumeEmailQuota(options)).allowed, false);

  const dailyOptions = {
    ...options,
    userId: 'user-b',
    burstLimit: 100,
  };
  assert.equal((await consumeEmailQuota(dailyOptions)).allowed, true);
  assert.equal((await consumeEmailQuota(dailyOptions)).allowed, true);
  assert.equal((await consumeEmailQuota(dailyOptions)).allowed, false);
});
