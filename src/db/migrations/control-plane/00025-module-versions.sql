CREATE TABLE IF NOT EXISTS public.module_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  module_id UUID NOT NULL REFERENCES public.modules(id) ON DELETE CASCADE,
  version VARCHAR(50) NOT NULL,
  description TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'beta', 'deprecated')),
  release_date DATE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  UNIQUE (module_id, version)
);

CREATE INDEX IF NOT EXISTS idx_module_versions_module_id
  ON public.module_versions(module_id);

CREATE INDEX IF NOT EXISTS idx_module_versions_release_date
  ON public.module_versions(release_date DESC);
