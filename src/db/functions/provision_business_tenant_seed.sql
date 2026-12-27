CREATE OR REPLACE FUNCTION public.provision_business_tenant_seed(
  p_business_id UUID,
  p_schema_name TEXT,
  p_creator_user_id UUID
) RETURNS TABLE(success BOOLEAN, message TEXT) AS $$
BEGIN
  IF p_schema_name IS NULL
     OR p_schema_name !~ '^tenant_[A-Za-z0-9_]{1,56}$'
  THEN
    RETURN QUERY SELECT FALSE, 'Invalid tenant schema name';
    RETURN;
  END IF;

  EXECUTE format('
    INSERT INTO %I.roles (name, description, permissions)
    SELECT r.name, r.description, r.permissions
    FROM (VALUES
      (''owner'', ''Acceso total al negocio'', ''[]''::jsonb),
      (''admin'', ''Gestión operativa'', ''[]''::jsonb),
      (''manager'', ''Gestión operativa'', ''[]''::jsonb),
      (''cashier'', ''POS y caja'', ''[]''::jsonb)
    ) r(name, description, permissions)
    ON CONFLICT (name) DO NOTHING',
    p_schema_name);

  EXECUTE format('
    INSERT INTO %I.branches (code, name, sri_establishment_code, active)
    VALUES (''MATRIZ'', ''MATRIZ'', ''001'', TRUE)
    ON CONFLICT (code) DO NOTHING',
    p_schema_name);

  EXECUTE format('
    INSERT INTO %I.emission_points
      (branch_id, code, description, sri_environment, is_default, active)
    SELECT b.id, ''001'', ''Punto de emisión 001'', ''1'', TRUE, TRUE
    FROM %I.branches b
    WHERE b.code = ''MATRIZ''
      AND NOT EXISTS (
        SELECT 1 FROM %I.emission_points ep
        WHERE ep.branch_id=b.id AND ep.code=''001''
      )',
    p_schema_name, p_schema_name, p_schema_name);

  EXECUTE format('
    INSERT INTO %I.warehouses
      (code, name, type, branch_id, description, active)
    SELECT ''CENTRAL'', ''Bodega Central'', ''CENTRAL'', NULL,
           ''Bodega central del negocio'', TRUE
    WHERE NOT EXISTS (
      SELECT 1 FROM %I.warehouses WHERE type=''CENTRAL''
    )',
    p_schema_name, p_schema_name);

  EXECUTE format('
    INSERT INTO %I.sri_sequences
      (emission_point_id, document_type, current_sequence)
    SELECT ep.id, d.document_type, 0
    FROM %I.emission_points ep
    CROSS JOIN (VALUES (''01''),(''04''),(''05''),(''06''),(''07'')) d(document_type)
    WHERE ep.code=''001''
    ON CONFLICT (emission_point_id, document_type) DO NOTHING',
    p_schema_name, p_schema_name);

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.schema_migrations (
      id SERIAL PRIMARY KEY,
      version VARCHAR(50) NOT NULL UNIQUE,
      module VARCHAR(100) NOT NULL,
      description TEXT,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )',
    p_schema_name);

  EXECUTE format('
    INSERT INTO %I.schema_migrations (version,module,description)
    VALUES
      (''core_00001-add-pos-order-inventory-processed-at'',''core'',''00001-add-pos-order-inventory-processed-at.sql''),
      (''core_00002-create-receivable-payments'',''core'',''00002-create-receivable-payments.sql''),
      (''einvoicing_00001-add-p12-base64'',''einvoicing'',''00001-add-p12-base64.sql'')
    ON CONFLICT (version) DO NOTHING',
    p_schema_name);

  EXECUTE format('
    INSERT INTO %I.users
      (id, email, password_hash, first_name, last_name, role_id, is_active)
    SELECT pu.id, pu.email, pu.password_hash, pu.first_name, pu.last_name,
           r.id, COALESCE(pu.is_active, TRUE)
    FROM public.users pu
    JOIN %I.roles r ON r.name=''owner''
    WHERE pu.id=$1
    ON CONFLICT (id) DO NOTHING',
    p_schema_name, p_schema_name)
    USING p_creator_user_id;

  EXECUTE format('
    INSERT INTO %I.user_branch_assignments (user_id, branch_id)
    SELECT $1, b.id
    FROM %I.branches b
    WHERE b.code=''MATRIZ''
    ON CONFLICT (user_id, branch_id) DO NOTHING',
    p_schema_name, p_schema_name)
    USING p_creator_user_id;

  EXECUTE '
    INSERT INTO public.business_users
      (business_id, user_id, role_id, is_owner, accepted_at, is_active)
    SELECT $1, $2, r.id, TRUE, NOW(), TRUE
    FROM public.roles r
    WHERE r.code=''owner''
    ON CONFLICT (business_id, user_id) DO NOTHING'
    USING p_business_id, p_creator_user_id;

  EXECUTE format('
    UPDATE %I.tenant_provisioning_manifest
       SET tables_created = (
         SELECT COUNT(*) FROM information_schema.tables
         WHERE table_schema=%L AND table_type=''BASE TABLE''
       ),
       table_count = (
         SELECT COUNT(*) FROM information_schema.tables
         WHERE table_schema=%L AND table_type=''BASE TABLE''
       )
     WHERE singleton=TRUE',
    p_schema_name, p_schema_name, p_schema_name);

  RETURN QUERY SELECT TRUE, 'Tenant seed provisioned';
END;
$$ LANGUAGE plpgsql;
