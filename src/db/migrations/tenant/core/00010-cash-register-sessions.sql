CREATE TABLE IF NOT EXISTS "{SCHEMA}".cash_register_sessions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id         INTEGER NOT NULL REFERENCES "{SCHEMA}".branches(id) ON DELETE CASCADE,
  emission_point_id INTEGER NOT NULL REFERENCES "{SCHEMA}".emission_points(id) ON DELETE RESTRICT,
  opened_by         UUID NOT NULL,
  status            VARCHAR(20) NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'closed')),
  opening_amount    NUMERIC(14,2) NOT NULL DEFAULT 0,
  opening_note      TEXT,
  opened_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at         TIMESTAMPTZ,
  closing_amount    NUMERIC(14,2),
  closing_note      TEXT
);

CREATE INDEX IF NOT EXISTS cash_register_sessions_open_user_idx
  ON "{SCHEMA}".cash_register_sessions (branch_id, opened_by, opened_at DESC)
  WHERE status = 'open';
