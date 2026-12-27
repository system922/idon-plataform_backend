DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".expenses') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".expenses
    ADD COLUMN IF NOT EXISTS branch_id INTEGER;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'expenses_branch_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".expenses')
  ) THEN
    ALTER TABLE "{SCHEMA}".expenses
      ADD CONSTRAINT expenses_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  CREATE INDEX IF NOT EXISTS expenses_branch_id_date_idx
    ON "{SCHEMA}".expenses (branch_id, date);
END
$migration$;
