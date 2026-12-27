import assert from 'node:assert/strict';
import test from 'node:test';
import { getFifoUtilityDashboard } from './fifoUtilityDashboardService.js';

const orderId = 'a54d2e91-9501-4f71-83bf-c11f91e231e9';
const productId = '098844d9-717d-44ce-b15f-a4cf521ccab6';

function createDbQuery({ sales = [], waste = [], inventory = [], products = [] } = {}) {
  const calls = [];
  const dbQuery = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('.pos_order_items')) return { rows: sales };
    if (sql.includes('.inventory_movements im')) {
      return {
        rows: waste.filter(row => params[4]?.includes(row.type)),
      };
    }
    if (sql.includes('.fifo_lots fl')) return { rows: inventory };
    if (sql.includes('.products') && sql.includes('is_active = TRUE')) {
      return { rows: products };
    }
    return { rows: [] };
  };
  dbQuery.calls = calls;
  return dbQuery;
}

test('builds FIFO dashboard sales, merma, and remaining-stock profit without cost fallbacks', async () => {
  const dbQuery = createDbQuery({
    sales: [
      {
        order_id: orderId,
        date: '2026-12-10',
        product_id: productId,
        product_name: 'Producto A',
        quantity: '2',
        sales: '10.00',
        reference_type: 'pos_order',
        has_legacy_movement: false,
      },
      {
        order_id: 'cf71d4e5-2d46-4776-99b7-beb14a591d3e',
        date: '2026-12-10',
        product_id: '5df3ef24-c65e-4132-a9ea-70d83daed057',
        product_name: 'Producto B',
        quantity: '1',
        sales: '4.00',
        reference_type: 'cash_journey',
        has_legacy_movement: false,
      },
    ],
    waste: [
      {
        movement_id: 11,
        product_id: productId,
        product_name: 'Producto A',
        type: 'waste_out',
        quantity: '-2',
        unit_cost: '1.50',
        date: '2026-12-11',
      },
      {
        movement_id: 12,
        product_id: productId,
        product_name: 'Producto A',
        type: 'waste_out',
        quantity: '-1',
        unit_cost: null,
        date: '2026-12-11',
      },
      {
        movement_id: 13,
        product_id: productId,
        product_name: 'Producto A',
        type: 'count_loss',
        quantity: '-645',
        unit_cost: '1.70',
        date: '2026-12-11',
      },
    ],
    inventory: [
      {
        product_id: productId,
        product_name: 'Producto A',
        selling_price: '3.00',
        remaining_quantity: '4',
        verified_fifo_value: '6.00',
        invalid_cost_lots: 0,
      },
      {
        product_id: '5df3ef24-c65e-4132-a9ea-70d83daed057',
        product_name: 'Producto B',
        selling_price: null,
        remaining_quantity: '2',
        verified_fifo_value: '2.00',
        invalid_cost_lots: 0,
      },
    ],
    products: [{ product_id: productId, product_name: 'Producto A' }],
  });
  const result = await getFifoUtilityDashboard({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    branchId: 7,
    dbQuery,
    getCosts: async () => [
      {
        order_id: orderId,
        product_id: productId,
        total_cost: 3,
        status: 'available',
        cost_source: 'order',
      },
      {
        order_id: 'cf71d4e5-2d46-4776-99b7-beb14a591d3e',
        product_id: '5df3ef24-c65e-4132-a9ea-70d83daed057',
        total_cost: 2,
        status: 'available',
        cost_source: 'order',
      },
    ],
    getProfitTotals: async () => ({ available: true, salesNet: 14 }),
  });

  assert.equal(result.sales.total, 14);
  assert.equal(result.sales.fifoCost, 3);
  assert.equal(result.sales.unavailableCostRows, 1);
  assert.match(result.sales.unavailableCostDetails[0].reason, /no corresponde a la referencia/);
  assert.equal(result.waste.quantity, 3);
  assert.equal(result.waste.fifoCost, 3);
  assert.equal(result.waste.unavailableCostRows, 1);
  assert.equal(result.inventory.remainingQuantity, 6);
  assert.equal(result.inventory.potentialProfit, 6);
  assert.equal(result.inventory.unavailableProducts, 1);
  assert.equal(result.inventory.products[1].potentialProfit, null);
  assert.match(result.inventory.products[1].reason, /precio de venta vigente/);
  assert.equal(result.utility.salesNet, 14);
  const salesQuery = dbQuery.calls.find(call => call.sql.includes('.pos_order_items'));
  assert.match(salesQuery.sql, /im\.applied = TRUE/);
  assert.match(salesQuery.sql, /im\.type IN \('sale', 'venta'\)/);
  assert.match(salesQuery.sql, /im\.reference_type IN \('pos_order', 'cash_journey'\)/);
  assert.match(salesQuery.sql, /legacy\.reference_type IS NULL/);
  const wasteQuery = dbQuery.calls.find(call =>
    call.sql.includes('im.quantity < 0')
  );
  assert.deepEqual(wasteQuery.params[4], ['waste_out']);
  assert.match(wasteQuery.sql, /im\.applied = TRUE/);
  assert.match(wasteQuery.sql, /im\.type = ANY\(\$5::text\[\]\)/);
  assert.doesNotMatch(wasteQuery.sql, /im\.type = 'adjustment'/);
  assert.ok(dbQuery.calls.some(call =>
    call.sql.includes('fl.remaining_quantity > 0') &&
    call.params[0] === 7
  ));
});

test('reports a selected product without remaining FIFO lots as unavailable', async () => {
  const baseDbQuery = createDbQuery({
    products: [{ product_id: productId, product_name: 'Producto A' }],
  });
  const rowsBySql = async (sql, params) => {
    if (sql.includes('WHERE id = $1::uuid')) {
      return {
        rows: [{
          product_id: params[0],
          product_name: 'Producto A',
          selling_price: '2.50',
        }],
      };
    }
    return baseDbQuery(sql, params);
  };
  rowsBySql.calls = baseDbQuery.calls;

  const result = await getFifoUtilityDashboard({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    productId,
    dbQuery: rowsBySql,
    getCosts: async () => [],
    getProfitTotals: async () => ({ available: true }),
  });

  assert.equal(result.inventory.products.length, 1);
  assert.equal(result.inventory.products[0].available, false);
  assert.match(result.inventory.products[0].reason, /No hay lotes FIFO/);
  assert.equal(result.inventory.products[0].potentialProfit, null);
});
