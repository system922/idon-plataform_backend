import logger from './logger.js';

const processStartedAt = Date.now();
let quotaWarningEmitted = false;
const metrics = {
  hits: 0,
  misses: 0,
  errors: 0,
  versionMisses: 0,
  invalidations: 0,
  rateLimits: 0,
  locksDenied: 0,
  redisCommands: 0,
  redisLatencyTotalMs: 0,
  redisLatencyCount: 0,
  cachedBytes: 0,
  byResource: {},
};

function resourceName(key) {
  if (key.startsWith('tenant:') && key.includes(':nav:')) return 'navigation';
  if (key.startsWith('tenant:') && key.includes(':settings')) return 'settings';
  if (key === 'global:fiscal:config') return 'fiscal';
  if (key.includes(':dashboard:')) return 'dashboard';
  if (key.includes(':report:')) return 'reports';
  if (key.startsWith('ratelimit:auth:')) return 'auth';
  if (key.startsWith('ratelimit:email:')) return 'email';
  if (key.startsWith('lock:')) return 'locks';
  if (key.includes(':owner:tree')) return 'owner-tree';
  if (key.includes(':modules-features')) return 'modules-features';
  if (key.includes(':odonto:')) return 'odontologia';
  return 'other';
}

function ensureResource(resource) {
  if (!metrics.byResource[resource]) {
    metrics.byResource[resource] = {
      hits: 0,
      misses: 0,
      errors: 0,
      versionMisses: 0,
      invalidations: 0,
      rateLimits: 0,
      locksDenied: 0,
      redisCommands: 0,
      redisLatencyTotalMs: 0,
      redisLatencyCount: 0,
      cachedBytes: 0,
    };
  }
  return metrics.byResource[resource];
}

function increment(field, key, amount = 1) {
  metrics[field] += amount;
  ensureResource(resourceName(key))[field] += amount;
}

export function recordRedisCommand(key, latencyMs) {
  increment('redisCommands', key);
  metrics.redisLatencyTotalMs += latencyMs;
  metrics.redisLatencyCount += 1;
  const resource = ensureResource(resourceName(key));
  resource.redisLatencyTotalMs += latencyMs;
  resource.redisLatencyCount += 1;
}

export function recordCacheHit(key, bytes = 0) {
  increment('hits', key);
  metrics.cachedBytes += bytes;
  ensureResource(resourceName(key)).cachedBytes += bytes;
}

export function recordCacheMiss(key) {
  increment('misses', key);
}

export function recordCacheError(key) {
  increment('errors', key);
}

export function recordVersionMiss(key) {
  increment('versionMisses', key);
}

export function recordInvalidation(key) {
  increment('invalidations', key);
}

export function recordRateLimit(key) {
  increment('rateLimits', key);
}

export function recordLockDenied(key) {
  increment('locksDenied', key);
}

export function getRedisMetrics() {
  const averageLatencyMs = metrics.redisLatencyCount
    ? Number((metrics.redisLatencyTotalMs / metrics.redisLatencyCount).toFixed(2))
    : 0;
  const byResource = Object.fromEntries(
    Object.entries(metrics.byResource).map(([resource, values]) => [
      resource,
      {
        ...values,
        averageLatencyMs: values.redisLatencyCount
          ? Number((values.redisLatencyTotalMs / values.redisLatencyCount).toFixed(2))
          : 0,
      },
    ])
  );

  return {
    hits: metrics.hits,
    misses: metrics.misses,
    errors: metrics.errors,
    versionMisses: metrics.versionMisses,
    invalidations: metrics.invalidations,
    rateLimits: metrics.rateLimits,
    locksDenied: metrics.locksDenied,
    redisCommands: metrics.redisCommands,
    averageLatencyMs,
    cachedBytes: metrics.cachedBytes,
    uptimeSeconds: Math.floor((Date.now() - processStartedAt) / 1000),
    byResource,
  };
}

export function resetRedisMetrics() {
  metrics.hits = 0;
  metrics.misses = 0;
  metrics.errors = 0;
  metrics.versionMisses = 0;
  metrics.invalidations = 0;
  metrics.rateLimits = 0;
  metrics.locksDenied = 0;
  metrics.redisCommands = 0;
  metrics.redisLatencyTotalMs = 0;
  metrics.redisLatencyCount = 0;
  metrics.cachedBytes = 0;
  metrics.byResource = {};
  quotaWarningEmitted = false;
}

export function warnIfRedisQuotaApproaching() {
  const monthlyLimit = Number.parseInt(
    process.env.REDIS_MONTHLY_COMMAND_LIMIT || '500000',
    10
  );
  const warningPercentage = Number.parseFloat(
    process.env.REDIS_QUOTA_WARNING_PERCENT || '80'
  );
  const threshold = monthlyLimit * (warningPercentage / 100);

  if (
    !quotaWarningEmitted &&
    Number.isFinite(threshold) &&
    threshold > 0 &&
    metrics.redisCommands >= threshold
  ) {
    quotaWarningEmitted = true;
    logger.warn(
      {
        event: 'redis-quota-warning',
        redisCommands: metrics.redisCommands,
        monthlyLimit,
        warningPercentage,
      },
      'Redis command quota is approaching the configured monthly limit'
    );
  }
}
