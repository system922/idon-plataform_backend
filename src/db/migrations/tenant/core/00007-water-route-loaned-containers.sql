DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".water_distribution_route_items') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".water_distribution_route_items
    ADD COLUMN IF NOT EXISTS quantity_loaned INTEGER NOT NULL DEFAULT 0
      CHECK (quantity_loaned >= 0);

  ALTER TABLE "{SCHEMA}".water_distribution_route_items
    DROP CONSTRAINT IF EXISTS water_distribution_route_items_check;

  ALTER TABLE "{SCHEMA}".water_distribution_route_items
    ADD CONSTRAINT water_distribution_route_items_check
      CHECK (
        quantity_returned + quantity_sold + quantity_loaned + quantity_lost
          + quantity_broken + quantity_decommissioned <= quantity_sent
      );
END
$migration$;
