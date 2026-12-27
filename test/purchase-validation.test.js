import assert from 'node:assert/strict';
import test from 'node:test';
import { runInTransaction } from '../src/utils/transaction.js';
import {
  assertReceiptQuantityWithinPending,
  assertSupplierIsActive,
  findSupplierItemAssignment,
  getActiveCentralWarehouse,
  resolvePriorReceiptRequest,
  validatePurchaseOrderItems
} from '../src/services/purchaseValidation.js';

test('purchase transactions reserve one client and commit before release', async () => {
  const statements = [];
  const client = {
    async query(statement) {
      statements.push(statement);
      return { rows: [] };
    },
    release() {
      statements.push('RELEASE');
    }
  };
  const result = await runInTransaction(
    async transactionClient => {
      assert.equal(transactionClient, client);
      await transactionClient.query('UPDATE purchase_orders');
      return 'committed';
    },
    async () => client
  );

  assert.equal(result, 'committed');
  assert.deepEqual(statements, ['BEGIN', 'UPDATE purchase_orders', 'COMMIT', 'RELEASE']);
});

test('purchase transaction rolls back and releases its dedicated client on failure', async () => {
  const statements = [];
  const client = {
    async query(statement) {
      statements.push(statement);
    },
    release() {
      statements.push('RELEASE');
    }
  };

  await assert.rejects(
    runInTransaction(async () => {
      throw new Error('forced failure');
    }, async () => client),
    /forced failure/
  );
  assert.deepEqual(statements, ['BEGIN', 'ROLLBACK', 'RELEASE']);
});

test('purchase order rejects a missing or inactive product', async () => {
  await assert.rejects(
    validatePurchaseOrderItems(
      async () => ({ rows: [] }),
      'tenant_test',
      'COMMERCIAL',
      [{ product_id: 'p-1', quantity: 1 }]
    ),
    error => error.status === 400 && /no encontrado o inactivo/.test(error.message)
  );
});

test('commercial purchase quantity must be a positive integer', async () => {
  await assert.rejects(
    validatePurchaseOrderItems(
      async () => ({ rows: [{ id: 'p-1' }] }),
      'tenant_test',
      'COMMERCIAL',
      [{ product_id: 'p-1', quantity: 1.5 }]
    ),
    error => error.status === 400 && /Cantidad/.test(error.message)
  );
});

test('receipt requires exactly one active central warehouse', async () => {
  await assert.rejects(
    getActiveCentralWarehouse(async () => ({ rows: [] }), 'tenant_test'),
    error => error.status === 409 && /CENTRAL/.test(error.message)
  );
  assert.equal(
    await getActiveCentralWarehouse(async () => ({ rows: [{ id: 5 }] }), 'tenant_test'),
    5
  );
});

test('receipt rejects inactive suppliers and quantities above the pending amount', () => {
  assert.throws(
    () => assertSupplierIsActive([], 'supplier-1'),
    error => error.status === 409
  );
  assert.throws(
    () => assertReceiptQuantityWithinPending(4, 5, 2),
    error => error.status === 409 && /pendiente \(3\)/.test(error.message)
  );
  assert.doesNotThrow(() => assertReceiptQuantityWithinPending(3, 5, 2));
});

test('receipt supplier links are looked up against the matching order-item column', async () => {
  let statement;
  const assignment = await findSupplierItemAssignment(
    async sql => {
      statement = sql;
      return { rows: [{ id: 'assignment-1', supplier_id: 'supplier-1' }] };
    },
    'tenant_test',
    'MANUFACTURED',
    'item-1',
    'supplier-1'
  );

  assert.match(statement, /item_man_id = \$1/);
  assert.equal(assignment.id, 'assignment-1');
});

test('receipt idempotency returns a matching result and rejects a different payload', () => {
  const previous = {
    purchase_order_id: 'order-1',
    payload_hash: 'hash-1',
    response: { success: true }
  };
  assert.deepEqual(resolvePriorReceiptRequest(previous, 'order-1', 'hash-1'), { success: true });
  assert.throws(
    () => resolvePriorReceiptRequest(previous, 'order-1', 'hash-2'),
    error => error.status === 409
  );
});
