import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPaymentOptionsHandler,
  parseManualMovementPayload,
  schemaFor,
} from '../src/routes/treasuryRoutes.js';
import { getBalance } from '../src/services/cashCentralService.js';
import { resolveTenantContext } from '../src/utils/tenantHelper.js';

const businessId = '123e4567-e89b-12d3-a456-426614174001';
const userId = '123e4567-e89b-12d3-a456-426614174002';

function createTenantQuery() {
  return async sql => {
    if (sql.includes('JOIN public.business_users bu')) {
      return { rows: [{ schema_name: 'tenant_prueba_final' }] };
    }
    if (sql.includes('FROM "tenant_prueba_final".users')) {
      return { rows: [{ is_active: true }] };
    }
    throw new Error(`Unexpected tenant query: ${sql}`);
  };
}

function createPaymentOptionsRequest(scope) {
  return {
    originalUrl: `/api/treasury/payment-options?scope=${scope}`,
    headers: {},
    query: { scope, ...(scope === 'branch' ? { branchId: '1' } : {}) },
    user: {
      userId,
      businessId,
      schemaName: 'tenant_prueba_final',
      branchId: 1,
      userType: 'schema_employee',
      isOwner: false,
    },
    treasuryScope: { branchId: scope === 'branch' ? 1 : null },
  };
}

test('manual treasury movement normalizes method and validates positive amount', () => {
  assert.deepEqual(
    parseManualMovementPayload({
      direction: 'in',
      movementType: 'manual_income',
      paymentMethod: 'efectivo',
      amount: '12.50',
    }, 'manual-key'),
    {
      direction: 'in',
      movementType: 'manual_income',
      paymentMethod: 'cash',
      amount: 12.5,
      withdrawalSubtype: null,
      idempotencyKey: 'manual-key',
    }
  );
});

test('manual treasury movement rejects invalid amount, direction, and transfer types', () => {
  for (const input of [
    { direction: 'in', movementType: 'manual', paymentMethod: 'cash', amount: 0 },
    { direction: 'sideways', movementType: 'manual', paymentMethod: 'cash', amount: 1 },
    { direction: 'out', movementType: 'transfer_out', paymentMethod: 'cash', amount: 1 },
    { direction: 'in', movementType: 'withdrawal', paymentMethod: 'cash', amount: 1 },
  ]) {
    assert.throws(
      () => parseManualMovementPayload(input),
      error => error.status === 400
    );
  }
});

test('withdrawal requires one of the supported subtypes', () => {
  assert.throws(
    () => parseManualMovementPayload({
      direction: 'out',
      movementType: 'withdrawal',
      paymentMethod: 'cash',
      amount: 20,
    }),
    error => error.status === 400
  );
  assert.equal(
    parseManualMovementPayload({
      direction: 'out',
      movementType: 'withdrawal',
      paymentMethod: 'cash',
      amount: 20,
      withdrawalSubtype: 'bank_deposit',
    }).withdrawalSubtype,
    'bank_deposit'
  );
});

test('payment-options resolves validated tenant context for business and branch scopes', async () => {
  for (const scope of ['business', 'branch']) {
    const req = createPaymentOptionsRequest(scope);
    const tenantQuery = createTenantQuery();
    const getTenantContext = request => resolveTenantContext(request, tenantQuery);
    await getTenantContext(req);

    delete req.schemaName;
    await getTenantContext(req);
    assert.equal(req.schemaName, 'tenant_prueba_final');
    delete req.schemaName;
    const handler = createPaymentOptionsHandler({
      getSchema: request => schemaFor(request, getTenantContext),
      dbQuery: async sql => {
        if (sql.includes('cash_central_boxes')) {
          assert.match(sql, /"tenant_prueba_final"\.cash_central_boxes/);
          return {
            rows: [{
              id: '123e4567-e89b-12d3-a456-426614174003',
              branch_id: scope === 'branch' ? 1 : null,
              scope_type: scope,
              code: 'BOX-1',
              name: 'Caja prueba',
              is_active: true,
              opening_balance: '0',
            }],
          };
        }
        if (sql.includes('emission_points')) return { rows: [] };
        throw new Error(`Unexpected payment-options query: ${sql}`);
      },
      getBalanceForBox: async ({ schemaName, boxId }) => {
        assert.equal(schemaName, 'tenant_prueba_final');
        return { boxId, total: 0 };
      },
    });
    const res = {
      statusCode: 200,
      body: null,
      json(body) {
        this.body = body;
      },
    };

    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.boxes[0].balance.total, 0);
    assert.deepEqual(res.body.emissionPoints, []);
    assert.equal(req.schemaName, 'tenant_prueba_final');
  }
});

test('getBalance rejects a quoted identifier as a tenant schema name', async () => {
  await assert.rejects(
    getBalance({
      schemaName: '"tenant_prueba_final"',
      boxId: '123e4567-e89b-12d3-a456-426614174003',
    }),
    error => error.status === 400 && error.message === 'Business context required'
  );
});

test('payment-options rejects a missing verified business context without querying tenant data', async () => {
  const req = {
    originalUrl: '/api/treasury/payment-options?scope=business',
    headers: { 'x-business-id': businessId, 'x-owner-context': 'true' },
    query: { scope: 'business' },
    user: { userId, branchId: 1, userType: 'schema_employee', isOwner: false },
    treasuryScope: { branchId: null },
  };
  let tenantQueryCalled = false;
  const getTenantContext = request => resolveTenantContext(request, async sql => {
    if (sql.includes('INSERT INTO')) return { rows: [{ id: 'mock-audit-event' }] };
    tenantQueryCalled = true;
    return { rows: [] };
  });
  let tenantDataQueried = false;
  const handler = createPaymentOptionsHandler({
    getSchema: request => schemaFor(request, getTenantContext),
    dbQuery: async () => {
      tenantDataQueried = true;
      return { rows: [] };
    },
  });
  const res = { statusCode: 200, json() {} };

  await assert.rejects(handler(req, res), error => error.status === 403);
  assert.equal(tenantQueryCalled, false);
  assert.equal(tenantDataQueried, false);
});

test('schemaFor rejects an invalid resolved schema instead of quoting client-controlled input', async () => {
  await assert.rejects(
    schemaFor(
      { schemaName: 'tenant_prueba_final' },
      async () => ({
        businessId,
        schemaName: 'tenant_prueba_final"; DROP SCHEMA public;--',
      })
    ),
    error => error.status === 403
  );
});
