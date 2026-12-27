ALTER TABLE "{SCHEMA}".pos_orders
  ADD COLUMN IF NOT EXISTS print_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS print_consumer_id UUID,
  ADD COLUMN IF NOT EXISTS print_claim_token UUID,
  ADD COLUMN IF NOT EXISTS print_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS print_claim_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS print_printing_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS print_failed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS print_retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS print_last_error TEXT;

UPDATE "{SCHEMA}".pos_orders
   SET print_status = CASE WHEN printed THEN 'printed' ELSE 'pending' END
 WHERE print_status IS NULL
    OR (printed = TRUE AND print_status <> 'printed')
    OR (printed = FALSE AND print_status = 'printed');

ALTER TABLE "{SCHEMA}".pos_orders
  DROP CONSTRAINT IF EXISTS pos_orders_print_status_check,
  DROP CONSTRAINT IF EXISTS pos_orders_print_retry_count_check,
  DROP CONSTRAINT IF EXISTS pos_orders_print_consistency_check;

ALTER TABLE "{SCHEMA}".pos_orders
  ADD CONSTRAINT pos_orders_print_status_check
    CHECK (print_status IN (
      'pending',
      'claimed',
      'printing',
      'printed',
      'failed',
      'retry_pending',
      'ambiguous'
    )),
  ADD CONSTRAINT pos_orders_print_retry_count_check
    CHECK (print_retry_count >= 0),
  ADD CONSTRAINT pos_orders_print_consistency_check
    CHECK ((print_status = 'printed') = printed);

CREATE UNIQUE INDEX IF NOT EXISTS
  "{SCHEMA}_pos_orders_print_claim_token_idx"
  ON "{SCHEMA}".pos_orders (print_claim_token)
  WHERE print_claim_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS
  "{SCHEMA}_pos_orders_print_recovery_idx"
  ON "{SCHEMA}".pos_orders (
    print_status,
    print_claim_expires_at,
    branch_id,
    emission_point_id
  );
