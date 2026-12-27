DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".inventory_movements
      ALTER COLUMN unit_cost TYPE NUMERIC(14,4)
      USING unit_cost::numeric(14,4);
  END IF;
END
$migration$;
