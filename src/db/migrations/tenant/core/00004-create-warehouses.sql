CREATE TABLE IF NOT EXISTS "{SCHEMA}".warehouses (
  id          SERIAL PRIMARY KEY,
  code        VARCHAR(20) NOT NULL,
  name        VARCHAR(150) NOT NULL,
  type        VARCHAR(20) NOT NULL,
  branch_id   INTEGER,
  description TEXT,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT warehouses_type_check
    CHECK (type IN ('CENTRAL', 'SUCURSAL', 'ADICIONAL')),
  CONSTRAINT warehouses_branch_type_check
    CHECK (
      (type = 'CENTRAL' AND branch_id IS NULL)
      OR (type = 'SUCURSAL' AND branch_id IS NOT NULL)
      OR type = 'ADICIONAL'
    ),
  CONSTRAINT warehouses_central_active_check
    CHECK (type <> 'CENTRAL' OR active = TRUE),
  CONSTRAINT warehouses_branch_id_fkey
    FOREIGN KEY (branch_id) REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
  CONSTRAINT warehouses_code_format_check
    CHECK (code = UPPER(BTRIM(code)) AND code <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_code_ci_uq
  ON "{SCHEMA}".warehouses (UPPER(code));

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_single_central_uq
  ON "{SCHEMA}".warehouses (type)
  WHERE type = 'CENTRAL';

INSERT INTO "{SCHEMA}".warehouses (code, name, type, description)
SELECT 'CENTRAL', 'Bodega Central', 'CENTRAL', 'Bodega central del negocio'
WHERE NOT EXISTS (
  SELECT 1 FROM "{SCHEMA}".warehouses WHERE type = 'CENTRAL'
)
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS "{SCHEMA}".product_stock (
  id BIGSERIAL PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES "{SCHEMA}".products(id) ON DELETE CASCADE,
  branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
  warehouse_id INTEGER REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT,
  quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_stock_location_check
    CHECK (NUM_NONNULLS(branch_id, warehouse_id) <= 1),
  CONSTRAINT product_stock_branch_product_uq UNIQUE (branch_id, product_id)
);

CREATE OR REPLACE FUNCTION "{SCHEMA}".guard_warehouse_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.type = 'CENTRAL' THEN
    RAISE EXCEPTION 'The central warehouse cannot be deleted'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.type IS DISTINCT FROM OLD.type THEN
    RAISE EXCEPTION 'Warehouse type is stable and cannot be changed'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION "{SCHEMA}".guard_active_warehouse_reference()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  v_warehouse_active BOOLEAN;
BEGIN
  IF NEW.warehouse_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT active
    INTO v_warehouse_active
    FROM "{SCHEMA}".warehouses
   WHERE id = NEW.warehouse_id
   FOR SHARE;

  IF NOT FOUND OR v_warehouse_active IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Warehouse must exist and be active'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION "{SCHEMA}".guard_central_receipt_warehouse()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  v_warehouse_type TEXT;
  v_warehouse_active BOOLEAN;
BEGIN
  IF NEW.destination_warehouse_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT type, active
    INTO v_warehouse_type, v_warehouse_active
    FROM "{SCHEMA}".warehouses
   WHERE id = NEW.destination_warehouse_id
   FOR SHARE;

  IF NOT FOUND
     OR v_warehouse_type IS DISTINCT FROM 'CENTRAL'
     OR v_warehouse_active IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Purchase receipt destination must be the active central warehouse'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS warehouses_guard_identity ON "{SCHEMA}".warehouses;
CREATE TRIGGER warehouses_guard_identity
  BEFORE UPDATE OF type OR DELETE ON "{SCHEMA}".warehouses
  FOR EACH ROW
  EXECUTE FUNCTION "{SCHEMA}".guard_warehouse_identity();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"{SCHEMA}".warehouses'::regclass
      AND conname = 'warehouses_central_active_check'
  ) THEN
    ALTER TABLE "{SCHEMA}".warehouses
      ADD CONSTRAINT warehouses_central_active_check
      CHECK (type <> 'CENTRAL' OR active = TRUE);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = '{SCHEMA}'
      AND table_name = 'product_stock'
      AND column_name = 'branch_id'
  ) THEN
    ALTER TABLE "{SCHEMA}".product_stock
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER,
      ALTER COLUMN branch_id DROP NOT NULL,
      ALTER COLUMN quantity TYPE NUMERIC(14,3) USING quantity::numeric;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".product_stock'::regclass
        AND conname = 'product_stock_warehouse_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".product_stock
        ADD CONSTRAINT product_stock_warehouse_id_fkey
        FOREIGN KEY (warehouse_id)
        REFERENCES "{SCHEMA}".warehouses(id)
        ON DELETE RESTRICT;
    END IF;

    ALTER TABLE "{SCHEMA}".product_stock
      DROP CONSTRAINT IF EXISTS product_stock_location_check;
    ALTER TABLE "{SCHEMA}".product_stock
      ADD CONSTRAINT product_stock_location_check
      CHECK (NUM_NONNULLS(branch_id, warehouse_id) <= 1) NOT VALID;
    ALTER TABLE "{SCHEMA}".product_stock
      VALIDATE CONSTRAINT product_stock_location_check;

    CREATE UNIQUE INDEX IF NOT EXISTS product_stock_warehouse_product_uq
      ON "{SCHEMA}".product_stock (warehouse_id, product_id)
      WHERE warehouse_id IS NOT NULL;
    EXECUTE format('DROP TRIGGER IF EXISTS product_stock_guard_warehouse ON %I.product_stock', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER product_stock_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.product_stock
       FOR EACH ROW
       EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".inventory_movements
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".inventory_movements'::regclass
        AND conname = 'inventory_movements_warehouse_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".inventory_movements
        ADD CONSTRAINT inventory_movements_warehouse_id_fkey
        FOREIGN KEY (warehouse_id)
        REFERENCES "{SCHEMA}".warehouses(id)
        ON DELETE RESTRICT;
    END IF;

    CREATE INDEX IF NOT EXISTS inventory_movements_warehouse_idx
      ON "{SCHEMA}".inventory_movements (warehouse_id)
      WHERE warehouse_id IS NOT NULL;
    EXECUTE format('DROP TRIGGER IF EXISTS inventory_movements_guard_warehouse ON %I.inventory_movements', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER inventory_movements_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.inventory_movements
       FOR EACH ROW
       EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_physical') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".inventory_physical
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".inventory_physical'::regclass
        AND conname = 'inventory_physical_warehouse_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".inventory_physical
        ADD CONSTRAINT inventory_physical_warehouse_id_fkey
        FOREIGN KEY (warehouse_id)
        REFERENCES "{SCHEMA}".warehouses(id)
        ON DELETE RESTRICT;
    END IF;

    CREATE INDEX IF NOT EXISTS inventory_physical_warehouse_idx
      ON "{SCHEMA}".inventory_physical (warehouse_id)
      WHERE warehouse_id IS NOT NULL;
    EXECUTE format('DROP TRIGGER IF EXISTS inventory_physical_guard_warehouse ON %I.inventory_physical', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER inventory_physical_guard_warehouse
       BEFORE INSERT OR UPDATE OF warehouse_id ON %I.inventory_physical
       FOR EACH ROW
       EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;

  IF to_regclass('"{SCHEMA}".purchase_receipts') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".purchase_receipts
      ADD COLUMN IF NOT EXISTS destination_warehouse_id INTEGER;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = '"{SCHEMA}".purchase_receipts'::regclass
        AND conname = 'purchase_receipts_destination_warehouse_id_fkey'
    ) THEN
      ALTER TABLE "{SCHEMA}".purchase_receipts
        ADD CONSTRAINT purchase_receipts_destination_warehouse_id_fkey
        FOREIGN KEY (destination_warehouse_id)
        REFERENCES "{SCHEMA}".warehouses(id)
        ON DELETE RESTRICT;
    END IF;

    CREATE INDEX IF NOT EXISTS purchase_receipts_destination_warehouse_idx
      ON "{SCHEMA}".purchase_receipts (destination_warehouse_id)
      WHERE destination_warehouse_id IS NOT NULL;
    EXECUTE format('DROP TRIGGER IF EXISTS purchase_receipts_guard_warehouse ON %I.purchase_receipts', '{SCHEMA}');
    EXECUTE format(
      'CREATE TRIGGER purchase_receipts_guard_warehouse
       BEFORE INSERT OR UPDATE OF destination_warehouse_id ON %I.purchase_receipts
       FOR EACH ROW
       EXECUTE FUNCTION %I.guard_central_receipt_warehouse()',
      '{SCHEMA}', '{SCHEMA}'
    );
  END IF;
END $$;
