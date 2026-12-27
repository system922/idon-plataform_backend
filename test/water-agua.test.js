import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  applyMovement,
  validateWarehouseForBranch
} from '../src/services/inventoryStockService.js';
import {
  createReceivable,
  registerPayment
} from '../src/services/receivableService.js';
import { getRouteLiquidStockDelta } from '../src/services/waterRouteStock.js';

function createWaterStockClient() {
  const state = {
    warehouses: new Map([
      [1, { id: 1, type: 'SUCURSAL', branch_id: 10, active: true }],
      [2, { id: 2, type: 'SUCURSAL', branch_id: 20, active: true }],
      [3, { id: 3, type: 'CENTRAL', branch_id: null, active: true }]
    ]),
    locations: new Map([[1, 10], [2, 8], [3, 50]])
  };
  return {
    state,
    async query(sql, params = []) {
      if (sql.includes('.warehouses') && sql.includes('WHERE id = $1')) {
        const row = state.warehouses.get(Number(params[0]));
        return row && row.active ? { rows: [row] } : { rows: [] };
      }
      if (sql.includes('SELECT id, stock, unit_cost, name')) {
        return { rows: [{ id: params[0], stock: 68, unit_cost: 1.25, name: 'Agua' }] };
      }
      if (sql.includes('SELECT warehouse_id, quantity') && sql.includes('.product_stock')) {
        return { rows: [...state.locations].map(([warehouseId, quantity]) => ({ warehouse_id: warehouseId, quantity })) };
      }
      if (sql.includes('ON CONFLICT (warehouse_id, product_id)') && sql.includes('INSERT INTO')) {
        state.locations.set(Number(params[1]), Number(params[2]));
        return { rows: [] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.product_stock')) {
        const warehouseId = Number(params[2]);
        if (!state.locations.has(warehouseId)) return { rowCount: 0, rows: [] };
        state.locations.set(warehouseId, Number(params[0]));
        return { rowCount: 1, rows: [{ quantity: Number(params[0]) }] };
      }
      if (sql.includes('SUM(quantity)') && sql.includes('.product_stock')) {
        return { rows: [{ quantity: [...state.locations.values()].reduce((sum, value) => sum + value, 0) }] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.products')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('inventory_movements')) {
        return { rows: [{ id: 1 }] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 120)}`);
    }
  };
}

test('water stock is filtered by branch warehouse and central is rejected', async () => {
  const client = createWaterStockClient();

  await applyMovement(client, {
    schemaName: 'tenant_test',
    productId: '00000000-0000-0000-0000-000000000001',
    warehouseId: 1,
    branchId: 10,
    type: 'adjustment_out',
    quantity: 2
  });
  assert.equal(client.state.locations.get(1), 8);
  assert.equal(client.state.locations.get(2), 8);

  await assert.rejects(
    validateWarehouseForBranch(client, {
      schema: 'tenant_test',
      warehouseId: 3,
      branchId: 10
    }),
    /central/i
  );
  await assert.rejects(
    validateWarehouseForBranch(client, {
      schema: 'tenant_test',
      warehouseId: 2,
      branchId: 10
    }),
    /no pertenece/
  );
});

test('inactive or foreign return warehouse is rejected', async () => {
  const client = createWaterStockClient();
  client.state.warehouses.set(4, {
    id: 4,
    type: 'SUCURSAL',
    branch_id: 10,
    active: false
  });

  await assert.rejects(
    validateWarehouseForBranch(client, {
      schema: 'tenant_test',
      warehouseId: 4,
      branchId: 10
    }),
    /no existe o está inactiva/
  );
  await assert.rejects(
    validateWarehouseForBranch(client, {
      schema: 'tenant_test',
      warehouseId: 2,
      branchId: 10
    }),
    /no pertenece/
  );
});

test('route stock delta utility calculates signed quantities', () => {
  assert.equal(getRouteLiquidStockDelta('full', 100), -100);
  assert.equal(getRouteLiquidStockDelta('refill', 20), -20);
  assert.equal(getRouteLiquidStockDelta('return', 20), 0);
  assert.equal(getRouteLiquidStockDelta('full', -15), 15);
});

test('route delivery, settlement and reopening do not adjust product stock', async () => {
  const controllerSource = await readFile(
    new URL('../src/controllers/waterDistributionController.js', import.meta.url),
    'utf8'
  );
  const section = (start, end) => {
    const startIndex = controllerSource.indexOf(start);
    const endIndex = controllerSource.indexOf(end, startIndex + start.length);
    assert.notEqual(startIndex, -1, `Missing source section: ${start}`);
    assert.notEqual(endIndex, -1, `Missing source section boundary: ${end}`);
    return controllerSource.slice(startIndex, endIndex);
  };
  const stockAdjustment = /\b(?:changeProductStockAtWarehouse|changeLinkedProductStock|changeProductStock)\s*\(/;
  const createRoute = section(
    'export async function createRoute',
    'export async function updateRouteDelivery'
  );
  const updateRouteDelivery = section(
    'export async function updateRouteDelivery',
    'export async function createContainer'
  );
  const settleRoute = section(
    'export async function settleRoute',
    'export async function getRouteCheckout'
  );
  const reopenSettledRoute = section(
    'async function reopenSettledRouteForEdit',
    'export async function listRouteDeliveries'
  );
  const createSale = controllerSource.slice(
    controllerSource.indexOf('export async function createSale')
  );
  const routeSaleStart = createSale.indexOf('if (targetRouteId) {');
  const routeSaleEnd = createSale.indexOf('const normalizedCart = [];', routeSaleStart);
  assert.notEqual(routeSaleStart, -1, 'Missing route sale section');
  assert.notEqual(routeSaleEnd, -1, 'Missing route sale section boundary');
  const routeSale = createSale.slice(routeSaleStart, routeSaleEnd);

  for (const routeOperation of [
    createRoute,
    updateRouteDelivery,
    settleRoute,
    reopenSettledRoute
  ]) {
    assert.doesNotMatch(routeOperation, stockAdjustment);
  }
  assert.doesNotMatch(
    createSale,
    /ensureRouteDeliveryLiquidStockMovements\s*\(/
  );
  assert.doesNotMatch(routeSale, stockAdjustment);

  assert.match(createRoute, /water_distribution_route_deliveries/);
  assert.match(createRoute, /water_distribution_delivery_items/);
  assert.match(createRoute, /water_container_movements/);
  assert.match(settleRoute, /liquid_quantity_returned = liquid_quantity_returned \+ \$1/);
  assert.match(settleRoute, /SET status = 'settled'/);
  assert.match(reopenSettledRoute, /SET liquid_quantity_returned = 0/);
  assert.match(reopenSettledRoute, /SET status = 'open'/);
});

test('water debt uses createReceivable and payment uses CT-01A', async () => {
  const state = {
    receivable: null,
    payments: [],
    sourceId: '00000000-0000-0000-0000-000000000010'
  };
  const client = {
    state,
    async query(sql, params = []) {
      if (sql.includes('.cash_register_sessions')) {
        return { rows: [] };
      }
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_session: false }] };
      }
      if (sql.includes('.accounts_receivable') && sql.includes('SELECT *') &&
          sql.includes('source_type = $1')) {
        return state.receivable ? { rows: [state.receivable] } : { rows: [] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.accounts_receivable')) {
        state.receivable = {
          id: 12,
          amount: params[3],
          paid_amount: 0,
          balance: params[3],
          status: 'pending',
          branch_id: params[7],
          emission_point_id: params[8]
        };
        return { rows: [state.receivable] };
      }
      if (sql.includes('.accounts_receivable') && sql.includes('WHERE id = $1') &&
          sql.includes('FOR UPDATE')) {
        return { rows: [state.receivable] };
      }
      if (sql.includes('receivable_payments') && sql.includes('SUM(amount)')) {
        return { rows: [{ paid: state.payments.reduce((sum, payment) => sum + payment.amount, 0) }] };
      }
      if (sql.includes('credit_note_applications') && sql.includes('SUM(amount)')) {
        return { rows: [{ credited: 0 }] };
      }
      if (sql.includes('FROM "') && sql.includes('.receivable_payments') &&
          sql.includes('WHERE receivable_id = $1') && sql.includes('FOR UPDATE')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.receivable_payments')) {
        const payment = { id: 'payment-1', amount: params[1], receivable_id: params[0] };
        state.payments.push(payment);
        return { rows: [payment] };
      }
      if (sql.includes('UPDATE') && sql.includes('.accounts_receivable')) {
        state.receivable.paid_amount = params[0];
        state.receivable.balance = params[1];
        state.receivable.status = params[2];
        return { rows: [state.receivable] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 120)}`);
    }
  };

  const receivable = await createReceivable({
    schemaName: 'tenant_test',
    businessId: 1,
    branchId: 10,
    emissionPointId: 20,
    customerId: '00000000-0000-0000-0000-000000000011',
    customerName: 'Cliente Agua',
    amount: 30,
    sourceType: 'water_sale',
    sourceId: state.sourceId,
    orderNumber: 'W-1',
    client
  });
  assert.equal(receivable.balance, 30);

  const payment = await registerPayment({
    schemaName: 'tenant_test',
    businessId: 1,
    branchId: 10,
    emissionPointId: 20,
    userId: '00000000-0000-0000-0000-000000000012',
    receivableId: receivable.id,
    amount: 12,
    method: 'efectivo',
    idempotencyKey: 'water-payment-1',
    client
  });
  assert.equal(payment.receivable.balance, 18);
  assert.equal(state.payments.length, 1);
});

