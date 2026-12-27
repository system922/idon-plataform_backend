import test from 'node:test';
import assert from 'node:assert/strict';
import {
  consumeRawMaterialFifoLots,
  consumeRawMaterialFifoRequirements,
  persistProductionBatchItemFifoAllocations,
  transferRawMaterialFifoLots
} from './rawMaterialFifoService.js';

function createClient(lots) {
  const statements = [];
  return {
    statements,
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('FROM "tenant_test".raw_material_fifo_lots')) {
        return {
          rows: lots.filter(lot =>
            lot.raw_material_id == null || lot.raw_material_id === params[0]
          )
        };
      }
      return { rows: [] };
    }
  };
}

test('consume raw-material FIFO lots in date order and calculate weighted cost', async () => {
  const client = createClient([
    { id: 'lot-1', remaining_quantity: '2', unit_cost: '0.10', purchase_date: '2026-01-01' },
    { id: 'lot-2', remaining_quantity: '3', unit_cost: '0.25', purchase_date: '2026-01-02' }
  ]);

  const result = await consumeRawMaterialFifoLots({
    client,
    schema: 'tenant_test',
    rawMaterialId: 'material-1',
    warehouseId: 3,
    quantity: 4
  });

  assert.equal(result.totalCost, 0.7);
  assert.equal(result.averageCost, 0.175);
  assert.deepEqual(result.usedLots.map(lot => [lot.lotId, lot.quantity]), [
    ['lot-1', 2],
    ['lot-2', 2]
  ]);
  const updates = client.statements.filter(({ sql }) =>
    sql.includes('UPDATE "tenant_test".raw_material_fifo_lots')
  );
  assert.deepEqual(updates.map(({ params }) => params), [
    [0, 'lot-1'],
    [1, 'lot-2']
  ]);
});

test('reject insufficient raw-material FIFO stock before changing any layer', async () => {
  const client = createClient([
    { id: 'lot-1', remaining_quantity: '2', unit_cost: '0.10', purchase_date: '2026-01-01' }
  ]);

  await assert.rejects(
    consumeRawMaterialFifoLots({
      client,
      schema: 'tenant_test',
      rawMaterialId: 'material-1',
      warehouseId: 3,
      quantity: 3
    }),
    error => error.status === 409 && /FIFO insuficiente/.test(error.message)
  );
  assert.equal(
    client.statements.some(({ sql }) => sql.includes('UPDATE "tenant_test".raw_material_fifo_lots')),
    false
  );
});

test('preflight all production ingredients before changing FIFO layers', async () => {
  const client = createClient([
    {
      id: 'lot-1',
      raw_material_id: 'material-1',
      remaining_quantity: '5',
      unit_cost: '0.10',
      purchase_date: '2026-01-01'
    }
  ]);

  await assert.rejects(
    consumeRawMaterialFifoRequirements({
      client,
      schema: 'tenant_test',
      warehouseId: 3,
      requirements: [
        { raw_material_id: 'material-1', quantity: 2 },
        { raw_material_id: 'material-2', quantity: 1 }
      ]
    }),
    error => error.status === 409 && /FIFO insuficiente/.test(error.message)
  );
  assert.equal(
    client.statements.some(({ sql }) => sql.includes('UPDATE "tenant_test".raw_material_fifo_lots')),
    false
  );
});

test('transfer FIFO layer quantities and costs to the destination warehouse', async () => {
  const client = createClient([
    { id: 'lot-1', remaining_quantity: '2', unit_cost: '0.10', purchase_date: '2026-01-01' },
    { id: 'lot-2', remaining_quantity: '3', unit_cost: '0.25', purchase_date: '2026-01-02' }
  ]);

  const result = await transferRawMaterialFifoLots({
    client,
    schema: 'tenant_test',
    rawMaterialId: 'material-1',
    fromWarehouseId: 3,
    toWarehouseId: 4,
    quantity: 4,
    referenceId: 'transfer-1'
  });

  assert.equal(result.averageCost, 0.175);
  const inserts = client.statements.filter(({ sql }) =>
    sql.includes('INSERT INTO "tenant_test".raw_material_fifo_lots')
  );
  assert.deepEqual(inserts.map(({ params }) => params), [
    ['material-1', 4, 2, 0.1, '2026-01-01', 'stock_transfer:transfer-1:lot-1'],
    ['material-1', 4, 2, 0.25, '2026-01-02', 'stock_transfer:transfer-1:lot-2']
  ]);
});

