import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import test from 'node:test';
import app from '../src/app.js';
import env from '../src/config/env.js';
import {
  getRedisMetrics,
  recordCacheError,
  recordCacheHit,
  recordCacheMiss,
  recordInvalidation,
  recordLockDenied,
  recordRateLimit,
  recordRedisCommand,
  recordVersionMiss,
  resetRedisMetrics,
} from '../src/utils/redisMetrics.js';
import {
  getCache,
  getCacheVersion,
  incrementCacheVersion,
} from '../src/utils/cacheHelper.js';

test('redis metrics aggregate global and per-resource counters', () => {
  resetRedisMetrics();
  recordRedisCommand('tenant:a:nav:v1:user:u:role:owner', 10);
  recordCacheHit('tenant:a:nav:v1:user:u:role:owner', 128);
  recordCacheMiss('tenant:a:nav:v1:user:u:role:owner');
  recordCacheError('tenant:a:nav:v1:user:u:role:owner');
  recordVersionMiss('tenant:a:nav:version');
  recordInvalidation('tenant:a:nav:version');
  recordRateLimit('ratelimit:auth:login:127.0.0.1:user');
  recordLockDenied('lock:tenant:a:invoice:id:resend');

  const metrics = getRedisMetrics();
  assert.equal(metrics.hits, 1);
  assert.equal(metrics.misses, 1);
  assert.equal(metrics.errors, 1);
  assert.equal(metrics.versionMisses, 1);
  assert.equal(metrics.invalidations, 1);
  assert.equal(metrics.rateLimits, 1);
  assert.equal(metrics.locksDenied, 1);
  assert.equal(metrics.redisCommands, 1);
  assert.equal(metrics.averageLatencyMs, 10);
  assert.equal(metrics.cachedBytes, 128);
  assert.equal(metrics.byResource.navigation.hits, 1);
  assert.equal(metrics.byResource.auth.rateLimits, 1);
  assert.equal(metrics.byResource.locks.locksDenied, 1);
});

test('cache helper metrics remain available when Redis fails', async () => {
  resetRedisMetrics();

  const failingRedis = {
    async get() {
      throw new Error('Redis unavailable');
    },
    async incr() {
      throw new Error('Redis unavailable');
    },
  };

  assert.equal(await getCache('tenant:a:settings', failingRedis), null);
  assert.equal(
    await incrementCacheVersion('tenant:a:nav:version', failingRedis),
    null
  );
  const metrics = getRedisMetrics();
  assert.equal(metrics.errors, 2);
  assert.equal(metrics.byResource.settings.errors, 1);
  assert.equal(metrics.byResource.navigation.errors, 1);
});

test('malformed cache values record one Redis command and one error', async () => {
  resetRedisMetrics();
  const redisClient = {
    async get(key) {
      return key.endsWith(':version') ? 'not-a-version' : '{invalid-json';
    },
  };

  assert.equal(await getCache('tenant:a:settings', redisClient), null);
  assert.equal(
    await getCacheVersion('tenant:a:nav:version', redisClient),
    null
  );

  const metrics = getRedisMetrics();
  assert.equal(metrics.redisCommands, 2);
  assert.equal(metrics.errors, 2);
  assert.equal(metrics.byResource.settings.redisCommands, 1);
  assert.equal(metrics.byResource.navigation.redisCommands, 1);
});

test('cache metrics endpoint is admin-only and returns process metrics', async () => {
  resetRedisMetrics();
  const server = app.listen(0, '127.0.0.1');
  const baseUrl = await new Promise((resolve) => {
    server.once('listening', () => {
      resolve(`http://127.0.0.1:${server.address().port}/api/internal/cache-metrics`);
    });
  });

  const tokenFor = (roleCode) => jwt.sign(
    { userId: 'metrics-test', roleCode },
    env.jwt.secret,
    { expiresIn: '1m' }
  );

  try {
    const unauthorized = await fetch(baseUrl);
    assert.equal(unauthorized.status, 401);

    const forbidden = await fetch(baseUrl, {
      headers: { authorization: `Bearer ${tokenFor('employee')}` },
    });
    assert.equal(forbidden.status, 403);

    const response = await fetch(baseUrl, {
      headers: { authorization: `Bearer ${tokenFor('admin')}` },
    });
    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.hits, 0);
    assert.equal(body.data.misses, 0);
    assert.equal(body.data.errors, 0);
    assert.equal(body.data.invalidations, 0);
    assert.equal(body.data.rateLimits, 0);
    assert.equal(body.data.locksDenied, 0);
    assert.equal(typeof body.data.averageLatencyMs, 'number');
    assert.equal(typeof body.data.uptimeSeconds, 'number');
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
