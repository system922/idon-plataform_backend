CREATE TABLE IF NOT EXISTS public.refresh_tokens (
  user_id UUID NOT NULL,
  user_source TEXT NOT NULL,
  schema_name TEXT,
  token TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, user_source)
);

CREATE TABLE IF NOT EXISTS public.refresh_token_families (
  family_id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  user_source TEXT NOT NULL,
  schema_name TEXT,
  current_refresh_token TEXT NOT NULL UNIQUE,
  current_access_token TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  rotated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS refresh_token_families_one_active_per_user
  ON public.refresh_token_families (user_id, user_source)
  WHERE revoked = FALSE;

CREATE TABLE IF NOT EXISTS public.refresh_token_history (
  token_hash TEXT PRIMARY KEY,
  family_id UUID NOT NULL
    REFERENCES public.refresh_token_families (family_id)
    ON DELETE CASCADE,
  rotated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS refresh_token_history_family_idx
  ON public.refresh_token_history (family_id);

INSERT INTO public.refresh_token_families (
  family_id,
  user_id,
  user_source,
  schema_name,
  current_refresh_token,
  expires_at,
  revoked,
  revoked_at,
  revocation_reason
)
SELECT
  gen_random_uuid(),
  rt.user_id,
  rt.user_source,
  rt.schema_name,
  rt.token,
  rt.expires_at,
  COALESCE(rt.revoked, FALSE),
  rt.revoked_at,
  CASE WHEN COALESCE(rt.revoked, FALSE) THEN 'legacy_revoked' END
FROM public.refresh_tokens rt
WHERE NOT EXISTS (
  SELECT 1
  FROM public.refresh_token_families f
  WHERE f.user_id = rt.user_id
    AND f.user_source = rt.user_source
)
ON CONFLICT (current_refresh_token) DO NOTHING;
