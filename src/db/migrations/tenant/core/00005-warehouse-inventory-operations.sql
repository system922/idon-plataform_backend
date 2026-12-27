DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".purchase_orders') IS NOT NULL
     AND to_regclass('"{SCHEMA}".purchase_receipts') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS "{SCHEMA}".purchase_receipt_requests (
      request_key VARCHAR(100) PRIMARY KEY,
      purchase_order_id UUID NOT NULL REFERENCES "{SCHEMA}".purchase_orders(id) ON DELETE RESTRICT,
      payload_hash VARCHAR(64) NOT NULL,
      response JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    );
  END IF;
END
$migration$;

ALTER TABLE "{SCHEMA}".products
  ALTER COLUMN stock TYPE NUMERIC(14,3) USING stock::numeric;

DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".raw_materials') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".raw_materials
      ALTER COLUMN stock TYPE NUMERIC(14,3) USING stock::numeric;
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".inventory_movements
      ALTER COLUMN quantity TYPE NUMERIC(14,3) USING quantity::numeric,
      ADD COLUMN IF NOT EXISTS reference_type TEXT;
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_physical_items') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".inventory_physical_items
      ALTER COLUMN system_stock TYPE NUMERIC(14,3) USING system_stock::numeric,
      ALTER COLUMN counted_stock TYPE NUMERIC(14,3) USING counted_stock::numeric,
      ALTER COLUMN difference TYPE NUMERIC(14,3) USING difference::numeric;
  END IF;

  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".fifo_lots
      ALTER COLUMN quantity TYPE NUMERIC(14,3) USING quantity::numeric,
      ALTER COLUMN remaining_quantity TYPE NUMERIC(14,3) USING remaining_quantity::numeric,
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER,
      ADD COLUMN IF NOT EXISTS transfer_id UUID,
      ADD COLUMN IF NOT EXISTS transfer_item_id BIGINT,
      ADD COLUMN IF NOT EXISTS production_batch_id UUID,
      ADD COLUMN IF NOT EXISTS source_fifo_lot_id UUID;
  END IF;

  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"{SCHEMA}".fifo_lots'::regclass
      AND conname = 'fifo_lots_warehouse_id_fkey'
  ) THEN
    ALTER TABLE "{SCHEMA}".fifo_lots
      ADD CONSTRAINT fifo_lots_warehouse_id_fkey
      FOREIGN KEY (warehouse_id) REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT;
  END IF;

  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"{SCHEMA}".fifo_lots'::regclass
      AND conname = 'fifo_lots_source_fifo_lot_id_fkey'
  ) THEN
    ALTER TABLE "{SCHEMA}".fifo_lots
      ADD CONSTRAINT fifo_lots_source_fifo_lot_id_fkey
      FOREIGN KEY (source_fifo_lot_id) REFERENCES "{SCHEMA}".fifo_lots(id) ON DELETE SET NULL;
  END IF;
END
$migration$;

DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS fifo_lots_warehouse_fifo_idx
      ON "{SCHEMA}".fifo_lots (warehouse_id, product_id, purchase_date, created_at)
      WHERE warehouse_id IS NOT NULL AND is_active = TRUE AND remaining_quantity > 0;
  END IF;
END
$migration$;

DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".branches') IS NOT NULL
     AND to_regclass('"{SCHEMA}".products') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS "{SCHEMA}".stock_transfers (
      id UUID PRIMARY KEY,
      transfer_number VARCHAR(80) NOT NULL UNIQUE,
      from_branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
      to_branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
      from_warehouse_id INTEGER,
      to_warehouse_id INTEGER,
      status VARCHAR(20) NOT NULL DEFAULT 'completed',
      notes TEXT,
      created_by UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ,
      CONSTRAINT stock_transfers_status_check
        CHECK (status IN ('pending', 'in_transit', 'completed', 'cancelled'))
    );

    CREATE TABLE IF NOT EXISTS "{SCHEMA}".stock_transfer_items (
      id BIGSERIAL PRIMARY KEY,
      transfer_id UUID NOT NULL REFERENCES "{SCHEMA}".stock_transfers(id) ON DELETE RESTRICT,
      product_id UUID REFERENCES "{SCHEMA}".products(id) ON DELETE RESTRICT,
      raw_material_id UUID,
      quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
      unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  END IF;
END
$migration$;

DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".raw_materials') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS "{SCHEMA}".raw_material_stock (
      id BIGSERIAL PRIMARY KEY,
      raw_material_id UUID NOT NULL REFERENCES "{SCHEMA}".raw_materials(id) ON DELETE RESTRICT,
      warehouse_id INTEGER NOT NULL REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT,
      quantity NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
      average_unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (average_unit_cost >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (raw_material_id, warehouse_id)
    );

    IF to_regclass('"{SCHEMA}".raw_material_movements') IS NOT NULL THEN
      ALTER TABLE "{SCHEMA}".raw_material_movements
        ADD COLUMN IF NOT EXISTS warehouse_id INTEGER,
        ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(14,4),
        ADD COLUMN IF NOT EXISTS created_by UUID;

      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '"{SCHEMA}".raw_material_movements'::regclass
          AND conname = 'raw_material_movements_warehouse_id_fkey'
      ) THEN
        ALTER TABLE "{SCHEMA}".raw_material_movements
          ADD CONSTRAINT raw_material_movements_warehouse_id_fkey
          FOREIGN KEY (warehouse_id) REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT;
      END IF;
    END IF;
  END IF;

  IF to_regclass('"{SCHEMA}".stock_transfers') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".stock_transfers
      ALTER COLUMN from_branch_id DROP NOT NULL,
      ALTER COLUMN to_branch_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS from_warehouse_id INTEGER,
      ADD COLUMN IF NOT EXISTS to_warehouse_id INTEGER;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".stock_transfers'::regclass
        AND conname = 'stock_transfers_from_warehouse_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".stock_transfers
        ADD CONSTRAINT stock_transfers_from_warehouse_id_fkey
        FOREIGN KEY (from_warehouse_id) REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".stock_transfers'::regclass
        AND conname = 'stock_transfers_to_warehouse_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".stock_transfers
        ADD CONSTRAINT stock_transfers_to_warehouse_id_fkey
        FOREIGN KEY (to_warehouse_id) REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".stock_transfers'::regclass
        AND conname = 'stock_transfers_warehouse_pair_check'
    ) THEN
      ALTER TABLE "{SCHEMA}".stock_transfers
        ADD CONSTRAINT stock_transfers_warehouse_pair_check
        CHECK (
          (from_warehouse_id IS NULL AND to_warehouse_id IS NULL)
          OR (
            from_warehouse_id IS NOT NULL
            AND to_warehouse_id IS NOT NULL
            AND from_warehouse_id <> to_warehouse_id
          )
        ) NOT VALID;
      ALTER TABLE "{SCHEMA}".stock_transfers
        VALIDATE CONSTRAINT stock_transfers_warehouse_pair_check;
    END IF;

    IF to_regclass('"{SCHEMA}".stock_transfer_items') IS NOT NULL THEN
      ALTER TABLE "{SCHEMA}".stock_transfer_items
        ALTER COLUMN product_id DROP NOT NULL,
        ALTER COLUMN quantity TYPE NUMERIC(14,3) USING quantity::numeric,
        ADD COLUMN IF NOT EXISTS raw_material_id UUID,
        ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(14,4);

      IF to_regclass('"{SCHEMA}".raw_materials') IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM pg_constraint
           WHERE conrelid = '"{SCHEMA}".stock_transfer_items'::regclass
             AND conname = 'stock_transfer_items_raw_material_id_fkey'
         ) THEN
        ALTER TABLE "{SCHEMA}".stock_transfer_items
          ADD CONSTRAINT stock_transfer_items_raw_material_id_fkey
          FOREIGN KEY (raw_material_id) REFERENCES "{SCHEMA}".raw_materials(id) ON DELETE RESTRICT;
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '"{SCHEMA}".stock_transfer_items'::regclass
          AND conname = 'stock_transfer_items_exactly_one_item_check'
      ) THEN
        ALTER TABLE "{SCHEMA}".stock_transfer_items
          ADD CONSTRAINT stock_transfer_items_exactly_one_item_check
          CHECK (NUM_NONNULLS(product_id, raw_material_id) = 1) NOT VALID;
        ALTER TABLE "{SCHEMA}".stock_transfer_items
          VALIDATE CONSTRAINT stock_transfer_items_exactly_one_item_check;
      END IF;
      CREATE UNIQUE INDEX IF NOT EXISTS stock_transfer_items_raw_material_uq
        ON "{SCHEMA}".stock_transfer_items (transfer_id, raw_material_id)
        WHERE raw_material_id IS NOT NULL;
    END IF;
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_physical') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = '{SCHEMA}'
         AND table_name = 'inventory_physical'
         AND column_name = 'branch_id'
     ) THEN
    ALTER TABLE "{SCHEMA}".inventory_physical
      ALTER COLUMN branch_id DROP NOT NULL;
  END IF;
END
$migration$;

