import { incrementCacheVersion } from './cacheHelper.js';
import { getEcuadorDate } from './reportCache.js';

const REPORT_TYPES = [
  'sales-summary',
  'products-stats',
  'products-sold',
  'advanced',
  'profit-detail',
];

export function dashboardVersionKey(businessId, date) {
  return `tenant:${businessId}:dashboard:version:${date}`;
}

export function reportVersionKey(businessId, type) {
  return `tenant:${businessId}:report:${type}:version`;
}

export async function invalidateDashboard(
  businessId,
  dates = [getEcuadorDate()],
  redisClient
) {
  if (!businessId) return;

  await Promise.all([...new Set(dates.filter(Boolean))]
    .map(date => incrementCacheVersion(dashboardVersionKey(businessId, date), redisClient)));
}

export async function invalidateReports(businessId, redisClient) {
  if (!businessId) return;

  await Promise.all(REPORT_TYPES.map(type =>
    incrementCacheVersion(reportVersionKey(businessId, type), redisClient)
  ));
}

export async function invalidateFinancialCaches(
  businessId,
  dates = [getEcuadorDate()],
  redisClient
) {
  await Promise.all([
    invalidateDashboard(businessId, dates, redisClient),
    invalidateReports(businessId, redisClient),
  ]);
}
