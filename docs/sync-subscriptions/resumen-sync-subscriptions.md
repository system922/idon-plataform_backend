# Sincronizacion aditiva de suscripciones

Fecha: 2026-12-22T15:32:50.334Z.
Origen validado: proyecto square-poetry-18090527, branch br-winter-forest-aifksap7, base neondb.
Destino validado: proyecto rough-dream-84402529, branch br-steep-snow-bde2aul4, base neondb.

- Suscripciones insertadas: **7/7**.
- Partidas de suscripcion insertadas: **47/47**.
- Estados copiados tal cual: 5 activas y 2 suspendidas; no se cambiaron estados de produccion.
- Mapeo: business_id por schema_name/slug; module_id por modules.code.
- Conflictos con suscripciones preexistentes para estos negocios: ninguno.

## Triggers

El permiso para `SET session_replication_role = replica` fue denegado (42501) antes de cualquier INSERT y la transaccion se revirtio. Se utilizo la alternativa mas acotada autorizada: deshabilitar dentro de la misma transaccion solo `trg_subscription_row_change_history` y `trg_subscription_module_change_history`, insertar, y volver a habilitarlos antes del COMMIT. Sus estados quedaron exactamente como al inicio (habilitados en modo origin); `session_replication_role` permanecio en origin. No quedaron triggers deshabilitados.

## Validacion
- Los 7 negocios tienen su suscripcion en desarrollo y el estado coincide con produccion.
- Los conteos de line_items coinciden por negocio; partidas insertadas: 47.
- Sin FKs huerfanas en suscripciones ni line_items.
- subscription_change_history no cambio (hash/filas verificados; 116 filas).
- public.modules y public.features no cambiaron (24/157 filas y huellas intactas).
- Suscripciones y line_items preexistentes de otros negocios permanecieron intactos.
- Columnas/esquema sin cambios; no se tocaron billing_history, payphone_payment_links, platform_einvoices, otros negocios ni tenant_*.

## Alcance de escrituras

- Produccion: solo SELECT dentro de transaccion READ ONLY; cero escrituras.
- Desarrollo: INSERT ... ON CONFLICT DO NOTHING en public.subscriptions y public.subscription_line_items; sin UPDATE, DELETE ni TRUNCATE.
- Los ALTER TABLE DISABLE/ENABLE TRIGGER fueron transaccionales y revirtieron el estado original antes del COMMIT; no se cambiaron datos de otras tablas.

