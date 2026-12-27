CREATE TABLE IF NOT EXISTS "{SCHEMA}".print_consumers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  name VARCHAR(120) NOT NULL,
  branch_id INTEGER NOT NULL REFERENCES "{SCHEMA}".branches(id) ON DELETE RESTRICT,
  emission_point_ids INTEGER[] NOT NULL DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT print_consumers_active_consistency_check
    CHECK ((active = FALSE) = (revoked_at IS NOT NULL))
);

ALTER TABLE "{SCHEMA}".pos_orders
  ADD COLUMN IF NOT EXISTS print_attempt_id UUID;

CREATE TABLE IF NOT EXISTS "{SCHEMA}".print_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES "{SCHEMA}".pos_orders(id) ON DELETE CASCADE,
  consumer_id UUID NOT NULL REFERENCES "{SCHEMA}".print_consumers(id) ON DELETE RESTRICT,
  claim_token UUID NOT NULL,
  state VARCHAR(20) NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  claimed_at TIMESTAMPTZ,
  printing_started_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT print_attempts_state_check CHECK (state IN (
    'claimed', 'printing', 'printed', 'failed', 'retry_pending', 'ambiguous'
  )),
  CONSTRAINT print_attempts_attempt_number_check CHECK (attempt_number >= 1),
  CONSTRAINT print_attempts_claim_token_key UNIQUE (claim_token)
);

CREATE TABLE IF NOT EXISTS "{SCHEMA}".print_resolutions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES "{SCHEMA}".pos_orders(id) ON DELETE CASCADE,
  original_attempt_id UUID NOT NULL REFERENCES "{SCHEMA}".print_attempts(id) ON DELETE RESTRICT,
  resolved_by_user_id UUID NOT NULL,
  decision VARCHAR(20) NOT NULL,
  reason TEXT NOT NULL,
  new_attempt_id UUID REFERENCES "{SCHEMA}".print_attempts(id) ON DELETE RESTRICT,
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT print_resolutions_decision_check CHECK (decision IN ('confirmed_printed', 'authorized_reprint'))
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'pos_orders_print_attempt_id_fkey'
       AND conrelid = '{SCHEMA}.pos_orders'::regclass
  ) THEN
    ALTER TABLE "{SCHEMA}".pos_orders
      ADD CONSTRAINT pos_orders_print_attempt_id_fkey
      FOREIGN KEY (print_attempt_id)
      REFERENCES "{SCHEMA}".print_attempts(id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "{SCHEMA}_print_attempts_active_order_idx"
  ON "{SCHEMA}".print_attempts (order_id)
  WHERE state IN ('claimed', 'printing');

CREATE INDEX IF NOT EXISTS "{SCHEMA}_print_attempts_order_created_idx"
  ON "{SCHEMA}".print_attempts (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS "{SCHEMA}_print_attempts_consumer_idx"
  ON "{SCHEMA}".print_attempts (consumer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS "{SCHEMA}_print_consumers_user_active_idx"
  ON "{SCHEMA}".print_consumers (user_id, active);

CREATE INDEX IF NOT EXISTS "{SCHEMA}_print_resolutions_order_idx"
  ON "{SCHEMA}".print_resolutions (order_id, resolved_at DESC);
