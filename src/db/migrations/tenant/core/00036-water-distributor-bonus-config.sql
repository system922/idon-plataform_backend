DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".water_distributor_bonus_settings') IS NULL
     OR to_regclass('"{SCHEMA}".water_distributor_bonus_ledger') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".water_distributor_bonus_settings
    ADD COLUMN IF NOT EXISTS threshold_units INTEGER NOT NULL DEFAULT 100,
    ADD COLUMN IF NOT EXISTS reward_quantity INTEGER NOT NULL DEFAULT 10,
    ADD COLUMN IF NOT EXISTS reward_products JSONB NOT NULL DEFAULT '[]'::jsonb;

  ALTER TABLE "{SCHEMA}".water_distributor_bonus_settings
    DROP CONSTRAINT IF EXISTS water_distributor_bonus_settings_threshold_check,
    DROP CONSTRAINT IF EXISTS water_distributor_bonus_settings_reward_check;

  ALTER TABLE "{SCHEMA}".water_distributor_bonus_settings
    ADD CONSTRAINT water_distributor_bonus_settings_threshold_check
      CHECK (threshold_units > 0),
    ADD CONSTRAINT water_distributor_bonus_settings_reward_check
      CHECK (reward_quantity > 0);

  ALTER TABLE "{SCHEMA}".water_distributor_bonus_ledger
    ADD COLUMN IF NOT EXISTS reward_items JSONB NOT NULL DEFAULT '[]'::jsonb;

  ALTER TABLE "{SCHEMA}".water_distributor_bonus_ledger
    DROP CONSTRAINT IF EXISTS water_distributor_bonus_ledger_check;

  ALTER TABLE "{SCHEMA}".water_distributor_bonus_ledger
    ADD CONSTRAINT water_distributor_bonus_ledger_check CHECK (
      (entry_type = 'accrual'
        AND route_id IS NOT NULL
        AND eligible_units > 0
        AND bonus_quantity = 0
        AND product_id IS NULL
        AND warehouse_id IS NULL
        AND idempotency_key IS NULL)
      OR
      (entry_type = 'redemption'
        AND route_id IS NULL
        AND eligible_units < 0
        AND bonus_quantity > 0
        AND product_id IS NOT NULL
        AND warehouse_id IS NOT NULL
        AND idempotency_key IS NOT NULL)
    );
END
$migration$;
