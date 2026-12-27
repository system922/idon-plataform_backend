import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hashReportParams,
  reportIncludesToday,
  resolveReportRange,
} from '../src/utils/reportCache.js';
import {
  dashboardVersionKey,
  invalidateFinancialCaches,
  reportVersionKey,
} from '../src/utils/financialCache.js';

test('report params produce a stable normalized hash', () => {
  const first = hashReportParams({
    periodo: 'month',
    categoria: ' 1 ',
    order_by: 'quantity',
  });
  const second = hashReportParams({
    order_by: 'quantity',
    categoria: '1',
    periodo: 'month',
  });

  assert.equal(first, second);
  assert.equal(first.length, 16);
});

test('report range resolves relative periods and includes today', () => {
  assert.deepEqual(
    resolveReportRange({ periodo: 'day' }, '2026-12-15'),
    { from: '2026-12-15', to: '2026-12-15' }
  );
  assert.equal(reportIncludesToday('2026-12-10', '2026-12-15', '2026-12-15'), true);
  assert.equal(reportIncludesToday('2026-12-01', '2026-12-10', '2026-12-15'), false);
});

test('financial invalidation increments dashboard and report versions', async () => {
  const values = new Map();
  const redisClient = {
    async incr(key) {
      const next = (values.get(key) || 0) + 1;
      values.set(key, next);
      return next;
    },
  };

  await invalidateFinancialCaches('tenant-a', ['2026-12-15'], redisClient);

  assert.equal(values.get(dashboardVersionKey('tenant-a', '2026-12-15')), 1);
  assert.equal(values.get(reportVersionKey('tenant-a', 'sales-summary')), 1);
  assert.equal(values.get(reportVersionKey('tenant-a', 'profit-detail')), 1);
});
