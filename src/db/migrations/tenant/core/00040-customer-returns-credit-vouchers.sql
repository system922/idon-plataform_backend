DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".credit_notes') IS NULL
     OR to_regclass('"{SCHEMA}".einvoices') IS NULL THEN
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".customer_returns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    credit_note_id INTEGER NOT NULL
      REFERENCES "{SCHEMA}".credit_notes(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL
      REFERENCES "{SCHEMA}".einvoices(id) ON DELETE RESTRICT,
    customer_id UUID REFERENCES "{SCHEMA}".customers(id) ON DELETE SET NULL,
    customer_document_number VARCHAR(50) NOT NULL,
    customer_name VARCHAR(255),
    branch_id INTEGER REFERENCES "{SCHEMA}".branches(id) ON DELETE SET NULL,
    warehouse_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    total NUMERIC(12,2) NOT NULL CHECK (total > 0),
    status VARCHAR(20) NOT NULL DEFAULT 'completed'
      CHECK (status IN ('completed')),
    idempotency_key VARCHAR(100) NOT NULL UNIQUE,
    request_hash CHAR(64) NOT NULL,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS customer_returns_credit_note_idx
    ON "{SCHEMA}".customer_returns (credit_note_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS customer_returns_invoice_idx
    ON "{SCHEMA}".customer_returns (invoice_id);

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".customer_return_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_return_id UUID NOT NULL
      REFERENCES "{SCHEMA}".customer_returns(id) ON DELETE RESTRICT,
    credit_note_item_index INTEGER NOT NULL CHECK (credit_note_item_index >= 0),
    source_index INTEGER NOT NULL CHECK (source_index >= 0),
    product_id UUID,
    description VARCHAR(500) NOT NULL,
    quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
    classification VARCHAR(30) NOT NULL
      CHECK (classification IN (
        'apto_venta', 'cuarentena', 'dañada_no_apta', 'rechazada', 'desecho'
      )),
    credit_amount NUMERIC(12,2) NOT NULL CHECK (credit_amount > 0),
    inventory_movement_id INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (customer_return_id, credit_note_item_index)
  );

  CREATE INDEX IF NOT EXISTS customer_return_items_product_idx
    ON "{SCHEMA}".customer_return_items (product_id);

  IF to_regclass('"{SCHEMA}".warehouses') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conname = 'customer_returns_warehouse_id_fkey'
         AND conrelid = to_regclass('"{SCHEMA}".customer_returns')
     ) THEN
    ALTER TABLE "{SCHEMA}".customer_returns
      ADD CONSTRAINT customer_returns_warehouse_id_fkey
      FOREIGN KEY (warehouse_id)
      REFERENCES "{SCHEMA}".warehouses(id)
      ON DELETE RESTRICT;
  END IF;

  IF to_regclass('"{SCHEMA}".products') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conname = 'customer_return_items_product_id_fkey'
         AND conrelid = to_regclass('"{SCHEMA}".customer_return_items')
     ) THEN
    ALTER TABLE "{SCHEMA}".customer_return_items
      ADD CONSTRAINT customer_return_items_product_id_fkey
      FOREIGN KEY (product_id)
      REFERENCES "{SCHEMA}".products(id)
      ON DELETE SET NULL;
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conname = 'customer_return_items_inventory_movement_id_fkey'
         AND conrelid = to_regclass('"{SCHEMA}".customer_return_items')
     ) THEN
    ALTER TABLE "{SCHEMA}".customer_return_items
      ADD CONSTRAINT customer_return_items_inventory_movement_id_fkey
      FOREIGN KEY (inventory_movement_id)
      REFERENCES "{SCHEMA}".inventory_movements(id)
      ON DELETE SET NULL;
  END IF;

  CREATE TABLE IF NOT EXISTS "{SCHEMA}".customer_credit_vouchers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_return_id UUID NOT NULL UNIQUE
      REFERENCES "{SCHEMA}".customer_returns(id) ON DELETE RESTRICT,
    credit_note_id INTEGER NOT NULL
      REFERENCES "{SCHEMA}".credit_notes(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL
      REFERENCES "{SCHEMA}".einvoices(id) ON DELETE RESTRICT,
    customer_id UUID REFERENCES "{SCHEMA}".customers(id) ON DELETE SET NULL,
    customer_document_number VARCHAR(50) NOT NULL,
    customer_name VARCHAR(255),
    amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    code_hash CHAR(64) NOT NULL UNIQUE,
    status VARCHAR(20) NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'used', 'void')),
    expires_at TIMESTAMPTZ,
    redeemed_order_id UUID,
    redemption_idempotency_key VARCHAR(100) UNIQUE,
    redemption_payload_hash CHAR(64),
    redeemed_by UUID,
    redeemed_session_id UUID,
    redeemed_at TIMESTAMPTZ,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
      (status = 'used' AND redeemed_order_id IS NOT NULL
        AND redemption_idempotency_key IS NOT NULL
        AND redemption_payload_hash IS NOT NULL AND redeemed_at IS NOT NULL)
      OR status <> 'used'
    )
  );

  CREATE INDEX IF NOT EXISTS customer_credit_vouchers_customer_idx
    ON "{SCHEMA}".customer_credit_vouchers (customer_document_number, status);

  IF to_regclass('"{SCHEMA}".pos_orders') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conname = 'customer_credit_vouchers_redeemed_order_id_fkey'
         AND conrelid = to_regclass('"{SCHEMA}".customer_credit_vouchers')
     ) THEN
    ALTER TABLE "{SCHEMA}".customer_credit_vouchers
      ADD CONSTRAINT customer_credit_vouchers_redeemed_order_id_fkey
      FOREIGN KEY (redeemed_order_id)
      REFERENCES "{SCHEMA}".pos_orders(id)
      ON DELETE RESTRICT;
  END IF;

  IF to_regclass('"{SCHEMA}".cash_register_sessions') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conname = 'customer_credit_vouchers_redeemed_session_id_fkey'
         AND conrelid = to_regclass('"{SCHEMA}".customer_credit_vouchers')
     ) THEN
    ALTER TABLE "{SCHEMA}".customer_credit_vouchers
      ADD CONSTRAINT customer_credit_vouchers_redeemed_session_id_fkey
      FOREIGN KEY (redeemed_session_id)
      REFERENCES "{SCHEMA}".cash_register_sessions(id)
      ON DELETE RESTRICT;
  END IF;

  IF to_regclass('"{SCHEMA}".pos_payments') IS NOT NULL THEN
    ALTER TABLE "{SCHEMA}".pos_payments
      ADD COLUMN IF NOT EXISTS customer_credit_voucher_id UUID;

    CREATE UNIQUE INDEX IF NOT EXISTS pos_payments_credit_voucher_unique_idx
      ON "{SCHEMA}".pos_payments (customer_credit_voucher_id)
      WHERE customer_credit_voucher_id IS NOT NULL;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conname = 'pos_payments_customer_credit_voucher_id_fkey'
        AND conrelid = to_regclass('"{SCHEMA}".pos_payments')
    ) THEN
      ALTER TABLE "{SCHEMA}".pos_payments
        ADD CONSTRAINT pos_payments_customer_credit_voucher_id_fkey
        FOREIGN KEY (customer_credit_voucher_id)
        REFERENCES "{SCHEMA}".customer_credit_vouchers(id)
        ON DELETE RESTRICT;
    END IF;
  END IF;
END
$migration$;
