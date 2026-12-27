DO $migration$
DECLARE
  distribution_module_id UUID;
  route_feature_id UUID;
  dashboard_feature_id UUID;
  bonus_feature_id UUID;
BEGIN
  SELECT module_id
  INTO distribution_module_id
  FROM public.features
  WHERE code = 'activos_retornables.rutas';

  IF distribution_module_id IS NULL THEN
    SELECT id
    INTO distribution_module_id
    FROM public.modules
    WHERE code = 'activos_retornables';
  END IF;

  IF distribution_module_id IS NULL THEN
    INSERT INTO public.modules
      (code, name, description, price_monthly, price_annual, is_active, icon, sort_order)
    VALUES (
      'activos_retornables',
      'Distribución y Rutas',
      'Gestión de rutas, distribuidores y activos retornables',
      0,
      0,
      TRUE,
      'truck',
      23
    )
    ON CONFLICT (code) DO NOTHING;

    SELECT id
    INTO distribution_module_id
    FROM public.modules
    WHERE code = 'activos_retornables';
  END IF;

  SELECT id
  INTO route_feature_id
  FROM public.features
  WHERE code = 'activos_retornables.rutas';

  SELECT id
  INTO dashboard_feature_id
  FROM public.features
  WHERE code = 'core.dashboardactivos_retornables';

  INSERT INTO public.features (code, name, description, module_id, is_premium)
  VALUES (
    'activos_retornables.bonificaciones',
    'Bonificaciones',
    'Acumulación y entrega de bonificaciones a distribuidores',
    distribution_module_id,
    FALSE
  )
  ON CONFLICT (code) DO UPDATE
  SET name = EXCLUDED.name,
      description = EXCLUDED.description,
      module_id = EXCLUDED.module_id,
      is_active = TRUE,
      updated_at = NOW()
  RETURNING id INTO bonus_feature_id;

  IF route_feature_id IS NOT NULL OR dashboard_feature_id IS NOT NULL THEN
    INSERT INTO public.business_modules
      (business_id, module_id, is_active, activated_at, created_at, updated_at)
    SELECT DISTINCT
      bf.business_id,
      distribution_module_id,
      TRUE,
      NOW(),
      NOW(),
      NOW()
    FROM public.business_features bf
    WHERE bf.feature_id IN (route_feature_id, dashboard_feature_id)
      AND bf.is_active = TRUE
    ON CONFLICT (business_id, module_id) DO NOTHING;

    INSERT INTO public.business_features
      (business_id, feature_id, is_active, activated_at, created_at, updated_at)
    SELECT DISTINCT
      business_id,
      bonus_feature_id,
      COALESCE(is_active, TRUE),
      activated_at,
      NOW(),
      NOW()
    FROM public.business_features
    WHERE feature_id IN (route_feature_id, dashboard_feature_id)
      AND is_active = TRUE
    ON CONFLICT (business_id, feature_id) DO NOTHING;

    INSERT INTO public.business_registration_request_features
      (request_id, feature_id, created_at)
    SELECT DISTINCT request_id, bonus_feature_id, NOW()
    FROM public.business_registration_request_features
    WHERE feature_id IN (route_feature_id, dashboard_feature_id)
    ON CONFLICT (request_id, feature_id) DO NOTHING;

    INSERT INTO public.business_registration_request_modules
      (request_id, module_id, created_at)
    SELECT DISTINCT brf.request_id, distribution_module_id, NOW()
    FROM public.business_registration_request_features brf
    WHERE brf.feature_id IN (route_feature_id, dashboard_feature_id)
    ON CONFLICT (request_id, module_id) DO NOTHING;
  END IF;
END
$migration$;
