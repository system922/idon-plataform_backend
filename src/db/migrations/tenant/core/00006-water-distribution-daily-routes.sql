DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".water_distribution_routes') IS NULL
     OR to_regclass('"{SCHEMA}".water_distribution_route_items') IS NULL
     OR to_regclass('"{SCHEMA}".water_containers') IS NULL
     OR to_regclass('"{SCHEMA}".warehouses') IS NULL
     OR to_regclass('"{SCHEMA}".products') IS NULL
     OR to_regclass('"{SCHEMA}".customers') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".water_distribution_routes
    ADD COLUMN IF NOT EXISTS route_date DATE;

  UPDATE "{SCHEMA}".water_distribution_routes
  SET route_date = (opened_at AT TIME ZONE 'America/Guayaquil')::date
  WHERE route_date IS NULL;

  ALTER TABLE "{SCHEMA}".water_distribution_routes
    ALTER COLUMN route_date SET DEFAULT ((NOW() AT TIME ZONE 'America/Guayaquil')::date),
    ALTER COLUMN route_date SET NOT NULL;

  CREATE INDEX IF NOT EXISTS water_routes_branch_date_idx
    ON "{SCHEMA}".water_distribution_routes (branch_id, route_date DESC);

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".water_distribution_route_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    route_id UUID NOT NULL
      REFERENCES "{SCHEMA}".water_distribution_routes(id) ON DELETE CASCADE,
    warehouse_id INTEGER NOT NULL
      REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT,
    delivery_type VARCHAR(20) NOT NULL
      CHECK (delivery_type IN ('full', 'refill', 'return')),
    idempotency_key VARCHAR(100) NOT NULL UNIQUE,
    notes TEXT,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".water_distribution_delivery_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_id UUID NOT NULL
      REFERENCES "{SCHEMA}".water_distribution_route_deliveries(id) ON DELETE CASCADE,
    product_id UUID REFERENCES "{SCHEMA}".products(id) ON DELETE RESTRICT,
    product_name VARCHAR(255),
    product_code VARCHAR(50),
    container_id INTEGER NOT NULL
      REFERENCES "{SCHEMA}".water_containers(id) ON DELETE RESTRICT,
    container_name VARCHAR(150) NOT NULL,
    liquid_quantity INTEGER NOT NULL DEFAULT 0 CHECK (liquid_quantity >= 0),
    container_issued INTEGER NOT NULL DEFAULT 0 CHECK (container_issued >= 0),
    container_returned INTEGER NOT NULL DEFAULT 0 CHECK (container_returned >= 0),
    unit_price NUMERIC(12,2) NOT NULL DEFAULT 0,
    tax_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
    unit_tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    line_total NUMERIC(12,2) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (liquid_quantity > 0 OR container_issued > 0 OR container_returned > 0)
  );

  CREATE INDEX IF NOT EXISTS water_route_deliveries_route_idx
    ON "{SCHEMA}".water_distribution_route_deliveries (route_id, created_at);
  CREATE INDEX IF NOT EXISTS water_delivery_items_delivery_idx
    ON "{SCHEMA}".water_distribution_delivery_items (delivery_id);

  IF to_regclass('"{SCHEMA}".water_pos_sales') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".water_pos_sales
      ADD COLUMN IF NOT EXISTS route_id UUID
        REFERENCES "{SCHEMA}".water_distribution_routes(id) ON DELETE SET NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS water_pos_sales_route_id_uq
      ON "{SCHEMA}".water_pos_sales (route_id)
      WHERE route_id IS NOT NULL;
  END IF;

  IF to_regclass('"{SCHEMA}".water_container_movements') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".water_container_movements
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER
        REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT;

    CREATE INDEX IF NOT EXISTS water_movements_warehouse_idx
      ON "{SCHEMA}".water_container_movements (warehouse_id, created_at DESC);
  END IF;
END
$migration$;
