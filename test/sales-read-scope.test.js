import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendSalesScopeConditions,
  resolveSalesReadScope,
} from '../src/utils/salesReadScope.js';

test('owner and administrator receive business-wide scope by default', async () => {
  for (const user of [{ userType: 'owner' }, { roleCode: 'admin' }]) {
    const scope = await resolveSalesReadScope(
      { user, query: {} },
      'tenant_example',
      async () => {
        assert.fail('business-wide users should not need a cash-session lookup');
      }
    );

    assert.deepEqual(scope, {
      allowed: true,
      branchId: null,
      emissionPointId: null,
      businessWide: true,
    });
  }
});

test('operator scope comes from the current user open session, not request filters', async () => {
  const calls = [];
  const scope = await resolveSalesReadScope({
    user: { userId: 25, roleCode: 'cashier' },
    query: { branch_id: '90', emission_point_id: '91' },
  }, 'tenant_example', async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('cash_register_sessions')) {
      assert.deepEqual(params, [25]);
      return { rows: [{ branch_id: 3, emission_point_id: 8 }] };
    }
    assert.deepEqual(params, [8, 3]);
    return { rows: [{ id: 8 }] };
  });

  assert.deepEqual(scope, {
    allowed: true,
    branchId: 3,
    emissionPointId: 8,
    businessWide: false,
  });
  assert.equal(calls.length, 2);
});

test('operator without a session or valid JWT context is denied a sales scope', async () => {
  const scope = await resolveSalesReadScope({
    user: { userId: 25, roleCode: 'cashier' },
    query: { branch_id: '3', emission_point_id: '8' },
  }, 'tenant_example', async () => ({ rows: [] }));

  assert.equal(scope.allowed, false);
  assert.equal(scope.branchId, null);
  assert.equal(scope.emissionPointId, null);
});

test('scope conditions bind branch and emission point to SQL parameters', () => {
  const conditions = [];
  const params = ['existing'];

  assert.equal(appendSalesScopeConditions({
    allowed: true,
    branchId: 3,
    emissionPointId: 8,
  }, 'o', conditions, params), true);
  assert.deepEqual(conditions, ['o.branch_id = $2', 'o.emission_point_id = $3']);
  assert.deepEqual(params, ['existing', 3, 8]);
});
