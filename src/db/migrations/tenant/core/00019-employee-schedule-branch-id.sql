DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".employee_schedules') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".employee_schedules
    ADD COLUMN IF NOT EXISTS branch_id INTEGER;

  IF to_regclass('"{SCHEMA}".employee_branch_assignments') IS NOT NULL THEN
    WITH single_branch_employees AS (
      SELECT employee_id, MIN(branch_id) AS branch_id
      FROM "{SCHEMA}".employee_branch_assignments
      GROUP BY employee_id
      HAVING COUNT(*) = 1
    )
    UPDATE "{SCHEMA}".employee_schedules s
    SET branch_id = assignments.branch_id
    FROM single_branch_employees assignments
    WHERE s.employee_id = assignments.employee_id
      AND s.branch_id IS NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'employee_schedules_branch_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".employee_schedules')
  ) THEN
    ALTER TABLE "{SCHEMA}".employee_schedules
      ADD CONSTRAINT employee_schedules_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  CREATE INDEX IF NOT EXISTS employee_schedules_branch_date_idx
    ON "{SCHEMA}".employee_schedules (branch_id, schedule_date, shift_start);
END
$migration$;
