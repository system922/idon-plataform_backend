import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertCashSessionMayOpen,
  consolidateCashSession,
  consolidateJourney,
  postJourneyClosingsToCentral
} from './cashJournalService.js';

test('a closed journey participant can open a new cash session after its prior session closes', async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes('FROM "tenant_test".cash_register_journals')) {
        return { rows: [{ status: 'completed' }] };
      }
      if (sql.includes('FROM "tenant_test".cash_register_journal_participants')) {
        return { rows: [{ status: 'closed' }] };
      }
      return { rows: [] };
    }
  };

  await assert.doesNotReject(assertCashSessionMayOpen(client, {
    schemaName: 'tenant_test',
    journeyId: 'journey-1',
    branchId: 7,
    emissionPointId: 3
  }));
  assert.ok(statements.some(sql => sql.includes("status = 'open'")));
});

test('cash session inventory consolidation selects only orders attached to that session', async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('FROM "tenant_test".cash_register_sessions')) {
        return {
          rows: [{
            id: 'session-1',
            journey_id: 'journey-1',
            branch_id: 7,
            emission_point_id: 3,
            opened_at: '2026-12-24T15:00:00.000Z',
            closed_at: '2026-12-24T20:00:00.000Z'
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".warehouses')) {
        return { rows: [{ id: 2, type: 'SUCURSAL' }] };
      }
      if (sql.includes("table_name = 'accounts_receivable'")) {
        return { rows: [{ exists: false }] };
      }
      if (sql.includes("column_name = 'session_id'")) {
        return { rows: [{ has_session: true }] };
      }
      if (sql.includes('FROM "tenant_test".pos_orders o') &&
          sql.includes('JOIN "tenant_test".pos_order_items')) {
        return { rows: [] };
      }
      if (sql.includes('FROM "tenant_test".cash_register_closing c')) {
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  const result = await consolidateCashSession(client, {
    schemaName: 'tenant_test',
    sessionId: 'session-1',
    branchId: 7,
    journeyDate: '2026-12-24'
  });

  const orderQuery = statements.find(({ sql }) =>
    sql.includes('FROM "tenant_test".pos_orders o') &&
    sql.includes('JOIN "tenant_test".pos_order_items')
  );
  assert.ok(orderQuery);
  assert.match(orderQuery.sql, /o\.session_id = \$2/);
  assert.match(orderQuery.sql, /o\.created_at >= \$4/);
  assert.equal(orderQuery.params[1], 'session-1');
  assert.equal(result.snapshot.session_id, 'session-1');
  assert.equal(result.snapshot.order_count, 0);
});

test('journey consolidation propagates FIFO shortage before recording or marking a sale', async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('FROM "tenant_test".cash_register_journals') &&
          sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: 'journey-1',
            status: 'pending',
            idempotency_key: null,
            snapshot: null
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".warehouses')) {
        return { rows: [{ id: 2, type: 'SUCURSAL' }] };
      }
      if (sql.includes("table_name = 'accounts_receivable'")) {
        return { rows: [{ exists: false }] };
      }
      if (sql.includes("column_name = 'session_id'")) {
        return { rows: [{ has_session: true, has_journey: true }] };
      }
      if (sql.includes('FROM "tenant_test".pos_orders o') &&
          sql.includes('JOIN "tenant_test".pos_order_items')) {
        return {
          rows: [{ id: 'order-1', product_id: 'product-1', quantity: '2' }]
        };
      }
      if (sql.includes('SELECT id, remaining_quantity, unit_cost, purchase_date')) {
        return {
          rows: [{
            id: 'lot-1',
            remaining_quantity: '1',
            unit_cost: '0.23',
            purchase_date: '2026-12-01'
          }]
        };
      }
      return { rows: [] };
    }
  };

  await assert.rejects(
    consolidateJourney(client, {
      schemaName: 'tenant_test',
      journey: { id: 'journey-1' },
      branchId: 2,
      journeyDate: '2026-12-24'
    }),
    /Stock FIFO insuficiente/
  );

  assert.equal(
    statements.some(({ sql }) => sql.includes('INSERT INTO "tenant_test".inventory_movements')),
    false
  );
  assert.equal(
    statements.some(({ sql }) => sql.includes('SET inventory_processed_at = NOW()')),
    false
  );
  assert.equal(
    statements.some(({ sql }) => sql.includes("SET status = 'completed'")),
    false
  );
});

