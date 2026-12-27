DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".pos_payments') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".pos_payments
    ADD COLUMN IF NOT EXISTS session_id UUID;

  CREATE INDEX IF NOT EXISTS pos_payments_session_id_idx
    ON "{SCHEMA}".pos_payments (session_id);

  IF to_regclass('"{SCHEMA}".cash_register_sessions') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_constraint
       WHERE conname = 'pos_payments_session_id_fkey'
         AND conrelid = to_regclass('"{SCHEMA}".pos_payments')
     ) THEN
    ALTER TABLE "{SCHEMA}".pos_payments
      ADD CONSTRAINT pos_payments_session_id_fkey
      FOREIGN KEY (session_id)
      REFERENCES "{SCHEMA}".cash_register_sessions(id)
      ON DELETE SET NULL;
  END IF;
END
$migration$;
