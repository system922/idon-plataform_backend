import { createHash, randomUUID } from 'node:crypto';
import { redis } from '../config/redis.js';
import logger from './logger.js';
import {
  recordLockDenied,
  recordRateLimit,
  recordRedisCommand,
  recordCacheError,
  warnIfRedisQuotaApproaching,
} from './redisMetrics.js';

function measureRedisCommand(key, startedAt) {
  recordRedisCommand(key, Date.now() - startedAt);
  warnIfRedisQuotaApproaching();
}

const CONSUME_TOKEN_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
local ttl = redis.call('TTL', KEYS[1])
if current > tonumber(ARGV[1]) then
  return {0, current, ttl}
end
return {1, current, ttl}
`;

const ACQUIRE_LOCK_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) then
  return 1
end
return 0
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function logRedisFailure(operation, key, error) {
  logger.error(
    { operation, key, error: error.message },
    'Redis protection operation failed'
  );
}

export function normalizeIp(ip) {
  const value = typeof ip === 'string' ? ip.trim() : '';
  if (!value) return 'unknown';
  return value.replace(/^::ffff:/, '').replace(/[^a-zA-Z0-9:._-]/g, '_').slice(0, 64);
}

export function hashIdentifier(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32);
}

export function getRequestIp(req) {
  return normalizeIp(req.ip);
}

export async function consumeToken(key, limit, windowSeconds, redisClient = redis) {
  const startedAt = Date.now();
  try {
    const result = await redisClient.eval(
      CONSUME_TOKEN_SCRIPT,
      [key],
      [String(limit), String(windowSeconds)]
    );
    measureRedisCommand(key, startedAt);
    const allowed = Number(result?.[0]) === 1;
    const retryAfterSeconds = allowed
      ? 0
      : Math.max(1, Number(result?.[2]) || windowSeconds);

    if (!allowed) {
      recordRateLimit(key);
      logger.warn(
        { event: 'rate-limit-blocked', key, limit, count: Number(result?.[1]), retryAfterSeconds },
        'Rate limit exceeded'
      );
    }

    return {
      allowed,
      count: Number(result?.[1]) || 0,
      retryAfterSeconds,
      redisAvailable: true,
    };
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logRedisFailure('consume-token', key, error);
    recordCacheError(key);
    return {
      allowed: true,
      count: 0,
      retryAfterSeconds: 0,
      redisAvailable: false,
    };
  }
}

export async function acquireLock(key, ttlSeconds, redisClient = redis) {
  const ownerId = randomUUID();
  const startedAt = Date.now();

  try {
    const result = await redisClient.eval(
      ACQUIRE_LOCK_SCRIPT,
      [key],
      [ownerId, String(ttlSeconds)]
    );
    measureRedisCommand(key, startedAt);
    const acquired = Number(result) === 1;

    if (!acquired) {
      recordLockDenied(key);
      logger.warn({ event: 'lock-conflict', key, ttlSeconds }, 'Distributed lock already held');
    }

    return { acquired, ownerId, redisAvailable: true };
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logRedisFailure('acquire-lock', key, error);
    recordCacheError(key);
    return { acquired: true, ownerId, redisAvailable: false };
  }
}

export async function releaseLock(key, ownerId, redisClient = redis) {
  const startedAt = Date.now();
  try {
    const released = Number(await redisClient.eval(
      RELEASE_LOCK_SCRIPT,
      [key],
      [ownerId]
    )) === 1;
    measureRedisCommand(key, startedAt);

    if (released) {
      logger.info({ event: 'lock-released', key }, 'Distributed lock released');
    }

    return released;
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logRedisFailure('release-lock', key, error);
    recordCacheError(key);
    return false;
  }
}

export async function consumeEmailQuota({
  type,
  tenantId,
  userId,
  burstLimit,
  burstWindowSeconds,
  dailyLimit,
  redisClient = redis,
}) {
  const baseKey = `ratelimit:email:${type}:${tenantId}:${userId}`;
  const burst = await consumeToken(
    `${baseKey}:burst`,
    burstLimit,
    burstWindowSeconds,
    redisClient
  );

  if (!burst.allowed) return burst;

  const daily = await consumeToken(
    `${baseKey}:daily`,
    dailyLimit,
    24 * 60 * 60,
    redisClient
  );

  if (!daily.allowed) return daily;

  return {
    allowed: true,
    count: daily.count,
    retryAfterSeconds: 0,
    redisAvailable: burst.redisAvailable && daily.redisAvailable,
  };
}
