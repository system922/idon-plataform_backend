DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".water_distribution_routes') IS NULL
     AND to_regclass('"{SCHEMA}".water_distribution_route_deliveries') IS NULL
     AND to_regclass('"{SCHEMA}".water_distribution_delivery_items') IS NULL THEN
    RETURN;
  END IF;

  IF to_regclass('"{SCHEMA}".water_distribution_routes') IS NULL
     OR to_regclass('"{SCHEMA}".water_distribution_route_deliveries') IS NULL
     OR to_regclass('"{SCHEMA}".water_distribution_delivery_items') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL
     OR to_regclass('"{SCHEMA}".customers') IS NULL
     OR to_regclass('"{SCHEMA}".products') IS NULL
     OR to_regclass('"{SCHEMA}".warehouses') IS NULL THEN
    RAISE EXCEPTION
      'Cannot create distributor bonuses: required water distribution tables are missing in schema {SCHEMA}';
  END IF;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".water_distributor_bonus_settings (
    branch_id INTEGER PRIMARY KEY
      REFERENCES "{SCHEMA}".branches(id) ON DELETE CASCADE,
    bonus_product_id UUID
      REFERENCES "{SCHEMA}".products(id) ON DELETE RESTRICT,
    threshold_units INTEGER NOT NULL DEFAULT 100
      CHECK (threshold_units > 0),
    reward_quantity INTEGER NOT NULL DEFAULT 10
      CHECK (reward_quantity > 0),
    reward_products JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_by UUID,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".water_distributor_bonus_ledger (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id INTEGER NOT NULL
      REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL
      REFERENCES "{SCHEMA}".customers(id) ON DELETE RESTRICT,
    route_id UUID
      REFERENCES "{SCHEMA}".water_distribution_routes(id) ON DELETE RESTRICT,
    entry_type VARCHAR(16) NOT NULL
      CHECK (entry_type IN ('accrual', 'redemption')),
    eligible_units INTEGER NOT NULL,
    bonus_quantity INTEGER NOT NULL DEFAULT 0 CHECK (bonus_quantity >= 0),
    product_id UUID
      REFERENCES "{SCHEMA}".products(id) ON DELETE RESTRICT,
    warehouse_id INTEGER
      REFERENCES "{SCHEMA}".warehouses(id) ON DELETE RESTRICT,
    idempotency_key VARCHAR(100),
    reward_items JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
      (entry_type = 'accrual'
        AND route_id IS NOT NULL
        AND eligible_units > 0
        AND bonus_quantity = 0
        AND product_id IS NULL
        AND warehouse_id IS NULL
        AND idempotency_key IS NULL)
      OR
      (entry_type = 'redemption'
        AND route_id IS NULL
        AND eligible_units < 0
        AND bonus_quantity > 0
        AND product_id IS NOT NULL
        AND warehouse_id IS NOT NULL
        AND idempotency_key IS NOT NULL)
    )
  );

  CREATE UNIQUE INDEX IF NOT EXISTS water_bonus_ledger_route_accrual_uq
    ON "{SCHEMA}".water_distributor_bonus_ledger (route_id)
    WHERE entry_type = 'accrual';
  CREATE UNIQUE INDEX IF NOT EXISTS water_bonus_ledger_idempotency_uq
    ON "{SCHEMA}".water_distributor_bonus_ledger (branch_id, idempotency_key)
    WHERE entry_type = 'redemption' AND idempotency_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS water_bonus_ledger_customer_idx
    ON "{SCHEMA}".water_distributor_bonus_ledger (branch_id, customer_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS water_bonus_ledger_date_idx
    ON "{SCHEMA}".water_distributor_bonus_ledger (branch_id, created_at DESC);
END
$migration$;
