import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDashboardDateRange } from '../src/utils/dashboardDateRange.js';

test('accepts a valid dashboard date range of exactly 366 days', () => {
  assert.deepEqual(
    parseDashboardDateRange('2024-01-01', '2024-12-31'),
    { from: '2024-01-01', to: '2024-12-31' }
  );
});

test('rejects invalid dates, reversed ranges, and ranges over 366 days', () => {
  assert.equal(parseDashboardDateRange('2026-02-30', '2026-03-01'), null);
  assert.equal(parseDashboardDateRange('2026-03-02', '2026-03-01'), null);
  assert.equal(parseDashboardDateRange('2024-01-01', '2025-01-01'), null);
});
