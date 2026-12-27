import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import jwt from 'jsonwebtoken';

const connectionString = process.env.INVENTORY_TEST_DATABASE_URL;
let parsedUrl;
try {
  parsedUrl = connectionString ? new URL(connectionString) : null;
} catch {
  parsedUrl = null;
}
const databaseName = parsedUrl?.pathname.replace(/^\//, '') || '';
const isSafeIsolatedDatabase = Boolean(
  parsedUrl &&
  ['localhost', '127.0.0.1', '::1'].includes(parsedUrl.hostname) &&
  /^inventory_test_[a-z0-9_]+$/i.test(databaseName)
);

test('real warehouse API workflows use isolated tenant data and atomic inventory updates', {
  skip: isSafeIsolatedDatabase
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL to a loopback-only database named inventory_test_*'
}, async t => {
  const suffix = randomUUID().replace(/-/g, '');
  const schema = `tenant_e2e_${suffix}`;
  const businessId = randomUUID();
  const ownerId = randomUUID();
  const employeeId = randomUUID();
  const requestId = randomUUID();
  const productId = randomUUID();
  const recipeProductId = randomUUID();
  const materialId = randomUUID();
  const secret = `warehouse-e2e-${suffix}`;
  const { Pool } = pg;
  const fixturePool = new Pool({ connectionString });
  let backendPool;
  let server;
  let branchId;
  let secondBranchId;
  let centralWarehouseId;
  let branchWarehouseId;
  let additionalWarehouseId;
  let categoryId;
  let supplierId;
  let endpoint;

  process.env.DATABASE_URL = connectionString;
  process.env.JWT_SECRET = secret;
  process.env.NODE_ENV = 'test';

  try {
    const fixture = await fixturePool.connect();
    try {
      await fixture.query(`
        CREATE EXTENSION IF NOT EXISTS pgcrypto;
        CREATE TABLE IF NOT EXISTS public.businesses (
          id UUID PRIMARY KEY,
          schema_name TEXT UNIQUE NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          provisioned_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS public.users (
          id UUID PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          first_name TEXT,
          last_name TEXT
        );
        CREATE TABLE IF NOT EXISTS public.business_users (
          business_id UUID NOT NULL,
          user_id UUID NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          UNIQUE (business_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS public.modules (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          code TEXT UNIQUE NOT NULL
        );
        CREATE TABLE IF NOT EXISTS public.business_modules (
          business_id UUID NOT NULL,
          module_id UUID NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          UNIQUE (business_id, module_id)
        );
        CREATE TABLE IF NOT EXISTS public.business_registration_requests (
          id UUID PRIMARY KEY,
          provisioned_business_id UUID NOT NULL,
          status TEXT NOT NULL,
          business_name TEXT NOT NULL
        )
      `);
      await fixture.query(
        `INSERT INTO public.businesses (id, schema_name, is_active) VALUES ($1, $2, TRUE)`,
        [businessId, schema]
      );
      await fixture.query(
        `INSERT INTO public.users (id, email, first_name, last_name) VALUES ($1, $2, 'Test', 'Owner')`,
        [ownerId, `${ownerId}@example.test`]
      );
      await fixture.query(
        `INSERT INTO public.business_users (business_id, user_id, is_active) VALUES ($1, $2, TRUE)`,
        [businessId, ownerId]
      );
      await fixture.query(
        `INSERT INTO public.business_registration_requests
           (id, provisioned_business_id, status, business_name)
         VALUES ($1, $2, 'approved', 'Warehouse API test')`,
        [requestId, businessId]
      );
      const modules = await fixture.query(`
        INSERT INTO public.modules (code)
        VALUES ('pos'), ('inventory'), ('suppliers'), ('purchases'), ('recipes'), ('employees'), ('accounting'), ('einvoicing')
        ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code
        RETURNING id
      `);
      for (const module of modules.rows) {
        await fixture.query(
          `INSERT INTO public.business_modules (business_id, module_id, is_active)
           VALUES ($1, $2, TRUE)
           ON CONFLICT (business_id, module_id) DO NOTHING`,
          [businessId, module.id]
        );
      }
    } finally {
      fixture.release();
    }

    const { default: databasePool } = await import('../src/config/database.js');
    backendPool = databasePool;
    const provisioningSql = await readFile(
      new URL('../src/db/functions/provision_business_tenant.sql', import.meta.url),
      'utf8'
    );
    await fixturePool.query(provisioningSql);
    const { provisionTenantTables } = await import('../src/services/provisioningService.js');
    const provisionResult = await provisionTenantTables(businessId);
    assert.equal(provisionResult.success, true);

    const tenantClient = await backendPool.connect();
    try {
      const branch = await tenantClient.query(
        `INSERT INTO "${schema}".branches (code, name) VALUES ('E2E', 'E2E Branch') RETURNING id`
      );
      branchId = branch.rows[0].id;
      const central = await tenantClient.query(
        `SELECT id FROM "${schema}".warehouses WHERE type = 'CENTRAL' AND active`
      );
      assert.equal(central.rows.length, 1);
      centralWarehouseId = central.rows[0].id;
      branchWarehouseId = (await tenantClient.query(
        `INSERT INTO "${schema}".warehouses (code, name, type, branch_id)
         VALUES ('BR-E2E', 'Branch warehouse', 'SUCURSAL', $1) RETURNING id`,
        [branchId]
      )).rows[0].id;
      additionalWarehouseId = (await tenantClient.query(
        `INSERT INTO "${schema}".warehouses (code, name, type)
         VALUES ('ADD-E2E', 'Additional warehouse', 'ADICIONAL') RETURNING id`
      )).rows[0].id;

      const user = await tenantClient.query(
        `INSERT INTO "${schema}".users (id, email, password_hash, first_name, last_name)
         VALUES ($1, $2, 'unused', 'Test', 'Owner') RETURNING id`,
        [ownerId, `${ownerId}@example.test`]
      );
      assert.equal(user.rows[0].id, ownerId);
      await tenantClient.query(
        `INSERT INTO "${schema}".employees (id, full_name, status)
         VALUES ($1, 'E2E Collaborator', 'active')`,
        [employeeId]
      );
      secondBranchId = (await tenantClient.query(
        `INSERT INTO "${schema}".branches (code, name) VALUES ('E2E-2', 'Unassigned branch') RETURNING id`
      )).rows[0].id;
      categoryId = (await tenantClient.query(
        `INSERT INTO "${schema}".categories (name) VALUES ('E2E category') RETURNING id`
      )).rows[0].id;
      await tenantClient.query(
        `INSERT INTO "${schema}".products
           (id, code, name, category_id, selling_price, stock, unit_cost)
         VALUES ($1, 'E2E-PRODUCT', 'E2E Product', $2, 10, 0, 2),
                ($3, 'E2E-OUTPUT', 'E2E Output', $2, 20, 0, 0)`,
        [productId, categoryId, recipeProductId]
      );
      supplierId = (await tenantClient.query(
        `INSERT INTO "${schema}".suppliers (name) VALUES ('E2E Supplier') RETURNING id`
      )).rows[0].id;
      await tenantClient.query(
        `INSERT INTO "${schema}".raw_materials (id, code, name, unit, stock, unit_cost)
         VALUES ($1, 'E2E-MAT', 'E2E Material', 'kg', 7, 3)`,
        [materialId]
      );
      await tenantClient.query(
        `INSERT INTO "${schema}".raw_material_stock
           (raw_material_id, warehouse_id, quantity, average_unit_cost)
         VALUES ($1, $2, 5, 3)`,
        [materialId, branchWarehouseId]
      );
      await tenantClient.query(
        `INSERT INTO "${schema}".product_stock (product_id, warehouse_id, quantity)
         VALUES ($1, $2, 0), ($1, $3, 15), ($4, $2, 0)`,
        [productId, centralWarehouseId, branchWarehouseId, recipeProductId]
      );
      await tenantClient.query(
        `UPDATE "${schema}".products SET stock = 20 WHERE id = $1`,
        [productId]
      );
      await tenantClient.query(
        `INSERT INTO "${schema}".fifo_lots
           (product_id, warehouse_id, quantity, remaining_quantity, unit_cost, purchase_date)
         VALUES ($1, $2, 15, 15, 2, CURRENT_DATE)`,
        [productId, branchWarehouseId]
      );
      await tenantClient.query(
        `INSERT INTO "${schema}".recipes (product_id, description, yield_qty, yield_unit)
         VALUES ($1, 'E2E recipe', 1, 'unit')`,
        [recipeProductId]
      );
      const recipeId = (await tenantClient.query(
        `SELECT id FROM "${schema}".recipes WHERE product_id = $1`,
        [recipeProductId]
      )).rows[0].id;
      await tenantClient.query(
        `INSERT INTO "${schema}".recipe_ingredients
           (recipe_id, raw_material_id, quantity, unit)
         VALUES ($1, $2, 2, 'kg')`,
        [recipeId, materialId]
      );
    } finally {
      tenantClient.release();
    }

    const { default: app } = await import('../src/app.js');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    endpoint = `http://127.0.0.1:${server.address().port}`;
    const tokenForBranch = selectedBranchId => jwt.sign(
      { userId: ownerId, businessId, branchId: selectedBranchId, role: 'owner', roleCode: 'owner' },
      secret,
      { expiresIn: '10m' }
    );
    const token = tokenForBranch(branchId);
    const requestWithToken = async (requestToken, method, path, body, headers = {}) => {
      const response = await fetch(`${endpoint}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${requestToken}`,
          'Content-Type': 'application/json',
          ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return {
        status: response.status,
        body: await response.json().catch(() => null)
      };
    };
    const request = (method, path, body, headers = {}) =>
      requestWithToken(token, method, path, body, headers);

    const makeOrder = async (quantity, itemProductId = productId) => {
      const client = await backendPool.connect();
      try {
        const orderId = randomUUID();
        const itemId = randomUUID();
        await client.query(
          `INSERT INTO "${schema}".purchase_orders
             (id, order_number, order_type, status)
           VALUES ($1, $2, 'COMMERCIAL', 'approved')`,
          [orderId, `PO-${orderId.slice(0, 8)}`]
        );
        await client.query(
          `INSERT INTO "${schema}".purchase_order_items_comm
             (id, purchase_order_id, product_id, quantity, received_qty)
           VALUES ($1, $2, $3, $4, 0)`,
          [itemId, orderId, itemProductId, quantity]
        );
        return { orderId, itemId };
      } finally {
        client.release();
      }
    };
    const receiptPayload = (orderId, itemId, quantity, keyCost = 2) => ({
      purchase_order_id: orderId,
      supplier_groups: [{
        supplier_id: supplierId,
        payment_option: 'pay_later',
        items: [{
          purchase_order_item_id: itemId,
          quantity,
          unit_cost: keyCost,
          line_total: quantity * keyCost
        }]
      }]
    });

    await t.test('purchase receipt partial/full, central destination and duplicate retry', async () => {
      const { orderId, itemId } = await makeOrder(6);
      const firstPayload = {
        ...receiptPayload(orderId, itemId, 2),
        destination_warehouse_id: branchWarehouseId
      };
      const first = await request('POST', '/api/purchase-receipts', firstPayload, {
        'Idempotency-Key': `partial-${suffix}`
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      const retry = await request('POST', '/api/purchase-receipts', firstPayload, {
        'Idempotency-Key': `partial-${suffix}`
      });
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(retry.body.receipts[0].id, first.body.receipts[0].id);

      const restPayload = receiptPayload(orderId, itemId, 4);
      const rest = await request('POST', '/api/purchase-receipts', restPayload);
      assert.equal(rest.status, 201, JSON.stringify(rest.body));

      const client = await backendPool.connect();
      try {
        const state = await client.query(
          `SELECT p.stock,
                  (SELECT quantity FROM "${schema}".product_stock
                   WHERE product_id = $1 AND warehouse_id = $2) AS central_stock,
                  (SELECT quantity FROM "${schema}".product_stock
                   WHERE product_id = $1 AND warehouse_id = $3) AS branch_stock,
                  (SELECT COUNT(*) FROM "${schema}".inventory_movements
                   WHERE reference_id IN ($4::text, $5::text) AND type = 'purchase'
                     AND reference_type = 'purchase_receipt') AS movement_count,
                  (SELECT COUNT(*) FROM "${schema}".inventory_movements im
                   WHERE im.reference_id IN ($4::text, $5::text)
                     AND im.type = 'purchase'
                     AND im.reference_type = 'purchase_receipt'
                     AND EXISTS (
                       SELECT 1 FROM "${schema}".purchase_receipts r
                       WHERE r.id::text = im.reference_id
                     )) AS linked_movement_count,
                  (SELECT COUNT(*) FROM "${schema}".fifo_lots
                   WHERE purchase_receipt_id::text IN ($4::text, $5::text) AND warehouse_id = $2) AS lot_count,
                  (SELECT COUNT(*) FROM "${schema}".purchase_receipts
                   WHERE id::text IN ($4::text, $5::text) AND destination_warehouse_id = $2) AS central_receipt_count
           FROM "${schema}".products p WHERE p.id = $1`,
          [
            productId,
            centralWarehouseId,
            branchWarehouseId,
            first.body.receipts[0].id,
            rest.body.receipts[0].id
          ]
        );
        assert.deepEqual(
          [
            Number(state.rows[0].stock),
            Number(state.rows[0].central_stock),
            Number(state.rows[0].branch_stock),
            Number(state.rows[0].movement_count),
            Number(state.rows[0].linked_movement_count),
            Number(state.rows[0].lot_count),
            Number(state.rows[0].central_receipt_count)
          ],
          [26, 6, 15, 2, 2, 2, 2]
        );
        assert.equal(
          Number(state.rows[0].stock) -
            Number(state.rows[0].central_stock) -
            Number(state.rows[0].branch_stock),
          5
        );
      } finally {
        client.release();
      }
    });

    await t.test('receipt rejects invalid quantities, foreign order items and over-receiving', async () => {
      const { orderId, itemId } = await makeOrder(3);
      const otherOrder = await makeOrder(3);
      const over = await request('POST', '/api/purchase-receipts', receiptPayload(orderId, itemId, 4));
      assert.equal(over.status, 409);
      for (const quantity of [0, -1]) {
        const invalid = await request(
          'POST',
          '/api/purchase-receipts',
          receiptPayload(orderId, itemId, quantity)
        );
        assert.equal(invalid.status, 400);
      }
      const foreign = await request(
        'POST',
        '/api/purchase-receipts',
        receiptPayload(orderId, otherOrder.itemId, 1)
      );
      assert.equal(foreign.status, 400);
    });

    await t.test('concurrent receipts cannot exceed the remaining order quantity', async () => {
      const { orderId, itemId } = await makeOrder(5);
      const makeRequest = (key) => request(
        'POST',
        '/api/purchase-receipts',
        receiptPayload(orderId, itemId, 3),
        { 'Idempotency-Key': key }
      );
      const results = await Promise.all([
        makeRequest(`concurrent-a-${suffix}`),
        makeRequest(`concurrent-b-${suffix}`)
      ]);
      assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
      const client = await backendPool.connect();
      try {
        const state = await client.query(
          `SELECT received_qty FROM "${schema}".purchase_order_items_comm WHERE id = $1`,
          [itemId]
        );
        assert.equal(Number(state.rows[0].received_qty), 3);
      } finally {
        client.release();
      }
    });

    await t.test('receipt inventory failure rolls back the receipt and order quantities', async () => {
      const { orderId, itemId } = await makeOrder(2);
      const client = await backendPool.connect();
      try {
        await client.query(`
          CREATE OR REPLACE FUNCTION "${schema}".reject_e2e_stock_update()
          RETURNS TRIGGER LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.warehouse_id = ${Number(centralWarehouseId)} THEN
              RAISE EXCEPTION 'injected e2e stock update failure';
            END IF;
            RETURN NEW;
          END;
          $$;
          CREATE TRIGGER reject_e2e_stock_update
          BEFORE INSERT OR UPDATE OF warehouse_id, quantity
          ON "${schema}".product_stock
          FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_e2e_stock_update();
        `);
      } finally {
        client.release();
      }
      const failed = await request(
        'POST',
        '/api/purchase-receipts',
        receiptPayload(orderId, itemId, 2),
        { 'Idempotency-Key': `failing-receipt-${suffix}` }
      );
      assert.equal(failed.status, 500);
      const verify = await backendPool.query(
        `SELECT
           (SELECT received_qty FROM "${schema}".purchase_order_items_comm WHERE id = $1) AS received,
           (SELECT COUNT(*) FROM "${schema}".purchase_receipts WHERE purchase_order_id = $2) AS receipts,
           (SELECT COUNT(*) FROM "${schema}".purchase_receipt_requests
             WHERE request_key = $3) AS requests`,
        [itemId, orderId, `failing-receipt-${suffix}`]
      );
      assert.deepEqual(
        [Number(verify.rows[0].received), Number(verify.rows[0].receipts), Number(verify.rows[0].requests)],
        [0, 0, 0]
      );
      await backendPool.query(
        `DROP TRIGGER reject_e2e_stock_update ON "${schema}".product_stock;
         DROP FUNCTION "${schema}".reject_e2e_stock_update()`
      );
    });

    await t.test('production consumes raw materials and records finished goods in the selected warehouse', async () => {
      const response = await request('POST', '/api/production/batches', {
        product_id: recipeProductId,
        warehouse_id: branchWarehouseId,
        quantity: 1
      }, { 'Idempotency-Key': `production-once-${suffix}` });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.equal(Number(response.body.batch.total_cost), 6);
      assert.equal(Number(response.body.batch.unit_cost), 6);
      const retry = await request('POST', '/api/production/batches', {
        product_id: recipeProductId,
        warehouse_id: branchWarehouseId,
        quantity: 1
      }, { 'Idempotency-Key': `production-once-${suffix}` });
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(retry.body.batch.id, response.body.batch.id);
      const conflictingRetry = await request('POST', '/api/production/batches', {
        product_id: recipeProductId,
        warehouse_id: branchWarehouseId,
        quantity: 2
      }, { 'Idempotency-Key': `production-once-${suffix}` });
      assert.equal(conflictingRetry.status, 409);
      const client = await backendPool.connect();
      try {
        const state = await client.query(
          `SELECT m.stock AS material_total,
                  s.quantity AS material_location,
                  p.stock AS product_total,
                  ps.quantity AS product_location,
                  (SELECT COUNT(*) FROM "${schema}".raw_material_movements
                   WHERE reference_type = 'production_batch' AND warehouse_id = $2) AS consumption_count,
                  (SELECT COUNT(*) FROM "${schema}".fifo_lots
                   WHERE production_batch_id = $3 AND warehouse_id = $2) AS production_lot_count,
                  (SELECT COUNT(*) FROM "${schema}".inventory_movements
                   WHERE reference_id = $3::text AND type = 'production_in'
                     AND reference_type = 'production_batch'
                     AND warehouse_id = $2
                     AND EXISTS (
                       SELECT 1 FROM "${schema}".production_batches b
                       WHERE b.id::text = inventory_movements.reference_id
                     )) AS finished_goods_movement_count,
                  (SELECT COUNT(*) FROM "${schema}".production_batches
                   WHERE product_id = $4) AS batch_count
           FROM "${schema}".raw_materials m
           JOIN "${schema}".raw_material_stock s ON s.raw_material_id = m.id
           JOIN "${schema}".products p ON p.id = $4
           JOIN "${schema}".product_stock ps ON ps.product_id = p.id AND ps.warehouse_id = $2
           WHERE m.id = $1 AND s.warehouse_id = $2`,
          [materialId, branchWarehouseId, response.body.batch.id, recipeProductId]
        );
        assert.deepEqual(
          [
            Number(state.rows[0].material_total),
            Number(state.rows[0].material_location),
            Number(state.rows[0].product_total),
            Number(state.rows[0].product_location),
            Number(state.rows[0].consumption_count),
            Number(state.rows[0].production_lot_count),
            Number(state.rows[0].finished_goods_movement_count),
            Number(state.rows[0].batch_count)
          ],
          [5, 3, 1, 1, 1, 1, 1, 1]
        );
      } finally {
        client.release();
      }
    });

    await t.test('production rejects invalid recipes and insufficient material and serializes concurrent consumption', async () => {
      const invalidRecipe = await request('POST', '/api/production/batches', {
        product_id: productId,
        warehouse_id: branchWarehouseId,
        quantity: 1
      });
      assert.equal(invalidRecipe.status, 404);
      const insufficient = await request('POST', '/api/production/batches', {
        product_id: recipeProductId,
        warehouse_id: branchWarehouseId,
        quantity: 2
      });
      assert.equal(insufficient.status, 409);

      const concurrent = await Promise.all([
        request('POST', '/api/production/batches', {
          product_id: recipeProductId,
          warehouse_id: branchWarehouseId,
          quantity: 1
        }, { 'Idempotency-Key': `production-race-a-${suffix}` }),
        request('POST', '/api/production/batches', {
          product_id: recipeProductId,
          warehouse_id: branchWarehouseId,
          quantity: 1
        }, { 'Idempotency-Key': `production-race-b-${suffix}` })
      ]);
      assert.deepEqual(concurrent.map(result => result.status).sort(), [201, 409]);
      const state = await backendPool.query(
        `SELECT m.stock AS total_stock, s.quantity AS warehouse_stock
         FROM "${schema}".raw_materials m
         JOIN "${schema}".raw_material_stock s ON s.raw_material_id = m.id
         WHERE m.id = $1 AND s.warehouse_id = $2`,
        [materialId, branchWarehouseId]
      );
      assert.deepEqual(
        [Number(state.rows[0].total_stock), Number(state.rows[0].warehouse_stock)],
        [3, 1]
      );
    });

    await t.test('production failure after stock changes rolls back all records', async () => {
      await backendPool.query(
        `UPDATE "${schema}".raw_material_stock
         SET quantity = quantity + 2
         WHERE raw_material_id = $1 AND warehouse_id = $2`,
        [materialId, branchWarehouseId]
      );
      await backendPool.query(
        `UPDATE "${schema}".raw_materials SET stock = stock + 2 WHERE id = $1`,
        [materialId]
      );
      await backendPool.query(`
        CREATE OR REPLACE FUNCTION "${schema}".reject_e2e_production_lot()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.production_batch_id IS NOT NULL THEN
            RAISE EXCEPTION 'injected e2e production failure';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER reject_e2e_production_lot
        BEFORE INSERT ON "${schema}".fifo_lots
        FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_e2e_production_lot();
      `);
      const failed = await request('POST', '/api/production/batches', {
        product_id: recipeProductId,
        warehouse_id: branchWarehouseId,
        quantity: 1
      }, { 'Idempotency-Key': `production-fail-${suffix}` });
      assert.equal(failed.status, 500);
      const state = await backendPool.query(
        `SELECT m.stock AS material_total,
                s.quantity AS material_location,
                p.stock AS product_total,
                (SELECT COUNT(*) FROM "${schema}".production_batches
                 WHERE product_id = $3) AS batch_count
         FROM "${schema}".raw_materials m
         JOIN "${schema}".raw_material_stock s ON s.raw_material_id = m.id
         JOIN "${schema}".products p ON p.id = $3
         WHERE m.id = $1 AND s.warehouse_id = $2`,
        [materialId, branchWarehouseId, recipeProductId]
      );
      assert.deepEqual(
        [
          Number(state.rows[0].material_total),
          Number(state.rows[0].material_location),
          Number(state.rows[0].product_total),
          Number(state.rows[0].batch_count)
        ],
        [5, 3, 2, 2]
      );
      await backendPool.query(
        `DROP TRIGGER reject_e2e_production_lot ON "${schema}".fifo_lots;
         DROP FUNCTION "${schema}".reject_e2e_production_lot()`
      );
    });

    await t.test('POS sales are branch-bound, use only the branch warehouse and cannot overdraw inventory', async () => {
      const createSaleAndInvoice = async (selectedBranchId, quantity, date, invoiceNumber) => {
        const sale = await requestWithToken(
          tokenForBranch(selectedBranchId),
          'POST',
          '/api/pos-general/orders',
          {
            collaborator_id: employeeId,
            items: [{
              product_id: productId,
              product_name: 'E2E Product',
              quantity,
              unit_price: 10,
              line_total: quantity * 10
            }],
            payment_method: 'cash',
            amount_paid: quantity * 10
          }
        );
        assert.equal(sale.status, 201, JSON.stringify(sale.body));
        assert.equal(Number(sale.body.items[0].quantity), quantity);
        const client = await backendPool.connect();
        try {
          await client.query(
            `INSERT INTO "${schema}".einvoices (order_id, invoice_number, emission_date)
             VALUES ($1, $2, $3::date + TIME '12:00')`,
            [sale.body.id, invoiceNumber, date]
          );
          await client.query(
            `UPDATE "${schema}".pos_orders
             SET created_at = $1::date + TIME '12:00'
             WHERE id = $2`,
            [date, sale.body.id]
          );
        } finally {
          client.release();
        }
        return sale.body.id;
      };
      const createClosing = async date => {
        const result = await backendPool.query(
          `INSERT INTO "${schema}".cash_register_closing (
             closing_user_id, closing_date, cash_counted, cash_system, diff_cash,
             transfer_counted, transfer_system, diff_transfer,
             card_counted, card_system, diff_card,
             orders_counted, orders_system, diff_orders,
             expenses_total, total_counted, total_system, diff_total,
             net_system, net_counted, diff_net
           ) VALUES ($1, $2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
           RETURNING id`,
          [ownerId, date]
        );
        return result.rows[0].id;
      };
      const firstDate = '2026-12-01';
      const firstOrderId = await createSaleAndInvoice(branchId, 2, firstDate, `I-${suffix.slice(0, 8)}-1`);
      const pendingSaleState = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id = $3::text AND type = 'sale') AS movement_count,
                o.inventory_processed_at
         FROM "${schema}".products p
         JOIN "${schema}".pos_orders o ON o.id::text = $3::text
         WHERE p.id = $1`,
        [productId, branchWarehouseId, firstOrderId]
      );
      const initialAggregateStock = Number(pendingSaleState.rows[0].stock);
      assert.deepEqual(
        [
          initialAggregateStock,
          Number(pendingSaleState.rows[0].branch_stock),
          Number(pendingSaleState.rows[0].movement_count),
          pendingSaleState.rows[0].inventory_processed_at
        ],
        [29, 15, 0, null]
      );
      const firstClosingId = await createClosing(firstDate);
      const firstResult = await request('POST', '/api/pos/cash-register/process-inventory', {
        date: firstDate,
        closing_id: firstClosingId
      });
      assert.equal(firstResult.status, 201, JSON.stringify(firstResult.body));
      const saleRetry = await request('POST', '/api/pos/cash-register/process-inventory', {
        date: firstDate,
        closing_id: firstClosingId
      });
      assert.equal(saleRetry.status, 409);

      const secondDate = '2026-12-02';
      const secondClosingId = await createClosing(secondDate);
      const secondOrderId = await createSaleAndInvoice(branchId, 3, secondDate, `I-${suffix.slice(0, 8)}-2`);
      const thirdOrderId = await createSaleAndInvoice(branchId, 3, secondDate, `I-${suffix.slice(0, 8)}-3`);
      const competingSales = await Promise.all([
        request('POST', '/api/pos/cash-register/process-inventory', {
          date: secondDate,
          closing_id: secondClosingId
        }),
        request('POST', '/api/pos/cash-register/process-inventory', {
          date: secondDate,
          closing_id: secondClosingId
        })
      ]);
      assert.deepEqual(competingSales.map(result => result.status).sort(), [201, 409]);

      const totals = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $3) AS central_stock,
                (SELECT SUM(quantity) FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id IS NOT NULL) AS assigned,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id IN ($4::text, $5::text, $6::text) AND type = 'sale'
                   AND warehouse_id = $2) AS branch_movements,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements im
                 WHERE im.reference_id IN ($4::text, $5::text, $6::text)
                   AND im.type = 'sale'
                   AND im.reference_type = 'pos_order'
                   AND EXISTS (
                     SELECT 1 FROM "${schema}".pos_orders o
                     WHERE o.id::text = im.reference_id
                   )) AS linked_branch_movements,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id IN ($4::text, $5::text, $6::text) AND type = 'sale'
                   AND warehouse_id = $3) AS central_movements,
                (SELECT SUM(quantity) FROM "${schema}".inventory_movements
                 WHERE reference_id IN ($4::text, $5::text, $6::text) AND type = 'sale'
                   AND warehouse_id = $2) AS sold_quantity,
                (SELECT SUM(remaining_quantity) FROM "${schema}".fifo_lots
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_fifo
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId, centralWarehouseId, firstOrderId, secondOrderId, thirdOrderId]
      );
      assert.equal(Number(totals.rows[0].branch_stock), 7);
      assert.equal(Number(totals.rows[0].central_stock), 9);
      assert.equal(Number(totals.rows[0].stock), initialAggregateStock - 8);
      assert.equal(Number(totals.rows[0].branch_movements), 3);
      assert.equal(Number(totals.rows[0].linked_branch_movements), 3);
      assert.equal(Number(totals.rows[0].sold_quantity), -8);
      assert.equal(Number(totals.rows[0].branch_fifo), 7);
      assert.equal(Number(totals.rows[0].stock) - Number(totals.rows[0].assigned), 5);
      assert.equal(Number(totals.rows[0].central_movements), 0);

      const insufficientDate = '2026-12-03';
      const insufficientClosing = await createClosing(insufficientDate);
      const insufficientOrderId = await createSaleAndInvoice(
        branchId,
        999,
        insufficientDate,
        `I-${suffix.slice(0, 8)}-4`
      );
      const insufficient = await request('POST', '/api/pos/cash-register/process-inventory', {
        date: insufficientDate,
        closing_id: insufficientClosing
      });
      assert.equal(insufficient.status, 409);
      const afterInsufficient = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT SUM(remaining_quantity) FROM "${schema}".fifo_lots
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_fifo,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id = $3::text AND type = 'sale') AS sale_movements,
                (SELECT inventory_processed_at FROM "${schema}".pos_orders
                 WHERE id::text = $3::text) AS inventory_processed_at
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId, insufficientOrderId]
      );
      assert.equal(Number(afterInsufficient.rows[0].stock), Number(totals.rows[0].stock));
      assert.equal(Number(afterInsufficient.rows[0].branch_stock), 7);
      assert.equal(Number(afterInsufficient.rows[0].branch_fifo), 7);
      assert.equal(Number(afterInsufficient.rows[0].sale_movements), 0);
      assert.equal(afterInsufficient.rows[0].inventory_processed_at, null);

      const inactiveDate = '2026-12-04';
      const inactiveClosing = await createClosing(inactiveDate);
      await createSaleAndInvoice(branchId, 1, inactiveDate, `I-${suffix.slice(0, 8)}-5`);
      await backendPool.query(
        `UPDATE "${schema}".warehouses SET active = FALSE WHERE id = $1`,
        [branchWarehouseId]
      );
      const inactiveWarehouseSale = await request('POST', '/api/pos/cash-register/process-inventory', {
        date: inactiveDate,
        closing_id: inactiveClosing
      });
      assert.equal(inactiveWarehouseSale.status, 409);
      await backendPool.query(
        `UPDATE "${schema}".warehouses SET active = TRUE WHERE id = $1`,
        [branchWarehouseId]
      );

      const unassignedDate = '2026-12-05';
      const unassignedClosing = await createClosing(unassignedDate);
      const unassignedOrderId = await createSaleAndInvoice(
        secondBranchId,
        1,
        unassignedDate,
        `I-${suffix.slice(0, 8)}-6`
      );
      const unassignedWarehouseSale = await requestWithToken(
        tokenForBranch(secondBranchId),
        'POST',
        '/api/pos/cash-register/process-inventory',
        { date: unassignedDate, closing_id: unassignedClosing }
      );
      assert.equal(unassignedWarehouseSale.status, 409);

      const unassignedState = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $3) AS central_stock,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id = $4::text AND type = 'sale') AS sale_movements,
                (SELECT inventory_processed_at FROM "${schema}".pos_orders
                 WHERE id::text = $4::text) AS inventory_processed_at
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId, centralWarehouseId, unassignedOrderId]
      );
      assert.deepEqual(
        [
          Number(unassignedState.rows[0].stock),
          Number(unassignedState.rows[0].branch_stock),
          Number(unassignedState.rows[0].central_stock),
          Number(unassignedState.rows[0].sale_movements),
          unassignedState.rows[0].inventory_processed_at
        ],
        [21, 7, Number(totals.rows[0].central_stock), 0, null]
      );

      const failedDate = '2026-12-06';
      const failedClosing = await createClosing(failedDate);
      const failedOrderId = await createSaleAndInvoice(
        branchId,
        1,
        failedDate,
        `I-${suffix.slice(0, 8)}-7`
      );
      await backendPool.query(`
        CREATE OR REPLACE FUNCTION "${schema}".reject_e2e_sale_stock_update()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.warehouse_id = ${Number(branchWarehouseId)}
             AND NEW.quantity < OLD.quantity THEN
            RAISE EXCEPTION 'injected e2e sale stock failure';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER reject_e2e_sale_stock_update
        BEFORE UPDATE OF quantity ON "${schema}".product_stock
        FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_e2e_sale_stock_update();
      `);
      try {
        const failedSale = await request('POST', '/api/pos/cash-register/process-inventory', {
          date: failedDate,
          closing_id: failedClosing
        });
        assert.equal(failedSale.status, 500);
        const afterFailure = await backendPool.query(
          `SELECT p.stock,
                  (SELECT quantity FROM "${schema}".product_stock
                   WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                  (SELECT SUM(remaining_quantity) FROM "${schema}".fifo_lots
                   WHERE product_id = $1 AND warehouse_id = $2) AS branch_fifo,
                  (SELECT COUNT(*) FROM "${schema}".inventory_movements
                   WHERE reference_id = $3::text AND type = 'sale') AS sale_movements,
                  (SELECT inventory_processed_at FROM "${schema}".pos_orders
                   WHERE id::text = $3::text) AS inventory_processed_at
           FROM "${schema}".products p WHERE p.id = $1`,
          [productId, branchWarehouseId, failedOrderId]
        );
        assert.deepEqual(
          [
            Number(afterFailure.rows[0].stock),
            Number(afterFailure.rows[0].branch_stock),
            Number(afterFailure.rows[0].branch_fifo),
            Number(afterFailure.rows[0].sale_movements),
            afterFailure.rows[0].inventory_processed_at
          ],
          [21, 7, 7, 0, null]
        );
      } finally {
        await backendPool.query(
          `DROP TRIGGER reject_e2e_sale_stock_update ON "${schema}".product_stock;
           DROP FUNCTION "${schema}".reject_e2e_sale_stock_update()`
        );
      }
    });

    await t.test('manual adjustments record their explicit reference type once', async () => {
      const increase = await request('POST', '/api/inventory/movements', {
        product_id: productId,
        type: 'entrada',
        quantity: 1,
        unit_cost: 2,
        notes: 'E2E manual adjustment',
        warehouse_id: branchWarehouseId
      });
      assert.equal(increase.status, 201, JSON.stringify(increase.body));
      const decrease = await request('POST', '/api/inventory/movements', {
        product_id: productId,
        type: 'salida',
        quantity: 1,
        notes: 'E2E manual adjustment reversal',
        warehouse_id: branchWarehouseId
      });
      assert.equal(decrease.status, 201, JSON.stringify(decrease.body));

      const state = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE id IN ($3, $4)
                   AND reference_type = 'manual_adjustment'
                   AND warehouse_id = $2
                   AND type = 'adjustment') AS referenced_movements,
                (SELECT SUM(quantity) FROM "${schema}".inventory_movements
                 WHERE id IN ($3, $4)) AS movement_delta
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId, increase.body.id, decrease.body.id]
      );
      assert.equal(Number(state.rows[0].referenced_movements), 2);
      assert.equal(Number(state.rows[0].movement_delta), 0);
      assert.equal(Number(state.rows[0].branch_stock), 7);
      assert.equal(Number(state.rows[0].stock), 21);
    });

    await t.test('transfer between active warehouses preserves aggregate and moves FIFO lots', async () => {
      const transfer = await request('POST', '/api/stock-transfers', {
        from_warehouse_id: branchWarehouseId,
        to_warehouse_id: additionalWarehouseId,
        items: [{ item_type: 'product', product_id: productId, quantity: 2 }]
      }, { 'Idempotency-Key': `transfer-once-${suffix}` });
      assert.equal(transfer.status, 201, JSON.stringify(transfer.body));
      const retry = await request('POST', '/api/stock-transfers', {
        from_warehouse_id: branchWarehouseId,
        to_warehouse_id: additionalWarehouseId,
        items: [{ item_type: 'product', product_id: productId, quantity: 2 }]
      }, { 'Idempotency-Key': `transfer-once-${suffix}` });
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(retry.body.transfer.id, transfer.body.transfer.id);

      const concurrent = await Promise.all([
        request('POST', '/api/stock-transfers', {
          from_warehouse_id: branchWarehouseId,
          to_warehouse_id: additionalWarehouseId,
          items: [{ item_type: 'product', product_id: productId, quantity: 1 }]
        }, { 'Idempotency-Key': `transfer-race-${suffix}` }),
        request('POST', '/api/stock-transfers', {
          from_warehouse_id: branchWarehouseId,
          to_warehouse_id: additionalWarehouseId,
          items: [{ item_type: 'product', product_id: productId, quantity: 1 }]
        }, { 'Idempotency-Key': `transfer-race-${suffix}` })
      ]);
      assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 201]);

      const client = await backendPool.connect();
      try {
        const state = await client.query(
          `SELECT p.stock,
                  (SELECT SUM(quantity) FROM "${schema}".product_stock
                   WHERE product_id = $1 AND warehouse_id IS NOT NULL) AS assigned,
                  (SELECT SUM(remaining_quantity) FROM "${schema}".fifo_lots
                   WHERE product_id = $1 AND warehouse_id = $2) AS source_fifo,
                  (SELECT quantity FROM "${schema}".product_stock
                   WHERE product_id = $1 AND warehouse_id = $2) AS source_stock,
                  (SELECT quantity FROM "${schema}".product_stock
                   WHERE product_id = $1 AND warehouse_id = $3) AS destination_stock,
                  (SELECT COUNT(*) FROM "${schema}".inventory_movements
                   WHERE reference_id = $4::text
                     AND type IN ('transfer_out', 'transfer_in')
                     AND reference_type = 'stock_transfer') AS movement_count,
                  (SELECT COUNT(*) FROM "${schema}".inventory_movements im
                   WHERE im.reference_id = $4::text
                     AND im.reference_type = 'stock_transfer'
                     AND EXISTS (
                       SELECT 1 FROM "${schema}".stock_transfers st
                       WHERE st.id::text = im.reference_id
                     )) AS linked_movement_count,
                  (SELECT SUM(remaining_quantity) FROM "${schema}".fifo_lots
                   WHERE product_id = $1 AND warehouse_id = $3) AS destination_fifo
           FROM "${schema}".products p WHERE p.id = $1`,
          [productId, branchWarehouseId, additionalWarehouseId, transfer.body.transfer.id]
        );
        assert.deepEqual(
          [
            Number(state.rows[0].stock),
            Number(state.rows[0].assigned),
            Number(state.rows[0].source_fifo),
            Number(state.rows[0].source_stock),
            Number(state.rows[0].destination_stock),
            Number(state.rows[0].movement_count),
            Number(state.rows[0].linked_movement_count),
            Number(state.rows[0].destination_fifo)
          ],
          [21, 16, 4, 4, 3, 2, 2, 3]
        );
      } finally {
        client.release();
      }

      const sameWarehouse = await request('POST', '/api/stock-transfers', {
        from_warehouse_id: branchWarehouseId,
        to_warehouse_id: branchWarehouseId,
        items: [{ item_type: 'product', product_id: productId, quantity: 1 }]
      });
      assert.equal(sameWarehouse.status, 400);
      const insufficient = await request('POST', '/api/stock-transfers', {
        from_warehouse_id: branchWarehouseId,
        to_warehouse_id: additionalWarehouseId,
        items: [{ item_type: 'product', product_id: productId, quantity: 999 }]
      });
      assert.equal(insufficient.status, 409);

      const inactiveWarehouseId = (await backendPool.query(
        `INSERT INTO "${schema}".warehouses (code, name, type, active)
         VALUES ('INACTIVE', 'Inactive warehouse', 'ADICIONAL', FALSE)
         RETURNING id`
      )).rows[0].id;
      const inactive = await request('POST', '/api/stock-transfers', {
        from_warehouse_id: branchWarehouseId,
        to_warehouse_id: inactiveWarehouseId,
        items: [{ item_type: 'product', product_id: productId, quantity: 1 }]
      });
      assert.equal(inactive.status, 409);

      await backendPool.query(`
        CREATE OR REPLACE FUNCTION "${schema}".reject_e2e_transfer_destination()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.warehouse_id = ${Number(additionalWarehouseId)} THEN
            RAISE EXCEPTION 'injected e2e transfer failure';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER reject_e2e_transfer_destination
        BEFORE INSERT OR UPDATE OF warehouse_id, quantity
        ON "${schema}".product_stock
        FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_e2e_transfer_destination();
      `);
      const failedTransfer = await request('POST', '/api/stock-transfers', {
        from_warehouse_id: branchWarehouseId,
        to_warehouse_id: additionalWarehouseId,
        items: [{ item_type: 'product', product_id: productId, quantity: 1 }]
      }, { 'Idempotency-Key': `transfer-fail-${suffix}` });
      assert.equal(failedTransfer.status, 500);
      const afterFailure = await backendPool.query(
        `SELECT
           (SELECT quantity FROM "${schema}".product_stock
            WHERE product_id = $1 AND warehouse_id = $2) AS source_stock,
           (SELECT quantity FROM "${schema}".product_stock
            WHERE product_id = $1 AND warehouse_id = $3) AS destination_stock,
           (SELECT COUNT(*) FROM "${schema}".stock_transfers
            WHERE id <> $4) AS other_transfers`,
        [productId, branchWarehouseId, additionalWarehouseId, transfer.body.transfer.id]
      );
      assert.deepEqual(
        [Number(afterFailure.rows[0].source_stock), Number(afterFailure.rows[0].destination_stock)],
        [4, 3]
      );
      assert.equal(Number(afterFailure.rows[0].other_transfers), 1);
      await backendPool.query(
        `DROP TRIGGER reject_e2e_transfer_destination ON "${schema}".product_stock;
         DROP FUNCTION "${schema}".reject_e2e_transfer_destination()`
      );
    });

    await t.test('physical count is created, closed and applied to its selected warehouse', async () => {
      const extraCategoryId = (await backendPool.query(
        `INSERT INTO "${schema}".categories (name) VALUES ('E2E extra category') RETURNING id`
      )).rows[0].id;
      const inventory = await request('POST', '/api/inventory/physical', {
        warehouse_id: branchWarehouseId,
        categories: [categoryId],
        name: 'Initial physical inventory'
      });
      assert.equal(inventory.status, 201, JSON.stringify(inventory.body));
      assert.equal(inventory.body.name, 'Initial physical inventory');

      const editedInventory = await request(
        'PUT',
        `/api/inventory/physical/${inventory.body.id}`,
        {
          name: 'Physical inventory before counting',
          categories: [categoryId, extraCategoryId]
        }
      );
      assert.equal(editedInventory.status, 200, JSON.stringify(editedInventory.body));
      const inventoryDetail = await request(
        'GET',
        `/api/inventory/physical/${inventory.body.id}`
      );
      assert.equal(inventoryDetail.body.inventory.name, 'Physical inventory before counting');
      assert.deepEqual(
        inventoryDetail.body.categories.sort((a, b) => a - b),
        [categoryId, extraCategoryId].sort((a, b) => a - b)
      );

      const items = await backendPool.query(
        `SELECT id, product_id, system_stock, counted_stock, status
         FROM "${schema}".inventory_physical_items
         WHERE inventory_id = $1 ORDER BY product_id`,
        [inventory.body.id]
      );
      assert.ok(items.rows.length >= 1);
      assert.ok(items.rows.every(item => item.counted_stock === null && item.status === 'pending'));
      assert.ok(items.rows.some(item => item.product_id === recipeProductId && Number(item.system_stock) > 0));
      const fractionalCount = await request(
        'PUT',
        `/api/inventory/physical/${inventory.body.id}/items/${items.rows[0].id}`,
        { counted_stock: 1.5 }
      );
      assert.equal(fractionalCount.status, 400);

      for (const item of items.rows) {
        const difference = item.product_id === productId
          ? 1
          : item.product_id === recipeProductId ? -1 : 0;
        await request('PUT', `/api/inventory/physical/${inventory.body.id}/items/${item.id}`, {
          counted_stock: Number(item.system_stock) + difference
        });
      }
      const editAfterCount = await request(
        'PUT',
        `/api/inventory/physical/${inventory.body.id}`,
        { name: 'Too late to edit', categories: [categoryId] }
      );
      assert.equal(editAfterCount.status, 409);

      const closed = await request('POST', `/api/inventory/physical/${inventory.body.id}/close`, {});
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      const concurrentApply = await Promise.all([
        request('POST', `/api/inventory/closed/${inventory.body.id}/apply`, {}),
        request('POST', `/api/inventory/closed/${inventory.body.id}/apply`, {})
      ]);
      assert.deepEqual(concurrentApply.map(result => result.status).sort(), [200, 400]);
      const lateEdit = await request(
        'PUT',
        `/api/inventory/physical/${inventory.body.id}/items/${items.rows[0].id}`,
        { counted_stock: 999 }
      );
      assert.equal(lateEdit.status, 409);
      const after = await backendPool.query(
        `SELECT p.id, ps.quantity, p.stock,
                (SELECT SUM(quantity) FROM "${schema}".product_stock
                 WHERE product_id = p.id AND warehouse_id IS NOT NULL) AS assigned
         FROM "${schema}".products p
         JOIN "${schema}".product_stock ps ON ps.product_id = p.id
         WHERE p.id = ANY($1::uuid[]) AND ps.warehouse_id = $2`,
        [[productId, recipeProductId], branchWarehouseId]
      );
      const quantities = new Map(after.rows.map(row => [row.id, Number(row.quantity)]));
      assert.equal(quantities.get(productId), 5);
      assert.equal(quantities.get(recipeProductId), 1);
      const adjustedProduct = after.rows.find(row => row.id === productId);
      assert.equal(Number(adjustedProduct.stock), 22);
      assert.equal(Number(adjustedProduct.stock) - Number(adjustedProduct.assigned), 5);
      const adjustmentCount = await backendPool.query(
        `SELECT COUNT(*) AS count
         FROM "${schema}".inventory_movements
         WHERE reference_id = $1::text AND warehouse_id = $2
           AND type = 'adjustment' AND reference_type = 'inventory_physical'`,
        [String(inventory.body.id), branchWarehouseId]
      );
      assert.equal(Number(adjustmentCount.rows[0].count), 2);
    });

    await t.test('cash closing processes only its branch once, including concurrent retries', async () => {
      const currentDate = await backendPool.query(
        `SELECT (NOW() AT TIME ZONE 'America/Guayaquil')::date::text AS date`
      );
      const date = currentDate.rows[0].date;
      const createClosingSale = async (selectedBranchId, invoiceNumber) => {
        const sale = await requestWithToken(
          tokenForBranch(selectedBranchId),
          'POST',
          '/api/pos-general/orders',
          {
            collaborator_id: employeeId,
            items: [{
              product_id: productId,
              product_name: 'E2E Product',
              quantity: 1,
              unit_price: 10,
              line_total: 10
            }],
            payment_method: 'cash',
            amount_paid: 10
          }
        );
        assert.equal(sale.status, 201, JSON.stringify(sale.body));
        await backendPool.query(
          `INSERT INTO "${schema}".einvoices (order_id, invoice_number, emission_date)
           VALUES ($1, $2, $3::date + TIME '12:00')`,
          [sale.body.id, invoiceNumber, date]
        );
        await backendPool.query(
          `UPDATE "${schema}".pos_orders
           SET created_at = $1::date + TIME '12:00'
           WHERE id = $2`,
          [date, sale.body.id]
        );
        return sale.body.id;
      };
      const localOrderId = await createClosingSale(branchId, `I-${suffix.slice(0, 8)}-8`);
      const otherBranchOrderId = await createClosingSale(secondBranchId, `I-${suffix.slice(0, 8)}-9`);
      const before = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId]
      );
      const submitClosing = () => request('POST', '/api/pos/cash-register/closing', {
        date,
        process_inventory: true
      });
      const closeAttempts = await Promise.all([submitClosing(), submitClosing()]);
      assert.deepEqual(closeAttempts.map(result => result.status).sort(), [201, 409]);

      const after = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id = $3::text AND type = 'sale'
                   AND reference_type = 'pos_order'
                   AND warehouse_id = $2) AS branch_movements,
                (SELECT inventory_processed_at FROM "${schema}".pos_orders
                 WHERE id::text = $3::text) AS local_processed_at,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id = $4::text AND type = 'sale') AS other_branch_movements,
                (SELECT inventory_processed_at FROM "${schema}".pos_orders
                 WHERE id::text = $4::text) AS other_branch_processed_at
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId, localOrderId, otherBranchOrderId]
      );
      assert.deepEqual(
        [
          Number(after.rows[0].stock),
          Number(after.rows[0].branch_stock),
          Number(after.rows[0].branch_movements),
          after.rows[0].local_processed_at === null,
          Number(after.rows[0].other_branch_movements),
          after.rows[0].other_branch_processed_at
        ],
        [
          Number(before.rows[0].stock) - 1,
          Number(before.rows[0].branch_stock) - 1,
          1,
          false,
          0,
          null
        ]
      );
    });

    await t.test('separate concurrent sales cannot overdraw the branch warehouse', async () => {
      const dates = ['2026-12-07', '2026-12-08'];
      const orderIds = [];
      const closingIds = [];
      for (let index = 0; index < dates.length; index += 1) {
        const sale = await request('POST', '/api/pos-general/orders', {
          collaborator_id: employeeId,
          items: [{
            product_id: productId,
            product_name: 'E2E Product',
            quantity: 3,
            unit_price: 10,
            line_total: 30
          }],
          payment_method: 'cash',
          amount_paid: 30
        });
        assert.equal(sale.status, 201, JSON.stringify(sale.body));
        orderIds.push(sale.body.id);
        await backendPool.query(
          `INSERT INTO "${schema}".einvoices (order_id, invoice_number, emission_date)
           VALUES ($1, $2, $3::date + TIME '12:00')`,
          [sale.body.id, `I-${suffix.slice(0, 8)}-${10 + index}`, dates[index]]
        );
        await backendPool.query(
          `UPDATE "${schema}".pos_orders
           SET created_at = $1::date + TIME '12:00'
           WHERE id = $2`,
          [dates[index], sale.body.id]
        );
        const closing = await backendPool.query(
          `INSERT INTO "${schema}".cash_register_closing (
             closing_user_id, closing_date, cash_counted, cash_system, diff_cash,
             transfer_counted, transfer_system, diff_transfer,
             card_counted, card_system, diff_card,
             orders_counted, orders_system, diff_orders,
             expenses_total, total_counted, total_system, diff_total,
             net_system, net_counted, diff_net
           ) VALUES ($1, $2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
           RETURNING id`,
          [ownerId, dates[index]]
        );
        closingIds.push(closing.rows[0].id);
      }

      const before = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId]
      );
      const attempts = await Promise.all(orderIds.map((orderId, index) =>
        request('POST', '/api/pos/cash-register/process-inventory', {
          date: dates[index],
          closing_id: closingIds[index]
        })
      ));
      assert.deepEqual(attempts.map(result => result.status).sort(), [201, 409]);

      const after = await backendPool.query(
        `SELECT p.stock,
                (SELECT quantity FROM "${schema}".product_stock
                 WHERE product_id = $1 AND warehouse_id = $2) AS branch_stock,
                (SELECT COUNT(*) FROM "${schema}".inventory_movements
                 WHERE reference_id = ANY($3::text[])
                   AND type = 'sale'
                   AND reference_type = 'pos_order'
                   AND warehouse_id = $2) AS sale_movements,
                (SELECT COALESCE(SUM(quantity), 0) FROM "${schema}".inventory_movements
                 WHERE reference_id = ANY($3::text[]) AND type = 'sale') AS sold_quantity,
                (SELECT COUNT(*) FROM "${schema}".pos_orders
                 WHERE id = ANY($4::uuid[]) AND inventory_processed_at IS NOT NULL) AS processed_orders
         FROM "${schema}".products p WHERE p.id = $1`,
        [productId, branchWarehouseId, orderIds, orderIds]
      );
      assert.deepEqual(
        [
          Number(after.rows[0].stock),
          Number(after.rows[0].branch_stock),
          Number(after.rows[0].sale_movements),
          Number(after.rows[0].sold_quantity),
          Number(after.rows[0].processed_orders)
        ],
        [
          Number(before.rows[0].stock) - 3,
          Number(before.rows[0].branch_stock) - 3,
          1,
          -3,
          1
        ]
      );
    });

    await t.test('API test server and isolated tenant are cleaned up', async () => {
      assert.ok(endpoint);
    });
  } finally {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }
    if (backendPool) {
      await backendPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await backendPool.query('DELETE FROM public.business_registration_requests WHERE id = $1', [requestId]).catch(() => {});
      await backendPool.query('DELETE FROM public.business_modules WHERE business_id = $1', [businessId]).catch(() => {});
      await backendPool.query('DELETE FROM public.business_users WHERE business_id = $1', [businessId]).catch(() => {});
      await backendPool.query('DELETE FROM public.businesses WHERE id = $1', [businessId]).catch(() => {});
      await backendPool.query('DELETE FROM public.users WHERE id = $1', [ownerId]).catch(() => {});
      await backendPool.end();
    }
    await fixturePool.end();
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    delete process.env.NODE_ENV;
  }
});
