import { createHash } from 'node:crypto';
import {
  getCache,
  getCacheVersion,
  setCache,
} from './cacheHelper.js';

export const HISTORICAL_REPORT_TTL_SECONDS = 10 * 60;
export const CURRENT_REPORT_TTL_SECONDS = 60;

function normalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }

  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((normalized, key) => {
        normalized[key] = normalizeValue(value[key]);
        return normalized;
      }, {});
  }

  if (typeof value === 'string') {
    return value.trim();
  }

  return value ?? null;
}

export function normalizeReportParams(params) {
  return normalizeValue(params);
}

export function hashReportParams(params) {
  const normalized = normalizeReportParams(params);
  return createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex')
    .slice(0, 16);
}

export function getEcuadorDate(date = new Date()) {
  const ecuator = new Date(date.getTime() - (5 * 60 * 60 * 1000));
  return [
    ecuator.getUTCFullYear(),
    String(ecuator.getUTCMonth() + 1).padStart(2, '0'),
    String(ecuator.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function resolveReportRange(params, today = getEcuadorDate()) {
  const from = params.from ?? params.startDate ?? null;
  const to = params.to ?? params.endDate ?? null;

  if (from && to) {
    return { from, to };
  }

  const period = params.periodo || 'month';
  if (period === 'day') return { from: today, to: today };
  if (period === 'week') return { from: addDays(today, -7), to: today };
  if (period === 'quarter') {
    const month = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1;
    return {
      from: `${today.slice(0, 4)}-${String(month).padStart(2, '0')}-01`,
      to: today,
    };
  }
  if (period === 'year') return { from: `${today.slice(0, 4)}-01-01`, to: today };

  return { from: `${today.slice(0, 7)}-01`, to: today };
}

export function reportIncludesToday(from, to, today = getEcuadorDate()) {
  return from <= today && to >= today;
}

export function reportVersionKey(businessId, type) {
  return `tenant:${businessId}:report:${type}:version`;
}

export function reportCacheKey(businessId, type, version, from, to, paramsHash) {
  return `tenant:${businessId}:report:${type}:v${version}:from:${from}:to:${to}:params:${paramsHash}`;
}

export async function getCachedReport({ businessId, type, params, from, to }) {
  const version = await getCacheVersion(reportVersionKey(businessId, type));
  if (version === null) return null;

  const paramsHash = hashReportParams(params);
  const key = reportCacheKey(businessId, type, version, from, to, paramsHash);
  const cached = await getCache(key);

  return {
    key,
    paramsHash,
    version,
    response: cached !== null && cached.version === version
      ? cached.response
      : null,
  };
}

export async function setCachedReport({
  businessId,
  type,
  params,
  from,
  to,
  version,
  response,
}) {
  if (version === null) return;

  const paramsHash = hashReportParams(params);
  const key = reportCacheKey(businessId, type, version, from, to, paramsHash);
  const ttlSeconds = reportIncludesToday(from, to)
    ? CURRENT_REPORT_TTL_SECONDS
    : HISTORICAL_REPORT_TTL_SECONDS;

  await setCache(key, { version, response }, ttlSeconds);
}
