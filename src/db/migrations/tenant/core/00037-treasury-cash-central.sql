DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".branches') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_journals') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_sessions') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_closing') IS NULL THEN
    RAISE EXCEPTION
      'Treasury migration requires branches and core cash-register tables in schema {SCHEMA}';
  END IF;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_central_boxes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    scope_type VARCHAR(16) NOT NULL,
    code VARCHAR(30) NOT NULL,
    name VARCHAR(150) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    opening_date DATE,
    opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT cash_central_boxes_scope_check
      CHECK (scope_type IN ('branch', 'business')),
    CONSTRAINT cash_central_boxes_scope_branch_check
      CHECK (
        (scope_type = 'branch' AND branch_id IS NOT NULL)
        OR (scope_type = 'business' AND branch_id IS NULL)
      ),
    CONSTRAINT cash_central_boxes_opening_balance_check
      CHECK (opening_balance >= 0)
  );

  CREATE UNIQUE INDEX IF NOT EXISTS cash_central_boxes_branch_code_uq
    ON "{SCHEMA}".cash_central_boxes (branch_id, code);

  CREATE UNIQUE INDEX IF NOT EXISTS cash_central_boxes_business_only_uq
    ON "{SCHEMA}".cash_central_boxes (scope_type)
    WHERE scope_type = 'business';

  CREATE INDEX IF NOT EXISTS cash_central_boxes_active_branch_idx
    ON "{SCHEMA}".cash_central_boxes (is_active, branch_id);

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_central_movements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    box_id UUID NOT NULL REFERENCES "{SCHEMA}".cash_central_boxes(id) ON DELETE RESTRICT,
    branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    direction VARCHAR(10) NOT NULL,
    payment_method VARCHAR(20) NOT NULL,
    amount NUMERIC(14,2) NOT NULL,
    movement_type VARCHAR(40) NOT NULL,
    withdrawal_subtype VARCHAR(40),
    status VARCHAR(20) NOT NULL DEFAULT 'posted',
    source_type VARCHAR(60) NOT NULL,
    source_id VARCHAR(100),
    reference_number VARCHAR(100),
    journey_id UUID,
    session_id UUID,
    closing_id INTEGER,
    receivable_id INTEGER,
    purchase_receipt_id UUID,
    expense_id INTEGER,
    transfer_id UUID,
    user_id UUID,
    notes TEXT,
    idempotency_key VARCHAR(100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    voided_at TIMESTAMPTZ,
    voided_by UUID,
    CONSTRAINT cash_central_movements_direction_check
      CHECK (direction IN ('in', 'out')),
    CONSTRAINT cash_central_movements_method_check
      CHECK (payment_method IN ('cash', 'card', 'transfer', 'other')),
    CONSTRAINT cash_central_movements_amount_check
      CHECK (amount > 0),
    CONSTRAINT cash_central_movements_status_check
      CHECK (status IN ('posted', 'voided', 'pending')),
    CONSTRAINT cash_central_movements_withdrawal_subtype_check
      CHECK (
        withdrawal_subtype IS NULL
        OR withdrawal_subtype IN ('owner_withdrawal', 'bank_deposit')
      )
  );

  CREATE UNIQUE INDEX IF NOT EXISTS cash_central_movements_idempotency_uq
    ON "{SCHEMA}".cash_central_movements (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

  CREATE UNIQUE INDEX IF NOT EXISTS cash_central_closing_method_uq
    ON "{SCHEMA}".cash_central_movements (closing_id, payment_method)
    WHERE closing_id IS NOT NULL
      AND movement_type = 'journey_close';

  CREATE INDEX IF NOT EXISTS cash_central_movements_box_created_idx
    ON "{SCHEMA}".cash_central_movements (box_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS cash_central_movements_branch_method_idx
    ON "{SCHEMA}".cash_central_movements (branch_id, payment_method, created_at DESC);

  CREATE INDEX IF NOT EXISTS cash_central_movements_source_idx
    ON "{SCHEMA}".cash_central_movements (source_type, source_id);

  CREATE INDEX IF NOT EXISTS cash_central_movements_journey_session_idx
    ON "{SCHEMA}".cash_central_movements (journey_id, session_id);

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_central_transfers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_box_id UUID NOT NULL REFERENCES "{SCHEMA}".cash_central_boxes(id) ON DELETE RESTRICT,
    destination_box_id UUID NOT NULL REFERENCES "{SCHEMA}".cash_central_boxes(id) ON DELETE RESTRICT,
    source_branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    destination_branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    payment_method VARCHAR(20) NOT NULL,
    amount NUMERIC(14,2) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'draft',
    reference_number VARCHAR(100),
    user_id UUID,
    source_movement_id UUID,
    destination_movement_id UUID,
    idempotency_key VARCHAR(100),
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT cash_central_transfers_boxes_check
      CHECK (source_box_id <> destination_box_id),
    CONSTRAINT cash_central_transfers_method_check
      CHECK (payment_method IN ('cash', 'card', 'transfer', 'other')),
    CONSTRAINT cash_central_transfers_amount_check
      CHECK (amount > 0),
    CONSTRAINT cash_central_transfers_status_check
      CHECK (status IN ('draft', 'completed', 'voided'))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS cash_central_transfers_idempotency_uq
    ON "{SCHEMA}".cash_central_transfers (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_central_reconciliations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    box_id UUID NOT NULL REFERENCES "{SCHEMA}".cash_central_boxes(id) ON DELETE RESTRICT,
    branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    scope_type VARCHAR(16) NOT NULL,
    period_from TIMESTAMPTZ NOT NULL,
    period_to TIMESTAMPTZ NOT NULL,
    opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
    expected_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
    counted_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
    difference NUMERIC(14,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'draft',
    notes TEXT,
    confirmed_by UUID,
    confirmed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT cash_central_reconciliations_scope_check
      CHECK (scope_type IN ('journey', 'daily', 'period', 'closing')),
    CONSTRAINT cash_central_reconciliations_status_check
      CHECK (status IN ('draft', 'confirmed', 'adjusted'))
  );

  CREATE INDEX IF NOT EXISTS cash_central_reconciliations_box_period_idx
    ON "{SCHEMA}".cash_central_reconciliations (box_id, period_from, period_to);

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_central_reconciliation_methods (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reconciliation_id UUID NOT NULL REFERENCES "{SCHEMA}".cash_central_reconciliations(id) ON DELETE CASCADE,
    payment_method VARCHAR(20) NOT NULL,
    opening_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    expected_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    counted_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    difference NUMERIC(14,2) NOT NULL DEFAULT 0,
    UNIQUE (reconciliation_id, payment_method),
    CONSTRAINT cash_central_reconciliation_methods_method_check
      CHECK (payment_method IN ('cash', 'card', 'transfer', 'other'))
  );

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_central_reconciliation_adjustments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reconciliation_id UUID NOT NULL
      REFERENCES "{SCHEMA}".cash_central_reconciliations(id) ON DELETE RESTRICT,
    changed_by UUID NOT NULL,
    changed_by_label TEXT NOT NULL,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reason TEXT NOT NULL CHECK (BTRIM(reason) <> ''),
    previous_values JSONB NOT NULL,
    new_values JSONB NOT NULL,
    closed_activity JSONB NOT NULL DEFAULT '{}'::jsonb
  );

  CREATE INDEX IF NOT EXISTS cash_central_reconciliation_adjustments_history_idx
    ON "{SCHEMA}".cash_central_reconciliation_adjustments
      (reconciliation_id, changed_at DESC);

  IF to_regclass('"{SCHEMA}".expenses') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".expenses
      ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20),
      ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
      ADD COLUMN IF NOT EXISTS central_movement_id UUID,
      ADD COLUMN IF NOT EXISTS reference_type VARCHAR(40),
      ADD COLUMN IF NOT EXISTS reference_id VARCHAR(100);
  END IF;

  IF to_regclass('"{SCHEMA}".purchase_receipts') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".purchase_receipts
      ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
      ADD COLUMN IF NOT EXISTS central_movement_id UUID;
  END IF;

  IF to_regclass('"{SCHEMA}".accounts_payable_payments') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".accounts_payable_payments
      ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
      ADD COLUMN IF NOT EXISTS central_movement_id UUID,
      ADD COLUMN IF NOT EXISTS branch_id INTEGER;
  END IF;

  IF to_regclass('"{SCHEMA}".receivable_payments') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".receivable_payments
      ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
      ADD COLUMN IF NOT EXISTS central_movement_id UUID,
      ADD COLUMN IF NOT EXISTS branch_id INTEGER;
  END IF;

  IF to_regclass('"{SCHEMA}".pos_payments') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".pos_payments
      ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
      ADD COLUMN IF NOT EXISTS central_movement_id UUID;
  END IF;

  IF to_regclass('"{SCHEMA}".cash_register_closing') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".cash_register_closing
      ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
      ADD COLUMN IF NOT EXISTS central_posted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS central_post_status VARCHAR(20),
      ADD COLUMN IF NOT EXISTS central_consolidation_movement_ids JSONB;
  END IF;

  IF to_regclass('"{SCHEMA}".accounts_receivable') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".accounts_receivable
      ADD COLUMN IF NOT EXISTS central_movement_id UUID;
  END IF;

  IF to_regclass('"{SCHEMA}".accounts_payable') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".accounts_payable
      ADD COLUMN IF NOT EXISTS central_movement_id UUID;
  END IF;

  IF to_regclass('"{SCHEMA}".expenses') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS expenses_treasury_idx
      ON "{SCHEMA}".expenses (branch_id, payment_method, date);
  END IF;

  IF to_regclass('"{SCHEMA}".receivable_payments') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS receivable_payments_treasury_idx
      ON "{SCHEMA}".receivable_payments (branch_id, payment_method, paid_at DESC);
  END IF;

  IF to_regclass('"{SCHEMA}".accounts_payable_payments') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS accounts_payable_payments_treasury_idx
      ON "{SCHEMA}".accounts_payable_payments (branch_id, payment_method, payment_date DESC);
  END IF;

  IF to_regclass('"{SCHEMA}".pos_payments') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS pos_payments_treasury_idx
      ON "{SCHEMA}".pos_payments (payment_method, paid_at DESC);
  END IF;
END
$migration$;
