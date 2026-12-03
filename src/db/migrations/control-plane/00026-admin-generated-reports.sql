CREATE TABLE IF NOT EXISTS public.admin_generated_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(150) NOT NULL,
  report_type VARCHAR(30) NOT NULL CHECK (report_type IN ('revenue', 'users', 'modules', 'businesses', 'payments', 'general')),
  format VARCHAR(10) NOT NULL CHECK (format IN ('pdf', 'excel', 'csv')),
  status VARCHAR(20) NOT NULL DEFAULT 'completed',
  row_count INTEGER NOT NULL DEFAULT 0,
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  report_data JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_generated_reports_created_at
  ON public.admin_generated_reports (created_at DESC);
