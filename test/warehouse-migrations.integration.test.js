import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const connectionString = process.env.INVENTORY_TEST_DATABASE_URL;
let parsedUrl;
try {
  parsedUrl = connectionString ? new URL(connectionString) : null;
} catch {
  parsedUrl = null;
}
const databaseName = parsedUrl?.pathname.replace(/^\//, '') || '';
const localHosts = new Set(['localhost', '127.0.0.1', '::1']);
const isSafeIsolatedDatabase = Boolean(
  parsedUrl &&
  localHosts.has(parsedUrl.hostname) &&
  /^inventory_test_[a-z0-9_]+$/i.test(databaseName)
);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

test('real tenant migrations are repeatable and provisioning creates matching warehouse structures', {
  skip: isSafeIsolatedDatabase
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL to a loopback-only database named inventory_test_*'
}, async t => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = connectionString;

  const { Pool } = pg;
  const fixturePool = new Pool({ connectionString });
  const suffix = randomUUID().replace(/-/g, '');
  const existingSchema = `tenant_mig_${suffix}`;
  const existingBusinessId = randomUUID();
  const newBusinessId = randomUUID();
  const newSchema = `tenant_new_${suffix}`;
  const newRequestId = randomUUID();
  const productId = randomUUID();
  const receiptId = randomUUID();
  const rawMaterialId = randomUUID();
  let backendPool;

  try {
    ({ default: backendPool } = await import('../src/config/database.js'));
    const { migrateTenantFile, replaceTenantSchema } = await import('../src/db/migrate.js');
    const { provisionTenantTables } = await import('../src/services/provisioningService.js');
    const fixtureClient = await fixturePool.connect();

    try {
      await fixtureClient.query(`
        CREATE TABLE IF NOT EXISTS public.businesses (
          id UUID PRIMARY KEY,
          schema_name TEXT UNIQUE NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          provisioned_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS public.users (
          id UUID PRIMARY KEY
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

      await fixtureClient.query('BEGIN');
      await fixtureClient.query(
        `INSERT INTO public.businesses (id, schema_name, is_active)
         VALUES ($1, $2, TRUE)`,
        [existingBusinessId, existingSchema]
      );
      await fixtureClient.query(`CREATE SCHEMA "${existingSchema}"`);
      await fixtureClient.query(`
        CREATE TABLE "${existingSchema}".branches (
          id INTEGER PRIMARY KEY,
          code VARCHAR(20) NOT NULL,
          name VARCHAR(150) NOT NULL,
          active BOOLEAN NOT NULL DEFAULT TRUE
        );
        CREATE TABLE "${existingSchema}".products (
          id UUID PRIMARY KEY,
          name TEXT NOT NULL,
          stock NUMERIC(12,3) NOT NULL,
          unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${existingSchema}".product_stock (
          id BIGSERIAL PRIMARY KEY,
          product_id UUID NOT NULL REFERENCES "${existingSchema}".products(id),
          branch_id INTEGER REFERENCES "${existingSchema}".branches(id),
          quantity NUMERIC(12,3) NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT product_stock_branch_product_uq UNIQUE (branch_id, product_id)
        );
        CREATE TABLE "${existingSchema}".inventory_movements (
          id BIGSERIAL PRIMARY KEY,
          product_id UUID NOT NULL REFERENCES "${existingSchema}".products(id),
          type TEXT NOT NULL,
          quantity NUMERIC(12,3) NOT NULL,
          unit_cost NUMERIC(12,2),
          reference_id TEXT,
          notes TEXT,
          applied BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${existingSchema}".inventory_physical (
          id BIGSERIAL PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'open',
          branch_id INTEGER REFERENCES "${existingSchema}".branches(id),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${existingSchema}".inventory_physical_items (
          id BIGSERIAL PRIMARY KEY,
          inventory_id BIGINT NOT NULL,
          product_id UUID NOT NULL,
          product_name TEXT NOT NULL,
          system_stock INTEGER NOT NULL,
          counted_stock INTEGER,
          difference INTEGER,
          status TEXT NOT NULL DEFAULT 'pending'
        );
        CREATE TABLE "${existingSchema}".purchase_orders (
          id UUID PRIMARY KEY
        );
        CREATE TABLE "${existingSchema}".purchase_receipts (
          id UUID PRIMARY KEY,
          purchase_order_id UUID REFERENCES "${existingSchema}".purchase_orders(id),
          destination_branch_id INTEGER REFERENCES "${existingSchema}".branches(id),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${existingSchema}".purchase_order_item_suppliers (
          unit_cost NUMERIC(12,2)
        );
        CREATE TABLE "${existingSchema}".purchase_receipt_items (
          unit_cost NUMERIC(12,2)
        );
        CREATE TABLE "${existingSchema}".purchase_receipt_items_comm (
          unit_cost NUMERIC(12,2)
        );
        CREATE TABLE "${existingSchema}".purchase_receipt_items_man (
          unit_cost NUMERIC(12,2)
        );
        CREATE TABLE "${existingSchema}".product_supplier_history (
          last_unit_cost NUMERIC(12,2)
        );
        CREATE TABLE "${existingSchema}".raw_material_supplier_history (
          last_unit_cost NUMERIC(12,2)
        );
        CREATE TABLE "${existingSchema}".fifo_lots (
          id UUID PRIMARY KEY,
          product_id UUID NOT NULL REFERENCES "${existingSchema}".products(id),
          purchase_receipt_id UUID REFERENCES "${existingSchema}".purchase_receipts(id),
          quantity INTEGER NOT NULL,
          remaining_quantity INTEGER NOT NULL,
          unit_cost NUMERIC(12,2) NOT NULL,
          purchase_date DATE NOT NULL DEFAULT CURRENT_DATE,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${existingSchema}".raw_materials (
          id UUID PRIMARY KEY,
          name TEXT NOT NULL,
          stock NUMERIC(12,3) NOT NULL,
          unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
          is_active BOOLEAN NOT NULL DEFAULT TRUE
        );
        CREATE TABLE "${existingSchema}".raw_material_movements (
          id UUID PRIMARY KEY,
          raw_material_id UUID NOT NULL REFERENCES "${existingSchema}".raw_materials(id),
          movement_type TEXT NOT NULL,
          quantity NUMERIC(12,3) NOT NULL,
          previous_stock NUMERIC(12,3),
          current_stock NUMERIC(12,3),
          reference_id UUID,
          reference_type TEXT,
          notes TEXT,
          created_by UUID,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE "${existingSchema}".recipes (id UUID PRIMARY KEY);
        CREATE TABLE "${existingSchema}".recipe_ingredients (id UUID PRIMARY KEY)
      `);

      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".branches (id, code, name) VALUES (7, 'BR-7', 'Histórica')`
      );
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".products (id, name, stock) VALUES ($1, 'Histórico', 9)`,
        [productId]
      );
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".product_stock (product_id, branch_id, quantity)
         VALUES ($1, 7, 3), ($1, NULL, 2)`,
        [productId]
      );
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".inventory_movements (product_id, type, quantity)
         VALUES ($1, 'purchase', 4)`,
        [productId]
      );
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".purchase_orders (id) VALUES ($1)`,
        [randomUUID()]
      );
      const orderId = (await fixtureClient.query(
        `SELECT id FROM "${existingSchema}".purchase_orders LIMIT 1`
      )).rows[0].id;
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".purchase_receipts (id, purchase_order_id, destination_branch_id)
         VALUES ($1, $2, 7)`,
        [receiptId, orderId]
      );
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".fifo_lots
           (id, product_id, purchase_receipt_id, quantity, remaining_quantity, unit_cost)
         VALUES ($1, $2, $3, 6, 4, 2)`,
        [randomUUID(), productId, receiptId]
      );
      await fixtureClient.query(
        `INSERT INTO "${existingSchema}".raw_materials (id, name, stock)
         VALUES ($1, 'Histórica', 11)`,
        [rawMaterialId]
      );
      const receivingCostColumns = [
        ['purchase_order_item_suppliers', 'unit_cost'],
        ['purchase_receipt_items', 'unit_cost'],
        ['purchase_receipt_items_comm', 'unit_cost'],
        ['purchase_receipt_items_man', 'unit_cost'],
        ['product_supplier_history', 'last_unit_cost'],
        ['raw_material_supplier_history', 'last_unit_cost']
      ];
      for (const [tableName, columnName] of receivingCostColumns) {
        await fixtureClient.query(
          `INSERT INTO "${existingSchema}"."${tableName}" ("${columnName}") VALUES (0)`
        );
      }
      await fixtureClient.query('COMMIT');

      const firstProductStockSnapshot = await fixtureClient.query(
        `SELECT branch_id, quantity FROM "${existingSchema}".product_stock ORDER BY id`
      );
      const firstMovementSnapshot = await fixtureClient.query(
        `SELECT quantity FROM "${existingSchema}".inventory_movements`
      );
      const firstFifoSnapshot = await fixtureClient.query(
        `SELECT quantity, remaining_quantity FROM "${existingSchema}".fifo_lots`
      );
      const firstReceiptSnapshot = await fixtureClient.query(
        `SELECT destination_branch_id FROM "${existingSchema}".purchase_receipts`
      );

      const migration04 = await migrateTenantFile({
        schemaName: existingSchema,
        businessId: existingBusinessId,
        moduleName: 'core',
        fileName: '00004-create-warehouses.sql'
      });
      assert.equal(migration04.applied, true);
      assert.equal((await migrateTenantFile({
        schemaName: existingSchema,
        businessId: existingBusinessId,
        moduleName: 'core',
        fileName: '00004-create-warehouses.sql'
      })).applied, false);
      const migration05 = await migrateTenantFile({
        schemaName: existingSchema,
        businessId: existingBusinessId,
        moduleName: 'core',
        fileName: '00005-warehouse-inventory-operations.sql'
      });
      assert.equal(migration05.applied, true);
      const costMigration = await migrateTenantFile({
        schemaName: existingSchema,
        businessId: existingBusinessId,
        moduleName: 'core',
        fileName: '00044-inventory-cost-precision-5.sql'
      });
      assert.equal(costMigration.applied, true);
      const supplierCostMigration = await migrateTenantFile({
        schemaName: existingSchema,
        businessId: existingBusinessId,
        moduleName: 'core',
        fileName: '00045-supplier-receiving-cost-precision-5.sql'
      });
      assert.equal(supplierCostMigration.applied, true);

      const receivingCostColumnTypes = await fixtureClient.query(
        `SELECT table_name, column_name, numeric_precision, numeric_scale
         FROM information_schema.columns
         WHERE table_schema = $1
           AND (table_name, column_name) IN (
             ('purchase_order_item_suppliers', 'unit_cost'),
             ('purchase_receipt_items', 'unit_cost'),
             ('purchase_receipt_items_comm', 'unit_cost'),
             ('purchase_receipt_items_man', 'unit_cost'),
             ('product_supplier_history', 'last_unit_cost'),
             ('raw_material_supplier_history', 'last_unit_cost')
           )`,
        [existingSchema]
      );
      assert.equal(receivingCostColumnTypes.rows.length, receivingCostColumns.length);
      for (const column of receivingCostColumnTypes.rows) {
        assert.deepEqual(
          [Number(column.numeric_precision), Number(column.numeric_scale)],
          [16, 5],
          `${column.table_name}.${column.column_name} numeric precision`
        );
      }
      for (const [tableName, columnName] of receivingCostColumns) {
        await fixtureClient.query(
          `UPDATE "${existingSchema}"."${tableName}"
           SET "${columnName}" = 0.01385`
        );
      }
      const persistedReceivingCosts = await fixtureClient.query(
        `SELECT
           (SELECT unit_cost::text FROM "${existingSchema}".purchase_order_item_suppliers LIMIT 1) AS supplier_cost,
           (SELECT unit_cost::text FROM "${existingSchema}".purchase_receipt_items LIMIT 1) AS receipt_cost,
           (SELECT unit_cost::text FROM "${existingSchema}".purchase_receipt_items_comm LIMIT 1) AS commercial_cost,
           (SELECT unit_cost::text FROM "${existingSchema}".purchase_receipt_items_man LIMIT 1) AS manufactured_cost,
           (SELECT last_unit_cost::text FROM "${existingSchema}".product_supplier_history LIMIT 1) AS product_history_cost,
           (SELECT last_unit_cost::text FROM "${existingSchema}".raw_material_supplier_history LIMIT 1) AS material_history_cost`
      );
      assert.deepEqual(
        Object.values(persistedReceivingCosts.rows[0]),
        Array(receivingCostColumns.length).fill('0.01385')
      );

      const costColumns = await fixtureClient.query(
        `SELECT table_name, column_name, numeric_precision, numeric_scale
         FROM information_schema.columns
         WHERE table_schema = $1
           AND (table_name, column_name) IN (
             ('products', 'unit_cost'),
             ('inventory_movements', 'unit_cost'),
             ('raw_materials', 'unit_cost'),
             ('raw_material_movements', 'unit_cost'),
             ('raw_material_stock', 'average_unit_cost'),
             ('stock_transfer_items', 'unit_cost'),
             ('fifo_lots', 'unit_cost')
           )`,
        [existingSchema]
      );
      assert.equal(costColumns.rows.length, 7);
      for (const column of costColumns.rows) {
        assert.deepEqual(
          [Number(column.numeric_precision), Number(column.numeric_scale)],
          [16, 5],
          `${column.table_name}.${column.column_name} numeric precision`
        );
      }

      await fixtureClient.query(
        `UPDATE "${existingSchema}".products SET unit_cost = 0.01385 WHERE id = $1`,
        [productId]
      );
      await fixtureClient.query(
        `UPDATE "${existingSchema}".raw_materials SET unit_cost = 0.01385 WHERE id = $1`,
        [rawMaterialId]
      );
      await fixtureClient.query(
        `UPDATE "${existingSchema}".inventory_movements SET unit_cost = 0.01385 WHERE product_id = $1`,
        [productId]
      );
      await fixtureClient.query(
        `UPDATE "${existingSchema}".fifo_lots SET unit_cost = 0.01385 WHERE product_id = $1`,
        [productId]
      );
      const persistedCosts = await fixtureClient.query(
        `SELECT
           (SELECT unit_cost::text FROM "${existingSchema}".products WHERE id = $1) AS product_cost,
           (SELECT unit_cost::text FROM "${existingSchema}".raw_materials WHERE id = $2) AS material_cost,
           (SELECT unit_cost::text FROM "${existingSchema}".inventory_movements WHERE product_id = $1 LIMIT 1) AS movement_cost,
           (SELECT unit_cost::text FROM "${existingSchema}".fifo_lots WHERE product_id = $1 LIMIT 1) AS fifo_cost`,
        [productId, rawMaterialId]
      );
      assert.deepEqual(
        Object.values(persistedCosts.rows[0]),
        ['0.01385', '0.01385', '0.01385', '0.01385']
      );

      const existingSnapshot = await fixtureClient.query(
        `SELECT
           (SELECT COUNT(*) FROM "${existingSchema}".product_stock) AS product_stock_count,
           (SELECT SUM(quantity) FROM "${existingSchema}".product_stock) AS product_stock_quantity,
           (SELECT COUNT(*) FROM "${existingSchema}".raw_material_stock) AS raw_stock_count,
           (SELECT SUM(stock) FROM "${existingSchema}".raw_materials) AS raw_aggregate,
           (SELECT COUNT(*) FROM "${existingSchema}".warehouses WHERE type = 'CENTRAL' AND active) AS central_count`
      );
      assert.deepEqual(
        [
          Number(existingSnapshot.rows[0].product_stock_count),
          Number(existingSnapshot.rows[0].product_stock_quantity),
          Number(existingSnapshot.rows[0].raw_stock_count),
          Number(existingSnapshot.rows[0].raw_aggregate),
          Number(existingSnapshot.rows[0].central_count)
        ],
        [2, 5, 0, 11, 1]
      );

      const postProductStock = await fixtureClient.query(
        `SELECT branch_id, quantity, warehouse_id
         FROM "${existingSchema}".product_stock ORDER BY id`
      );
      assert.deepEqual(
        postProductStock.rows.map(row => [row.branch_id, Number(row.quantity), row.warehouse_id]),
        firstProductStockSnapshot.rows.map(row => [row.branch_id, Number(row.quantity), null])
      );
      const postMovements = await fixtureClient.query(
        `SELECT quantity, warehouse_id FROM "${existingSchema}".inventory_movements`
      );
      assert.deepEqual(
        postMovements.rows.map(row => [Number(row.quantity), row.warehouse_id]),
        firstMovementSnapshot.rows.map(row => [Number(row.quantity), null])
      );
      const postFifo = await fixtureClient.query(
        `SELECT quantity, remaining_quantity, warehouse_id FROM "${existingSchema}".fifo_lots`
      );
      assert.deepEqual(
        postFifo.rows.map(row => [Number(row.quantity), Number(row.remaining_quantity), row.warehouse_id]),
        firstFifoSnapshot.rows.map(row => [Number(row.quantity), Number(row.remaining_quantity), null])
      );
      const postReceipt = await fixtureClient.query(
        `SELECT destination_branch_id, destination_warehouse_id
         FROM "${existingSchema}".purchase_receipts`
      );
      assert.deepEqual(
        [postReceipt.rows[0].destination_branch_id, postReceipt.rows[0].destination_warehouse_id],
        [7, null]
      );
      assert.equal(firstReceiptSnapshot.rows[0].destination_branch_id, 7);

      const requiredNumericColumns = await fixtureClient.query(
        `SELECT table_name, column_name, numeric_precision, numeric_scale
         FROM information_schema.columns
         WHERE table_schema = $1
           AND (table_name, column_name) IN (
             ('products', 'stock'),
             ('product_stock', 'quantity'),
             ('inventory_movements', 'quantity'),
             ('inventory_physical_items', 'system_stock'),
             ('raw_materials', 'stock'),
             ('raw_material_stock', 'quantity'),
             ('fifo_lots', 'quantity'),
             ('fifo_lots', 'remaining_quantity'),
             ('stock_transfer_items', 'quantity')
           )`,
        [existingSchema]
      );
      assert.equal(requiredNumericColumns.rows.length, 9);
      for (const column of requiredNumericColumns.rows) {
        assert.deepEqual(
          [Number(column.numeric_precision), Number(column.numeric_scale)],
          [14, 3],
          `${column.table_name}.${column.column_name} numeric precision`
        );
      }

      const constraints = await fixtureClient.query(
        `SELECT conname
         FROM pg_constraint
         WHERE connamespace = (
           SELECT oid FROM pg_namespace WHERE nspname = $1
         )
           AND conname IN (
             'product_stock_warehouse_id_fkey',
             'inventory_movements_warehouse_id_fkey',
             'purchase_receipts_destination_warehouse_id_fkey',
             'fifo_lots_warehouse_id_fkey',
             'stock_transfers_from_warehouse_id_fkey',
             'stock_transfers_to_warehouse_id_fkey',
             'stock_transfer_items_raw_material_id_fkey'
           )`,
        [existingSchema]
      );
      assert.equal(constraints.rows.length, 7);
      const checkConstraints = await fixtureClient.query(
        `SELECT conname
         FROM pg_constraint
         WHERE connamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
           AND contype = 'c'
           AND conname = ANY($2::text[])`,
        [
          existingSchema,
          [
            'warehouses_type_check',
            'warehouses_branch_type_check',
            'warehouses_central_active_check',
            'product_stock_location_check',
            'stock_transfers_status_check',
            'stock_transfers_warehouse_pair_check',
            'stock_transfer_items_exactly_one_item_check'
          ]
        ]
      );
      assert.equal(checkConstraints.rows.length, 7);

      const expectedIndexes = [
        'warehouses_code_ci_uq',
        'warehouses_single_central_uq',
        'product_stock_warehouse_product_uq',
        'inventory_movements_warehouse_idx',
        'inventory_physical_warehouse_idx',
        'purchase_receipts_destination_warehouse_idx',
        'fifo_lots_warehouse_fifo_idx',
        'stock_transfer_items_raw_material_uq'
      ];
      const expectedTriggers = [
        'warehouses_guard_identity',
        'product_stock_guard_warehouse',
        'inventory_movements_guard_warehouse',
        'inventory_physical_guard_warehouse',
        'purchase_receipts_guard_warehouse',
        'raw_material_stock_guard_warehouse',
        'fifo_lots_guard_warehouse',
        'raw_material_movements_guard_warehouse',
        'production_batches_guard_warehouse',
        'stock_transfers_guard_warehouses'
      ];
      const actualIndexes = await fixtureClient.query(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = $1 AND indexname = ANY($2::text[])`,
        [existingSchema, expectedIndexes]
      );
      assert.equal(actualIndexes.rows.length, expectedIndexes.length);
      const actualTriggers = await fixtureClient.query(
        `SELECT t.tgname
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND NOT t.tgisinternal
           AND t.tgname = ANY($2::text[])`,
        [existingSchema, expectedTriggers]
      );
      assert.equal(actualTriggers.rows.length, expectedTriggers.length);

      for (const fileName of ['00004-create-warehouses.sql', '00005-warehouse-inventory-operations.sql']) {
        const sql = await readFile(
          path.join(projectRoot, 'src', 'db', 'migrations', 'tenant', 'core', fileName),
          'utf8'
        );
        await fixtureClient.query(replaceTenantSchema(sql, existingSchema));
      }
      const secondApplication = await fixtureClient.query(
        `SELECT COUNT(*) AS count
         FROM "${existingSchema}".schema_migrations
         WHERE version IN ('core_00004-create-warehouses', 'core_00005-warehouse-inventory-operations')`
      );
      assert.equal(Number(secondApplication.rows[0].count), 2);

      const migrationFile = await readFile(
        path.join(projectRoot, 'src', 'db', 'functions', 'provision_business_tenant.sql'),
        'utf8'
      );
      await fixtureClient.query(migrationFile);
      const modules = await fixtureClient.query(
        `INSERT INTO public.modules (code)
         VALUES ('pos'), ('inventory'), ('suppliers'), ('purchases')
         ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code
         RETURNING id`
      );
      await fixtureClient.query(
        `INSERT INTO public.businesses (id, schema_name, is_active)
         VALUES ($1, $2, FALSE)`,
        [newBusinessId, newSchema]
      );
      await fixtureClient.query(
        `INSERT INTO public.business_registration_requests
           (id, provisioned_business_id, status, business_name)
         VALUES ($1, $2, 'approved', 'Tenant aislado')`,
        [newRequestId, newBusinessId]
      );
      for (const row of modules.rows) {
        await fixtureClient.query(
          `INSERT INTO public.business_modules (business_id, module_id, is_active)
           VALUES ($1, $2, TRUE)`,
          [newBusinessId, row.id]
        );
      }

      await assert.rejects(
        migrateTenantFile({
          schemaName: newSchema,
          businessId: newBusinessId,
          moduleName: 'core',
          fileName: '00004-create-warehouses.sql'
        }),
        /active business does not authorize this tenant schema/
      );

      const provisionResult = await provisionTenantTables(newBusinessId);
      assert.equal(provisionResult.success, true);
      assert.equal(provisionResult.warehouseMigration.applied, true);
      assert.equal(provisionResult.inventoryMigration.applied, true);
      const newBusiness = await fixtureClient.query(
        `SELECT is_active FROM public.businesses WHERE id = $1`,
        [newBusinessId]
      );
      assert.equal(newBusiness.rows[0].is_active, false);

      const compareTables = [
        'warehouses',
        'raw_material_stock',
        'stock_transfers',
        'stock_transfer_items'
      ];
      const productStockColumns = async schema => {
        const columns = await fixtureClient.query(
          `SELECT column_name, data_type, is_nullable, numeric_precision, numeric_scale
           FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'product_stock'
           ORDER BY column_name`,
          [schema]
        );
        return columns.rows;
      };
      assert.deepEqual(
        await productStockColumns(existingSchema),
        await productStockColumns(newSchema),
        'product_stock columns after migration versus normal tenant provisioning'
      );

      for (const tableName of compareTables) {
        const structureSignature = async schema => {
          const columns = await fixtureClient.query(
            `SELECT column_name, data_type, is_nullable, numeric_precision, numeric_scale
             FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = $2
             ORDER BY column_name`,
            [schema, tableName]
          );
          const constraints = await fixtureClient.query(
            `SELECT conname, contype, pg_get_constraintdef(oid, TRUE) AS definition
             FROM pg_constraint
             WHERE conrelid = (
               SELECT c.oid
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1 AND c.relname = $2
             )
             ORDER BY conname`,
            [schema, tableName]
          );
          const indexes = await fixtureClient.query(
            `SELECT indexname, replace(indexdef, $1, '{SCHEMA}') AS definition
             FROM pg_indexes
             WHERE schemaname = $1 AND tablename = $2
             ORDER BY indexname`,
            [schema, tableName]
          );
          const triggers = await fixtureClient.query(
            `SELECT t.tgname, replace(pg_get_triggerdef(t.oid), $1, '{SCHEMA}') AS definition
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
             ORDER BY t.tgname`,
            [schema, tableName]
          );
          return {
            columns: columns.rows,
            constraints: constraints.rows.map(row => ({
              ...row,
              definition: row.definition.replaceAll(schema, '{SCHEMA}')
            })),
            indexes: indexes.rows,
            triggers: triggers.rows
          };
        };
        assert.deepEqual(
          await structureSignature(existingSchema),
          await structureSignature(newSchema),
          `${tableName} structure after migration versus normal tenant provisioning`
        );
      }

      const newTenantObjects = await fixtureClient.query(
        `SELECT
           (SELECT COUNT(*) FROM "${newSchema}".warehouses WHERE type = 'CENTRAL' AND active) AS central_count,
           (SELECT COUNT(*) FROM "${newSchema}".raw_material_stock) AS raw_stock_count,
           (SELECT COUNT(*) FROM "${newSchema}".stock_transfers) AS transfer_count`
      );
      assert.deepEqual(
        [
          Number(newTenantObjects.rows[0].central_count),
          Number(newTenantObjects.rows[0].raw_stock_count),
          Number(newTenantObjects.rows[0].transfer_count)
        ],
        [1, 0, 0]
      );

    } finally {
      fixtureClient.release();
    }
  } finally {
    if (backendPool) await backendPool.end();
    await fixturePool.query(`DROP SCHEMA IF EXISTS "${existingSchema}" CASCADE`);
    await fixturePool.query(`DROP SCHEMA IF EXISTS "${newSchema}" CASCADE`);
    await fixturePool.query(
      'DELETE FROM public.business_registration_requests WHERE id = $1',
      [newRequestId]
    ).catch(() => {});
    await fixturePool.query(
      'DELETE FROM public.business_modules WHERE business_id = $1',
      [newBusinessId]
    ).catch(() => {});
    await fixturePool.query(
      'DELETE FROM public.businesses WHERE id = $1 OR id = $2',
      [existingBusinessId, newBusinessId]
    ).catch(() => {});
    await fixturePool.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});
