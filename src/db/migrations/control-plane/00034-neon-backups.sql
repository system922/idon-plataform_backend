CREATE TABLE IF NOT EXISTS public.backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  snapshot_id TEXT,
  name TEXT,
  action TEXT NOT NULL CHECK (
    action IN ('create_snapshot', 'list', 'restore', 'get_schedule', 'set_schedule')
  ),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  duration_ms BIGINT,
  size_bytes BIGINT,
  error TEXT,
  executed_by UUID REFERENCES public.admin_users(id),
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS backup_runs_created_idx
  ON public.backup_runs (created_at DESC);

CREATE INDEX IF NOT EXISTS backup_runs_status_idx
  ON public.backup_runs (status);

CREATE TABLE IF NOT EXISTS public.backup_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  frequency TEXT CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  hour INTEGER CHECK (hour >= 0 AND hour <= 23),
  retention_days INTEGER CHECK (retention_days > 0),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID REFERENCES public.admin_users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, branch_id)
);
