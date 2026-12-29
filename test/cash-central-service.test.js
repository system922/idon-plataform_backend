import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizePaymentMethod,
  resolveOptionalBox,
  resolvePaymentBox,
  assertSufficientBranchBalance,
  registerMovement,
  registerTransfer,
  getBalance,
  getMovements,
  createReconciliation,
  confirmReconciliation,
  voidMovement
} from '../src/services/cashCentralService.js';

test('normalizePaymentMethod maps legacy values and canonical methods', () => {
  assert.equal(normalizePaymentMethod('efectivo'), 'cash');
  assert.equal(normalizePaymentMethod('tarjeta'), 'card');
  assert.equal(normalizePaymentMethod('tarjeta de crédito'), 'card');
  assert.equal(normalizePaymentMethod('transferencia'), 'transfer');
  assert.equal(normalizePaymentMethod('transferencia electrónica'), 'transfer');
  assert.equal(normalizePaymentMethod('otro'), 'other');
  assert.equal(normalizePaymentMethod('cash'), 'cash');
  assert.throws(() => normalizePaymentMethod('cheque'), /no soportado/);
});

test('resolveOptionalBox returns null when the requested active box is missing', async () => {
  const result = await resolveOptionalBox({
    schemaName: 'tenant_test',
    scope: 'branch',
    branchId: 3,
    client: {
      async query() {
        return { rows: [] };
      }
    }
  });
  assert.equal(result, null);
});

