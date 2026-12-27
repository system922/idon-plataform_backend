DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".audit_logs') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".audit_logs
    ADD COLUMN IF NOT EXISTS branch_id INTEGER;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = to_regclass('"{SCHEMA}".audit_logs')
      AND conname = 'audit_logs_branch_id_fkey'
  ) THEN
    ALTER TABLE "{SCHEMA}".audit_logs
      ADD CONSTRAINT audit_logs_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  CREATE INDEX IF NOT EXISTS audit_logs_branch_created_at_idx
    ON "{SCHEMA}".audit_logs (branch_id, created_at DESC);
END
$migration$;
