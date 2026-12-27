DO $$
DECLARE
  tenant_record RECORD;
BEGIN
  FOR tenant_record IN
    SELECT schema_name
    FROM public.businesses
    WHERE schema_name IS NOT NULL
      AND BTRIM(schema_name) <> ''
  LOOP
    IF to_regclass(format('%I.%I', tenant_record.schema_name, 'products')) IS NOT NULL
       AND to_regclass(format('%I.%I', tenant_record.schema_name, 'customers')) IS NOT NULL
       AND to_regclass(format('%I.%I', tenant_record.schema_name, 'pos_orders')) IS NOT NULL
       AND to_regclass(format('%I.%I', tenant_record.schema_name, 'branches')) IS NOT NULL
       AND to_regclass(format('%I.%I', tenant_record.schema_name, 'emission_points')) IS NOT NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_containers (
         id SERIAL PRIMARY KEY,
         name VARCHAR(150) NOT NULL,
         sku VARCHAR(100) NOT NULL UNIQUE,
         guarantee_price NUMERIC(12,2) NOT NULL DEFAULT 0,
         active BOOLEAN NOT NULL DEFAULT TRUE,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )',
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_distribution_settings (
         id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
         default_product_id UUID REFERENCES %I.products(id) ON DELETE SET NULL,
         default_container_id INTEGER REFERENCES %I.water_containers(id) ON DELETE SET NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'INSERT INTO %I.water_distribution_settings (id)
       VALUES (1)
       ON CONFLICT (id) DO NOTHING',
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_customer_balances (
         customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE,
         container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
         quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
         guarantee_balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (guarantee_balance >= 0),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (customer_id, container_id)
       )',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_pos_sales (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         order_id UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL,
         customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT,
         created_by UUID,
         branch_id INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
         emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
         product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE RESTRICT,
         container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
         cart JSONB NOT NULL DEFAULT ''[]''::jsonb,
         total NUMERIC(12,2) NOT NULL DEFAULT 0,
         status VARCHAR(20) NOT NULL DEFAULT ''paid'',
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I.water_container_movements (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         sale_id UUID REFERENCES %I.water_pos_sales(id) ON DELETE SET NULL,
         customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE,
         container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
         movement_type VARCHAR(20) NOT NULL CHECK (movement_type IN (''refill'', ''new'', ''return'')),
         quantity INTEGER NOT NULL CHECK (quantity > 0),
         guarantee_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
         created_by UUID,
         branch_id INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )',
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name,
      tenant_record.schema_name
    );

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_customer_balances_customer_idx
       ON %I.water_customer_balances (customer_id)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_pos_sales_customer_idx
       ON %I.water_pos_sales (customer_id, created_at DESC)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_container_movements_customer_idx
       ON %I.water_container_movements (customer_id, created_at DESC)',
      tenant_record.schema_name,
      tenant_record.schema_name
    );
    END IF;
  END LOOP;
END;
$$;
