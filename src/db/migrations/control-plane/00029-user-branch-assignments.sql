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
    IF to_regclass(format('%I.%I', tenant_record.schema_name, 'users')) IS NOT NULL
       AND to_regclass(format('%I.%I', tenant_record.schema_name, 'branches')) IS NOT NULL THEN
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS %I.user_branch_assignments (
           user_id UUID NOT NULL REFERENCES %I.users(id) ON DELETE CASCADE,
           branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
           PRIMARY KEY (user_id, branch_id)
         )',
        tenant_record.schema_name,
        tenant_record.schema_name,
        tenant_record.schema_name
      );

      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I_user_branch_assignments_branch_idx
         ON %I.user_branch_assignments (branch_id)',
        tenant_record.schema_name,
        tenant_record.schema_name
      );
    END IF;
  END LOOP;
END;
$$;
