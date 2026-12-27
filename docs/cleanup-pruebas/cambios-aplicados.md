# Cambios aplicados

La limpieza se ejecuto en una sola transaccion en desarrollo:
`rough-dream-84402529` / `br-steep-snow-bde2aul4` / `neondb`. Se bloqueo y
verifico la fila objetivo y se volvio a comprobar dentro de la transaccion que
el usuario solo tuviera la membresia de PRUEBAS.

Un intento anterior encontro un ID mal copiado en la guarda de identidad y
termino con `ROLLBACK` antes de cualquier escritura. Se consulto nuevamente la
fila exacta y el intento final uso la identidad confirmada.

| Operacion | Filas/objetos |
|---|---:|
| Borrados de `subscription_line_items` | 10 |
| Borrados de `subscriptions` | 1 |
| Borrados de `business_modules` | 10 |
| Borrados de `business_features` | 32 |
| Borrados de `business_users` | 1 |
| Borrados de `business_registration_requests` relacionadas | 1 |
| Borrados de `business_owners` para el usuario | 1 |
| Borrados de `refresh_tokens` para el usuario | 1 |
| Borrados de `businesses` | 1 |
| Borrados de `users` | 1 |
| Borrados de `migration_runs` de PRUEBAS | 0 |
| Esquema `tenant_pruebas` eliminado con `DROP SCHEMA ... CASCADE` | 62 tablas |

Los triggers de suscripcion generaron 11 filas temporales en
`subscription_change_history` durante el borrado de line items y suscripcion.
Como no habia historial previo del negocio, esas 11 filas relacionadas se
borraron dentro de la misma transaccion. La tabla quedo sin filas asociadas al
negocio.

La transaccion valido antes del `COMMIT` que no quedaran filas publicas
relacionadas con el negocio o usuario, que los cinco tenants protegidos
conservaran sus snapshots y que `public.modules`, `public.features` y
`public.admin_users` mantuvieran los mismos conteos y fingerprints. La
verificacion posterior independiente confirmo esos resultados.

No se uso `TRUNCATE`. No se modificaron `public.modules`,
`public.features`, `public.admin_users` ni los otros cinco negocios.

## Verificacion visual

No se verifico visualmente `/admin/businesses`: el entorno local solo tiene el
backend y la variable configurada `FRONTEND_URL` apunta a un host que no se
pudo confirmar como desarrollo. Para evitar inspeccionar una interfaz de
produccion, no se abrio ese host. La ausencia del negocio se confirma en la
base de desarrollo; la comprobacion visual queda pendiente.
