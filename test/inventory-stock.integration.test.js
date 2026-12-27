import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import FIFOService from '../src/services/fifoService.js';
import {
  changeProductStock,
  changeRawMaterialStock
} from '../src/services/inventoryStockService.js';

const connectionString = process.env.INVENTORY_TEST_DATABASE_URL;
let parsedUrl;
try {
  parsedUrl = connectionString ? new URL(connectionString) : null;
} catch {
  parsedUrl = null;
}
const databaseName = parsedUrl?.pathname.replace(/^\//, '') || '';
const isIsolatedTestDatabase = Boolean(
  parsedUrl &&
  ['localhost', '127.0.0.1', '::1'].includes(parsedUrl.hostname) &&
  /^inventory_test_[a-z0-9_]+$/i.test(databaseName)
);

test('warehouse stock ledger preserves history, rolls back, serializes concurrency and isolates tenants', {
  skip: isIsolatedTestDatabase ? false : 'Set INVENTORY_TEST_DATABASE_URL to a loopback-only database named inventory_test_*'
}, async t => {
  const { Pool } = pg;
  const pool = new Pool({ connectionString });
  const suffix = randomUUID().replace(/-/g, '');
  const schemas = [`tenant_it_${suffix}`, `tenant_it_other_${suffix}`];
  const productId = 'c65a5912-30c3-4f2b-a8c7-611a0f1eea01';
  const materialId = 'e09bd0ec-33d9-42f3-a653-bb17fa68dcd6';
  const warehouseId = 1;

  const initializeSchema = async schema => {
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`
        CREATE TABLE "${schema}".warehouses (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          active BOOLEAN NOT NULL
        );
        CREATE TABLE "${schema}".products (
          id UUID PRIMARY KEY,
          name TEXT NOT NULL,
          stock NUMERIC(14,3) NOT NULL,
          unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${schema}".product_stock (
          id BIGSERIAL PRIMARY KEY,
          product_id UUID NOT NULL,
          branch_id INTEGER,
          warehouse_id INTEGER,
          quantity NUMERIC(14,3) NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE UNIQUE INDEX product_stock_warehouse_uq_${suffix}
          ON "${schema}".product_stock (warehouse_id, product_id)
          WHERE warehouse_id IS NOT NULL;
        CREATE TABLE "${schema}".raw_materials (
          id UUID PRIMARY KEY,
          name TEXT NOT NULL,
          stock NUMERIC(14,3) NOT NULL,
          unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${schema}".raw_material_stock (
          id BIGSERIAL PRIMARY KEY,
          raw_material_id UUID NOT NULL,
          warehouse_id INTEGER NOT NULL,
          quantity NUMERIC(14,3) NOT NULL,
          average_unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (raw_material_id, warehouse_id)
        );
        CREATE TABLE "${schema}".fifo_lots (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          product_id UUID NOT NULL,
          warehouse_id INTEGER,
          quantity NUMERIC(14,3) NOT NULL,
          remaining_quantity NUMERIC(14,3) NOT NULL,
          unit_cost NUMERIC(14,4) NOT NULL,
          purchase_date DATE NOT NULL DEFAULT CURRENT_DATE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          is_active BOOLEAN NOT NULL DEFAULT TRUE
        );
        CREATE TABLE "${schema}".inventory_movements (
          id BIGSERIAL PRIMARY KEY,
          product_id UUID NOT NULL,
          type TEXT NOT NULL,
          quantity NUMERIC(14,3) NOT NULL,
          unit_cost NUMERIC(14,4),
          reference_id TEXT,
          reference_type TEXT,
          notes TEXT,
          applied BOOLEAN NOT NULL DEFAULT TRUE,
          warehouse_id INTEGER,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await client.query(`INSERT INTO "${schema}".warehouses (id, name, active) VALUES ($1, 'Central', TRUE)`, [warehouseId]);
      await client.query(
        `INSERT INTO "${schema}".products (id, name, stock, unit_cost) VALUES ($1, 'Test product', 15, 2)`,
        [productId]
      );
      await client.query(
        `INSERT INTO "${schema}".product_stock (product_id, branch_id, warehouse_id, quantity)
         VALUES ($1, 44, NULL, 3), ($1, NULL, $2, 10)`,
        [productId, warehouseId]
      );
      await client.query(
        `INSERT INTO "${schema}".raw_materials (id, name, stock, unit_cost) VALUES ($1, 'Test material', 9, 4)`,
        [materialId]
      );
      await client.query(
        `INSERT INTO "${schema}".raw_material_stock
           (raw_material_id, warehouse_id, quantity, average_unit_cost)
         VALUES ($1, $2, 4, 4)`,
        [materialId, warehouseId]
      );
      await client.query(
        `INSERT INTO "${schema}".fifo_lots
           (product_id, warehouse_id, quantity, remaining_quantity, unit_cost)
         VALUES ($1, $2, 10, 10, 2)`,
        [productId, warehouseId]
      );
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  };

  try {
    for (const schema of schemas) await initializeSchema(schema);

    await t.test('keeps the historic residual and branch-only rows unchanged', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await changeProductStock(client, {
          schema: schemas[0],
          productId,
          warehouseId,
          delta: 2,
          unitCost: 2
        });
        assert.equal(result.legacyBalance, 5);
        await client.query('COMMIT');
        const state = await client.query(
          `SELECT p.stock,
                  SUM(ps.quantity) FILTER (WHERE ps.warehouse_id IS NOT NULL) AS assigned,
                  (SELECT quantity FROM "${schemas[0]}".product_stock WHERE branch_id = 44 AND warehouse_id IS NULL) AS legacy_branch
           FROM "${schemas[0]}".products p
           JOIN "${schemas[0]}".product_stock ps ON ps.product_id = p.id
           WHERE p.id = $1
           GROUP BY p.stock`,
          [productId]
        );
        assert.deepEqual(
          [Number(state.rows[0].stock), Number(state.rows[0].assigned), Number(state.rows[0].legacy_branch)],
          [17, 12, 3]
        );
        assert.equal(Number(state.rows[0].stock) - Number(state.rows[0].assigned), 5);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });

    await t.test('rolls back both warehouse and aggregate changes on a later failure', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await changeRawMaterialStock(client, {
          schema: schemas[0],
          rawMaterialId: materialId,
          warehouseId,
          delta: 1,
          unitCost: 4
        });
        await assert.rejects(
          client.query(`INSERT INTO "${schemas[0]}".missing_inventory_table DEFAULT VALUES`),
          /missing_inventory_table/
        );
        await client.query('ROLLBACK');
        const result = await client.query(
          `SELECT m.stock, s.quantity
           FROM "${schemas[0]}".raw_materials m
           JOIN "${schemas[0]}".raw_material_stock s ON s.raw_material_id = m.id
           WHERE m.id = $1 AND s.warehouse_id = $2`,
          [materialId, warehouseId]
        );
        assert.deepEqual([Number(result.rows[0].stock), Number(result.rows[0].quantity)], [9, 4]);

        await client.query('BEGIN');
        await changeRawMaterialStock(client, {
          schema: schemas[0],
          rawMaterialId: materialId,
          warehouseId,
          delta: 1,
          unitCost: 4
        });
        await client.query('COMMIT');
        const committedResult = await client.query(
          `SELECT m.stock, s.quantity
           FROM "${schemas[0]}".raw_materials m
           JOIN "${schemas[0]}".raw_material_stock s ON s.raw_material_id = m.id
           WHERE m.id = $1 AND s.warehouse_id = $2`,
          [materialId, warehouseId]
        );
        assert.deepEqual([Number(committedResult.rows[0].stock), Number(committedResult.rows[0].quantity)], [10, 5]);
        assert.equal(Number(committedResult.rows[0].stock) - Number(committedResult.rows[0].quantity), 5);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });

    await t.test('rejects a negative historical residual without changing stock', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE "' + schemas[0] + '".products SET stock = 4 WHERE id = $1', [productId]);
        await assert.rejects(
          changeProductStock(client, {
            schema: schemas[0],
            productId,
            warehouseId,
            delta: 1
          }),
          error => error.status === 409
        );
        await client.query('ROLLBACK');
        const result = await client.query(
          `SELECT stock FROM "${schemas[0]}".products WHERE id = $1`,
          [productId]
        );
        assert.equal(Number(result.rows[0].stock), 17);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });

    await t.test('serializes competing withdrawals and limits sales to located FIFO lots', async () => {
      await pool.query(`UPDATE "${schemas[0]}".products SET stock = 15 WHERE id = $1`, [productId]);
      await pool.query(
        `UPDATE "${schemas[0]}".product_stock SET quantity = 10
         WHERE product_id = $1 AND warehouse_id = $2`,
        [productId, warehouseId]
      );
      await pool.query(
        `UPDATE "${schemas[0]}".fifo_lots SET remaining_quantity = 10, is_active = TRUE
         WHERE product_id = $1 AND warehouse_id = $2`,
        [productId, warehouseId]
      );
      const runWithdrawal = async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await changeProductStock(client, {
            schema: schemas[0],
            productId,
            warehouseId,
            delta: -7
          });
          await new FIFOService(schemas[0], client).registerSale(productId, randomUUID(), 7, warehouseId);
          await client.query('COMMIT');
          return 'committed';
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          return error.status === 409 ? 'rejected' : Promise.reject(error);
        } finally {
          await client.query('ROLLBACK').catch(() => {});
          client.release();
        }
      };

      const outcomes = await Promise.all([runWithdrawal(), runWithdrawal()]);
      assert.deepEqual(outcomes.sort(), ['committed', 'rejected']);
      const result = await pool.query(
        `SELECT p.stock, ps.quantity, f.remaining_quantity
         FROM "${schemas[0]}".products p
         JOIN "${schemas[0]}".product_stock ps ON ps.product_id = p.id AND ps.warehouse_id = $2
         JOIN "${schemas[0]}".fifo_lots f ON f.product_id = p.id AND f.warehouse_id = $2
         WHERE p.id = $1`,
        [productId, warehouseId]
      );
      assert.deepEqual(
        [Number(result.rows[0].stock), Number(result.rows[0].quantity), Number(result.rows[0].remaining_quantity)],
        [8, 3, 3]
      );
    });

    await t.test('keeps same identifiers isolated across tenant schemas', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await changeProductStock(client, {
          schema: schemas[0],
          productId,
          warehouseId,
          delta: 1
        });
        await client.query('COMMIT');
        const otherTenant = await client.query(
          `SELECT stock FROM "${schemas[1]}".products WHERE id = $1`,
          [productId]
        );
        assert.equal(Number(otherTenant.rows[0].stock), 15);
      } finally {
        client.release();
      }
    });
  } finally {
    for (const schema of schemas) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await pool.end();
  }
});
