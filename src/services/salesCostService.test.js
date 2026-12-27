import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOrderProductCosts,
  getOrderProductCosts
} from './salesCostService.js';

test('order product costs prefer exact order movements and allocate legacy journey costs', () => {
  const rows = buildOrderProductCosts({
    orderItems: [
      { order_id: 'order-1', journey_id: 'journey-1', product_id: 'product-1', quantity: '2' },
      { order_id: 'order-2', journey_id: 'journey-1', product_id: 'product-1', quantity: '1' },
      { order_id: 'order-3', journey_id: 'journey-2', product_id: 'product-2', quantity: '3' }
    ],
    directCosts: [
      { order_id: 'order-1', product_id: 'product-1', total_cost: '0.54' }
    ],
    journeyCosts: [
      { journey_id: 'journey-1', product_id: 'product-1', total_cost: '0.69', total_quantity: '1' },
      { journey_id: 'journey-2', product_id: 'product-2', total_cost: '1.20', total_quantity: '3' }
    ],
    journeyQuantities: [
      { journey_id: 'journey-1', product_id: 'product-1', total_quantity: '1' },
      { journey_id: 'journey-2', product_id: 'product-2', total_quantity: '3' }
    ]
  });

  assert.deepEqual(rows.map(row => [row.order_id, row.total_cost, row.unit_cost]), [
    ['order-1', 0.54, 0.27],
    ['order-2', 0.69, 0.69],
    ['order-3', 1.2, 0.4]
  ]);
});

test('legacy cash journey costs are associated with orders through journey_id', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_journey_id: true }] };
      }
      if (sql.includes('FROM "tenant_test".pos_orders o') &&
          sql.includes('JOIN "tenant_test".pos_order_items')) {
        if (sql.includes('o.id AS order_id')) {
          return {
            rows: [{
              order_id: 'order-1',
              journey_id: 'journey-1',
              product_id: 'product-1',
              quantity: '2'
            }]
          };
        }
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            total_quantity: '2'
          }]
        };
      }
      if (sql.includes("im.reference_type = 'cash_journey'")) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            movement_quantity: '2',
            unit_cost: '0.2350',
            allocation_count: 1,
            allocated_quantity: '2',
            allocated_total_cost: '0.47',
          }]
        };
      }
      return { rows: [] };
    }
  };

  const costs = await getOrderProductCosts(
    'tenant_test',
    ['order-1'],
    client.query.bind(client)
  );

  assert.equal(costs.length, 1);
  assert.equal(costs[0].total_cost, 0.47);
  assert.equal(costs[0].unit_cost, 0.235);
  assert.equal(costs[0].source, 'cash_journey');
});

test('NULL FIFO costs remain unavailable instead of silently becoming zero', () => {
  const rows = buildOrderProductCosts({
    orderItems: [
      { order_id: 'order-1', product_id: 'product-1', quantity: '2' }
    ],
    directCosts: [{
      order_id: 'order-1',
      product_id: 'product-1',
      total_cost: null,
      missing_cost_rows: '1',
      is_water_pos: true
    }],
    journeyCosts: [{
      journey_id: 'journey-1',
      product_id: 'product-1',
      total_cost: '99.00',
      missing_cost_rows: '0'
    }],
    journeyQuantities: [{
      journey_id: 'journey-1',
      product_id: 'product-1',
      total_quantity: '2'
    }]
  });

  assert.equal(rows[0].total_cost, null);
  assert.equal(rows[0].unit_cost, null);
  assert.equal(rows[0].source, 'cost_unavailable');
  assert.equal(rows[0].cost_source, 'water_pos');
  assert.equal(rows[0].status, 'cost_unavailable');
  assert.match(rows[0].reason, /NULL or invalid unit_cost/);
});

test('Water POS without a linked FIFO movement returns cost_unavailable', () => {
  const rows = buildOrderProductCosts({
    orderItems: [{
      order_id: 'water-order',
      order_notes: 'Water POS',
      product_id: 'water-product',
      quantity: '1'
    }],
    directCosts: [],
    journeyCosts: [],
    journeyQuantities: []
  });

  assert.equal(rows[0].total_cost, null);
  assert.equal(rows[0].source, 'cost_unavailable');
  assert.equal(rows[0].cost_source, 'water_pos');
  assert.match(rows[0].reason, /no linked Water POS inventory movement/i);
});

