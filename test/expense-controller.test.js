import assert from 'node:assert/strict';
import test from 'node:test';
import { assertExpenseCashDayIsOpen } from '../src/controllers/expenseController.js';

test('expense modification is allowed when its branch cash day has no closing', async () => {
  const client = {
    async query(sql, params) {
      assert.match(sql, /closing\.closing_date = \$1::date/);
      assert.match(sql, /COALESCE\(closing\.branch_id, session\.branch_id\) = \$2/);
      assert.deepEqual(params, ['2026-12-29', 3]);
      return { rows: [{ is_closed: false }] };
    },
  };

  await assertExpenseCashDayIsOpen(client, 'tenant_test', {
    date: '2026-12-29',
    branch_id: 3,
  });
});

test('expense modification is rejected when its branch cash day is closed', async () => {
  const client = {
    async query() {
      return { rows: [{ is_closed: true }] };
    },
  };

  await assert.rejects(
    assertExpenseCashDayIsOpen(client, 'tenant_test', {
      date: '2026-12-29',
      branch_id: 3,
    }),
    error => error.status === 409 && /jornada de caja.*cerrada/.test(error.message)
  );
});

test('expenses without a branch do not query branch cash closings', async () => {
  const client = {
    async query() {
      assert.fail('Cash closing query should not run without an expense branch');
    },
  };

  await assertExpenseCashDayIsOpen(client, 'tenant_test', {
    date: '2026-12-29',
    branch_id: null,
  });
});
