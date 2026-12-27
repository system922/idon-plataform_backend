import assert from 'node:assert/strict';
import test from 'node:test';
import { createSale } from '../src/services/saleService.js';

function createSaleMock({
  cashSession = {
    id: 'session-1',
    journey_id: 'journey-1',
    branch_id: 1,
    emission_point_id: 8
  }
} = {}) {
  const state = {
    orders: [],
    items: [],
    payments: [],
    receivables: [],
    collaborators: []
  };
  let nextOrder = 1;
  const client = {
    state,
    async query(sql, params = []) {
      if (sql.includes('.cash_register_sessions')) {
        return {
          rows: cashSession && cashSession.id === params[0] ? [cashSession] : []
        };
      }
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [{
            has_session: true,
            has_journey: true,
            has_payment_session: true
          }]
        };
      }
      if (sql.includes('FROM "') && sql.includes('.emission_points')) {
        return { rows: [{ id: params[0] }] };
      }
      if (sql.includes('FROM "') && sql.includes('.branches')) {
        return { rows: [{ id: params[0] }] };
      }
      if (sql.includes('FROM "') && sql.includes('.pos_orders') &&
          sql.includes('WHERE notes LIKE')) {
        return { rows: [] };
      }
      if (sql.includes('get_next_order_number')) {
        return { rows: [{ next_number: nextOrder++ }] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.employees')) {
        return { rows: [{ id: params[0] }] };
      }
      if (sql.includes('FROM "') && sql.includes('.employees')) {
        return { rows: [{ id: params[0] }] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.pos_orders')) {
        const order = {
          id: `order-${state.orders.length + 1}`,
          order_number: params[0],
          status: params[2],
          branch_id: params[8],
          emission_point_id: params[9],
          subtotal: params[10],
          tax_amount: params[11],
          total: params[12],
          created_by: params[16],
          session_id: params[17],
          journey_id: params[18]
        };
        state.orders.push(order);
        return { rows: [order] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.pos_order_items')) {
        state.items.push({
          order_id: params[0],
          product_id: params[1],
          quantity: params[4]
        });
        return { rows: [{}] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.order_collaborators')) {
        state.collaborators.push({
          order_id: params[0],
          collaborator_id: params[1]
        });
        return { rows: [{}] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.pos_payments')) {
        state.payments.push({
          order_id: params[0],
          method: params[1],
          amount: params[2],
          session_id: params[4]
        });
        return { rows: [{}] };
      }
      if (sql.includes('SELECT id, order_number, branch_id, emission_point_id') &&
          sql.includes('.pos_orders')) {
        return {
          rows: [{
            id: params[0],
            order_number: 'TEST-1',
            branch_id: 1,
            emission_point_id: 8
          }]
        };
      }
      if (sql.includes('SELECT *') && sql.includes('.accounts_receivable')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.accounts_receivable')) {
        state.receivables.push({
          order_id: params[10],
          amount: params[3],
          paid_amount: params[4],
          balance: params[5],
          due_date: params[6],
          session_id: params[9]
        });
        return {
          rows: [{
            id: state.receivables.length,
            amount: params[3],
            paid_amount: params[4],
            balance: params[5]
          }]
        };
      }
      throw new Error(`Unexpected SQL in mock: ${sql.slice(0, 160)}`);
    }
  };
  return client;
}

test('sale rejects empty items', async () => {
  const client = createSaleMock();
  await assert.rejects(
    createSale({
      schemaName: 'tenant_test',
      businessId: 'b1',
      branchId: 1,
      emissionPointId: 8,
      userId: 'u1',
      cashSessionId: 'session-1',
      items: [],
      payments: [{ method: 'cash', amount: 10 }],
      client
    }),
    error => error.status === 400
  );
});

test('sale rejects payments that do not match total', async () => {
  const client = createSaleMock();
  await assert.rejects(
    createSale({
      schemaName: 'tenant_test',
      businessId: 'b1',
      branchId: 1,
      emissionPointId: 8,
      userId: 'u1',
      cashSessionId: 'session-1',
      items: [{ productId: 'p1', quantity: 1, unitPrice: 10, taxRate: 0, ivaAmount: 0 }],
      payments: [{ method: 'cash', amount: 5 }],
      client
    }),
    error => error.status === 400
  );
});

test('cash sale creates order, item and payment atomically', async () => {
  const client = createSaleMock();
  const result = await createSale({
    schemaName: 'tenant_test',
    businessId: 'b1',
    branchId: 1,
    emissionPointId: 8,
    userId: 'u1',
    cashSessionId: 'session-1',
    customerId: 'c1',
    collaboratorId: 'e1',
    items: [{ productId: 'p1', quantity: 2, unitPrice: 5, taxRate: 0, ivaAmount: 0 }],
    payments: [{ method: 'cash', amount: 10 }],
    idempotencyKey: 'sale-cash-1',
    client
  });
  assert.equal(result.order.status, 'paid');
  assert.equal(client.state.orders.length, 1);
  assert.equal(client.state.items.length, 1);
  assert.equal(client.state.payments.length, 1);
  assert.deepEqual(client.state.collaborators, [{
    order_id: result.order.id,
    collaborator_id: 'e1'
  }]);
});

test('sale uses the current users open cash session for branch and emission point', async () => {
  const client = createSaleMock({
    cashSession: {
      id: 'session-2',
      journey_id: 'journey-2',
      branch_id: 2,
      emission_point_id: 3
    }
  });
  const result = await createSale({
    schemaName: 'tenant_test',
    businessId: 'b1',
    branchId: 1,
    emissionPointId: 8,
    userId: 'u1',
    cashSessionId: 'session-2',
    items: [{ productId: 'p1', quantity: 1, unitPrice: 10, taxRate: 0, ivaAmount: 0 }],
    payments: [{ method: 'cash', amount: 10 }],
    client
  });
  assert.equal(result.order.branch_id, 2);
  assert.equal(result.order.emission_point_id, 3);
  assert.equal(result.order.created_by, 'u1');
  assert.equal(result.order.session_id, 'session-2');
  assert.equal(result.order.journey_id, 'journey-2');
  assert.equal(client.state.payments[0].session_id, 'session-2');
});

test('sale is rejected when the user has no open cash session', async () => {
  const client = createSaleMock({ cashSession: null });
  await assert.rejects(
    createSale({
      schemaName: 'tenant_test',
      businessId: 'b1',
      userId: 'u1',
      cashSessionId: 'session-1',
      items: [{ productId: 'p1', quantity: 1, unitPrice: 10, taxRate: 0, ivaAmount: 0 }],
      payments: [{ method: 'cash', amount: 10 }],
      client
    }),
    error => error.status === 409
  );
  assert.equal(client.state.orders.length, 0);
});

test('sale rejects a cash session different from the authorized session', async () => {
  const client = createSaleMock();
  await assert.rejects(
    createSale({
      schemaName: 'tenant_test',
      businessId: 'b1',
      userId: 'u1',
      cashSessionId: 'another-session',
      items: [{ productId: 'p1', quantity: 1, unitPrice: 10, taxRate: 0, ivaAmount: 0 }],
      payments: [{ method: 'cash', amount: 10 }],
      client
    }),
    error => error.status === 409
  );
  assert.equal(client.state.orders.length, 0);
});

test('mixed sale records immediate and credit portions', async () => {
  const client = createSaleMock();
  const result = await createSale({
    schemaName: 'tenant_test',
    businessId: 'b1',
    branchId: 1,
    emissionPointId: 8,
    userId: 'u1',
    cashSessionId: 'session-1',
    customerId: 'c1',
    items: [{ productId: 'p1', quantity: 1, unitPrice: 100, taxRate: 0, ivaAmount: 0 }],
    payments: [
      { method: 'cash', amount: 40 },
      { method: 'credit', amount: 60 }
    ],
    idempotencyKey: 'sale-mixed-1',
    client
  });
  assert.equal(result.creditAmount, 60);
  assert.equal(result.receivable.amount, 60);
  assert.equal(result.receivable.paid_amount, 0);
  assert.equal(result.receivable.balance, 60);
  assert.equal(client.state.payments.length, 1);
  assert.equal(client.state.payments[0].amount, 40);
  assert.equal(client.state.receivables.length, 1);
});

test('credit sale persists the receivable due date', async () => {
  const client = createSaleMock();
  await createSale({
    schemaName: 'tenant_test',
    businessId: 'b1',
    branchId: 1,
    emissionPointId: 8,
    userId: 'u1',
    cashSessionId: 'session-1',
    customerId: 'c1',
    items: [{ productId: 'p1', quantity: 1, unitPrice: 100, taxRate: 0, ivaAmount: 0 }],
    payments: [{ method: 'credit', amount: 100 }],
    dueDate: '2026-09-10',
    idempotencyKey: 'sale-credit-due-date',
    client
  });
  assert.equal(client.state.receivables[0].due_date, '2026-09-10');
});

test('credit sale rejects invalid due dates before creating an order', async () => {
  const client = createSaleMock();
  await assert.rejects(
    createSale({
      schemaName: 'tenant_test',
      businessId: 'b1',
      userId: 'u1',
      cashSessionId: 'session-1',
      customerId: 'c1',
      items: [{ productId: 'p1', quantity: 1, unitPrice: 100, taxRate: 0, ivaAmount: 0 }],
      payments: [{ method: 'credit', amount: 100 }],
      dueDate: '2026-02-31',
      client
    }),
    error => error.status === 400
  );
  assert.equal(client.state.orders.length, 0);
});
