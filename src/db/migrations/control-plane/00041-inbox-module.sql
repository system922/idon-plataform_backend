INSERT INTO public.modules
  (code, name, description, price_monthly, price_annual, icon, sort_order)
VALUES
  ('inbox', 'Inbox', 'Bandeja de notificaciones internas', 1.00, 10.00, 'inbox', 21)
ON CONFLICT (code) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    price_monthly = EXCLUDED.price_monthly,
    price_annual = EXCLUDED.price_annual,
    icon = EXCLUDED.icon,
    sort_order = EXCLUDED.sort_order,
    updated_at = NOW();

INSERT INTO public.features
  (code, name, description, module_id, is_premium)
SELECT
  'inbox.view',
  'Bandeja Inbox',
  'Consultar y gestionar notificaciones internas del negocio',
  m.id,
  FALSE
FROM public.modules m
WHERE m.code = 'inbox'
ON CONFLICT (code) DO UPDATE
SET module_id = EXCLUDED.module_id,
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    is_premium = FALSE,
    is_active = TRUE,
    updated_at = NOW();

CREATE TABLE IF NOT EXISTS public.business_type_modules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_type_id UUID NOT NULL
    REFERENCES public.business_types(id) ON DELETE CASCADE,
  module_id UUID NOT NULL
    REFERENCES public.modules(id) ON DELETE CASCADE,
  is_required BOOLEAN NOT NULL DEFAULT FALSE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_type_id, module_id)
);

INSERT INTO public.business_type_modules
  (business_type_id, module_id, is_required, is_default)
SELECT bt.id, m.id, FALSE, FALSE
FROM public.business_types bt
CROSS JOIN public.modules m
WHERE bt.is_active = TRUE
  AND m.code = 'inbox'
  AND m.is_active = TRUE
  AND NOT EXISTS (
    SELECT 1
    FROM public.business_type_modules existing
    WHERE existing.business_type_id = bt.id
      AND existing.module_id = m.id
  );
