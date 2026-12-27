CREATE TABLE IF NOT EXISTS "{SCHEMA}".notification_email_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL
    REFERENCES "{SCHEMA}".notifications(id) ON DELETE CASCADE,
  user_id UUID NOT NULL
    REFERENCES "{SCHEMA}".users(id) ON DELETE CASCADE,
  business_id UUID NOT NULL
    REFERENCES public.businesses(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (notification_id, user_id)
);

CREATE INDEX IF NOT EXISTS notification_email_outbox_pending_idx
  ON "{SCHEMA}".notification_email_outbox (available_at, created_at)
  WHERE delivered_at IS NULL;
