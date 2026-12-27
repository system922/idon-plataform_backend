import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateReportProfitTotals,
  getPeriodProfitTotals,
} from './reportProfitService.js';

test('profit totals subtract authorized credit notes before FIFO cost and expenses', () => {
  assert.deepEqual(calculateReportProfitTotals({
    sales: 120,
    authorizedCreditNotes: 20,
    fifoCost: 50,
    expenses: 10,
  }), {
    netSales: 100,
    grossProfit: 50,
    expenses: 10,
    netProfit: 40,
  });
});

test('period profit uses paid sales, authorized notes, scoped expenses, and FIFO costs', async () => {
  const queries = [];
  const dbQuery = async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      return { rows: [{ total: '20.00' }] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    branchId: 3,
    dbQuery,
    orderCostLookup: async (schemaName, orderIds) => {
      assert.equal(schemaName, 'tenant_test');
      assert.deepEqual(orderIds, ['order-1']);
      return [{ total_cost: 50, source: 'order' }];
    },
  });

  assert.equal(result.paidSales, 120);
  assert.equal(result.authorizedCreditNotes, 20);
  assert.equal(result.salesNet, 100);
  assert.equal(result.fifoCost, 50);
  assert.equal(result.expenses, 10);
  assert.equal(result.netProfit, 40);
  assert.equal(result.available, true);
  assert.equal(result.status, 'available');
  const salesQuery = queries.find(({ sql }) =>
    sql.includes('FROM "tenant_test".pos_orders')
  );
  const creditQuery = queries.find(({ sql }) =>
    sql.includes('FROM "tenant_test".credit_notes cn')
  );
  assert.match(salesQuery.sql, /o\.status = 'paid'/);
  assert.match(salesQuery.sql, /DATE\(o\.created_at AT TIME ZONE 'America\/Guayaquil'\)/);
  assert.match(creditQuery.sql, /JOIN "tenant_test"\.einvoices ei ON ei\.id = cn\.invoice_id/);
  assert.match(creditQuery.sql, /JOIN "tenant_test"\.pos_orders po ON po\.id = ei\.order_id/);
  assert.match(creditQuery.sql, /cn\.status = 'autorizada'/);
  assert.match(creditQuery.sql, /po\.status = 'paid'/);
  assert.match(creditQuery.sql, /po\.branch_id = \$3/);
  assert.match(creditQuery.sql, /DATE\(cn\.emission_date AT TIME ZONE 'America\/Guayaquil'\)/);
  assert.ok(queries.some(({ sql }) =>
    sql.includes("DATE(cn.emission_date AT TIME ZONE 'America/Guayaquil')")
  ));
  assert.ok(queries.every(({ params }) => params[2] === 3 || params.length < 3));
});

test('period profit does not report a net profit when FIFO cost is missing', async () => {
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      return { rows: [{ total: '20.00' }] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [{ total_cost: 0, source: 'missing' }],
  });

  assert.equal(result.available, false);
  assert.equal(result.fifoCost, null);
  assert.equal(result.netProfit, null);
  assert.match(result.note, /costo FIFO verificable/);
});

test('period profit calculates net profit when zero FIFO cost is verified', async () => {
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      return { rows: [{ total: '20.00' }] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [{
      order_id: 'order-1',
      total_cost: 0,
      source: 'cash_journey',
      status: 'available',
    }],
  });

  assert.equal(result.available, true);
  assert.equal(result.status, 'available');
  assert.equal(result.fifoCost, 0);
  assert.equal(result.salesNet, 100);
  assert.equal(result.netProfit, 90);
});

test('period profit preserves Water POS cost_unavailable instead of reporting zero cost', async () => {
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'water-order', total: '12.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '0' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      return { rows: [] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [{
      order_id: 'water-order',
      total_cost: null,
      source: 'cost_unavailable',
      cost_source: 'water_pos',
      status: 'cost_unavailable',
      reason: 'Missing linked Water POS FIFO movement.'
    }]
  });

  assert.equal(result.available, false);
  assert.equal(result.fifoCost, null);
  assert.equal(result.netProfit, null);
  assert.equal(result.missingCostRows, 1);
});

