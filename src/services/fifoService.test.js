import assert from 'node:assert/strict';
import test from 'node:test';
import FIFOService, { consumeFifoLots } from './fifoService.js';
import { ADJUSTMENT_TYPES } from './adjustmentCatalog.js';

test('FIFO consumption calculates a weighted cost across oldest lots', async () => {
  const updates = [];
  const client = {
    async query(sql, params = []) {
      if (sql.includes('SELECT id, remaining_quantity, unit_cost, purchase_date')) {
        assert.match(sql, /ORDER BY purchase_date ASC, created_at ASC, id ASC/);
        return {
          rows: [
            { id: 'lot-1', remaining_quantity: '2', unit_cost: '0.10', purchase_date: '2026-12-01' },
            { id: 'lot-2', remaining_quantity: '3', unit_cost: '0.30', purchase_date: '2026-12-02' }
          ]
        };
      }
      if (sql.includes('UPDATE "tenant_test".fifo_lots')) {
        updates.push(params);
      }
      return { rows: [] };
    }
  };

  const result = await consumeFifoLots({
    client,
    schema: 'tenant_test',
    productId: 'product-1',
    warehouseId: 2,
    quantity: 4
  });

  assert.equal(result.averageCost, 0.2);
  assert.deepEqual(result.usedLots.map(lot => [lot.lotId, lot.quantity]), [
    ['lot-1', 2],
    ['lot-2', 2]
  ]);
  assert.deepEqual(updates, [[0, 'lot-1'], [1, 'lot-2']]);
});

test('FIFO consumption rejects a shortage after exhausting available lots', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('SELECT id, remaining_quantity, unit_cost, purchase_date')) {
        return {
          rows: [
            { id: 'lot-1', remaining_quantity: '1', unit_cost: '0.23', purchase_date: '2026-12-01' }
          ]
        };
      }
      return { rows: [] };
    }
  };

  await assert.rejects(
    consumeFifoLots({
      client,
      schema: 'tenant_test',
      productId: 'product-1',
      warehouseId: 2,
      quantity: 2
    }),
    /Stock FIFO insuficiente/
  );
});

test('sale allocations persist two consumed lots and reconcile to average movement cost', async () => {
  const statements = [];
  const allocationRows = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('SELECT id, remaining_quantity, unit_cost, purchase_date')) {
        return {
          rows: [
            {
              id: 'fifo-lot-1',
              remaining_quantity: '2.000',
              unit_cost: '2.40',
              purchase_date: '2026-12-01'
            },
            {
              id: 'fifo-lot-2',
              remaining_quantity: '3.000',
              unit_cost: '3.00',
              purchase_date: '2026-12-02'
            }
          ]
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".inventory_movement_fifo_allocations')) {
        allocationRows.push(params);
        return { rows: [] };
      }
      if (sql.includes('SELECT ABS(im.quantity)::numeric AS expected_quantity')) {
        return {
          rows: [{
            expected_quantity: '4.000',
            expected_total_cost: '10.8000',
            allocated_quantity: String(allocationRows.reduce((sum, row) => sum + row[2], 0)),
            allocated_total_cost: String(allocationRows.reduce((sum, row) => sum + row[4], 0))
          }]
        };
      }
      if (sql.includes('INSERT INTO "tenant_test".inventory_movements')) {
        return {
          rows: [{
            id: 35,
            type: 'sale',
            reference_id: params[3],
            reference_type: sql.includes("'pos_order'") ? 'pos_order' : null,
            quantity: params[1],
            unit_cost: params[2],
            warehouse_id: params[5]
          }]
        };
      }
      return { rows: [] };
    }
  };
  const orderId = 'c65fe849-392d-4f99-8e02-eb0f2561f6bd';

  const result = await new FIFOService('tenant_test', client)
    .registerSale('14b95c64-94ae-4c75-be2c-faf46b98a14d', orderId, 4, 3);

  const movementInsert = statements.find(({ sql }) =>
    sql.includes('INSERT INTO "tenant_test".inventory_movements')
  );
  assert.ok(movementInsert);
  assert.match(movementInsert.sql, /reference_id,\s*reference_type,/);
  assert.equal(result.averageCost, 2.7);
  assert.equal(result.movement.reference_id, orderId);
  assert.equal(result.movement.reference_type, 'pos_order');
  assert.equal(result.movement.unit_cost, 2.7);
  assert.deepEqual(allocationRows, [
    [35, 'fifo-lot-1', 2, 2.4, 4.8],
    [35, 'fifo-lot-2', 2, 3, 6]
  ]);
});

test('sale rejects an invalid FIFO layer cost before writing a movement', async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes('SELECT id, remaining_quantity, unit_cost, purchase_date')) {
        return {
          rows: [{
            id: 'invalid-lot',
            remaining_quantity: '1',
            unit_cost: null,
            purchase_date: '2026-12-01'
          }]
        };
      }
      return { rows: [] };
    }
  };

  await assert.rejects(
    new FIFOService('tenant_test', client).registerSale('product-1', 'order-1', 1, 3),
    error => error.status === 422 && error.code === 'FIFO_COST_INVALID'
  );
  assert.equal(
    statements.some(sql => sql.includes('INSERT INTO "tenant_test".inventory_movements')),
    false
  );
});

test('all catalog adjustment codes persist their reason and use FIFO in the proper direction', async () => {
  for (const adjustment of ADJUSTMENT_TYPES) {
    const statements = [];
    const client = {
      async query(sql, params = []) {
        statements.push({ sql, params });
        if (sql.includes('SELECT id, remaining_quantity, unit_cost')) {
          return {
            rows: [{ id: 'lot-1', remaining_quantity: '2', unit_cost: '0.20' }]
          };
        }
        if (sql.includes('INSERT INTO "tenant_test".inventory_movements')) {
          return {
            rows: [{
              type: params[1],
              quantity: params[2],
              unit_cost: params[3]
            }]
          };
        }
        return { rows: [] };
      }
    };
    const delta = adjustment.direction === 'IN' ? 1 : -1;
    const { movement } = await new FIFOService('tenant_test', client).registerAdjustment(
      'product-1',
      2,
      delta,
      0.42,
      null,
      null,
      adjustment.code,
      'manual_adjustment'
    );

    assert.equal(movement.type, adjustment.code);
    assert.equal(movement.quantity, delta);
    assert.equal(
      statements.some(({ sql }) => sql.includes('INSERT INTO "tenant_test".fifo_lots')),
      adjustment.direction === 'IN'
    );
    assert.equal(
      statements.some(({ sql }) => sql.includes('UPDATE "tenant_test".fifo_lots')),
      adjustment.direction === 'OUT'
    );
    assert.equal(movement.unit_cost, adjustment.direction === 'IN' ? 0.42 : 0.20);
  }
});
