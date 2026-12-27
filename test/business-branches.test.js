import assert from 'node:assert/strict';
import test from 'node:test';
import {
  listActiveBusinessBranches,
  listBusinessBranches,
} from '../src/utils/businessBranches.js';

test('employee management branch options include every active business branch', async () => {
  let receivedQuery;

  const branches = await listActiveBusinessBranches('tenant_a', async sql => {
    receivedQuery = sql;
    return { rows: [{ id: 1, name: 'Main', active: true }] };
  });

  assert.match(receivedQuery, /FROM "tenant_a"\.branches/);
  assert.match(receivedQuery, /WHERE active = TRUE/);
  assert.doesNotMatch(receivedQuery, /user_branch_assignments/);
  assert.deepEqual(branches, [{ id: 1, name: 'Main', active: true }]);
});

test('business owners receive all active branches without requiring user assignments', async () => {
  let receivedQuery;
  let receivedParams;

  const branches = await listBusinessBranches({
    schemaName: 'tenant_a',
    userId: 'owner-a',
    isOwner: true,
    dbQuery: async (sql, params) => {
      receivedQuery = sql;
      receivedParams = params;
      return { rows: [{ id: 1, name: 'Main', active: true }] };
    },
  });

  assert.match(receivedQuery, /FROM "tenant_a"\.branches b/);
  assert.doesNotMatch(receivedQuery, /user_branch_assignments/);
  assert.deepEqual(receivedParams, []);
  assert.deepEqual(branches, [{ id: 1, name: 'Main', active: true }]);
});

test('employees only receive active branches assigned to them', async () => {
  let receivedQuery;
  let receivedParams;

  await listBusinessBranches({
    schemaName: 'tenant_a',
    userId: 'employee-a',
    isOwner: false,
    dbQuery: async (sql, params) => {
      receivedQuery = sql;
      receivedParams = params;
      return { rows: [] };
    },
  });

  assert.match(receivedQuery, /user_branch_assignments/);
  assert.match(receivedQuery, /b\.active = TRUE/);
  assert.deepEqual(receivedParams, ['employee-a']);
});
