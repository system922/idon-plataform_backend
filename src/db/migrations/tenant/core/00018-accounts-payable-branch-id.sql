DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".accounts_payable') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".accounts_payable
    ADD COLUMN IF NOT EXISTS branch_id INTEGER;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'accounts_payable_branch_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".accounts_payable')
  ) THEN
    ALTER TABLE "{SCHEMA}".accounts_payable
      ADD CONSTRAINT accounts_payable_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  CREATE INDEX IF NOT EXISTS accounts_payable_branch_due_date_idx
    ON "{SCHEMA}".accounts_payable (branch_id, due_date);
END
$migration$;
