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
    EXECUTE format(
      'ALTER TABLE IF EXISTS %I.emission_points
       ADD COLUMN IF NOT EXISTS sri_environment VARCHAR(2) NOT NULL DEFAULT %L',
      tenant_record.schema_name,
      '1'
    );
  END LOOP;
END;
$$;
