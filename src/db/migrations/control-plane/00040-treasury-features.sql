INSERT INTO public.features
  (code, name, description, module_id, is_premium)
SELECT
  'treasury.boxes',
  'Cajas centrales',
  'Administrar caja central business y cajas centrales por sucursal',
  id,
  FALSE
FROM public.modules
WHERE code = 'accounting'
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.features
  (code, name, description, module_id, is_premium)
SELECT
  'treasury.movements',
  'Movimientos de tesorería',
  'Registrar ingresos, egresos y transferencias de caja central',
  id,
  FALSE
FROM public.modules
WHERE code = 'accounting'
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.features
  (code, name, description, module_id, is_premium)
SELECT
  'treasury.reconcile_branch',
  'Conciliación por sucursal',
  'Conciliar cajas centrales y puntos de emisión de una sucursal',
  id,
  FALSE
FROM public.modules
WHERE code = 'accounting'
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.features
  (code, name, description, module_id, is_premium)
SELECT
  'treasury.reconcile_business',
  'Conciliación general',
  'Conciliar caja business y consolidar todas las sucursales',
  id,
  FALSE
FROM public.modules
WHERE code = 'accounting'
ON CONFLICT (code) DO NOTHING;
