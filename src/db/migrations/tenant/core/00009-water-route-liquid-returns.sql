DO $migration$
DECLARE
  delivery_items regclass := to_regclass('"{SCHEMA}".water_distribution_delivery_items');
BEGIN
  IF delivery_items IS NULL THEN
    RETURN;
  END IF;

  EXECUTE format(
    'ALTER TABLE %s
       ADD COLUMN IF NOT EXISTS liquid_quantity_returned INTEGER NOT NULL DEFAULT 0',
    delivery_items
  );

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = delivery_items
      AND conname = 'water_distribution_delivery_items_liquid_returned_check'
  ) THEN
    EXECUTE format(
      'ALTER TABLE %s
         ADD CONSTRAINT water_distribution_delivery_items_liquid_returned_check
         CHECK (liquid_quantity_returned >= 0
                AND liquid_quantity_returned <= liquid_quantity)',
      delivery_items
    );
  END IF;
END
$migration$;
