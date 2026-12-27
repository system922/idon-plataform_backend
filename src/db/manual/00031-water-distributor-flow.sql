DO $$
DECLARE
  tenant_record RECORD;
  constraint_record RECORD;
BEGIN
  FOR tenant_record IN
    SELECT schema_name
    FROM public.businesses
    WHERE schema_name IS NOT NULL
      AND BTRIM(schema_name) <> ''
  LOOP
    IF to_regclass(format('%I.water_containers', tenant_record.schema_name)) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format(
      'ALTER TABLE %I.water_containers
         ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES %I.products(id) ON DELETE SET NULL',
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_distribution_routes (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT,
         branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT,
         status VARCHAR(20) NOT NULL DEFAULT ''open''
           CHECK (status IN (''open'', ''settled'', ''cancelled'')),
         opened_by UUID,
         opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         settled_at TIMESTAMPTZ,
         notes TEXT
       )',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_distribution_route_items (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         route_id UUID NOT NULL REFERENCES %I.water_distribution_routes(id) ON DELETE CASCADE,
         container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
         quantity_sent INTEGER NOT NULL CHECK (quantity_sent > 0),
         quantity_returned INTEGER NOT NULL DEFAULT 0 CHECK (quantity_returned >= 0),
         quantity_sold INTEGER NOT NULL DEFAULT 0 CHECK (quantity_sold >= 0),
         quantity_loaned INTEGER NOT NULL DEFAULT 0 CHECK (quantity_loaned >= 0),
         quantity_lost INTEGER NOT NULL DEFAULT 0 CHECK (quantity_lost >= 0),
         quantity_broken INTEGER NOT NULL DEFAULT 0 CHECK (quantity_broken >= 0),
         quantity_decommissioned INTEGER NOT NULL DEFAULT 0 CHECK (quantity_decommissioned >= 0),
         CHECK (quantity_returned + quantity_sold + quantity_loaned + quantity_lost
              + quantity_broken + quantity_decommissioned <= quantity_sent),
         UNIQUE (route_id, container_id)
       )',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'ALTER TABLE %I.water_container_movements
         ALTER COLUMN movement_type TYPE VARCHAR(30),
         ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL,
         ADD COLUMN IF NOT EXISTS route_id UUID REFERENCES %I.water_distribution_routes(id) ON DELETE SET NULL,
         ADD COLUMN IF NOT EXISTS reason VARCHAR(100),
         ADD COLUMN IF NOT EXISTS observation TEXT,
         ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12,2) NOT NULL DEFAULT 0',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    FOR constraint_record IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = format('%I.water_container_movements', tenant_record.schema_name)::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%movement_type%'
    LOOP
      EXECUTE format(
        'ALTER TABLE %I.water_container_movements DROP CONSTRAINT %I',
        tenant_record.schema_name,
        constraint_record.conname
      );
    END LOOP;

    EXECUTE format(
      'ALTER TABLE %I.water_container_movements
         ADD CONSTRAINT water_container_movements_type_check
         CHECK (movement_type IN (
           ''refill'', ''new'', ''return'', ''dispatch'', ''sold'',
           ''lost'', ''broken'', ''decommissioned'', ''stock_in''
         ))',
      tenant_record.schema_name
    );

    EXECUTE format(
      'ALTER TABLE %I.water_pos_sales
         ALTER COLUMN container_id DROP NOT NULL',
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_routes_customer_opened_idx
       ON %I.water_distribution_routes (customer_id, opened_at DESC)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_route_items_route_idx
       ON %I.water_distribution_route_items (route_id)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_movements_route_idx
       ON %I.water_container_movements (route_id, created_at DESC)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_movements_order_idx
       ON %I.water_container_movements (order_id)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.accounts_receivable (
         id SERIAL PRIMARY KEY,
         order_number VARCHAR(50),
         customer_id UUID,
         customer_name VARCHAR(255),
         amount NUMERIC(10,2) NOT NULL DEFAULT 0,
         paid_amount NUMERIC(10,2) DEFAULT 0,
         balance NUMERIC(10,2),
         issue_date DATE DEFAULT CURRENT_DATE,
         due_date DATE,
         status VARCHAR(20) DEFAULT ''pending'',
         description TEXT,
         notes TEXT,
         created_at TIMESTAMPTZ DEFAULT NOW(),
         updated_at TIMESTAMPTZ DEFAULT NOW(),
         source_type VARCHAR(40),
         source_id UUID
       )',
      tenant_record.schema_name
    );

    EXECUTE format(
      'ALTER TABLE %I.accounts_receivable
         ADD COLUMN IF NOT EXISTS source_type VARCHAR(40),
         ADD COLUMN IF NOT EXISTS source_id UUID',
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_accounts_receivable_source_idx
       ON %I.accounts_receivable (source_type, source_id)
       WHERE source_type IS NOT NULL AND source_id IS NOT NULL',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
  END LOOP;
END;
$$;
