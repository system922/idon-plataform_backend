DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".recipes') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".recipes
      ALTER COLUMN yield_qty TYPE NUMERIC(12,3) USING yield_qty::numeric,
      ALTER COLUMN total_cost TYPE NUMERIC(14,4) USING total_cost::numeric;
  END IF;

  IF to_regclass('"{SCHEMA}".raw_materials') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".raw_materials
      ALTER COLUMN unit_cost TYPE NUMERIC(14,4) USING unit_cost::numeric;
  END IF;

  IF to_regclass('"{SCHEMA}".recipe_ingredients') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".recipe_ingredients
      ALTER COLUMN unit_cost TYPE NUMERIC(14,4) USING unit_cost::numeric,
      ALTER COLUMN total_cost TYPE NUMERIC(14,4) USING total_cost::numeric;
  END IF;
END
$migration$;
