import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createReconciliation,
  getBusinessConsolidated,
  getBranchReconciliation,
  normalizePaymentMethod,
  updateReconciliation,
} from './cashCentralService.js';

const reconciliationInput = {
  schemaName: 'tenant_test',
  boxId: 'box-1',
  branchId: 1,
  scopeType: 'period',
  periodFrom: '2026-12-01T00:00:00.000Z',
  periodTo: '2026-12-31T23:59:59.999Z',
  countedByMethod: { cash: 57.5, transfer: 63 },
};

function createClient({ movements = [], latestMethods = [] } = {}) {
  const methodInserts = [];
  const calls = [];
  return {
    methodInserts,
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM "tenant_test".cash_central_boxes')) {
        return {
          rows: [{
            id: 'box-1',
            is_active: true,
            scope_type: 'branch',
            branch_id: 1,
            opening_balance: 0,
          }],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_reconciliations')) {
        return {
          rows: latestMethods.length ? [{ methods: latestMethods }] : [],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements')) {
        return { rows: movements };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_reconciliations')) {
        return { rows: [{ id: 'reconciliation-1' }] };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_methods')) {
        methodInserts.push(params);
        return { rows: [] };
      }
      if (sql.includes('UPDATE "tenant_test".cash_central_reconciliations')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
}

test('normalizes legacy payment methods to the four reconciliation methods', () => {
  assert.equal(normalizePaymentMethod('efectivo'), 'cash');
  assert.equal(normalizePaymentMethod('tarjeta'), 'card');
  assert.equal(normalizePaymentMethod('transferencia bancaria'), 'transfer');
  assert.equal(normalizePaymentMethod('otro'), 'other');
});

test('creates every method row with canonical expected, counted, and difference values', async () => {
  const client = createClient({
    movements: [
      { payment_method: 'efectivo', income: 57.5, expense: 0 },
      { payment_method: 'transferencia bancaria', income: 63, expense: 0 },
    ],
  });

  const result = await createReconciliation(reconciliationInput, client);
  const byMethod = Object.fromEntries(client.methodInserts.map(([
    ,
    method,
    opening,
    expected,
    counted,
    difference,
  ]) => [method, { opening, expected, counted, difference }]));

  assert.deepEqual(Object.keys(byMethod), ['cash', 'card', 'transfer', 'other']);
  assert.deepEqual(byMethod.cash, {
    opening: 0,
    expected: 57.5,
    counted: 57.5,
    difference: 0,
  });
  assert.deepEqual(byMethod.transfer, {
    opening: 0,
    expected: 63,
    counted: 63,
    difference: 0,
  });
  assert.equal(byMethod.card.expected, 0);
  assert.equal(byMethod.card.counted, 0);
  assert.equal(byMethod.other.expected, 0);
  assert.equal(byMethod.other.counted, 0);
  assert.equal(result.expectedBalance, 120.5);
  assert.equal(result.countedBalance, 120.5);
  assert.equal(result.difference, 0);
});

test('period summary uses the same prior-count opening as a new reconciliation', async () => {
  const client = createClient({
    latestMethods: [
      { payment_method: 'efectivo', counted_amount: 57.5 },
      { payment_method: 'transferencia bancaria', counted_amount: 1 },
    ],
    movements: [
      { payment_method: 'cash', income: 10, expense: 0 },
      { payment_method: 'transfer', income: 63, expense: 0 },
    ],
  });
  const summary = await getBranchReconciliation({
    schemaName: 'tenant_test',
    branchId: 1,
    from: reconciliationInput.periodFrom,
    to: reconciliationInput.periodTo,
    client,
  });
  const created = await createReconciliation({
    ...reconciliationInput,
    countedByMethod: { cash: 67.5, transfer: 64 },
  }, client);
  const expectedByMethod = Object.fromEntries(client.methodInserts.map(([
    ,
    method,
    ,
    expected,
  ]) => [method, expected]));

  assert.equal(summary.balance.byMethod.cash.balance, 67.5);
  assert.equal(summary.balance.byMethod.transfer.balance, 64);
  assert.equal(created.expectedBalance, 131.5);
  assert.equal(expectedByMethod.cash, summary.balance.byMethod.cash.balance);
  assert.equal(expectedByMethod.transfer, summary.balance.byMethod.transfer.balance);
});

test('rejects unknown countedByMethod keys before querying the database', async () => {
  const client = createClient();

  await assert.rejects(
    createReconciliation({
      ...reconciliationInput,
      countedByMethod: { cash: 57.5, orders: 2 },
    }, client),
    error => error.status === 400
  );
  assert.equal(client.calls.length, 0);
});

test('rejects nonnumeric amounts and duplicate legacy aliases', async () => {
  const client = createClient();

  await assert.rejects(
    createReconciliation({
      ...reconciliationInput,
      countedByMethod: { cash: '57.50' },
    }, client),
    error => error.status === 400
  );
  await assert.rejects(
    createReconciliation({
      ...reconciliationInput,
      countedByMethod: { cash: 57.5, efectivo: 57.5 },
    }, client),
    error => error.status === 400
  );
  await assert.rejects(
    createReconciliation({
      ...reconciliationInput,
      countedByMethod: { transfer: -0.01 },
    }, client),
    error => error.status === 400
  );
  assert.equal(client.calls.length, 0);
});

function createReconciliationUpdateClient({
  status = 'confirmed',
  closedActivity = { consolidated_closings: 1, completed_journeys: 2 },
} = {}) {
  const calls = [];
  const currentMethods = ['cash', 'card', 'transfer', 'other'].map(method => ({
    payment_method: method,
    opening_amount: '10.00',
    expected_amount: '20.00',
    counted_amount: '20.00',
    difference: '0.00',
  }));
  const client = {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM "tenant_test".cash_central_reconciliations') &&
          sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: 'reconciliation-1',
            box_id: 'box-1',
            branch_id: 1,
            status,
            period_from: '2026-12-01T05:00:00.000Z',
            period_to: '2026-12-31T04:59:59.999Z',
            opening_balance: '40.00',
            expected_balance: '80.00',
            counted_balance: '80.00',
            difference: '0.00',
            notes: 'Original',
          }],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_reconciliation_methods') &&
          sql.includes('FOR UPDATE')) {
        return { rows: currentMethods };
      }
      if (sql.includes('FROM "tenant_test".cash_register_closing')) {
        return {
          rows: [{
            consolidated_closings: closedActivity.consolidated_closings,
            completed_journeys: closedActivity.completed_journeys,
          }],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_boxes')) {
        return {
          rows: [{
            id: 'box-1',
            is_active: true,
            scope_type: 'branch',
            branch_id: 1,
            opening_balance: 0,
          }],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_reconciliations r')) {
        return {
          rows: [{
            methods: [
              { payment_method: 'cash', counted_amount: '15.00' },
              { payment_method: 'card', counted_amount: '5.00' },
            ],
          }],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements')) {
        return {
          rows: [
            { payment_method: 'cash', income: '2.00', expense: '0.00' },
            { payment_method: 'card', income: '1.00', expense: '0.00' },
          ],
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_methods')) {
        return { rows: [] };
      }
      if (sql.includes('UPDATE "tenant_test".cash_central_reconciliations')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_adjustments')) {
        return { rows: [{ id: 'adjustment-1', changed_at: '2026-12-26T20:00:00Z' }] };
      }
      throw new Error(`Unexpected update query: ${sql}`);
    },
  };
  return client;
}

const reconciliationUpdateInput = {
  schemaName: 'tenant_test',
  reconciliationId: 'reconciliation-1',
  periodFrom: '2026-12-02T05:00:00.000Z',
  periodTo: '2026-12-30T04:59:59.999Z',
  countedByMethod: { cash: 18, card: 6, transfer: 0, other: 0 },
  notes: 'Corrected period',
  reason: 'Fecha seleccionada por error',
  userId: 'user-1',
  userLabel: 'Operador de caja',
};

test('requires explicit acknowledgement before editing a period with consolidated activity', async () => {
  const client = createReconciliationUpdateClient();

  await assert.rejects(
    updateReconciliation(reconciliationUpdateInput, client),
    error => error.status === 409 &&
      error.code === 'RECONCILIATION_CLOSED_ACTIVITY' &&
      error.details.total === 3
  );
  assert.equal(client.calls.some(call =>
    call.sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_adjustments')
  ), false);
  assert.equal(client.calls.some(call =>
    call.sql.includes('UPDATE "tenant_test".cash_central_reconciliations')
  ), false);
});

test('does not allow another edit after a confirmed reconciliation was already adjusted', async () => {
  const client = createReconciliationUpdateClient({ status: 'adjusted' });

  await assert.rejects(
    updateReconciliation(reconciliationUpdateInput, client),
    error => error.status === 409
  );
  assert.equal(client.calls.some(call =>
    call.sql.includes('UPDATE "tenant_test".cash_central_reconciliations')
  ), false);
  assert.equal(client.calls.some(call =>
    call.sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_adjustments')
  ), false);
});

test('adjusts a confirmed reconciliation and stores before/after values and reason', async () => {
  const client = createReconciliationUpdateClient();
  const result = await updateReconciliation({
    ...reconciliationUpdateInput,
    confirmClosedImpact: true,
  }, client);

  assert.equal(result.status, 'adjusted');
  assert.equal(result.adjustmentId, 'adjustment-1');
  assert.equal(result.closedActivity.total, 3);
  const updateQuery = client.calls.find(call =>
    call.sql.includes('UPDATE "tenant_test".cash_central_reconciliations')
  );
  assert.equal(updateQuery.params[0], reconciliationUpdateInput.periodFrom);
  assert.equal(updateQuery.params[6], 'adjusted');
  const auditQuery = client.calls.find(call =>
    call.sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_adjustments')
  );
  const previous = JSON.parse(auditQuery.params[4]);
  const next = JSON.parse(auditQuery.params[5]);
  assert.equal(auditQuery.params[3], 'Fecha seleccionada por error');
  assert.equal(auditQuery.params[2], 'Operador de caja');
  assert.equal(previous.status, 'confirmed');
  assert.equal(previous.notes, 'Original');
  assert.equal(next.status, 'adjusted');
  assert.equal(next.notes, 'Corrected period');
  assert.equal(next.methods[0].countedAmount, 18);
});

test('business consolidation nets internal transfers across company boxes', async () => {
  const calls = [];
  const boxes = [
    {
      id: 'business-box',
      scope_type: 'business',
      branch_id: null,
      code: 'CC-BUSINESS',
      name: 'Caja BUSINESS',
      opening_balance: '0.00',
      branch_name: null,
    },
    {
      id: 'branch-box',
      scope_type: 'branch',
      branch_id: 1,
      code: 'CC-BRANCH-1',
      name: 'Caja Matriz',
      opening_balance: '0.00',
      branch_name: 'Matriz',
    },
  ];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM "tenant_test".cash_central_boxes b')) {
        return { rows: boxes };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements')) {
        return {
          rows: [
            { box_id: 'business-box', payment_method: 'cash', income: '100', expense: '0' },
            { box_id: 'branch-box', payment_method: 'cash', income: '0', expense: '100' },
            { box_id: 'business-box', payment_method: 'card', income: '20', expense: '0' },
            { box_id: 'branch-box', payment_method: 'card', income: '0', expense: '5' },
          ],
        };
      }
      if (sql.includes('DISTINCT ON (r.box_id) r.id, r.box_id')) {
        return {
          rows: [{
            box_id: 'business-box',
            payment_method: 'cash',
            counted_amount: '100',
          }],
        };
      }
      if (sql.includes('DISTINCT ON (r.box_id) r.*')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
  const result = await getBusinessConsolidated({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    client,
    getProfitTotals: async () => ({ available: false, netProfit: null }),
  });

  assert.equal(result.boxes.length, 2);
  assert.equal(result.totals.byMethod.cash.income, 100);
  assert.equal(result.totals.byMethod.cash.expense, 100);
  assert.equal(result.totals.byMethod.cash.opening, 100);
  assert.equal(result.totals.byMethod.cash.expected, 100);
  assert.equal(result.totals.byMethod.card.expected, 15);
  assert.equal(result.totals.total.expected, 115);
  assert.match(result.transferRule, /transferencias internas se compensan/);
  assert.ok(calls.some(({ sql }) =>
    sql.includes("(created_at AT TIME ZONE 'America/Guayaquil')::date")
  ));
});

test('business consolidation separates operating flows from internal transfers', async () => {
  let movementQuery = '';
  const boxes = [
    {
      id: 'business-box',
      scope_type: 'business',
      branch_id: null,
      code: 'CC-BUSINESS',
      name: 'Caja BUSINESS',
      opening_balance: '0.00',
      branch_name: null,
    },
    {
      id: 'branch-box',
      scope_type: 'branch',
      branch_id: 1,
      code: 'CC-BRANCH-1',
      name: 'Caja Matriz',
      opening_balance: '0.00',
      branch_name: 'Matriz',
    },
  ];
  const client = {
    async query(sql) {
      if (sql.includes('FROM "tenant_test".cash_central_boxes b')) {
        return { rows: boxes };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements')) {
        movementQuery = sql;
        return {
          rows: [
            {
              box_id: 'business-box',
              payment_method: 'cash',
              income: '140.50',
              expense: '0',
              operating_in: '120.50',
              operating_out: '0',
              internal_transfer_in: '20.00',
              internal_transfer_out: '0',
            },
            {
              box_id: 'branch-box',
              payment_method: 'cash',
              income: '0',
              expense: '20.00',
              operating_in: '0',
              operating_out: '0',
              internal_transfer_in: '0',
              internal_transfer_out: '20.00',
            },
          ],
        };
      }
      if (sql.includes('DISTINCT ON (r.box_id) r.id, r.box_id')) {
        return { rows: [] };
      }
      if (sql.includes('DISTINCT ON (r.box_id) r.*')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
  const result = await getBusinessConsolidated({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    client,
    getProfitTotals: async () => ({ available: false, netProfit: null }),
  });
  const total = result.totals.total;

  assert.equal(total.income, 140.5);
  assert.equal(total.expense, 20);
  assert.equal(total.operatingIn, 120.5);
  assert.equal(total.operatingOut, 0);
  assert.equal(total.internalTransferIn, 20);
  assert.equal(total.internalTransferOut, 20);
  assert.equal(total.internalTransferNet, 0);
  assert.equal(total.expected, 120.5);
  assert.equal(result.boxes[0].methods[0].internalTransferNet, 20);
  assert.equal(result.boxes[1].methods[0].internalTransferNet, -20);
  assert.match(movementQuery, /movement_type NOT IN \('transfer_in', 'transfer_out'\)/);
  assert.match(movementQuery, /movement_type = 'transfer_in'/);
  assert.match(movementQuery, /movement_type = 'transfer_out'/);
});

test('business consolidation rejects unsupported method filters before database access', async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      return { rows: [] };
    },
  };

  await assert.rejects(
    getBusinessConsolidated({
      schemaName: 'tenant_test',
      from: '2026-12-01',
      to: '2026-12-31',
      method: 'orders',
      client,
    }),
    error => error.status === 400
  );
  assert.equal(calls.length, 0);
});

test('business consolidation returns an empty zero-total range without reconciliation', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('FROM "tenant_test".cash_central_boxes b')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected test query for an empty range: ${sql}`);
    },
  };
  const result = await getBusinessConsolidated({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    client,
    getProfitTotals: async () => ({
      available: false,
      status: 'unavailable',
      netProfit: null,
      note: 'No source tables',
    }),
  });

  assert.deepEqual(result.boxes, []);
  assert.equal(result.totals.total.expected, 0);
  assert.equal(result.totals.total.counted, null);
  assert.equal(result.fifoUtility.status, 'unavailable');
});

test('business consolidation returns confirmed counts when a reconciliation matches the range', async () => {
  let reconciliationQuery = '';
  const client = {
    async query(sql) {
      if (sql.includes('FROM "tenant_test".cash_central_boxes b')) {
        return {
          rows: [{
            id: 'box-1',
            scope_type: 'branch',
            branch_id: 1,
            code: 'CC-1',
            name: 'Caja 1',
            opening_balance: '25.00',
            branch_name: 'Matriz',
          }],
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements')) {
        return {
          rows: [{
            box_id: 'box-1',
            payment_method: 'cash',
            income: '10.00',
            expense: '2.00',
          }],
        };
      }
      if (sql.includes('DISTINCT ON (r.box_id) r.id, r.box_id')) {
        return { rows: [] };
      }
      if (sql.includes('DISTINCT ON (r.box_id) r.*')) {
        reconciliationQuery = sql;
        return {
          rows: [{
            id: 'reconciliation-1',
            box_id: 'box-1',
            status: 'confirmed',
            period_from: '2026-12-01T05:00:00.000Z',
            period_to: '2027-01-01T04:59:59.999Z',
            expected_balance: '33.00',
            counted_balance: '33.00',
            difference: '0.00',
            methods: [{
              payment_method: 'cash',
              counted_amount: '33.00',
              difference: '0.00',
            }],
          }],
        };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
  const result = await getBusinessConsolidated({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    client,
    getProfitTotals: async () => ({
      available: false,
      status: 'unavailable',
      netProfit: null,
    }),
  });

  assert.equal(result.boxes[0].methods[0].expected, 33);
  assert.equal(result.boxes[0].methods[0].counted, 33);
  assert.equal(result.boxes[0].methods[0].difference, 0);
  assert.equal(result.totals.total.counted, 33);
  assert.match(
    reconciliationQuery,
    /GROUP BY r\.id, r\.box_id, r\.status, r\.period_from, r\.period_to,\s*r\.expected_balance, r\.counted_balance, r\.difference/
  );
});