CREATE OR REPLACE FUNCTION "{SCHEMA}".guard_active_transfer_warehouses()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  from_active BOOLEAN;
  to_active BOOLEAN;
BEGIN
  IF NEW.from_warehouse_id IS NULL AND NEW.to_warehouse_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT active INTO from_active
  FROM "{SCHEMA}".warehouses
  WHERE id = NEW.from_warehouse_id
  FOR SHARE;
  SELECT active INTO to_active
  FROM "{SCHEMA}".warehouses
  WHERE id = NEW.to_warehouse_id
  FOR SHARE;

  IF from_active IS DISTINCT FROM TRUE OR to_active IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Transfer warehouses must exist and be active'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".recipes') IS NOT NULL
     AND to_regclass('"{SCHEMA}".recipe_ingredients') IS NOT NULL
     AND to_regclass('"{SCHEMA}".raw_materials') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS "{SCHEMA}".production_batches (
      id UUID PRIMARY KEY,
      batch_number VARCHAR(50) NOT NULL UNIQUE,
      product_id UUID NOT NULL REFERENCES "{SCHEMA}".products(id) ON DELETE RESTRICT,
      recipe_id UUID NOT NULL REFERENCES "{SCHEMA}".recipes(id) ON DELETE RESTRICT,
      warehouse_id INTEGER NOT NULL REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT,
      quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
      unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
      total_cost NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
      created_by UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS "{SCHEMA}".production_batch_items (
      id BIGSERIAL PRIMARY KEY,
      production_batch_id UUID NOT NULL REFERENCES "{SCHEMA}".production_batches(id) ON DELETE CASCADE,
      raw_material_id UUID NOT NULL REFERENCES "{SCHEMA}".raw_materials(id) ON DELETE RESTRICT,
      source_recipe_id UUID REFERENCES "{SCHEMA}".recipes(id) ON DELETE SET NULL,
      quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
      unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
      total_cost NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0),
      UNIQUE (production_batch_id, raw_material_id)
    );
  END IF;

  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL
     AND to_regclass('"{SCHEMA}".stock_transfers') IS NOT NULL
     AND to_regclass('"{SCHEMA}".stock_transfer_items') IS NOT NULL
     AND to_regclass('"{SCHEMA}".production_batches') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".fifo_lots'::regclass
        AND conname = 'fifo_lots_transfer_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".fifo_lots
        ADD CONSTRAINT fifo_lots_transfer_id_fkey
        FOREIGN KEY (transfer_id) REFERENCES "{SCHEMA}".stock_transfers(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".fifo_lots'::regclass
        AND conname = 'fifo_lots_transfer_item_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".fifo_lots
        ADD CONSTRAINT fifo_lots_transfer_item_id_fkey
        FOREIGN KEY (transfer_item_id) REFERENCES "{SCHEMA}".stock_transfer_items(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".fifo_lots'::regclass
        AND conname = 'fifo_lots_production_batch_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".fifo_lots
        ADD CONSTRAINT fifo_lots_production_batch_id_fkey
        FOREIGN KEY (production_batch_id) REFERENCES "{SCHEMA}".production_batches(id) ON DELETE SET NULL;
    END IF;
  END IF;
END
$migration$;

DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".raw_material_stock') IS NOT NULL THEN
    EXECUTE format('DROP TRIGGER IF EXISTS raw_material_stock_guard_warehouse ON %I.raw_material_stock', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER raw_material_stock_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.raw_material_stock
       FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL THEN
    EXECUTE format('DROP TRIGGER IF EXISTS fifo_lots_guard_warehouse ON %I.fifo_lots', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER fifo_lots_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.fifo_lots
       FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".raw_material_movements') IS NOT NULL THEN
    EXECUTE format('DROP TRIGGER IF EXISTS raw_material_movements_guard_warehouse ON %I.raw_material_movements', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER raw_material_movements_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.raw_material_movements
       FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".production_batches') IS NOT NULL THEN
    EXECUTE format('DROP TRIGGER IF EXISTS production_batches_guard_warehouse ON %I.production_batches', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER production_batches_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.production_batches
       FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".stock_transfers') IS NOT NULL THEN
    EXECUTE format('DROP TRIGGER IF EXISTS stock_transfers_guard_warehouses ON %I.stock_transfers', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER stock_transfers_guard_warehouses
       BEFORE INSERT OR UPDATE OF from_warehouse_id, to_warehouse_id ON %I.stock_transfers
       FOR EACH ROW EXECUTE FUNCTION %I.guard_active_transfer_warehouses()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;
END
$migration$;
