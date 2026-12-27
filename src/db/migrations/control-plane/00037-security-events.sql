CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.security_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID REFERENCES public.businesses(id) ON DELETE SET NULL,
  schema_name TEXT,
  actor_user_id UUID,
  actor_email_hash CHAR(64),
  ip_hash CHAR(64),
  user_agent_hash CHAR(64),
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
  module TEXT,
  feature TEXT,
  action TEXT,
  method TEXT,
  route TEXT,
  status_code INTEGER,
  request_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  dedupe_key TEXT NOT NULL,
  privacy_expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '90 days'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS security_events_dedupe_key_uq
  ON public.security_events (dedupe_key);
CREATE INDEX IF NOT EXISTS security_events_business_created_idx
  ON public.security_events (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS security_events_type_created_idx
  ON public.security_events (event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS security_events_actor_created_idx
  ON public.security_events (actor_user_id, created_at DESC);