test('resolvePaymentBox validates the selected scope and branch', async () => {
  const branchBox = {
    id: '00000000-0000-4000-8000-000000000007',
    branch_id: 7,
    scope_type: 'branch',
    is_active: true
  };
  const client = {
    async query(sql, params) {
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE id = $1') && sql.includes('FOR UPDATE')) {
        return { rows: params[0] === branchBox.id ? [branchBox] : [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const resolved = await resolvePaymentBox({
    schemaName: 'tenant_test',
    boxId: branchBox.id,
    scope: 'branch',
    branchId: 7,
    client
  });
  assert.equal(resolved.id, branchBox.id);
  await assert.rejects(
    resolvePaymentBox({
      schemaName: 'tenant_test',
      boxId: branchBox.id,
      scope: 'branch',
      branchId: 8,
      client
    }),
    error => error.status === 400
  );
});

test('assertSufficientBranchBalance rejects the selected method when funds are short', async () => {
  const client = createCashCentralMock();
  const balance = await assertSufficientBranchBalance({
    schemaName: 'tenant_test',
    boxId: 'box-2',
    paymentMethod: 'cash',
    amount: 50,
    client
  });
  assert.equal(balance.balance, 50);
  await assert.rejects(
    assertSufficientBranchBalance({
      schemaName: 'tenant_test',
      boxId: 'box-2',
      paymentMethod: 'cash',
      amount: 50.01,
      client
    }),
    error => error.status === 409 &&
      error.message === 'Saldo insuficiente en caja central de la sucursal para el método cash'
  );
});

function createCashCentralMock() {
  const state = {
    boxes: [{
      id: 'box-1',
      branch_id: null,
      scope_type: 'business',
      code: 'CENTRAL_BUSINESS',
      name: 'Caja Central General',
      is_active: true,
      opening_balance: '100.00'
    }, {
      id: 'box-2',
      branch_id: 7,
      scope_type: 'branch',
      code: 'CENTRAL_BRANCH_7',
      name: 'Caja Central Sucursal',
      is_active: true,
      opening_balance: '50.00'
    }],
    movements: [],
    transfers: [],
    reconciliations: [],
    reconciliationMethods: []
  };

  const client = {
    state,
    async query(sql, params = []) {
      if (sql.includes('FROM "tenant_test".cash_central_boxes') &&
          sql.includes('WHERE id = $1') &&
          sql.includes('FOR UPDATE')) {
        return { rows: state.boxes.filter(box => box.id === params[0]) };
      }
      if (sql.includes('SELECT opening_balance') &&
          sql.includes('FROM "tenant_test".cash_central_boxes')) {
        const box = state.boxes.find(item => item.id === params[0]);
        return { rows: box ? [{ opening_balance: box.opening_balance }] : [] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('WHERE idempotency_key = $1')) {
        return {
          rows: state.movements
            .filter(row => row.idempotency_key === params[0])
            .slice(0, 1)
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('WHERE transfer_id = $1')) {
        return {
          rows: state.movements.filter(row =>
            row.transfer_id === params[0] && row.status === 'posted'
          ),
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
          status: 'posted',
          created_at: '2026-12-25T12:00:00Z'
        };
        state.movements.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('GROUP BY payment_method')) {
        const boxMovements = state.movements.filter(row =>
          row.box_id === params[0] && row.status === 'posted'
        );
        const byMethod = new Map();
        boxMovements.forEach(row => {
          const totals = byMethod.get(row.payment_method) || { income: 0, expense: 0 };
          totals[row.direction === 'in' ? 'income' : 'expense'] += Number(row.amount);
          byMethod.set(row.payment_method, totals);
        });
        return {
          rows: Array.from(byMethod, ([payment_method, totals]) => ({
            payment_method,
            income: String(totals.income),
            expense: String(totals.expense),
          })),
        };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('COALESCE(SUM(CASE WHEN direction')) {
        const boxId = params[0];
        const method = params[1];
        const movements = state.movements.filter(row =>
          row.box_id === boxId &&
          row.status === 'posted' &&
          row.payment_method === method
        );
        const income = movements
          .filter(row => row.direction === 'in')
          .reduce((sum, row) => sum + Number(row.amount), 0);
        const expense = movements
          .filter(row => row.direction === 'out')
          .reduce((sum, row) => sum + Number(row.amount), 0);
        return { rows: [{ income: String(income), expense: String(expense) }] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('WHERE idempotency_key = $1')) {
        return { rows: [] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_transfers') &&
          sql.includes('WHERE idempotency_key = $1')) {
        return {
          rows: state.transfers
            .filter(row => row.idempotency_key === params[0])
            .slice(0, 1)
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_transfers')) {
        const row = {
          id: `transfer-${state.transfers.length + 1}`,
          source_box_id: params[0],
          destination_box_id: params[1],
          source_branch_id: params[2],
          destination_branch_id: params[3],
          payment_method: params[4],
          amount: String(params[5]),
          status: 'draft',
          user_id: params[6],
          idempotency_key: params[7],
          source_movement_id: null,
          destination_movement_id: null
        };
        state.transfers.push(row);
        return { rows: [row] };
      }
      if (sql.includes('UPDATE "tenant_test".cash_central_transfers')) {
        const transfer = state.transfers.find(row => row.id === params[2]);
        transfer.status = 'completed';
        transfer.source_movement_id = params[0];
        transfer.destination_movement_id = params[1];
        return { rows: [transfer] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_reconciliations r')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_reconciliations')) {
        const row = {
          id: `reconciliation-${state.reconciliations.length + 1}`,
          box_id: params[0],
          branch_id: params[1],
          scope_type: params[2],
          period_from: params[3],
          period_to: params[4],
          opening_balance: 0,
          expected_balance: 0,
          counted_balance: 0,
          difference: 0,
          status: 'draft',
          notes: params[9],
          confirmed_at: null,
          confirmed_by: null
        };
        state.reconciliations.push(row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO "tenant_test".cash_central_reconciliation_methods')) {
        state.reconciliationMethods.push({
          reconciliation_id: params[0],
          payment_method: params[1],
          opening_amount: String(params[2]),
          expected_amount: String(params[3]),
          counted_amount: String(params[4]),
          difference: String(params[5])
        });
        return { rows: [] };
      }
      if (sql.includes('UPDATE "tenant_test".cash_central_reconciliations')) {
        const reconciliation = state.reconciliations.find(row => row.id === params[params.length - 1]);
        if (reconciliation && sql.includes('opening_balance')) {
          reconciliation.opening_balance = params[0];
          reconciliation.expected_balance = params[1];
          reconciliation.counted_balance = params[2];
          reconciliation.difference = params[3];
        } else if (reconciliation) {
          reconciliation.status = 'confirmed';
          reconciliation.confirmed_by = params[0];
          reconciliation.confirmed_at = '2026-12-25T12:30:00Z';
        }
        return { rows: [reconciliation] };
      }
      if (sql.includes('FROM "tenant_test".cash_central_reconciliations') &&
          sql.includes('WHERE id = $1')) {
        const reconciliation = state.reconciliations.find(row => row.id === params[0]);
        return { rows: reconciliation ? [reconciliation] : [] };
      }
      throw new Error(`Unexpected SQL in mock: ${sql.slice(0, 180)}`);
    }
  };
  return client;
}

test('registerMovement accepts positive in/out and does not force non-negative balance', async () => {
  const client = createCashCentralMock();
  const income = await registerMovement({
    schemaName: 'tenant_test',
    boxId: 'box-1',
    direction: 'in',
    paymentMethod: 'efectivo',
    amount: 25,
    movementType: 'other_income',
    sourceType: 'manual'
  }, client);
  assert.equal(income.idempotent, false);
  assert.equal(income.balanceAfter, 125);

  const expense = await registerMovement({
    schemaName: 'tenant_test',
    boxId: 'box-1',
    direction: 'out',
    paymentMethod: 'cash',
    amount: 150,
    movementType: 'withdrawal',
    withdrawalSubtype: 'owner_withdrawal',
    sourceType: 'manual'
  }, client);
  assert.equal(expense.balanceAfter, -25);
});

test('registerMovement rejects idempotency key reused with different payload', async () => {
  const client = createCashCentralMock();
  await registerMovement({
    schemaName: 'tenant_test',
    boxId: 'box-1',
    direction: 'in',
    paymentMethod: 'cash',
    amount: 20,
    movementType: 'manual',
    sourceType: 'manual',
    idempotencyKey: 'same-key'
  }, client);

  await assert.rejects(
    registerMovement({
      schemaName: 'tenant_test',
      boxId: 'box-1',
      direction: 'in',
      paymentMethod: 'cash',
      amount: 21,
      movementType: 'manual',
      sourceType: 'manual',
      idempotencyKey: 'same-key'
    }, client),
    error => error.status === 409
  );
});

test('registerMovement reuses same idempotency key with same payload', async () => {
  const client = createCashCentralMock();
  const args = {
    schemaName: 'tenant_test',
    boxId: 'box-1',
    direction: 'in',
    paymentMethod: 'cash',
    amount: 20,
    movementType: 'manual',
    sourceType: 'manual',
    idempotencyKey: 'reuse-key'
  };
  const first = await registerMovement(args, client);
  const second = await registerMovement(args, client);
  assert.equal(first.idempotent, false);
  assert.equal(second.idempotent, true);
  assert.equal(second.movementId, first.movementId);
});

test('registerTransfer creates source/destination movements and completes transfer', async () => {
  const client = createCashCentralMock();
  const result = await registerTransfer({
    schemaName: 'tenant_test',
    sourceBoxId: 'box-1',
    destinationBoxId: 'box-2',
    branchId: 7,
    paymentMethod: 'cash',
    amount: 30,
    userId: 'user-1',
    idempotencyKey: 'transfer-key'
  }, client);

  assert.equal(result.idempotent, false);
  assert.equal(client.state.movements.length, 2);
  assert.equal(client.state.movements[0].direction, 'out');
  assert.equal(client.state.movements[1].direction, 'in');
  assert.equal(client.state.transfers[0].status, 'completed');
  assert.equal(client.state.transfers[0].source_movement_id, result.sourceMovementId);
  assert.equal(client.state.transfers[0].destination_movement_id, result.destinationMovementId);
});

test('registerTransfer records multiple methods under one total and retries idempotently', async () => {
  const client = createCashCentralMock();
  client.state.movements.push({
    id: 'existing-transfer-income',
    box_id: 'box-1',
    direction: 'in',
    payment_method: 'transfer',
    amount: '50.00',
    status: 'posted',
    created_at: '2026-12-24T12:00:00Z',
  });
  const args = {
    schemaName: 'tenant_test',
    sourceBoxId: 'box-1',
    destinationBoxId: 'box-2',
    branchId: 7,
    methods: [
      { paymentMethod: 'cash', amount: 25 },
      { paymentMethod: 'transfer', amount: 10 },
    ],
    userId: 'user-1',
    idempotencyKey: 'multi-method-transfer',
  };

  const first = await registerTransfer(args, client);
  const transferMovements = client.state.movements.filter(
    movement => movement.transfer_id === first.transferId
  );
  assert.equal(first.idempotent, false);
  assert.equal(client.state.transfers[0].amount, '35');
  assert.equal(transferMovements.length, 4);
  assert.deepEqual(
    transferMovements
      .filter(movement => movement.direction === 'out')
      .map(movement => [movement.payment_method, Number(movement.amount)]),
    [['cash', 25], ['transfer', 10]]
  );
  assert.equal(first.movementIds.length, 4);

  const retry = await registerTransfer({
    ...args,
    methods: [...args.methods].reverse(),
  }, client);
  assert.equal(retry.idempotent, true);
  assert.equal(retry.transferId, first.transferId);
  assert.equal(client.state.movements.filter(
    movement => movement.transfer_id === first.transferId
  ).length, 4);
});

test('registerTransfer rejects a method amount above its source balance before creating a transfer', async () => {
  const client = createCashCentralMock();
  client.state.movements.push({
    id: 'existing-transfer-income',
    box_id: 'box-1',
    direction: 'in',
    payment_method: 'transfer',
    amount: '50.00',
    status: 'posted',
    created_at: '2026-12-24T12:00:00Z',
  });

  await assert.rejects(
    registerTransfer({
      schemaName: 'tenant_test',
      sourceBoxId: 'box-1',
      destinationBoxId: 'box-2',
      methods: [{ paymentMethod: 'transfer', amount: 50.01 }],
    }, client),
    error => error.status === 409 && /disponible: 50/.test(error.message)
  );
  assert.equal(client.state.transfers.length, 0);
  assert.equal(client.state.movements.length, 1);
});

test('voidMovement rejects voiding only one side of a transfer', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('FROM "tenant_test".cash_central_movements') &&
          sql.includes('WHERE id = $1')) {
        return {
          rows: [{
            id: 'movement-transfer',
            transfer_id: 'transfer-1',
            status: 'posted',
          }],
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  await assert.rejects(
    voidMovement({
      schemaName: 'tenant_test',
      movementId: 'movement-transfer',
      userId: 'user-1',
    }, client),
    error => error.status === 409
  );
});

test('getBalance calculates opening, income, expense and total', async () => {
  const client = createCashCentralMock();
  client.state.movements.push({
    id: 'm-cash',
    box_id: 'box-1',
    direction: 'in',
    payment_method: 'cash',
    amount: '40.00',
    status: 'posted'
  });
  client.state.movements.push({
    id: 'm-card',
    box_id: 'box-1',
    direction: 'out',
    payment_method: 'card',
    amount: '10.00',
    status: 'posted'
  });
  const result = await getBalance({
    schemaName: 'tenant_test',
    boxId: 'box-1',
    client
  });
  assert.equal(result.byMethod.cash.balance, 140);
  assert.equal(result.byMethod.card.balance, -10);
  assert.equal(result.totalBalance, 130);
});

test('getMovements includes the creator and cash-closing user display name', async () => {
  const movement = {
    id: 'movement-1',
    user_id: null,
    closing_id: 'closing-1',
    source_type: 'cash_register_closing',
    source_id: 'closing-1',
    user_name: 'Ada Lovelace',
    direction: 'in',
    amount: '20.00',
  };
  const client = {
    async query(sql) {
      if (sql.includes('COALESCE(SUM(CASE WHEN direction')) {
        return { rows: [{ delta: '0' }] };
      }
      if (sql.includes('LEFT JOIN "tenant_test".users AS u')) {
        assert.match(sql, /CONCAT_WS\(' ', u\.first_name, u\.last_name\)/);
        assert.match(sql, /LEFT JOIN "tenant_test"\.cash_register_closing AS closing/);
        assert.match(sql, /closing\.closing_user_id/);
        assert.match(sql, /LEFT JOIN public\.users AS u_public/);
        return { rows: [movement] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  const result = await getMovements({
    schemaName: 'tenant_test',
    client,
  });

  assert.equal(result.movements[0].user_name, 'Ada Lovelace');
});

test('createReconciliation and confirm use method formulas', async () => {
  const client = createCashCentralMock();
  client.state.movements.push({
    id: 'm-cash',
    box_id: 'box-1',
    direction: 'in',
    payment_method: 'cash',
    amount: '40.00',
    status: 'posted',
    created_at: '2026-12-25T12:00:00Z'
  });

  const result = await createReconciliation({
    schemaName: 'tenant_test',
    boxId: 'box-1',
    scopeType: 'daily',
    periodFrom: '2026-12-25T00:00:00Z',
    periodTo: '2026-12-25T23:59:59Z',
    countedByMethod: { cash: 145, card: 0, transfer: 0, other: 0 },
    userId: 'user-1'
  }, client);

  assert.equal(result.openingBalance, 100);
  assert.equal(result.expectedBalance, 140);
  assert.equal(result.countedBalance, 145);
  assert.equal(result.difference, 5);

  const confirmation = await confirmReconciliation({
    schemaName: 'tenant_test',
    reconciliationId: result.reconciliationId,
    userId: 'user-1'
  }, client);
  assert.equal(confirmation.status, 'confirmed');
  assert.equal(confirmation.idempotent, false);
});