test('production persists each consumed FIFO layer and reconciles quantity and cost', async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('SELECT pbi.quantity AS expected_quantity')) {
        return {
          rows: [{
            expected_quantity: '5.000',
            expected_total_cost: '0.8000',
            allocated_quantity: '5.000',
            allocated_total_cost: '0.8000'
          }]
        };
      }
      return { rows: [] };
    }
  };

  await persistProductionBatchItemFifoAllocations({
    client,
    schema: 'tenant_test',
    productionBatchItemId: 25,
    quantity: 5,
    totalCost: 0.8,
    usedLots: [
      { lotId: 'raw-lot-1', quantity: 2, unitCost: 0.1 },
      { lotId: 'raw-lot-2', quantity: 3, unitCost: 0.2 }
    ]
  });

  const allocations = statements.filter(({ sql }) =>
    sql.includes('INSERT INTO "tenant_test".production_batch_item_fifo_allocations')
  );
  assert.deepEqual(allocations.map(({ params }) => params), [
    [25, 'raw-lot-1', 2, 0.1, 0.2],
    [25, 'raw-lot-2', 3, 0.2, 0.6]
  ]);
  assert.ok(statements.some(({ sql }) => sql.includes('SELECT pbi.quantity AS expected_quantity')));
});

test('production allocation rounding reconciles across many low-value layers', async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('SELECT pbi.quantity AS expected_quantity')) {
        const allocationRows = statements.filter(({ sql: statement }) =>
          statement.includes('INSERT INTO "tenant_test".production_batch_item_fifo_allocations')
        );
        return {
          rows: [{
            expected_quantity: '0.100',
            expected_total_cost: '0.0050',
            allocated_quantity: String(allocationRows.reduce((sum, row) => sum + row.params[2], 0)),
            allocated_total_cost: String(allocationRows.reduce((sum, row) => sum + row.params[4], 0))
          }]
        };
      }
      return { rows: [] };
    }
  };

  await persistProductionBatchItemFifoAllocations({
    client,
    schema: 'tenant_test',
    productionBatchItemId: 26,
    quantity: 0.1,
    totalCost: 0.005,
    usedLots: Array.from({ length: 100 }, (_, index) => ({
      lotId: `raw-lot-${index + 1}`,
      quantity: 0.001,
      unitCost: 0.05
    }))
  });
  const allocationRows = statements.filter(({ sql }) =>
    sql.includes('INSERT INTO "tenant_test".production_batch_item_fifo_allocations')
  );
  assert.equal(allocationRows.length, 100);
  assert.equal(allocationRows.reduce((sum, row) => sum + row.params[4], 0), 0.005);
});

test('real zero-cost FIFO layers are accepted and NULL costs are rejected without fallback', async () => {
  const freeLayer = createClient([
    { id: 'free-lot', remaining_quantity: '1', unit_cost: '0.0000', purchase_date: '2026-01-01' }
  ]);
  const freeResult = await consumeRawMaterialFifoLots({
    client: freeLayer,
    schema: 'tenant_test',
    rawMaterialId: 'material-1',
    warehouseId: 3,
    quantity: 1
  });
  assert.equal(freeResult.totalCost, 0);
  assert.equal(freeResult.averageCost, 0);
  assert.equal(freeResult.usedLots[0].unitCost, 0);

  const missingCost = createClient([
    { id: 'missing-cost-lot', remaining_quantity: '1', unit_cost: null, purchase_date: '2026-01-01' }
  ]);
  await assert.rejects(
    consumeRawMaterialFifoLots({
      client: missingCost,
      schema: 'tenant_test',
      rawMaterialId: 'material-1',
      warehouseId: 3,
      quantity: 1
    }),
    error => error.code === 'FIFO_COST_INVALID' && error.status === 422
  );
  assert.equal(
    missingCost.statements.some(({ sql }) => sql.includes('UPDATE "tenant_test".raw_material_fifo_lots')),
    false
  );
});

test('new FIFO receipts cost future production without rewriting prior allocations', async () => {
  const lots = [{
    id: 'old-lot',
    remaining_quantity: '1',
    unit_cost: '0.10',
    purchase_date: '2026-01-01'
  }];
  const client = {
    async query(sql, params = []) {
      if (sql.includes('FROM "tenant_test".raw_material_fifo_lots')) {
        return {
          rows: lots.filter(lot => Number(lot.remaining_quantity) > 0)
        };
      }
      if (sql.includes('UPDATE "tenant_test".raw_material_fifo_lots')) {
        const lot = lots.find(item => item.id === params[1]);
        lot.remaining_quantity = String(params[0]);
      }
      return { rows: [] };
    }
  };

  const priorProduction = await consumeRawMaterialFifoLots({
    client,
    schema: 'tenant_test',
    rawMaterialId: 'material-1',
    warehouseId: 3,
    quantity: 1
  });
  lots.push({
    id: 'new-expensive-lot',
    remaining_quantity: '2',
    unit_cost: '0.90',
    purchase_date: '2026-01-02'
  });
  const nextProduction = await consumeRawMaterialFifoLots({
    client,
    schema: 'tenant_test',
    rawMaterialId: 'material-1',
    warehouseId: 3,
    quantity: 1
  });

  assert.equal(priorProduction.averageCost, 0.1);
  assert.equal(priorProduction.usedLots[0].unitCost, 0.1);
  assert.equal(nextProduction.averageCost, 0.9);
  assert.equal(nextProduction.usedLots[0].lotId, 'new-expensive-lot');
});
