import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequireTreasuryScope } from './requireTreasuryScope.js';

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function runGuard({ req, role, dbQuery, scopeOptions = {} }) {
  const guard = createRequireTreasuryScope({
    dbQuery,
    getRole: async () => role,
    getTenantContext: async () => ({ schemaName: 'tenant_test', businessId: 'biz-1' }),
  })(scopeOptions);
  const res = createResponse();
  let nextCalled = false;
  await guard(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

test('cashier cannot access a BUSINESS box', async () => {
  const { res, nextCalled } = await runGuard({
    req: {
      params: {},
      query: {},
      body: { boxId: '00000000-0000-4000-8000-000000000001' },
      user: { userId: 'user-1', branchId: 3 },
    },
    role: { roleCode: 'cajero', roleName: 'Cajero', isOwner: false },
    dbQuery: async () => ({
      rows: [{
        id: '00000000-0000-4000-8000-000000000001',
        branch_id: null,
        scope_type: 'business',
        is_active: true,
      }],
    }),
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('cashier cannot access a box from another branch', async () => {
  const { res, nextCalled } = await runGuard({
    req: {
      params: {},
      query: {},
      body: {
        boxId: '00000000-0000-4000-8000-000000000002',
        branchId: 4,
      },
      user: { userId: 'user-1', branchId: 3 },
    },
    role: { roleCode: 'cajero', roleName: 'Cajero', isOwner: false },
    dbQuery: async sql => {
      if (sql.includes('cash_central_boxes')) {
        return {
          rows: [{
            id: '00000000-0000-4000-8000-000000000002',
            branch_id: 4,
            scope_type: 'branch',
            is_active: true,
          }],
        };
      }
      throw new Error('Unexpected database query');
    },
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('owner and admin may select a valid business-wide scope', async () => {
  for (const role of [
    { roleCode: 'owner', roleName: 'Owner', isOwner: true },
    { roleCode: 'admin', roleName: 'Admin', isOwner: false },
  ]) {
    const { res, nextCalled } = await runGuard({
      req: {
        params: {},
        query: {},
        body: {},
        user: { userId: 'business-wide-user' },
      },
      role,
      dbQuery: async () => ({ rows: [] }),
    });
    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, null);
  }
});

test('cashier is denied transfer access even with a branch context', async () => {
  const { res, nextCalled } = await runGuard({
    req: {
      params: {},
      query: {},
      body: {},
      user: { userId: 'cashier-1', branchId: 3 },
    },
    role: { roleCode: 'cajero', roleName: 'Cajero', isOwner: false },
    scopeOptions: { cashierForbidden: true },
    dbQuery: async () => {
      throw new Error('Database must not be queried');
    },
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('invalid box identifiers are rejected before querying tenant data', async () => {
  const { res, nextCalled } = await runGuard({
    req: {
      params: {},
      query: {},
      body: { boxId: 'not-a-uuid' },
      user: { userId: 'owner-1' },
    },
    role: { roleCode: 'owner', roleName: 'Owner', isOwner: true },
    dbQuery: async () => {
      throw new Error('Database must not be queried');
    },
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 400);
});
