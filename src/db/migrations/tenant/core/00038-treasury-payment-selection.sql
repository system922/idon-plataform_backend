DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".purchase_receipts') IS NOT NULL
     AND to_regclass('"{SCHEMA}".accounts_payable') IS NOT NULL
     AND to_regclass('"{SCHEMA}".suppliers') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".purchase_receipts
      ADD COLUMN IF NOT EXISTS accounts_payable_id INTEGER;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conname = 'purchase_receipts_accounts_payable_id_fkey'
        AND conrelid = to_regclass('"{SCHEMA}".purchase_receipts')
    ) THEN
      ALTER TABLE "{SCHEMA}".purchase_receipts
        ADD CONSTRAINT purchase_receipts_accounts_payable_id_fkey
        FOREIGN KEY (accounts_payable_id)
        REFERENCES "{SCHEMA}".accounts_payable(id)
        ON DELETE SET NULL;
    END IF;

    UPDATE "{SCHEMA}".purchase_receipts pr
    SET accounts_payable_id = ap.id
    FROM "{SCHEMA}".accounts_payable ap
    JOIN "{SCHEMA}".suppliers s ON s.id = ap.supplier_id
    WHERE pr.accounts_payable_id IS NULL
      AND ap.supplier_id = pr.supplier_id
      AND ap.description = 'Recepción #' || pr.receipt_number || ' - ' || s.name;

    CREATE UNIQUE INDEX IF NOT EXISTS purchase_receipts_accounts_payable_uq
      ON "{SCHEMA}".purchase_receipts (accounts_payable_id)
      WHERE accounts_payable_id IS NOT NULL;
  END IF;

  IF to_regclass('"{SCHEMA}".accounts_payable_payments') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".accounts_payable_payments
      ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);

    CREATE UNIQUE INDEX IF NOT EXISTS accounts_payable_payments_idempotency_uq
      ON "{SCHEMA}".accounts_payable_payments (idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  END IF;
END
$migration$;
