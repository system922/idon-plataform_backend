import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createBoxBalanceHandler,
  createBoxesHandler,
  createPaymentOptionsHandler,
  createTransfersListHandler,
  parseManualMovementPayload,
  parseTransferMethods,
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

test('transfer payload accepts multiple unique payment methods and computes the total', () => {
  assert.deepEqual(
    parseTransferMethods({
      methods: [
        { paymentMethod: 'efectivo', amount: '12.50' },
        { paymentMethod: 'transferencia', amount: '7.25' },
      ],
    }),
    {
      methods: [
        { paymentMethod: 'cash', amount: 12.5 },
        { paymentMethod: 'transfer', amount: 7.25 },
      ],
      amount: 19.75,
    }
  );
  assert.deepEqual(
    parseTransferMethods({ paymentMethod: 'cash', amount: '3.00' }),
    {
      methods: [{ paymentMethod: 'cash', amount: 3 }],
      amount: 3,
    }
  );
  assert.throws(
    () => parseTransferMethods({
      methods: [
        { paymentMethod: 'cash', amount: 1 },
        { paymentMethod: 'efectivo', amount: 2 },
      ],
    }),
    error => error.status === 400
  );
});

test('boxes response includes the current balance from posted movements', async () => {
  const handler = createBoxesHandler({
    getSchema: () => 'tenant_prueba_final',
    dbQuery: async (sql, params) => {
      assert.match(sql, /cash_central_movements/);
      assert.match(sql, /SUM\(CASE WHEN direction = 'in' THEN amount ELSE -amount END\)/);
      assert.match(sql, /status = 'posted'/);
      assert.deepEqual(params, [null, 1]);
      return {
        rows: [{
          id: '123e4567-e89b-12d3-a456-426614174003',
          branch_id: 1,
          scope_type: 'branch',
          code: 'BOX-1',
          name: 'Caja prueba',
          opening_balance: '10.00',
          current_balance: '25.50',
        }],
      };
    },
  });
  const res = {
    body: null,
    json(body) {
      this.body = body;
    },
  };

  await handler({ query: {}, treasuryScope: { branchId: 1 } }, res);

  assert.equal(res.body.boxes[0].current_balance, '25.50');
});

test('balance handler returns method balances for the authorized box', async () => {
  const handler = createBoxBalanceHandler({
    getSchema: request => {
      request.schemaName = 'tenant_prueba_final';
      return 'tenant_prueba_final';
    },
    getBalanceForBox: async ({ schemaName, boxId }) => {
      assert.equal(schemaName, 'tenant_prueba_final');
      assert.equal(boxId, '123e4567-e89b-12d3-a456-426614174003');
      return {
        totalBalance: 32.5,
        byMethod: { cash: { balance: 20 }, transfer: { balance: 12.5 } },
      };
    },
  });
  const res = {
    body: null,
    json(body) {
      this.body = body;
    },
  };

  await handler({
    treasuryScope: {
      box: { id: '123e4567-e89b-12d3-a456-426614174003' },
    },
  }, res);

  assert.equal(res.body.totalBalance, 32.5);
  assert.equal(res.body.byMethod.transfer.balance, 12.5);
});

test('transfers list returns one transaction with its source movement methods', async () => {
  const methods = [
    { payment_method: 'cash', amount: '12.50' },
    { payment_method: 'transfer', amount: '7.25' },
  ];
  const handler = createTransfersListHandler({
    getSchema: () => '"tenant_prueba_final"',
    dbQuery: async (sql, params) => {
      assert.match(sql, /jsonb_agg/);
      assert.match(sql, /movement\.transfer_id = t\.id/);
      assert.match(sql, /movement\.direction = 'out'/);
      assert.deepEqual(params, [null, null, null, null, 50, 0]);
      return {
        rows: [{
          id: '123e4567-e89b-12d3-a456-426614174003',
          amount: '19.75',
          methods,
        }],
      };
    },
  });
  const res = {
    body: null,
    json(body) {
      this.body = body;
    },
  };

  await handler({
    query: { limit: '50', offset: '0' },
    treasuryScope: { box: null, branchId: null },
  }, res);

  assert.equal(res.body.transfers.length, 1);
  assert.equal(res.body.transfers[0].amount, '19.75');
  assert.deepEqual(res.body.transfers[0].methods, methods);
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
