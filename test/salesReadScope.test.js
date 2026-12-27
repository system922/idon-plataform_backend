import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSalesScopeConditions,
  resolveSalesReadScope,
} from '../src/utils/salesReadScope.js';

test('accounting SRI read access can query all business branches', async () => {
  const dbQuery = async () => {
    throw new Error('Business-wide reads must not query an active cash session');
  };
  const scope = await resolveSalesReadScope({
    user: { userId: 'accountant-1', roleCode: 'accountant' },
    accountingSriRead: true,
    query: {},
  }, 'tenant_test', dbQuery);

  assert.deepEqual(scope, {
    allowed: true,
    branchId: null,
    emissionPointId: null,
    businessWide: true,
    accountingSriRead: true,
  });
  const conditions = [];
  const params = [];
  assert.equal(appendSalesScopeConditions(scope, 'cn', conditions, params), true);
  assert.deepEqual(conditions, []);
  assert.deepEqual(params, []);
});

test('business-wide readers can narrow results to a selected branch', async () => {
  const scope = await resolveSalesReadScope({
    user: { userId: 'accountant-1', roleCode: 'accountant' },
    accountingSriRead: true,
    query: { branch_id: '12' },
  }, 'tenant_test', async () => {
    throw new Error('Branch-filtered business-wide reads must not query a cash session');
  });
  const conditions = [];
  const params = [];

  assert.equal(scope.allowed, true);
  assert.equal(scope.branchId, 12);
  assert.equal(
    appendSalesScopeConditions(scope, 'cn', conditions, params),
    true
  );
  assert.deepEqual(conditions, ['cn.branch_id = $1']);
  assert.deepEqual(params, [12]);
});
