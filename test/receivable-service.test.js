import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertIdempotencyPayload,
  createPaymentPayloadHash,
  getReceivableBalance,
  registerPayment
} from '../src/services/receivableService.js';

function createReceivableMock(initial = {}) {
  const state = {
    openSessionId: initial.openSessionId ?? null,
    sessionLookupUserId: null,
    receivable: {
      id: 10,
      amount: initial.amount ?? 100,
      paid_amount: initial.paidAmount ?? 0,
      balance: initial.balance ?? initial.amount ?? 100,
      status: initial.status ?? 'pending',
      branch_id: initial.branchId ?? 1,
      emission_point_id: initial.emissionPointId ?? 8,
      customer_id: null,
      order_number: 'ORD-1',
      source_type: 'pos_order',
      source_id: '00000000-0000-0000-0000-000000000010'
    },
    payments: [],
    centralBoxAvailable: initial.centralBoxAvailable !== false,
    centralBox: {
      id: 'cash-central-branch',
      branch_id: initial.branchId ?? 1,
      scope_type: 'branch',
      is_active: true,
      opening_balance: '0.00'
    },
    centralMovements: []
  };
  const client = {
    state,
    async query(sql, params = []) {
      if (sql.includes('cash_register_sessions')) {
        state.sessionLookupUserId = params[2];
        return {
          rows: state.openSessionId ? [{ id: state.openSessionId }] : []
        };
      }
      if (sql.includes('information_schema.columns') &&
          sql.includes('receivable_payments')) {
        return { rows: [{ has_session: true }] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE scope_type = $1')) {
        return {
          rows: state.centralBoxAvailable &&
            params[0] === 'branch' &&
            Number(params[2]) === Number(state.centralBox.branch_id)
            ? [{ ...state.centralBox }]
            : []
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE id = $1') &&
          sql.includes('FOR UPDATE')) {
        return {
          rows: params[0] === state.centralBox.id ? [{ ...state.centralBox }] : []
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('WHERE idempotency_key = $1')) {
        return {
          rows: state.centralMovements
            .filter(row => row.idempotency_key === params[0])
            .slice(0, 1)
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_movements')) {
        const movement = {
          id: `central-${state.centralMovements.length + 1}`,
          box_id: params[0],
          branch_id: params[1],
          direction: params[2],
          payment_method: params[3],
          amount: String(params[4]),
          movement_type: params[5],
          withdrawal_subtype: params[6],
          source_type: params[7],
          source_id: params[8],
          reference_number: params[9],
          journey_id: params[10],
          session_id: params[11],
          closing_id: params[12],
          receivable_id: params[13],
          purchase_receipt_id: params[14],
          expense_id: params[15],
          transfer_id: params[16],
          user_id: params[17],
          notes: params[18],
          idempotency_key: params[19],
          status: 'posted'
        };
        state.centralMovements.push(movement);
        return { rows: [movement] };
      }
      if (sql.includes('SELECT opening_balance') &&
          sql.includes('FROM "tenant_test".cash_central_boxes')) {
        return { rows: [{ opening_balance: state.centralBox.opening_balance }] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('COALESCE(SUM(CASE WHEN direction')) {
        const rows = state.centralMovements.filter(row =>
          row.box_id === params[0] &&
          row.payment_method === params[1] &&
          row.status === 'posted'
        );
        return {
          rows: [{
            income: String(rows.filter(row => row.direction === 'in')
              .reduce((sum, row) => sum + Number(row.amount), 0)),
            expense: String(rows.filter(row => row.direction === 'out')
              .reduce((sum, row) => sum + Number(row.amount), 0))
          }]
        };
      }
      if (sql.includes('UPDATE "tenant_test".receivable_payments')) {
        const paymentId = params.length === 4
          ? params[3]
          : params.length === 3 ? params[2] : params[1];
        const payment = state.payments.find(row => row.id === paymentId);
        if (payment) {
          if (params.length === 4) {
            payment.cash_central_box_id = params[0];
            payment.central_movement_id = params[1];
            payment.branch_id = params[2];
          } else if (params.length === 3) {
            payment.cash_central_box_id = params[0];
            payment.central_movement_id = null;
            payment.branch_id = params[1];
          } else {
            payment.cash_central_box_id = null;
            payment.central_movement_id = null;
            payment.branch_id = params[0];
          }
        }
        return { rows: payment ? [payment] : [] };
      }
      if (sql.includes('FROM "') && sql.includes('.accounts_receivable') &&
          sql.includes('FOR UPDATE') && sql.includes('WHERE id = $1')) {
        if (Number(params[0]) !== state.receivable.id) return { rows: [] };
        return { rows: [{ ...state.receivable }] };
      }
      if (sql.includes('COALESCE(SUM(amount)') && sql.includes('receivable_payments')) {
        return {
          rows: [{
            paid: state.payments.reduce((sum, payment) => sum + Number(payment.amount), 0)
          }]
        };
      }
      if (sql.includes('COALESCE(SUM(amount)') &&
          sql.includes('credit_note_applications')) {
        return { rows: [{ credited: 0 }] };
      }
      if (sql.includes('FROM "') && sql.includes('.receivable_payments') &&
          sql.includes('WHERE receivable_id = $1')) {
        return {
          rows: state.payments
            .filter(payment => payment.receivable_id === Number(params[0]))
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
        };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.receivable_payments')) {
        const payment = {
          id: `p-${state.payments.length + 1}`,
          receivable_id: params[0],
          amount: params[1],
          payment_method: params[2],
          reference_number: params[3],
          user_id: params[4],
          notes: params[5],
          session_id: sql.includes('session_id') ? params[6] : null,
          branch_id: sql.includes('session_id') ? params[7] : params[6],
          cash_central_box_id: null,
          central_movement_id: null,
          paid_at: '2026-12-16T00:00:00Z',
          created_at: '2026-12-16T00:00:00Z'
        };
        state.payments.push(payment);
        return { rows: [payment] };
      }
      if (sql.includes('UPDATE') && sql.includes('.accounts_receivable')) {
        state.receivable.paid_amount = Number(params[0]);
        state.receivable.balance = Number(params[1]);
        state.receivable.status = params[2];
        state.receivable.updated_at = '2026-12-16T00:00:00Z';
        return { rows: [{ ...state.receivable }] };
      }
      throw new Error(`Unexpected SQL in mock: ${sql.slice(0, 160)}`);
    }
  };
  return client;
}

test('partial payment leaves the receivable balance correct', async () => {
  const client = createReceivableMock({ amount: 100, paidAmount: 0, balance: 100 });
  const result = await registerPayment({
    schemaName: 'tenant_test',
    businessId: '00000000-0000-0000-0000-000000000001',
    branchId: 1,
    emissionPointId: 8,
    userId: '00000000-0000-0000-0000-000000000002',
    receivableId: 10,
    amount: 35,
    method: 'efectivo',
    reference: 'REC-1',
    idempotencyKey: 'partial-1',
    client
  });
  assert.equal(result.receivable.balance, 65);
  assert.equal(result.receivable.status, 'partial');
  assert.equal(client.state.payments.length, 1);
  assert.equal(client.state.centralMovements.length, 1);
  assert.equal(client.state.centralMovements[0].direction, 'in');
  assert.equal(client.state.payments[0].central_movement_id, 'central-1');
});

test('same receivable payment retry does not create a second central movement', async () => {
  const client = createReceivableMock({ amount: 100, paidAmount: 0, balance: 100 });
  const args = {
    schemaName: 'tenant_test',
    businessId: '00000000-0000-0000-0000-000000000001',
    branchId: 1,
    emissionPointId: 8,
    userId: 'cashier-1',
    receivableId: 10,
    amount: 35,
    method: 'cash',
    reference: 'REC-2',
    idempotencyKey: 'retry-central-1',
    client
  };
  const first = await registerPayment(args);
  const second = await registerPayment(args);
  assert.equal(first.idempotent, false);
  assert.equal(second.idempotent, true);
  assert.equal(client.state.payments.length, 1);
  assert.equal(client.state.centralMovements.length, 1);
});

test('receivable payment continues without branch box and leaves central link null', async () => {
  const client = createReceivableMock({
    amount: 100,
    branchId: 4,
    centralBoxAvailable: false
  });
  const result = await registerPayment({
    schemaName: 'tenant_test',
    businessId: '00000000-0000-0000-0000-000000000001',
    branchId: 4,
    userId: 'admin-1',
    receivableId: 10,
    amount: 25,
    method: 'transferencia',
    idempotencyKey: 'missing-box-payment',
    client
  });
  assert.equal(result.receivable.balance, 75);
  assert.equal(client.state.centralMovements.length, 0);
  assert.equal(client.state.payments[0].branch_id, 4);
  assert.equal(client.state.payments[0].central_movement_id, null);
});

test('final payment closes the receivable', async () => {
  const client = createReceivableMock({ amount: 100, paidAmount: 40, balance: 60 });
  client.state.payments.push({
    id: 'existing',
    receivable_id: 10,
    amount: 40,
    notes: 'existing',
    created_at: '2026-12-15T00:00:00Z'
  });
  const result = await registerPayment({
    schemaName: 'tenant_test',
    businessId: '00000000-0000-0000-0000-000000000001',
    branchId: 1,
    emissionPointId: 8,
    userId: 'u1',
    receivableId: 10,
    amount: 60,
    method: 'efectivo',
    idempotencyKey: 'final-1',
    client
  });
  assert.equal(result.receivable.balance, 0);
  assert.equal(result.receivable.status, 'paid');
});

test('payment is linked only to the current user open cash session', async () => {
  const client = createReceivableMock({
    amount: 100,
    openSessionId: 'session-current-user'
  });
  const args = {
    schemaName: 'tenant_test',
    businessId: '00000000-0000-0000-0000-000000000001',
    branchId: 1,
    emissionPointId: 8,
    userId: 'cashier-1',
    receivableId: 10,
    amount: 25,
    method: 'cash',
    idempotencyKey: 'session-link-1',
    client
  };
  await registerPayment(args);
  const retry = await registerPayment(args);
  assert.equal(client.state.sessionLookupUserId, 'cashier-1');
  assert.equal(client.state.payments[0].session_id, 'session-current-user');
  assert.equal(retry.idempotent, true);
  assert.equal(client.state.centralMovements.length, 0);
  assert.equal(client.state.payments[0].cash_central_box_id, 'cash-central-branch');
  assert.equal(client.state.payments[0].central_movement_id, null);
});

test('overpayment is rejected', async () => {
  const client = createReceivableMock({ amount: 100, balance: 100 });
  await assert.rejects(
    registerPayment({
      schemaName: 'tenant_test',
      businessId: '00000000-0000-0000-0000-000000000001',
      branchId: 1,
      userId: 'u1',
      receivableId: 10,
      amount: 101,
      method: 'efectivo',
      idempotencyKey: 'overpay-1',
      client
    }),
    error => error.status === 400
  );
  assert.equal(client.state.payments.length, 0);
});

test('same idempotency key with same payload is reused and conflict is detected', () => {
  const key = 'payment-1';
  const hash = createPaymentPayloadHash({
    amount: 25,
    method: 'efectivo',
    reference: 'R-1',
    notes: null
  });
  const note = `ct01a:idempotency:v1:${key}:${hash}\n`;
  assert.deepEqual(assertIdempotencyPayload(note, key, hash), { kind: 'same' });
  assert.throws(
    () => assertIdempotencyPayload(note, key, 'a'.repeat(64)),
    error => error.status === 409
  );
});

test('foreign branch and emission point are rejected', async () => {
  const client = createReceivableMock({ amount: 100, branchId: 1, emissionPointId: 8 });
  await assert.rejects(
    registerPayment({
      schemaName: 'tenant_test',
      businessId: '00000000-0000-0000-0000-000000000001',
      branchId: 2,
      emissionPointId: 8,
      userId: 'u1',
      receivableId: 10,
      amount: 10,
      method: 'efectivo',
      idempotencyKey: 'foreign-branch',
      client
    }),
    error => error.status === 403
  );
  await assert.rejects(
    registerPayment({
      schemaName: 'tenant_test',
      businessId: '00000000-0000-0000-0000-000000000001',
      branchId: 1,
      emissionPointId: 9,
      userId: 'u1',
      receivableId: 10,
      amount: 10,
      method: 'efectivo',
      idempotencyKey: 'foreign-point',
      client
    }),
    error => error.status === 403
  );
});

test('get balance is reconciled from persisted receivable payments', async () => {
  const client = createReceivableMock({ amount: 100, paidAmount: 0, balance: 100 });
  client.state.payments.push({
    receivable_id: 10,
    amount: 30
  });
  const balance = await getReceivableBalance({
    schemaName: 'tenant_test',
    businessId: '00000000-0000-0000-0000-000000000001',
    branchId: 1,
    receivableId: 10,
    client
  });
  assert.equal(balance.paidAmount, 30);
  assert.equal(balance.balance, 70);
});

