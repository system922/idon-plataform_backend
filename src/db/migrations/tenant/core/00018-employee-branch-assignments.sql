DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".employees') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL THEN
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".employee_branch_assignments (
    employee_id UUID NOT NULL
      REFERENCES "{SCHEMA}".employees(id) ON DELETE CASCADE,
    branch_id INTEGER NOT NULL
      REFERENCES "{SCHEMA}".branches(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (employee_id, branch_id)
  );

  CREATE INDEX IF NOT EXISTS employee_branch_assignments_branch_idx
    ON "{SCHEMA}".employee_branch_assignments (branch_id);

  IF to_regclass('"{SCHEMA}".user_branch_assignments') IS NOT NULL THEN
    INSERT INTO "{SCHEMA}".employee_branch_assignments (employee_id, branch_id)
    SELECT e.id, uba.branch_id
    FROM "{SCHEMA}".employees e
    JOIN "{SCHEMA}".user_branch_assignments uba ON uba.user_id = e.user_id
    WHERE e.user_id IS NOT NULL
    ON CONFLICT (employee_id, branch_id) DO NOTHING;
  END IF;
END
$migration$;
