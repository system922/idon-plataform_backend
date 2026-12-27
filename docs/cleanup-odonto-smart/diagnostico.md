# Diagnostico de ODONTO SMART

## Alcance y destino

Diagnostico realizado solo con consultas `SELECT` mediante `DEV_DATABASE_URL`.
El destino fue verificado antes de operar:

- Proyecto Neon: `rough-dream-84402529`
- Branch: `br-steep-snow-bde2aul4`
- Base de datos: `neondb`
- PostgreSQL: 18.7

No se conecto a produccion.

## Negocio y esquema

La busqueda por `schema_name` y nombre devolvio una sola fila:

- ID: `5309650d-f79f-4d63-a588-32f5a0752b97`
- Nombre: `ODONTO SMART`
- Slug: `odonto-smart`
- Esquema: `tenant_odonto_smart`
- Estado activo: `false`
- Objetos en el esquema: 85 tablas

No se encontraron vistas de otros esquemas dependientes del tenant. Las
dependencias TOAST identificadas pertenecen a las tablas del propio tenant.

## Filas de control-plane antes de la limpieza

| Tabla o relacion | Filas |
|---|---:|
| `public.businesses` para el negocio | 1 |
| `public.business_users` | 1 |
| `public.business_modules` | 4 |
| `public.business_features` | 14 |
| `public.subscriptions` | 1 |
| `public.subscription_line_items` | 4 |
| `public.billing_history` | 0 |
| `public.payphone_payment_links` | 0 |
| `public.payments` | 0 |
| `public.business_registration_requests.provisioned_business_id` | 0 |
| `public.migration_runs` | 3 |
| `public.subscription_change_history` existente | 0 |
| `public.audit_logs` con `resource_id` igual al ID del negocio | 6 |

`public.business_owners` no tiene columna `business_id` en este branch. Existe
un perfil global asociado al usuario del unico `business_users` de ODONTO SMART;
ese perfil no se borro ni modifico.

## Restricciones y auditoria

La FK `migration_runs_business_id_fkey` referencia
`public.businesses(id)` con `ON DELETE NO ACTION`; ademas,
`migration_runs.business_id` es `NOT NULL`. Por ello no era posible eliminar
el negocio preservando esas tres filas sin cambiar el esquema de auditoria.
El usuario autorizo explicitamente borrar solo esas tres filas de
`migration_runs` para completar la limpieza.

Las FKs de `business_users`, `business_modules`, `business_features` y
`subscriptions` usan `ON DELETE CASCADE`. `subscription_line_items` se borro
antes de su suscripcion. Sus triggers generaron cinco entradas temporales en
`subscription_change_history`; no habia historial anterior para el negocio,
y esas cinco entradas relacionadas se eliminaron dentro de la misma
transaccion. `business_registration_requests` usa `ON DELETE SET NULL`, pero no
tenia filas relacionadas.

Se preservaron las seis filas de `audit_logs` cuyo `resource_id` coincide con
el negocio. No se modificaron `public.modules`, `public.features` ni
`public.admin_users`.

## Otros negocios

El branch contiene los seis tenants copiados que se debian proteger y, ademas,
el negocio separado `PRUEBAS` (`tenant_pruebas`). Tambien se preservaron ambos
`PRUEBAS` y `PRUEBA FINAL` (`tenant_prueba_final`) para cubrir la diferencia
entre la lista de esquemas del pedido y los datos reales del branch.
