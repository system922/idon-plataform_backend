DO $migration$
DECLARE
  v_expense_id_type TEXT;
  v_existing_expense_id_type TEXT;
BEGIN
  IF to_regclass('"{SCHEMA}".cash_register_sessions') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL
     OR to_regclass('"{SCHEMA}".emission_points') IS NULL
     OR to_regclass('"{SCHEMA}".users') IS NULL
     OR to_regclass('"{SCHEMA}".expenses') IS NULL
     OR to_regclass('"{SCHEMA}".incomes_extras') IS NULL
     OR to_regclass('"{SCHEMA}".audit_logs') IS NULL THEN
    RAISE EXCEPTION
      'Cash drawer movement migration requires cash register, user, expense, income, and audit tables in schema {SCHEMA}';
  END IF;

  ALTER TABLE "{SCHEMA}".expenses
    ADD COLUMN IF NOT EXISTS cash_session_id UUID,
    ADD COLUMN IF NOT EXISTS emission_point_id INTEGER;

  ALTER TABLE "{SCHEMA}".incomes_extras
    ADD COLUMN IF NOT EXISTS cash_session_id UUID,
    ADD COLUMN IF NOT EXISTS branch_id INTEGER,
    ADD COLUMN IF NOT EXISTS emission_point_id INTEGER;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'expenses_cash_session_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".expenses')
  ) THEN
    ALTER TABLE "{SCHEMA}".expenses
      ADD CONSTRAINT expenses_cash_session_id_fkey
      FOREIGN KEY (cash_session_id)
      REFERENCES "{SCHEMA}".cash_register_sessions(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'expenses_emission_point_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".expenses')
  ) THEN
    ALTER TABLE "{SCHEMA}".expenses
      ADD CONSTRAINT expenses_emission_point_id_fkey
      FOREIGN KEY (emission_point_id)
      REFERENCES "{SCHEMA}".emission_points(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'incomes_extras_cash_session_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".incomes_extras')
  ) THEN
    ALTER TABLE "{SCHEMA}".incomes_extras
      ADD CONSTRAINT incomes_extras_cash_session_id_fkey
      FOREIGN KEY (cash_session_id)
      REFERENCES "{SCHEMA}".cash_register_sessions(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'incomes_extras_branch_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".incomes_extras')
  ) THEN
    ALTER TABLE "{SCHEMA}".incomes_extras
      ADD CONSTRAINT incomes_extras_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'incomes_extras_emission_point_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".incomes_extras')
  ) THEN
    ALTER TABLE "{SCHEMA}".incomes_extras
      ADD CONSTRAINT incomes_extras_emission_point_id_fkey
      FOREIGN KEY (emission_point_id)
      REFERENCES "{SCHEMA}".emission_points(id)
      ON DELETE SET NULL;
  END IF;

  CREATE INDEX IF NOT EXISTS expenses_cash_session_id_idx
    ON "{SCHEMA}".expenses (cash_session_id);
  CREATE INDEX IF NOT EXISTS incomes_extras_cash_session_id_idx
    ON "{SCHEMA}".incomes_extras (cash_session_id);

  SELECT pg_catalog.format_type(att.atttypid, att.atttypmod)
    INTO v_expense_id_type
  FROM pg_catalog.pg_attribute AS att
  WHERE att.attrelid = to_regclass('"{SCHEMA}".expenses')
    AND att.attname = 'id'
    AND NOT att.attisdropped;

  IF v_expense_id_type IS NULL THEN
    RAISE EXCEPTION 'Could not determine expenses.id type for tenant schema {SCHEMA}';
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_drawer_movements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      cash_session_id UUID NOT NULL
        REFERENCES "{SCHEMA}".cash_register_sessions(id) ON DELETE RESTRICT,
      branch_id INTEGER NOT NULL
        REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
      emission_point_id INTEGER NOT NULL
        REFERENCES "{SCHEMA}".emission_points(id) ON DELETE RESTRICT,
      user_id UUID NOT NULL
        REFERENCES "{SCHEMA}".users(id) ON DELETE RESTRICT,
      authorization_id UUID,
      movement_type VARCHAR(30) NOT NULL
        CHECK (movement_type IN (''drawer_open'', ''withdrawal_pending'', ''withdrawal_cancelled'', ''expense'', ''income_extra'')),
      amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
      payment_method VARCHAR(20)
        CHECK (payment_method IS NULL OR payment_method IN (''cash'', ''card'', ''transfer'')),
      expense_id %s REFERENCES "{SCHEMA}".expenses(id) ON DELETE SET NULL,
      income_extra_id INTEGER REFERENCES "{SCHEMA}".incomes_extras(id) ON DELETE SET NULL,
      audit_log_id UUID REFERENCES "{SCHEMA}".audit_logs(id) ON DELETE SET NULL,
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (expense_id IS NULL OR income_extra_id IS NULL),
      CHECK (
        (movement_type IN (''drawer_open'', ''withdrawal_pending'', ''withdrawal_cancelled'') AND amount = 0)
        OR (movement_type = ''expense'' AND amount > 0 AND expense_id IS NOT NULL)
        OR (movement_type = ''income_extra'' AND amount > 0 AND income_extra_id IS NOT NULL)
      )
    )',
    v_expense_id_type);

  ALTER TABLE "{SCHEMA}".cash_drawer_movements
    ADD COLUMN IF NOT EXISTS authorization_id UUID;

  EXECUTE format(
    'ALTER TABLE "{SCHEMA}".cash_drawer_movements
       ADD COLUMN IF NOT EXISTS expense_id %s',
    v_expense_id_type);

  SELECT pg_catalog.format_type(att.atttypid, att.atttypmod)
    INTO v_existing_expense_id_type
  FROM pg_catalog.pg_attribute AS att
  WHERE att.attrelid = to_regclass('"{SCHEMA}".cash_drawer_movements')
    AND att.attname = 'expense_id'
    AND NOT att.attisdropped;

  IF v_existing_expense_id_type IS DISTINCT FROM v_expense_id_type THEN
    ALTER TABLE "{SCHEMA}".cash_drawer_movements
      DROP CONSTRAINT IF EXISTS cash_drawer_movements_expense_id_fkey;

    EXECUTE format(
      'ALTER TABLE "{SCHEMA}".cash_drawer_movements
         ALTER COLUMN expense_id TYPE %s
         USING expense_id::text::%s',
      v_expense_id_type,
      v_expense_id_type);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_drawer_movements_expense_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_drawer_movements')
      AND confrelid = to_regclass('"{SCHEMA}".expenses')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_drawer_movements
      ADD CONSTRAINT cash_drawer_movements_expense_id_fkey
      FOREIGN KEY (expense_id)
      REFERENCES "{SCHEMA}".expenses(id)
      ON DELETE SET NULL;
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS cash_drawer_movements_authorization_id_uq
    ON "{SCHEMA}".cash_drawer_movements (authorization_id)
    WHERE authorization_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS cash_drawer_movements_session_created_idx
    ON "{SCHEMA}".cash_drawer_movements (cash_session_id, created_at);
  CREATE INDEX IF NOT EXISTS cash_drawer_movements_user_created_idx
    ON "{SCHEMA}".cash_drawer_movements (user_id, created_at DESC);
END
$migration$;