test('period profit returns verified totals and per-row reasons when some costs are unavailable', async () => {
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      return { rows: [{ total: '20.00' }] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [
      {
        order_id: 'order-1',
        product_id: 'verified-product',
        total_cost: 15,
        source: 'order',
        status: 'available',
      },
      {
        order_id: 'order-1',
        product_id: 'water-product',
        total_cost: null,
        source: 'cost_unavailable',
        cost_source: 'water_pos',
        status: 'cost_unavailable',
        reason: 'No linked Water POS inventory movement was found.',
      },
    ],
  });

  assert.equal(result.available, true);
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.equal(result.paidSales, 120);
  assert.equal(result.authorizedCreditNotes, 20);
  assert.equal(result.salesNet, 100);
  assert.equal(result.fifoCost, 15);
  assert.equal(result.expenses, 10);
  assert.equal(result.netProfit, 75);
  assert.equal(result.missingCostRows, 1);
  assert.equal(result.verifiedCostRows, 1);
  assert.deepEqual(result.unavailableCostRows, [{
    order_id: 'order-1',
    product_id: 'water-product',
    source: 'water_pos',
    status: 'cost_unavailable',
    reason: 'No linked Water POS inventory movement was found.',
  }]);
  assert.match(result.note, /parciales/);
});

test('period profit reports net sales as unavailable when credit-note sources are absent', async () => {
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [{ total_cost: 50, source: 'order' }],
  });

  assert.equal(result.available, false);
  assert.equal(result.paidSales, 120);
  assert.equal(result.fifoCost, 50);
  assert.equal(result.expenses, 10);
  assert.equal(result.salesNet, null);
  assert.equal(result.netProfit, null);
  assert.match(result.note, /falta la fuente de NC autorizadas/);
});

test('period profit sums multiple authorized credit notes and excludes error notes', async () => {
  const allNotes = [
    { total: '5.00', status: 'autorizada', date: '2026-12-12', orderStatus: 'paid' },
    { total: '6.00', status: 'autorizada', date: '2026-12-20', orderStatus: 'paid' },
    { total: '99.00', status: 'error', date: '2026-12-21', orderStatus: 'paid' },
    { total: '8.00', status: 'autorizada', date: '2027-01-01', orderStatus: 'paid' },
    { total: '7.00', status: 'autorizada', date: '2026-12-22', orderStatus: 'pending' },
  ];
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      assert.match(sql, /cn\.status = 'autorizada'/);
      assert.match(sql, /po\.status = 'paid'/);
      assert.match(sql, /cn\.emission_date AT TIME ZONE 'America\/Guayaquil'/);
      return {
        rows: allNotes
          .filter(note =>
            note.status === 'autorizada' &&
            note.orderStatus === 'paid' &&
            note.date >= '2026-12-01' &&
            note.date <= '2026-12-31'
          )
          .map(note => ({ total: note.total })),
      };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [{ total_cost: 50, source: 'order' }],
  });

  assert.equal(result.available, true);
  assert.equal(result.authorizedCreditNotes, 11);
  assert.equal(result.salesNet, 109);
  assert.equal(result.netProfit, 49);
});

test('period profit calculates sales and profit when there are no authorized credit notes', async () => {
  const dbQuery = async sql => {
    if (sql.includes('information_schema.tables')) {
      return {
        rows: [
          'pos_orders',
          'pos_order_items',
          'inventory_movements',
          'expenses',
          'credit_notes',
          'einvoices',
        ].map(table_name => ({ table_name })),
      };
    }
    if (sql.includes('FROM "tenant_test".pos_orders')) {
      return { rows: [{ id: 'order-1', total: '120.00' }] };
    }
    if (sql.includes('FROM "tenant_test".expenses')) {
      return { rows: [{ total: '10.00' }] };
    }
    if (sql.includes('FROM "tenant_test".credit_notes cn')) {
      return { rows: [] };
    }
    throw new Error(`Unexpected test query: ${sql}`);
  };
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery,
    orderCostLookup: async () => [{ total_cost: 50, source: 'order' }],
  });

  assert.equal(result.authorizedCreditNotes, 0);
  assert.equal(result.salesNet, 120);
  assert.equal(result.netProfit, 60);
});

test('period profit turns missing source columns into an unavailable result', async () => {
  const error = new Error('column missing_column does not exist');
  error.code = '42703';
  const result = await getPeriodProfitTotals({
    schemaName: 'tenant_test',
    from: '2026-12-01',
    to: '2026-12-31',
    dbQuery: async () => { throw error; },
  });

  assert.equal(result.available, false);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.netProfit, null);
  assert.match(result.note, /column missing_column does not exist/);
});
