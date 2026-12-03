CREATE TABLE IF NOT EXISTS "{SCHEMA}".receivable_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receivable_id INTEGER NOT NULL REFERENCES "{SCHEMA}".accounts_receivable(id) ON DELETE CASCADE,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_method VARCHAR(50) NOT NULL DEFAULT 'efectivo',
  reference_number VARCHAR(100),
  user_id UUID,
  notes TEXT,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_receivable_payments_receivable_id
  ON "{SCHEMA}".receivable_payments(receivable_id);
CREATE INDEX IF NOT EXISTS idx_receivable_payments_paid_at
  ON "{SCHEMA}".receivable_payments(paid_at DESC);

INSERT INTO "{SCHEMA}".receivable_payments
  (receivable_id, amount, payment_method, notes, paid_at, created_at)
SELECT ar.id, ar.paid_amount, 'legacy',
  'Pago histórico agregado durante migración',
  COALESCE(ar.updated_at, ar.created_at, NOW()), NOW()
FROM "{SCHEMA}".accounts_receivable ar
WHERE ar.paid_amount > 0
  AND NOT EXISTS (
    SELECT 1
    FROM "{SCHEMA}".receivable_payments rp
    WHERE rp.receivable_id = ar.id
  );
