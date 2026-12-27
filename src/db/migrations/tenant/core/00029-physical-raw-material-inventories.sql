DO $migration$
DECLARE
  v_schema TEXT := '{SCHEMA}';
BEGIN
  IF to_regclass(format('%I.%I', v_schema, 'inventory_physical')) IS NULL
     OR to_regclass(format('%I.%I', v_schema, 'raw_materials')) IS NULL THEN
    RAISE NOTICE 'Physical inventory or raw-material tables are not provisioned in %, skipping migration', v_schema;
    RETURN;
  END IF;

  EXECUTE format(
    'ALTER TABLE %I.inventory_physical
     ADD COLUMN IF NOT EXISTS inventory_type VARCHAR(20) NOT NULL DEFAULT ''product''',
    v_schema
  );

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = to_regclass(format('%I.%I', v_schema, 'inventory_physical'))
      AND conname = 'inventory_physical_inventory_type_check'
  ) THEN
    EXECUTE format(
      'ALTER TABLE %I.inventory_physical
       ADD CONSTRAINT inventory_physical_inventory_type_check
       CHECK (inventory_type IN (''product'', ''raw_material''))',
      v_schema
    );
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I.inventory_physical_raw_material_items (
       id BIGSERIAL PRIMARY KEY,
       inventory_id INTEGER NOT NULL REFERENCES %I.inventory_physical(id) ON DELETE CASCADE,
       raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
       material_name VARCHAR(255) NOT NULL,
       material_code VARCHAR(50),
       unit VARCHAR(30) NOT NULL,
       system_stock NUMERIC(14,3) NOT NULL,
       counted_stock NUMERIC(14,3),
       difference NUMERIC(14,3),
       status VARCHAR(20) NOT NULL DEFAULT ''pending'',
       updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
       UNIQUE (inventory_id, raw_material_id)
     )',
    v_schema, v_schema, v_schema
  );
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS inventory_physical_raw_material_items_inventory_idx
     ON %I.inventory_physical_raw_material_items (inventory_id)',
    v_schema
  );
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS inventory_physical_raw_material_items_material_idx
     ON %I.inventory_physical_raw_material_items (raw_material_id)',
    v_schema
  );
END;
$migration$;
