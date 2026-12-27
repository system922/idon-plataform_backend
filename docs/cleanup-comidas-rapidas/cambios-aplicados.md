# Cambios aplicados

La limpieza se ejecuto en una sola transaccion en `idon-control-dev`,
proyecto `rough-dream-84402529`, branch `br-steep-snow-bde2aul4`, base
`neondb`. El destino y la identidad del negocio se verificaron antes de
cambiar datos; se bloqueo la fila objetivo durante la transaccion.

| Operacion | Filas/objetos |
|---|---:|
| Borrados de `migration_runs` del negocio | 2 |
| Borrados de `subscription_line_items` | 11 |
| Borrados de `subscriptions` | 1 |
| Borrados de `business_modules` | 12 |
| Borrados de `business_features` | 39 |
| Borrados de `business_users` | 1 |
| Borrados de `subscription_change_history` generado durante la limpieza | 12 |
| Borrados de `businesses` | 1 |
| Esquema `tenant_comidas_rapidas` eliminado con `DROP SCHEMA ... CASCADE` | 96 tablas |

No habia filas del negocio en `billing_history`, `payphone_payment_links` ni
`payments`; no se borraron filas de esas tablas. La fila relacionada de
`business_registration_requests` se conservo como historial y su FK
`provisioned_business_id` se puso a `NULL` por la regla declarada
`ON DELETE SET NULL`.

El perfil global de `business_owners` se preservo porque esa tabla no relaciona
perfiles con un `business_id`. Se preservaron tambien cuatro filas de
`public.audit_logs`. Los 12 registros de `migration_runs` pertenecientes a los
otros negocios permanecen intactos.

No se modificaron `public.modules`, `public.features`, `public.admin_users` ni
los otros tenants. No se uso `TRUNCATE`. La transaccion se confirmo y la
verificacion posterior encontro cero referencias publicas por `business_id`
para el negocio eliminado.
