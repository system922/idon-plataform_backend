DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = '{SCHEMA}' AND t.typname = 'notification_type'
  ) THEN
    CREATE TYPE "{SCHEMA}".notification_type AS ENUM (
      'INVENTORY_LOW_STOCK',
      'INVENTORY_OUT_OF_STOCK',
      'SALE_COMPLETED',
      'SRI_INVOICE_AUTHORIZED',
      'SRI_INVOICE_REJECTED',
      'PAYMENT_DUE',
      'SUBSCRIPTION_SUSPENDED',
      'SYSTEM_ANNOUNCEMENT',
      'CUSTOM'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = '{SCHEMA}' AND t.typname = 'notification_category'
  ) THEN
    CREATE TYPE "{SCHEMA}".notification_category AS ENUM (
      'OPERATIONAL', 'ACCOUNT', 'SYSTEM'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = '{SCHEMA}' AND t.typname = 'notification_severity'
  ) THEN
    CREATE TYPE "{SCHEMA}".notification_severity AS ENUM (
      'CRITICAL', 'WARNING', 'INFO', 'SUCCESS'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = '{SCHEMA}' AND t.typname = 'notification_audience'
  ) THEN
    CREATE TYPE "{SCHEMA}".notification_audience AS ENUM (
      'USER', 'ROLE', 'TENANT'
    );
  END IF;
END
$migration$;

CREATE TABLE IF NOT EXISTS "{SCHEMA}".notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES "{SCHEMA}".users(id) ON DELETE CASCADE,
  type "{SCHEMA}".notification_type NOT NULL,
  category "{SCHEMA}".notification_category NOT NULL DEFAULT 'OPERATIONAL',
  severity "{SCHEMA}".notification_severity NOT NULL DEFAULT 'INFO',
  audience "{SCHEMA}".notification_audience NOT NULL DEFAULT 'TENANT',
  title VARCHAR(200) NOT NULL,
  message TEXT NOT NULL,
  content TEXT,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  action_url TEXT,
  image_url TEXT,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_by UUID REFERENCES "{SCHEMA}".users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  idempotency_key VARCHAR(200),
  CHECK (expires_at IS NULL OR expires_at >= created_at)
);

ALTER TABLE "{SCHEMA}".notifications
  ADD COLUMN IF NOT EXISTS category "{SCHEMA}".notification_category DEFAULT 'OPERATIONAL',
  ADD COLUMN IF NOT EXISTS severity "{SCHEMA}".notification_severity DEFAULT 'INFO',
  ADD COLUMN IF NOT EXISTS audience "{SCHEMA}".notification_audience DEFAULT 'TENANT',
  ADD COLUMN IF NOT EXISTS message TEXT,
  ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS action_url TEXT,
  ADD COLUMN IF NOT EXISTS image_url TEXT,
  ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_by UUID,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(200),
  ADD COLUMN IF NOT EXISTS user_id UUID,
  ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE "{SCHEMA}".notifications
SET details = details || jsonb_build_object('legacyType', type::TEXT)
WHERE UPPER(type::TEXT) NOT IN (
  'INVENTORY_LOW_STOCK',
  'INVENTORY_OUT_OF_STOCK',
  'SALE_COMPLETED',
  'SRI_INVOICE_AUTHORIZED',
  'SRI_INVOICE_REJECTED',
  'PAYMENT_DUE',
  'SUBSCRIPTION_SUSPENDED',
  'SYSTEM_ANNOUNCEMENT',
  'CUSTOM'
);

UPDATE "{SCHEMA}".notifications
SET message = COALESCE(message, content, ''),
    title = COALESCE(title, 'Notificación'),
    created_at = COALESCE(created_at, NOW()),
    is_read = COALESCE(is_read, FALSE);

ALTER TABLE "{SCHEMA}".notifications
  ALTER COLUMN type TYPE "{SCHEMA}".notification_type
    USING (
      CASE
        WHEN UPPER(type::TEXT) IN (
          'INVENTORY_LOW_STOCK',
          'INVENTORY_OUT_OF_STOCK',
          'SALE_COMPLETED',
          'SRI_INVOICE_AUTHORIZED',
          'SRI_INVOICE_REJECTED',
          'PAYMENT_DUE',
          'SUBSCRIPTION_SUSPENDED',
          'SYSTEM_ANNOUNCEMENT',
          'CUSTOM'
        ) THEN UPPER(type::TEXT)
        ELSE 'CUSTOM'
      END
    )::"{SCHEMA}".notification_type,
  ALTER COLUMN type SET NOT NULL,
  ALTER COLUMN title SET NOT NULL,
  ALTER COLUMN message SET NOT NULL,
  ALTER COLUMN created_at SET NOT NULL;

CREATE TABLE IF NOT EXISTS "{SCHEMA}".notification_recipients (
  notification_id UUID NOT NULL
    REFERENCES "{SCHEMA}".notifications(id) ON DELETE CASCADE,
  user_id UUID NOT NULL
    REFERENCES "{SCHEMA}".users(id) ON DELETE CASCADE,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (notification_id, user_id),
  CHECK ((is_read AND read_at IS NOT NULL) OR
         (NOT is_read AND read_at IS NULL))
);

-- Legacy rows without a user are preserved but not fanned out: their intended
-- audience is unknown, so exposing them to every user would risk data leakage.
INSERT INTO "{SCHEMA}".notification_recipients
  (notification_id, user_id, is_read, read_at, created_at)
SELECT id,
       user_id,
       COALESCE(is_read, FALSE),
       CASE WHEN COALESCE(is_read, FALSE)
            THEN COALESCE(read_at, created_at, NOW())
            ELSE NULL
       END,
       COALESCE(created_at, NOW())
FROM "{SCHEMA}".notifications
WHERE user_id IS NOT NULL
ON CONFLICT (notification_id, user_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS "{SCHEMA}".notification_preferences (
  user_id UUID NOT NULL REFERENCES "{SCHEMA}".users(id) ON DELETE CASCADE,
  type "{SCHEMA}".notification_type NOT NULL,
  in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  email_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, type)
);

CREATE TABLE IF NOT EXISTS "{SCHEMA}".system_announcement_reads (
  announcement_id UUID NOT NULL
    REFERENCES public.system_announcements(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES "{SCHEMA}".users(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, announcement_id)
);

CREATE TABLE IF NOT EXISTS "{SCHEMA}".notification_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL
    REFERENCES "{SCHEMA}".notifications(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES "{SCHEMA}".users(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (notification_id, user_id)
);

CREATE INDEX IF NOT EXISTS notifications_recent_idx
  ON "{SCHEMA}".notifications (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notifications_category_recent_idx
  ON "{SCHEMA}".notifications (category, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notifications_expiry_idx
  ON "{SCHEMA}".notifications (expires_at)
  WHERE expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_idempotency_key_uq
  ON "{SCHEMA}".notifications (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS notification_recipients_user_read_idx
  ON "{SCHEMA}".notification_recipients (user_id, is_read, notification_id);
CREATE INDEX IF NOT EXISTS notification_recipients_unread_idx
  ON "{SCHEMA}".notification_recipients (user_id, notification_id)
  WHERE is_read = FALSE;
CREATE INDEX IF NOT EXISTS system_announcement_reads_user_idx
  ON "{SCHEMA}".system_announcement_reads (user_id, announcement_id);
CREATE INDEX IF NOT EXISTS notification_outbox_pending_idx
  ON "{SCHEMA}".notification_outbox (available_at, created_at)
  WHERE delivered_at IS NULL;
