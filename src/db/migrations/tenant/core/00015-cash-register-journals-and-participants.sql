DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".branches') IS NULL
     OR to_regclass('"{SCHEMA}".emission_points') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_sessions') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_openings') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_closing') IS NULL THEN
    RAISE EXCEPTION
      'Cash register journal migration requires branches, emission points, sessions, openings, and closings in schema {SCHEMA}';
  END IF;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_register_journals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id INTEGER NOT NULL REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
    journey_date DATE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    roster JSONB NOT NULL DEFAULT '[]'::jsonb,
    snapshot JSONB,
    idempotency_key VARCHAR(100),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    failed_at TIMESTAMPTZ,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (branch_id, journey_date)
  );

  CREATE UNIQUE INDEX IF NOT EXISTS cash_register_journals_idempotency_uq
    ON "{SCHEMA}".cash_register_journals (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_register_journal_participants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    journal_id UUID NOT NULL
      REFERENCES "{SCHEMA}".cash_register_journals(id) ON DELETE CASCADE,
    closing_id INTEGER
      REFERENCES "{SCHEMA}".cash_register_closing(id) ON DELETE SET NULL,
    session_id UUID
      REFERENCES "{SCHEMA}".cash_register_sessions(id) ON DELETE SET NULL,
    emission_point_id INTEGER
      REFERENCES "{SCHEMA}".emission_points(id) ON DELETE RESTRICT,
    opened_by UUID,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'closed', 'failed', 'excluded')),
    closing_snapshot JSONB,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (journal_id, emission_point_id)
  );

  CREATE INDEX IF NOT EXISTS cash_register_journal_participants_journal_idx
    ON "{SCHEMA}".cash_register_journal_participants (journal_id);
  CREATE INDEX IF NOT EXISTS cash_register_journal_participants_status_idx
    ON "{SCHEMA}".cash_register_journal_participants (status);
END
$migration$;