test('Water POS reads linked distribution movement costs without COALESCE zero fallback', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_journey_id: false }] };
      }
      if (sql.includes('FROM "tenant_test".pos_orders o') &&
          sql.includes('JOIN "tenant_test".pos_order_items')) {
        return {
          rows: [{
            order_id: 'water-order',
            journey_id: null,
            order_notes: 'Water POS',
            product_id: 'water-product',
            quantity: '1'
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".inventory_movements im')) {
        if (sql.includes('water_distribution')) {
          return {
            rows: [{
              order_id: 'water-order',
              product_id: 'water-product',
              movement_quantity: '1',
              unit_cost: '2.40',
            }]
          };
        }
        return {
          rows: []
        };
      }
      return { rows: [] };
    }
  };

  const costs = await getOrderProductCosts(
    'tenant_test',
    ['water-order'],
    client.query.bind(client)
  );

  assert.equal(costs[0].total_cost, 2.4);
  assert.equal(costs[0].source, 'water_pos');
  assert.equal(costs[0].status, 'available');
  const movementQuery = queries.find(sql =>
    sql.includes('water_distribution')
  );
  assert.match(movementQuery, /water_distribution/);
  assert.match(movementQuery, /water_route_delivery_item/);
  assert.match(movementQuery, /'adjustment_out'/);
  assert.match(movementQuery, /im\.type IN \('sale', 'venta', 'adjustment_out'\)/);
  assert.doesNotMatch(movementQuery, /COALESCE\(im\.unit_cost,\s*0\)/);
});

test('Water POS linked movement quantity must reconcile with the POS item quantity', () => {
  const [cost] = buildOrderProductCosts({
    orderItems: [{
      order_id: 'water-order',
      order_notes: 'Water POS',
      product_id: 'water-product',
      quantity: '1'
    }],
    directCosts: [{
      order_id: 'water-order',
      product_id: 'water-product',
      total_cost: '2.40',
      total_quantity: '2',
      missing_cost_rows: 0,
      is_water_pos: true,
    }],
    journeyCosts: [],
    journeyQuantities: [],
  });

  assert.equal(cost.status, 'cost_unavailable');
  assert.equal(cost.total_cost, null);
  assert.match(cost.reason, /quantity does not reconcile/i);
});

test('direct POS zero-cost sale is verified by reconciling FIFO allocations', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_journey_id: false }] };
      }
      if (sql.includes('o.id AS order_id')) {
        return {
          rows: [{
            order_id: 'order-1',
            journey_id: null,
            product_id: 'product-1',
            quantity: '1',
          }],
        };
      }
      if (sql.includes("im.reference_type = 'pos_order'")) {
        return {
          rows: [{
            order_id: 'order-1',
            product_id: 'product-1',
            movement_quantity: '1',
            unit_cost: '0.0000',
            allocation_count: 1,
            allocated_quantity: '1',
            allocated_total_cost: '0.0000',
          }],
        };
      }
      return { rows: [] };
    },
  };

  const [cost] = await getOrderProductCosts(
    'tenant_test',
    ['order-1'],
    client.query.bind(client)
  );

  assert.equal(cost.status, 'available');
  assert.equal(cost.source, 'order');
  assert.equal(cost.total_cost, 0);
  assert.equal(cost.unit_cost, 0);
  assert.ok(queries.some(sql =>
    sql.includes("im.reference_type = 'pos_order'") &&
    sql.includes('inventory_movement_fifo_allocations')
  ));
});

test('cash journey zero-cost sales are verified from reconciling FIFO allocations', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_journey_id: true }] };
      }
      if (sql.includes('o.id AS order_id')) {
        return {
          rows: ['order-1', 'order-2', 'order-3'].map(order_id => ({
            order_id,
            journey_id: 'journey-1',
            product_id: 'product-1',
            quantity: '1',
          })),
        };
      }
      if (sql.includes("im.reference_type = 'cash_journey'")) {
        return {
          rows: ['movement-2', 'movement-3', 'movement-4'].map(() => ({
            journey_id: 'journey-1',
            product_id: 'product-1',
            movement_quantity: '1',
            unit_cost: '0.0000',
            allocation_count: 1,
            allocated_quantity: '1',
            allocated_total_cost: '0.0000',
          })),
        };
      }
      if (sql.includes('SUM(oi.quantity)')) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            total_quantity: '3',
          }],
        };
      }
      return { rows: [] };
    },
  };

  const costs = await getOrderProductCosts(
    'tenant_test',
    ['order-1', 'order-2', 'order-3'],
    client.query.bind(client)
  );

  assert.equal(costs.length, 3);
  assert.ok(costs.every(row =>
    row.status === 'available' &&
    row.source === 'cash_journey' &&
    row.total_cost === 0 &&
    row.unit_cost === 0
  ));
  const journeyAllocationQuery = queries.find(sql =>
    sql.includes("im.reference_type = 'cash_journey'")
  );
  assert.match(journeyAllocationQuery, /inventory_movement_fifo_allocations/);
  assert.match(journeyAllocationQuery, /SUM\(a\.quantity\)/);
  assert.match(journeyAllocationQuery, /SUM\(a\.total_cost\)/);
});

