import assert from 'node:assert/strict';
import test from 'node:test';
import { isUserWithinBranchScope } from './User.js';

test('a branch manager can manage users whose assignments stay in scope', async () => {
  const allowed = await isUserWithinBranchScope(
    'tenant_test',
    'user-1',
    [3],
    async (sql, params) => {
      assert.match(sql, /branch_id = ANY\(\$2::integer\[\]\)/);
      assert.deepEqual(params, ['user-1', [3]]);
      return { rows: [{ total: 1, in_scope: 1 }] };
    }
  );

  assert.equal(allowed, true);
});

test('a branch manager cannot manage users assigned outside their scope', async () => {
  const allowed = await isUserWithinBranchScope(
    'tenant_test',
    'user-1',
    [3],
    async () => ({ rows: [{ total: 2, in_scope: 1 }] })
  );

  assert.equal(allowed, false);
});

test('unassigned users are not manageable through a branch-scoped account', async () => {
  const allowed = await isUserWithinBranchScope(
    'tenant_test',
    'user-1',
    [3],
    async () => ({ rows: [{ total: 0, in_scope: 0 }] })
  );

  assert.equal(allowed, false);
});
