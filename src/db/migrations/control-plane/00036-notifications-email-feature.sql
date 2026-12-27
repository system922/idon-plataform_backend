INSERT INTO public.features (code, name, description, module_id, is_premium)
SELECT
  'notifications.email',
  'Notificaciones por correo',
  'Enviar alertas de IDON Control por correo electrónico',
  id,
  TRUE
FROM public.modules
WHERE code = 'notifications'
ON CONFLICT (code) DO NOTHING;
