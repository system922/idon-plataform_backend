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
    IF to_regclass(format('%I.%I', tenant_record.schema_name, 'pos_orders')) IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE %I.pos_orders
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER',
        tenant_record.schema_name
      );

      IF to_regclass(format('%I.%I', tenant_record.schema_name, 'branches')) IS NOT NULL
         AND to_regclass(format('%I.%I', tenant_record.schema_name, 'emission_points')) IS NOT NULL THEN
        EXECUTE format(
          'UPDATE %I.pos_orders o
           SET branch_id = default_branch.id,
               emission_point_id = default_point.id
           FROM LATERAL (
             SELECT id
             FROM %I.branches
             WHERE active = TRUE
             ORDER BY id
             LIMIT 1
           ) default_branch
           CROSS JOIN LATERAL (
             SELECT id
             FROM %I.emission_points
             WHERE branch_id = default_branch.id
               AND active = TRUE
             ORDER BY is_default DESC, id
             LIMIT 1
           ) default_point
           WHERE o.branch_id IS NULL
             AND o.emission_point_id IS NULL',
          tenant_record.schema_name,
          tenant_record.schema_name,
          tenant_record.schema_name
        );
      END IF;

      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I_pos_orders_branch_idx
         ON %I.pos_orders (branch_id)',
        tenant_record.schema_name,
        tenant_record.schema_name
      );

      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I_pos_orders_emission_point_idx
         ON %I.pos_orders (emission_point_id)',
        tenant_record.schema_name,
        tenant_record.schema_name
      );
    END IF;
  END LOOP;
END;
$$;