test('water routes require cash context and success events carry eventId', async () => {
  const routesSource = await readFile(
    new URL('../src/routes/waterDistribution.js', import.meta.url),
    'utf8'
  );
  const controllerSource = await readFile(
    new URL('../src/controllers/waterDistributionController.js', import.meta.url),
    'utf8'
  );

  assert.match(routesSource, /\/routes\/:routeId\/collect.*cashContextMiddleware/s);
  assert.match(routesSource, /\/sales.*cashContextMiddleware/s);
  assert.match(controllerSource, /crypto\.randomUUID\(\)/);
  assert.match(controllerSource, /emitToBranch/);
  assert.match(controllerSource, /emitToEmissionPoint/);
});

test('Water POS sales and route collections persist cash context', async () => {
  const controllerSource = await readFile(
    new URL('../src/controllers/waterDistributionController.js', import.meta.url),
    'utf8'
  );
  const collectStart = controllerSource.indexOf('export async function collectRoute');
  const saleStart = controllerSource.indexOf('export async function createSale');
  assert.notEqual(collectStart, -1, 'Missing collectRoute handler');
  assert.notEqual(saleStart, -1, 'Missing createSale handler');

  const collectRoute = controllerSource.slice(collectStart, saleStart);
  const createSale = controllerSource.slice(saleStart);
  for (const handler of [collectRoute, createSale]) {
    assert.match(handler, /lockOpenWaterCashSession\(client, context\)/);
    assert.match(handler, /emission_point_id, notes, created_at, session_id, journey_id/);
    assert.match(handler, /reference_number, session_id, status, paid_at/);
    assert.match(handler, /context\.cashSessionId/);
  }
  assert.match(
    createSale,
    /getWaterCommercialStatus\(saleMode, resolvedPayments\)/
  );
});
