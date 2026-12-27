# Diff parcial de columnas — `tenant_system_design`

## Estado

**Parcial; no equivale a una certificación exhaustiva.** No se pudo obtener un snapshot actual del tenant desde el branch autorizado: en `idon-control-dev` (`br-steep-snow-bde2aul4`, `neondb`, PostgreSQL 18.7), una consulta de solo lectura confirmó que `tenant_system_design` no existe. No se consultó producción ni otro tenant y no se creó ni cambió ningún branch.

## Fuentes examinadas

- Provisionador: `src/db/functions/provision_business_tenant.sql`, `provision_business_tenant_structure.sql` y `provision_business_tenant_seed.sql`. La función `structure` delega la estructura a `provision_business_tenant_legacy`; por eso el SQL legado también forma parte de la definición efectiva.
- Snapshot histórico preexistente: `docs/fase1.5/columnas-system_design-criticas.csv` (93 filas de datos, no todas las columnas del esquema).
- `docs/fase1.5/tablas-system_design.csv` (44 tablas en el snapshot histórico).

## Diferencias comprobables en `pos_orders`

La exportación crítica histórica contiene 20 columnas de `pos_orders`. En el SQL del provisionador se verifican otras 17 columnas que no aparecen en esa exportación: `customer_document_number`, `customer_email`, `collaborator_id`, `branch_id`, `emission_point_id`, `session_id`, `journey_id` y los diez campos de recuperación de impresión indicados en el CSV adjunto.

En esta comparación acotada, ninguna de las 20 columnas exportadas de `pos_orders` es producción-only. Esto no determina si existen otras columnas producción-only en tablas cuyo inventario completo no está disponible.

Los dos campos ausentes `print_status` y `print_retry_count` son `NOT NULL` pero tienen defaults en el provisionador (`'pending'` y `0`). No son por sí solos un bloqueo de backfill por falta de default. Las otras columnas ausentes de esta lista aceptan `NULL` o no declaran `NOT NULL`.

## Pendiente para cierre

Exportar todas las filas de `information_schema.columns` del tenant desde un branch permitido que contenga `tenant_system_design`; comparar por tabla y columna los tipos, nullability, defaults, identity y generated. El CSV crítico existente no basta para calcular totales confiables de columnas faltantes, producción-only o divergentes en todo el tenant.
