import test from 'node:test';
import assert from 'node:assert/strict';
import { getReceivableDashboardMetrics } from '../src/services/receivableDashboardMetrics.js';

test('cashier receivable balance is scoped to the current session and Ecuador day', async () => {
  const calls = [];
  const dbQuery = async (sql, params) => {
    calls.push({ sql, params });
    if (calls.length === 1) {
      return {
        rows: [{
          exists: true,
          has_receivable_session: true,
          has_order_session: true,
          has_receivable_source: true,
        }],
      };
    }
    return {
      rows: [{
        credit_sales_today: '12',
        credit_accounts_today: 1,
        receivable_balance: '8',
        receivable_count: 1,
      }],
    };
  };

  const metrics = await getReceivableDashboardMetrics(
    'tenant',
    '2026-12-22',
    {
      branchId: 2,
      emissionPointId: 3,
      sessionId: 'session-id',
      dateFrom: '2026-12-22',
      dateTo: '2026-12-22',
    },
    dbQuery
  );

  assert.equal(metrics.receivable_balance, 8);
  assert.equal(metrics.receivable_count, 1);
  assert.match(calls[1].sql, /ar\.session_id = \$4/);
  assert.match(calls[1].sql, /DATE\(ar\.created_at AT TIME ZONE 'America\/Guayaquil'\) >= \$5::date/);
  assert.match(calls[1].sql, /DATE\(ar\.created_at AT TIME ZONE 'America\/Guayaquil'\) <= \$6::date/);
  assert.deepEqual(calls[1].params, [
    '2026-12-22',
    2,
    3,
    'session-id',
    '2026-12-22',
    '2026-12-22',
  ]);
});

test('business-wide receivable balances honor selected dates and branch filters', async () => {
  const calls = [];
  const dbQuery = async (sql, params) => {
    calls.push({ sql, params });
    if (calls.length === 1) {
      return {
        rows: [{
          exists: true,
          has_receivable_session: true,
          has_order_session: true,
          has_receivable_source: true,
        }],
      };
    }
    return {
      rows: [{
        credit_sales_today: '0',
        credit_accounts_today: 0,
        receivable_balance: '20',
        receivable_count: 2,
      }],
    };
  };

  const metrics = await getReceivableDashboardMetrics(
    'tenant',
    '2026-12-22',
    {
      branchId: 4,
      emissionPointId: 5,
      dateFrom: '2026-12-01',
      dateTo: '2026-12-22',
    },
    dbQuery
  );

  assert.equal(metrics.receivable_balance, 20);
  assert.equal(metrics.receivable_count, 2);
  assert.doesNotMatch(calls[1].sql, /ar\.session_id =/);
  assert.deepEqual(calls[1].params, [
    '2026-12-22',
    4,
    5,
    '2026-12-01',
    '2026-12-22',
  ]);
});
