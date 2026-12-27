DO $$
DECLARE
  core_module_id UUID;
  old_feature_id UUID;
  new_feature_id UUID;
BEGIN
  SELECT id
  INTO core_module_id
  FROM public.modules
  WHERE code = 'core';

  IF core_module_id IS NULL THEN
    RAISE EXCEPTION 'Core module must exist before registering its water dashboard feature';
  END IF;

  SELECT id
  INTO old_feature_id
  FROM public.features
  WHERE code = 'activos_retornables.dashboard';

  SELECT id
  INTO new_feature_id
  FROM public.features
  WHERE code = 'core.dashboardactivos_retornables';

  IF new_feature_id IS NULL AND old_feature_id IS NOT NULL THEN
    UPDATE public.features
    SET code = 'core.dashboardactivos_retornables',
        name = 'Dashboard de Agua',
        description = 'Panel de distribución y activos retornables',
        module_id = core_module_id
    WHERE id = old_feature_id;
  ELSIF new_feature_id IS NULL THEN
    INSERT INTO public.features (code, name, description, module_id, is_premium)
    VALUES (
      'core.dashboardactivos_retornables',
      'Dashboard de Agua',
      'Panel de distribución y activos retornables',
      core_module_id,
      FALSE
    );
  ELSIF old_feature_id IS NOT NULL AND old_feature_id <> new_feature_id THEN
    INSERT INTO public.business_features AS existing
      (business_id, feature_id, is_active, activated_at, deactivated_at, created_at, updated_at)
    SELECT
      business_id,
      new_feature_id,
      is_active,
      activated_at,
      deactivated_at,
      created_at,
      updated_at
    FROM public.business_features
    WHERE feature_id = old_feature_id
    ON CONFLICT (business_id, feature_id) DO UPDATE
    SET is_active = COALESCE(existing.is_active, FALSE) OR COALESCE(EXCLUDED.is_active, FALSE),
        activated_at = COALESCE(existing.activated_at, EXCLUDED.activated_at),
        deactivated_at = CASE
          WHEN COALESCE(existing.is_active, FALSE) OR COALESCE(EXCLUDED.is_active, FALSE) THEN NULL
          ELSE COALESCE(existing.deactivated_at, EXCLUDED.deactivated_at)
        END,
        updated_at = NOW();

    INSERT INTO public.business_registration_request_features
      (request_id, feature_id, created_at)
    SELECT request_id, new_feature_id, created_at
    FROM public.business_registration_request_features
    WHERE feature_id = old_feature_id
    ON CONFLICT (request_id, feature_id) DO NOTHING;

    DELETE FROM public.business_features
    WHERE feature_id = old_feature_id;

    DELETE FROM public.business_registration_request_features
    WHERE feature_id = old_feature_id;

    DELETE FROM public.features
    WHERE id = old_feature_id;
  END IF;

  UPDATE public.features
  SET name = 'Dashboard de Agua',
      description = 'Panel de distribución y activos retornables',
      module_id = core_module_id
  WHERE code = 'core.dashboardactivos_retornables';
END $$;
