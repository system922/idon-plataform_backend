DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".customer_credit_vouchers') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".customer_credit_vouchers
    ADD COLUMN IF NOT EXISTS code_version INTEGER NOT NULL DEFAULT 0;
END
$migration$;