test('cash journey quantity includes paid and receivable draft orders after processing', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [{
            has_journey_id: true,
            has_accounts_receivable: true,
          }],
        };
      }
      if (sql.includes('o.id AS order_id')) {
        return {
          rows: [{
            order_id: 'paid-order',
            journey_id: 'journey-1',
            product_id: 'product-1',
            quantity: '5',
          }],
        };
      }
      if (sql.includes("im.reference_type = 'cash_journey'")) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            movement_quantity: '9',
            unit_cost: '2',
            allocation_count: 1,
            allocated_quantity: '9',
            allocated_total_cost: '18',
          }],
        };
      }
      if (sql.includes('SUM(oi.quantity)')) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            total_quantity: '9',
          }],
        };
      }
      return { rows: [] };
    },
  };

  const [cost] = await getOrderProductCosts(
    'tenant_test',
    ['paid-order'],
    client.query.bind(client)
  );
  const journeyQuantityQuery = queries.find(sql =>
    sql.includes('o.journey_id = ANY')
  );

  assert.equal(cost.status, 'available');
  assert.equal(cost.total_cost, 10);
  assert.equal(cost.source, 'cash_journey');
  assert.match(journeyQuantityQuery, /o\.status = 'paid'/);
  assert.match(journeyQuantityQuery, /o\.status = 'draft'/);
  assert.match(journeyQuantityQuery, /accounts_receivable ar/);
  assert.match(journeyQuantityQuery, /ar\.order_number = o\.order_number/);
  assert.doesNotMatch(journeyQuantityQuery, /inventory_processed_at/);
});

test('cash journey excludes draft orders when the receivables table is absent', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [{
            has_journey_id: true,
            has_accounts_receivable: false,
          }],
        };
      }
      if (sql.includes('o.id AS order_id')) {
        return {
          rows: [{
            order_id: 'paid-order',
            journey_id: 'journey-1',
            product_id: 'product-1',
            quantity: '5',
          }],
        };
      }
      if (sql.includes("im.reference_type = 'cash_journey'")) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            movement_quantity: '5',
            unit_cost: '2',
            allocation_count: 1,
            allocated_quantity: '5',
            allocated_total_cost: '10',
          }],
        };
      }
      if (sql.includes('SUM(oi.quantity)')) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            total_quantity: '5',
          }],
        };
      }
      return { rows: [] };
    },
  };

  const [cost] = await getOrderProductCosts(
    'tenant_test',
    ['paid-order'],
    client.query.bind(client)
  );
  const journeyQuantityQuery = queries.find(sql =>
    sql.includes('o.journey_id = ANY')
  );

  assert.equal(cost.status, 'available');
  assert.doesNotMatch(journeyQuantityQuery, /o\.status = 'draft'/);
  assert.doesNotMatch(journeyQuantityQuery, /accounts_receivable/);
});

test('cash journey sales with NULL unit_cost and no FIFO allocations remain unavailable', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_journey_id: true }] };
      }
      if (sql.includes('o.id AS order_id')) {
        return {
          rows: [{
            order_id: 'order-1',
            journey_id: 'journey-1',
            product_id: 'product-1',
            quantity: '1',
          }],
        };
      }
      if (sql.includes("im.reference_type = 'cash_journey'")) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            movement_quantity: '1',
            unit_cost: null,
            allocation_count: 0,
            allocated_quantity: '0',
            allocated_total_cost: '0',
          }],
        };
      }
      if (sql.includes('SUM(oi.quantity)')) {
        return {
          rows: [{
            journey_id: 'journey-1',
            product_id: 'product-1',
            total_quantity: '1',
          }],
        };
      }
      return { rows: [] };
    },
  };

  const [cost] = await getOrderProductCosts(
    'tenant_test',
    ['order-1'],
    client.query.bind(client)
  );

  assert.equal(cost.status, 'cost_unavailable');
  assert.equal(cost.total_cost, null);
  assert.match(cost.reason, /NULL or invalid unit_cost/);
});

test('inventory reference lookups compare correctly on integer legacy schemas', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [{
            has_journey_id: true,
            has_accounts_receivable: false,
          }],
        };
      }
      if (sql.includes('o.id AS order_id')) {
        return {
          rows: [{
            order_id: '5a56b0dc-bb3c-4f78-9aab-10d78aed8a42',
            journey_id: '83ec4de0-8c9c-4cd0-9910-7c89ee8dca11',
            product_id: 'product-1',
            quantity: '1',
          }],
        };
      }
      return { rows: [] };
    },
  };

  await getOrderProductCosts(
    'tenant_test',
    ['5a56b0dc-bb3c-4f78-9aab-10d78aed8a42'],
    client.query.bind(client)
  );

  const movementQueries = queries.filter(({ sql }) =>
    sql.includes('FROM "tenant_test".inventory_movements')
  );
  const polymorphicReferenceQueries = movementQueries.filter(({ sql }) =>
    sql.includes('im.reference_id')
  );
  const directReferenceQuery = movementQueries.find(({ sql }) =>
    sql.includes('dm.reference_id')
  );

  assert.equal(polymorphicReferenceQueries.length, 3);
  assert.ok(polymorphicReferenceQueries.every(({ sql }) =>
    sql.includes('im.reference_id::text = ANY($1::text[])')
  ));
  assert.ok(directReferenceQuery.sql.includes(
    'dm.reference_id::text = o.id::text'
  ));
});
