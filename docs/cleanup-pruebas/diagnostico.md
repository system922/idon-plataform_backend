# Diagnostico de PRUEBAS

## Alcance y destino

La inspeccion previa se hizo con consultas de solo lectura y `DEV_DATABASE_URL`.
El destino se verifico antes de la transaccion:

- Proyecto Neon: `rough-dream-84402529`
- Branch: `br-steep-snow-bde2aul4`
- Base de datos: `neondb`
- PostgreSQL: 18.7

No se uso ni se consulto una conexion de produccion para esta limpieza.

## Negocio, usuario y esquema

La busqueda exacta por `schema_name` y slug encontro una fila:

- Negocio: `PRUEBAS`, slug `pruebas`
- ID: `d2c7486f-bd94-4f81-9e50-a7fc1e659acc`
- Esquema: `tenant_pruebas`
- Estado activo: `true`
- Objetos/tablas del esquema: 62

El usuario `manualusuarioprueba@gmail.com` (`33444cfc-b408-4b60-b2b7-35238df8ff15`)
tenia una sola membresia, en `PRUEBAS`, y no aparecia en `public.admin_users`.

## Referencias antes de la limpieza

| Tabla o relacion | Filas |
|---|---:|
| `public.businesses` | 1 |
| `public.business_users` | 1 |
| `public.business_owners` para el usuario | 1 |
| `public.business_modules` | 10 |
| `public.business_features` | 32 |
| `public.subscriptions` | 1 |
| `public.subscription_line_items` para la suscripcion | 10 |
| `public.migration_runs` | 0 |
| `public.business_registration_requests` relacionadas | 1 |
| `public.refresh_tokens` para el usuario | 1 |
| `public.subscription_change_history` previo | 0 |
| `tenant_pruebas.audit_logs` con el usuario | 3 |
| `public.billing_history`, `payphone_payment_links`, `payments` | 0 |

`business_owners` no tiene `business_id` en este branch. El perfil se vincula
al usuario global; se verifico que el usuario no tuviera otras membresias antes
de eliminarlo. La fila de registro y el refresh token estaban asociados al
usuario/negocio objetivo.

## Dependencias

Se revisaron las referencias publicas por `business_id` y `user_id`. Las
dependencias de line items se resolvieron a traves de la suscripcion. Las filas
de modulos, features, membresia, perfil de owner, solicitud de registro y token
relacionadas se eliminaron expresamente antes de borrar el usuario y el negocio.
No se encontro una dependencia externa de vistas hacia `tenant_pruebas`.

No existian filas de `migration_runs` para PRUEBAS, por lo que se preservaron
como auditoria todas las 12 filas de otros negocios. No fue necesario forzar
una eliminacion en tablas publicas no relacionadas.

## Protecciones

Los cinco negocios reales requeridos se capturaron como baseline y se
compararon antes y despues de la transaccion. Tambien se capturaron conteos y
fingerprints de `public.modules`, `public.features` y `public.admin_users`.
