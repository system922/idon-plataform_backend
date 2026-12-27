import { redis } from '../config/redis.js';
import logger from './logger.js';
import {
  recordCacheError,
  recordCacheHit,
  recordCacheMiss,
  recordInvalidation,
  recordRedisCommand,
  recordVersionMiss,
  warnIfRedisQuotaApproaching,
} from './redisMetrics.js';

function measureRedisCommand(key, startedAt) {
  recordRedisCommand(key, Date.now() - startedAt);
  warnIfRedisQuotaApproaching();
}

function logCacheEvent(event, key, error) {
  const details = { event, key };

  if (error) {
    logger.error({ ...details, error: error.message }, 'Redis cache error');
    return;
  }

  logger.info(details, `Redis cache ${event}`);
}

export async function getCache(key, redisClient = redis) {
  const startedAt = Date.now();
  let cachedValue;

  try {
    cachedValue = await redisClient.get(key);
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return null;
  }

  measureRedisCommand(key, startedAt);

  if (cachedValue === null || cachedValue === undefined) {
    logCacheEvent('miss', key);
    recordCacheMiss(key);
    return null;
  }

  try {
    const value = typeof cachedValue === 'string'
      ? JSON.parse(cachedValue)
      : cachedValue;

    logCacheEvent('hit', key);
    recordCacheHit(key, Buffer.byteLength(JSON.stringify(value), 'utf8'));
    return value;
  } catch (error) {
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return null;
  }
}

export async function setCache(key, value, ttlSeconds, redisClient = redis) {
  const startedAt = Date.now();
  try {
    await redisClient.set(key, JSON.stringify(value), { ex: ttlSeconds });
    measureRedisCommand(key, startedAt);
    return true;
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return false;
  }
}

export async function deleteCache(key, redisClient = redis) {
  const startedAt = Date.now();
  try {
    await redisClient.del(key);
    measureRedisCommand(key, startedAt);
    return true;
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return false;
  }
}

export async function getCacheVersion(key, redisClient = redis) {
  const startedAt = Date.now();
  let cachedVersion;

  try {
    cachedVersion = await redisClient.get(key);
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return null;
  }

  measureRedisCommand(key, startedAt);

  if (cachedVersion === null || cachedVersion === undefined) {
    logger.info({ event: 'version-miss', key }, 'Redis cache version miss');
    recordVersionMiss(key);
    return 0;
  }

  try {
    const version = Number.parseInt(String(cachedVersion), 10);
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error('Invalid cache version');
    }

    logger.info({ event: 'version-hit', key, version }, 'Redis cache version hit');
    return version;
  } catch (error) {
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return null;
  }
}

export async function incrementCacheVersion(key, redisClient = redis) {
  const startedAt = Date.now();
  try {
    const version = await redisClient.incr(key);
    measureRedisCommand(key, startedAt);
    logger.info({ event: 'version-increment', key, version }, 'Redis cache version incremented');
    recordInvalidation(key);
    return version;
  } catch (error) {
    measureRedisCommand(key, startedAt);
    logCacheEvent('error', key, error);
    recordCacheError(key);
    return null;
  }
}
