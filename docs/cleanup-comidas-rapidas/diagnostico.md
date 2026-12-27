# Diagnostico de DEMO IDON V1

## Alcance y destino

Diagnostico realizado solo con consultas `SELECT` mediante `DEV_DATABASE_URL`.
El destino se verifico antes de operar:

- Proyecto Neon: `rough-dream-84402529`
- Branch: `br-steep-snow-bde2aul4`
- Base de datos: `neondb`
- PostgreSQL: 18.7

No se conecto a produccion.

## Negocio y esquema

La busqueda por `schema_name`, slug y nombre devolvio una sola fila:

- ID: `ea009d6b-6201-4852-beff-77daeaae0c43`
- Nombre: `DEMO IDON V1`
- Slug: `comidas-rapidas`
- Esquema: `tenant_comidas_rapidas`
- Estado activo: `true`
- Objetos del esquema: 96 tablas

No se encontraron vistas de otros esquemas dependientes del tenant.

## Filas relacionadas antes de la limpieza

| Tabla o relacion | Filas |
|---|---:|
| `public.businesses` | 1 |
| `public.business_users` | 1 |
| `public.business_modules` | 12 |
| `public.business_features` | 39 |
| `public.subscriptions` | 1 |
| `public.subscription_line_items` | 11 |
| `public.billing_history` | 0 |
| `public.payphone_payment_links` | 0 |
| `public.payments` | 0 |
| `public.migration_runs` | 2 |
| `public.business_registration_requests.provisioned_business_id` | 1 |
| `public.subscription_change_history` existente | 0 |
| `public.audit_logs` con `resource_id` igual al negocio | 4 |

`public.business_owners` no tiene columna `business_id` en este branch. El
usuario de la unica membresia tiene un perfil global en esa tabla; el perfil no
se modifico.

## Restricciones y auditoria

`migration_runs_business_id_fkey` referencia `public.businesses(id)` con
`ON DELETE NO ACTION`, y `migration_runs.business_id` es `NOT NULL`. Se
eliminaron las dos filas del negocio antes de borrar `public.businesses`, tal
como contempla el orden solicitado.

Las FKs de `business_users`, `business_modules`, `business_features` y
`subscriptions` usan `ON DELETE CASCADE`. La FK de
`subscription_line_items.subscription_id` tambien usa `ON DELETE CASCADE`;
los 11 line items se borraron expresamente antes de la suscripcion.

La solicitud de registro relacionada usa `ON DELETE SET NULL`: se conservo la
fila historica y su `provisioned_business_id` quedo nulo. Los triggers de
suscripcion generaron 12 filas temporales en `subscription_change_history`
durante la eliminacion; no existia historial anterior y esas filas relacionadas
se borraron dentro de la transaccion.

Se preservaron las cuatro filas de `audit_logs` con `resource_id` del negocio.
No se modificaron `public.modules`, `public.features` ni `public.admin_users`.

## Negocios protegidos

Los cinco negocios reales nombrados en la solicitud permanecen intactos.
Tambien se preservo `PRUEBAS` (`tenant_pruebas`), un negocio adicional presente
en este branch.
