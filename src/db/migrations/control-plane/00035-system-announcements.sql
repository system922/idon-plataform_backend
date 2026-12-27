CREATE TABLE IF NOT EXISTS public.system_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(200) NOT NULL,
  message TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  severity VARCHAR(16) NOT NULL DEFAULT 'INFO'
    CHECK (severity IN ('CRITICAL', 'WARNING', 'INFO', 'SUCCESS')),
  action_url TEXT,
  image_url TEXT,
  audience JSONB NOT NULL DEFAULT '{"scope":"all"}'::JSONB,
  published_at TIMESTAMPTZ,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  idempotency_key VARCHAR(200),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at IS NULL OR expires_at >= starts_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS system_announcements_idempotency_uq
  ON public.system_announcements (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS system_announcements_active_idx
  ON public.system_announcements (starts_at, expires_at)
  WHERE published_at IS NOT NULL;
