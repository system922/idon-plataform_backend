import test from 'node:test';
import assert from 'node:assert/strict';
import { appendBranchCondition, resolveBranchScope } from './branchScope.js';

test('business-wide users can select an active branch or all branches', async () => {
  const dbQuery = async () => ({ rows: [{ id: 8 }] });
  const owner = { isOwner: true };

  assert.deepEqual(
    await resolveBranchScope('tenant_test', owner, '8', dbQuery),
    { branchId: 8, branchIds: [8], businessWide: true }
  );
  assert.deepEqual(
    await resolveBranchScope('tenant_test', owner, 'all', dbQuery),
    { branchId: null, branchIds: null, businessWide: true }
  );
});

test('other users are limited to their assigned branches', async () => {
  const dbQuery = async () => ({ rows: [{ id: 3 }, { id: 8 }] });
  const user = { userId: 'user-1', roleCode: 'employee' };

  assert.deepEqual(
    await resolveBranchScope('tenant_test', user, undefined, dbQuery),
    { branchId: null, branchIds: [3, 8], businessWide: false }
  );
  assert.deepEqual(
    await resolveBranchScope('tenant_test', user, '8', dbQuery),
    { branchId: 8, branchIds: [8], businessWide: false }
  );

  await assert.rejects(
    resolveBranchScope('tenant_test', user, '9', dbQuery),
    error => error.status === 403
  );
});

test('branch scope rejects malformed IDs and builds parameterized conditions', async () => {
  await assert.rejects(
    resolveBranchScope('tenant_test', { isOwner: true }, '1 OR 1=1'),
    error => error.status === 400
  );

  const params = [];
  assert.equal(
    appendBranchCondition('o', { branchId: null, branchIds: [3, 8] }, params),
    'o.branch_id = ANY($1::integer[])'
  );
  assert.deepEqual(params, [[3, 8]]);
});
