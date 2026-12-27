# Cambios aplicados

La limpieza se ejecuto en una sola transaccion en `idon-control-dev`,
proyecto `rough-dream-84402529`, branch `br-steep-snow-bde2aul4`, base
`neondb`. Se verifico el destino antes del primer cambio y se bloqueo la fila
del negocio durante la operacion.

| Operacion | Filas/objetos |
|---|---:|
| Borrados de `subscription_line_items` de la suscripcion objetivo | 4 |
| Borrados de `subscriptions` | 1 |
| Borrados de `business_modules` | 4 |
| Borrados de `business_features` | 14 |
| Borrados de `business_users` | 1 |
| Borrados de `migration_runs` del negocio, con autorizacion explicita | 3 |
| Borrados de `subscription_change_history` generados por triggers durante la limpieza | 5 |
| Borrados de `businesses` | 1 |
| Esquema `tenant_odonto_smart` eliminado con `DROP SCHEMA ... CASCADE` | 85 tablas |

No habia filas del negocio en `billing_history`, `payphone_payment_links`,
`payments` ni `business_registration_requests`; no se borraron filas de esas
tablas. El perfil global de `business_owners` del usuario se preservo porque
esa tabla no relaciona perfiles con un `business_id`.

`public.audit_logs` no se modifico; sus seis entradas para el negocio se
preservaron. No se modificaron `public.modules`, `public.features`,
`public.admin_users`, los otros tenants ni sus datos. No se uso `TRUNCATE`.

La transaccion se confirmo. Las validaciones dentro y despues de la transaccion
confirmaron la ausencia del negocio, del esquema y de referencias publicas por
`business_id`.
