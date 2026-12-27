import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyMovement,
  changeProductStock,
  validateWarehouseForBranch
} from '../src/services/inventoryStockService.js';

function createStockClient({ warehouses, locations, branchLocations = [], productStock = 0 }) {
  const state = {
    warehouses,
    locations: new Map(locations),
    branchLocations: new Map(branchLocations),
    productStock,
    movements: []
  };
  const client = {
    state,
    async query(sql, params = []) {
      if (sql.includes('.warehouses') && sql.includes('WHERE id = $1')) {
        const warehouse = state.warehouses.get(Number(params[0]));
        return warehouse && warehouse.active ? {
          rows: warehouse ? [{
            id: warehouse.id,
            type: warehouse.type,
            branch_id: warehouse.branch_id,
            active: warehouse.active
          }] : []
        } : { rows: [] };
      }
      if (sql.includes('SELECT id, stock, unit_cost, name')) {
        return { rows: [{ id: params[0], stock: state.productStock, unit_cost: 2, name: 'Producto' }] };
      }
      if (sql.includes('SELECT warehouse_id, quantity') &&
          sql.includes('FROM "') && sql.includes('.product_stock')) {
        return {
          rows: [
            ...[...state.locations.entries()].map(([warehouseId, quantity]) => ({
              warehouse_id: warehouseId,
              branch_id: null,
              quantity
            })),
            ...[...state.branchLocations.entries()].map(([branchId, quantity]) => ({
              warehouse_id: null,
              branch_id: branchId,
              quantity
            }))
          ]
        };
      }
      if (sql.includes('ON CONFLICT (warehouse_id, product_id)') && sql.includes('INSERT INTO')) {
        state.locations.set(Number(params[1]), Number(params[2]));
        return { rows: [] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.product_stock') &&
          sql.includes('WHERE product_id')) {
        const warehouseId = Number(params[2]);
        if (!state.locations.has(warehouseId)) return { rowCount: 0, rows: [] };
        state.locations.set(warehouseId, Number(params[0]));
        return { rowCount: 1, rows: [{ quantity: Number(params[0]) }] };
      }
      if (sql.includes('SUM(quantity)') && sql.includes('product_stock')) {
        state.productStock = [...state.locations.values(), ...state.branchLocations.values()]
          .reduce((sum, quantity) => sum + quantity, 0);
        return { rows: [{ quantity: state.productStock }] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.products')) {
        state.productStock = Number(params[0]);
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('inventory_movements')) {
        state.movements.push(params);
        return { rows: [{ id: state.movements.length }] };
      }
      throw new Error(`Unexpected SQL in mock: ${sql.slice(0, 120)}`);
    }
  };
  return client;
}

test('branch warehouses keep independent product stock', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'SUCURSAL', branch_id: 10, active: true }],
    [2, { id: 2, type: 'SUCURSAL', branch_id: 20, active: true }]
  ]);
  const client = createStockClient({
    warehouses,
    locations: [[1, 5], [2, 8]],
    productStock: 13
  });

  await changeProductStock(client, {
    schema: 'tenant_test',
    productId: '00000000-0000-0000-0000-000000000001',
    warehouseId: 1,
    branchId: 10,
    delta: -2
  });
  await changeProductStock(client, {
    schema: 'tenant_test',
    productId: '00000000-0000-0000-0000-000000000001',
    warehouseId: 2,
    branchId: 20,
    delta: -3
  });

  assert.deepEqual([...client.state.locations.entries()].sort(), [[1, 3], [2, 5]]);
  assert.equal(client.state.productStock, 8);
});

test('withdrawals are rejected when the location becomes negative', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'SUCURSAL', branch_id: 10, active: true }]
  ]);
  const client = createStockClient({
    warehouses,
    locations: [[1, 2]],
    productStock: 2
  });

  await assert.rejects(
    changeProductStock(client, {
      schema: 'tenant_test',
      productId: '00000000-0000-0000-0000-000000000001',
      warehouseId: 1,
      branchId: 10,
      delta: -3
    }),
    error => error.status === 409
  );
  assert.equal(client.state.locations.get(1), 2);
});

test('central warehouse is not a fallback for branch operations', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'CENTRAL', branch_id: null, active: true }]
  ]);
  const client = createStockClient({ warehouses, locations: [[1, 5]], productStock: 5 });

  await assert.rejects(
    validateWarehouseForBranch(client, {
      schema: 'tenant_test',
      warehouseId: 1,
      branchId: 10
    }),
    /bodega central no puede usarse/i
  );
});

test('inactive or foreign branch warehouses are rejected', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'SUCURSAL', branch_id: 20, active: true }],
    [2, { id: 2, type: 'SUCURSAL', branch_id: 10, active: false }]
  ]);
  const client = createStockClient({ warehouses, locations: [[1, 5], [2, 5]], productStock: 10 });

  await assert.rejects(
    validateWarehouseForBranch(client, { schema: 'tenant_test', warehouseId: 1, branchId: 10 }),
    /no pertenece/
  );
  await assert.rejects(
    validateWarehouseForBranch(client, { schema: 'tenant_test', warehouseId: 2, branchId: 10 }),
    /no existe o está inactiva/
  );
});

test('applyMovement writes one location movement and reconciles the aggregate', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'SUCURSAL', branch_id: 10, active: true }]
  ]);
  const client = createStockClient({
    warehouses,
    locations: [[1, 5]],
    productStock: 5
  });

  const result = await applyMovement(client, {
    schemaName: 'tenant_test',
    productId: '00000000-0000-0000-0000-000000000001',
    warehouseId: 1,
    branchId: 10,
    type: 'transfer_out',
    quantity: 2,
    referenceType: 'stock_transfer',
    referenceId: 'transfer-1',
    userId: '00000000-0000-0000-0000-000000000002',
    notes: 'Transferencia'
  });

  assert.equal(result.total, 3);
  assert.equal(client.state.locations.get(1), 3);
  assert.equal(client.state.movements.length, 1);
});

test('purchase movement explicitly permits the validated central warehouse', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'CENTRAL', branch_id: null, active: true }]
  ]);
  const client = createStockClient({
    warehouses,
    locations: [[1, 5]],
    productStock: 5
  });

  const result = await applyMovement(client, {
    schemaName: 'tenant_test',
    productId: '00000000-0000-0000-0000-000000000001',
    warehouseId: 1,
    type: 'purchase',
    quantity: 2,
    referenceType: 'purchase_receipt',
    referenceId: 'receipt-1',
    allowCentral: true
  });

  assert.equal(result.total, 7);
  assert.equal(client.state.locations.get(1), 7);
  assert.equal(client.state.movements.length, 1);
});

test('central purchase movement reconciles existing branch stock too', async () => {
  const warehouses = new Map([
    [1, { id: 1, type: 'CENTRAL', branch_id: null, active: true }]
  ]);
  const client = createStockClient({
    warehouses,
    locations: [[1, 5]],
    branchLocations: [[10, 4]],
    productStock: 9
  });

  const result = await applyMovement(client, {
    schemaName: 'tenant_test',
    productId: '00000000-0000-0000-0000-000000000001',
    warehouseId: 1,
    type: 'purchase',
    quantity: 2,
    referenceType: 'purchase_receipt',
    referenceId: 'receipt-2',
    allowCentral: true
  });

  assert.equal(result.total, 11);
  assert.equal(client.state.productStock, 11);
  assert.equal(client.state.branchLocations.get(10), 4);
});