test('journey consolidation creates FIFO cost and allocations for an eligible Water POS route order', async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('FROM "tenant_test".cash_register_journals') &&
          sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: 'journey-1',
            status: 'pending',
            idempotency_key: null,
            snapshot: null
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".warehouses')) {
        if (sql.includes('WHERE branch_id = $1')) {
          return { rows: [{ id: 2, type: 'SUCURSAL' }] };
        }
        return {
          rows: [{ id: 2, type: 'SUCURSAL', branch_id: 7, active: true }]
        };
      }
      if (sql.includes("table_name = 'accounts_receivable'")) {
        return { rows: [{ exists: false }] };
      }
      if (sql.includes("column_name = 'session_id'")) {
        return { rows: [{ has_session: true, has_journey: true }] };
      }
      if (sql.includes('FROM "tenant_test".pos_orders o') &&
          sql.includes('JOIN "tenant_test".pos_order_items')) {
        return {
          rows: [{ id: 'water-route-order-1', product_id: 'product-1', quantity: '4' }]
        };
      }
      if (sql.includes('SELECT id, remaining_quantity, unit_cost, purchase_date')) {
        return {
          rows: [
            { id: 'lot-1', remaining_quantity: '2', unit_cost: '0.10', purchase_date: '2026-12-01' },
            { id: 'lot-2', remaining_quantity: '3', unit_cost: '0.30', purchase_date: '2026-12-02' }
          ]
        };
      }
      if (sql.includes('SELECT id, stock, unit_cost, name, code, min_stock')) {
        return {
          rows: [{
            id: 'product-1',
            stock: '10',
            unit_cost: '0.90',
            name: 'Producto',
            min_stock: '0'
          }]
        };
      }
      if (sql.includes('SELECT warehouse_id, quantity')) {
        return { rows: [{ warehouse_id: 2, quantity: '10' }] };
      }
      if (sql.includes('SELECT COALESCE(SUM(quantity), 0)::numeric AS quantity')) {
        return { rows: [{ quantity: '6' }] };
      }
      if (sql.includes('SELECT ABS(im.quantity)::numeric AS expected_quantity')) {
        return {
          rows: [{
            expected_quantity: '4.000',
            expected_total_cost: '0.8000',
            allocated_quantity: '4.000',
            allocated_total_cost: '0.8000'
          }]
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".inventory_movements')) {
        return {
          rows: [{
            id: 44,
            type: params[1],
            quantity: params[2],
            unit_cost: params[3],
            reference_id: params[4],
            reference_type: params[5]
          }]
        };
      }
      if (sql.includes('UPDATE "tenant_test".pos_orders') &&
          sql.includes('inventory_processed_at')) {
        return { rows: [{ id: 'order-1' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  };

  const result = await consolidateJourney(client, {
    schemaName: 'tenant_test',
    journey: { id: 'journey-1' },
    branchId: 7,
    journeyDate: '2026-12-24'
  });

  const movementInsert = statements.find(({ sql }) =>
    sql.includes('INSERT INTO "tenant_test".inventory_movements')
  );
  const eligibleOrdersQuery = statements.find(({ sql }) =>
    sql.includes('FROM "tenant_test".pos_orders o') &&
    sql.includes('JOIN "tenant_test".pos_order_items')
  );
  assert.ok(eligibleOrdersQuery);
  assert.match(eligibleOrdersQuery.sql, /o\.inventory_processed_at IS NULL/);
  assert.match(eligibleOrdersQuery.sql, /o\.notes IS DISTINCT FROM 'Water POS'/);
  assert.match(eligibleOrdersQuery.sql, /oi\.notes IS DISTINCT FROM 'sold'/);
  assert.ok(movementInsert);
  assert.equal(movementInsert.params[1], 'sale');
  assert.equal(movementInsert.params[2], -4);
  assert.equal(movementInsert.params[3], 0.2);
  assert.equal(movementInsert.params[4], 'water-route-order-1');
  assert.equal(movementInsert.params[5], 'pos_order');
  const fifoAllocationInserts = statements.filter(({ sql }) =>
    sql.includes('INSERT INTO "tenant_test".inventory_movement_fifo_allocations')
  );
  assert.equal(fifoAllocationInserts.length, 2);
  assert.equal(result.snapshot.movements_created, 1);
});

test('journey closing posts positive methods to central box and is idempotent', async () => {
  const state = {
    boxes: [{
      id: 'box-branch-7',
      branch_id: 7,
      scope_type: 'branch',
      is_active: true,
      opening_balance: '0.00'
    }],
    movements: [],
    receivablePayments: [{
      id: 'receivable-payment-1',
      session_id: 'session-1',
      payment_method: 'efectivo',
      cash_central_box_id: null,
      central_movement_id: null,
      branch_id: 7
    }],
    closingUpdates: []
  };
  const client = {
    state,
    async query(sql, params = []) {
      if (sql.includes('FROM "tenant_test".cash_register_closing c') &&
          sql.includes('LEFT JOIN') &&
          sql.includes('WHERE c.journey_id = $1')) {
        return {
          rows: [{
            id: 33,
            journey_id: 'journey-1',
            branch_id: 7,
            cash_counted: '120.50',
            card_counted: '45.00',
            transfer_counted: '0.00',
            session_id: 'session-1'
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE scope_type = $1')) {
        return { rows: state.boxes.filter(box => box.branch_id === params[2]) };
      }
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE id = $1') &&
          sql.includes('FOR UPDATE')) {
        return { rows: state.boxes.filter(box => box.id === params[0]) };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('WHERE idempotency_key = $1')) {
        return {
          rows: state.movements
            .filter(row => row.idempotency_key === params[0])
            .slice(0, 1)
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_movements')) {
        const row = {
          id: `movement-${state.movements.length + 1}`,
          box_id: params[0],
          branch_id: params[1],
          direction: params[2],
          payment_method: params[3],
          amount: String(params[4]),
          movement_type: params[5],
          withdrawal_subtype: params[6],
          status: 'posted',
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
          idempotency_key: params[19]
        };
        state.movements.push(row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT opening_balance') &&
          sql.includes('FROM "tenant_test".cash_central_boxes')) {
        return { rows: [{ opening_balance: '0.00' }] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('COALESCE(SUM(CASE WHEN direction')) {
        const methods = new Set(state.movements
          .filter(row => row.box_id === params[0] && row.status === 'posted')
          .map(row => row.payment_method));
        return {
          rows: [...methods].map(method => {
            const rows = state.movements.filter(row =>
              row.box_id === params[0] &&
              row.status === 'posted' &&
              row.payment_method === method
            );
            return {
              payment_method: method,
              income: String(rows
                .filter(row => row.direction === 'in')
                .reduce((sum, row) => sum + Number(row.amount), 0)),
              expense: String(rows
                .filter(row => row.direction === 'out')
                .reduce((sum, row) => sum + Number(row.amount), 0))
            };
          })
        };
      }
      if (sql.includes('UPDATE "tenant_test".cash_register_closing')) {
        state.closingUpdates.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE "tenant_test".receivable_payments')) {
        const payment = state.receivablePayments.find(row =>
          row.session_id === params[3] &&
          (params[4] === 'cash' && ['cash', 'efectivo'].includes(row.payment_method))
        );
        if (payment) {
          payment.cash_central_box_id = params[0];
          payment.central_movement_id = params[1];
        }
        return { rows: [], rowCount: payment ? 1 : 0 };
      }
      throw new Error(`Unexpected SQL in mock: ${sql.slice(0, 180)}`);
    }
  };

  const first = await postJourneyClosingsToCentral(client, {
    schemaName: 'tenant_test',
    journeyId: 'journey-1',
    branchId: 7
  });
  assert.equal(first.status, 'posted');
  assert.equal(first.postedCount, 2);
  assert.equal(first.failedCount, 0);
  assert.equal(state.movements.length, 2);
  assert.deepEqual(
    state.movements.map(row => row.payment_method).sort(),
    ['card', 'cash']
  );
  assert.equal(
    state.receivablePayments[0].central_movement_id,
    state.movements.find(row => row.payment_method === 'cash').id
  );

  const second = await postJourneyClosingsToCentral(client, {
    schemaName: 'tenant_test',
    journeyId: 'journey-1',
    branchId: 7
  });
  assert.equal(state.movements.length, 2);
  assert.equal(second.postedCount, 2);
});

test('journey closing records missing_box when branch central box is absent', async () => {
  const updates = [];
  const client = {
    async query(sql, params = []) {
      if (sql.includes('FROM "tenant_test".cash_register_closing c') &&
          sql.includes('LEFT JOIN')) {
        return {
          rows: [{
            id: 34,
            journey_id: 'journey-1',
            branch_id: 8,
            cash_counted: '10.00',
            card_counted: '0.00',
            transfer_counted: '0.00',
            session_id: null
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE scope_type = $1')) {
        return { rows: [] };
      }
      if (sql.includes('UPDATE "tenant_test".cash_register_closing') &&
          sql.includes("central_post_status = 'missing_box'")) {
        updates.push(params);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in mock: ${sql.slice(0, 180)}`);
    }
  };

  const result = await postJourneyClosingsToCentral(client, {
    schemaName: 'tenant_test',
    journeyId: 'journey-1',
    branchId: 8
  });

  assert.equal(result.status, 'missing_box');
  assert.equal(result.boxId, null);
  assert.equal(result.postedCount, 0);
  assert.equal(updates.length, 1);
});
