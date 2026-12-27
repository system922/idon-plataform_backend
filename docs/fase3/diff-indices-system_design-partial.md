# Diff parcial de índices — `tenant_system_design`

## Estado

**Parcial.** No existe el esquema en el branch de desarrollo consultado. El cotejo usa el snapshot histórico en `docs/fase1.5/B-indices-system_design.csv`, que contiene 52 filas de datos; el inventario previo reporta 145 índices. Por tanto no cubre todas las tablas ni índices.

## Diferencias comprobables en `pos_orders`

El snapshot registra los índices de PK, `created_at DESC`, `discount_id`, `order_number` + `date(created_at)` UNIQUE, `order_type` y `status`. Estos coinciden por columnas/definición con las declaraciones correspondientes del SQL del provisionador.

El provisionador declara cinco índices adicionales que no aparecen en el snapshot: `branch_id`, `emission_point_id`, `session_id`, `journey_id` y recuperación de impresión (`print_status`, expiración del claim, sucursal y punto de emisión). El CSV adjunto detalla las definiciones.

No se detectan índices producción-only dentro de esta comparación de `pos_orders`; no se puede afirmar lo mismo para el resto del esquema.

## Pendiente para cierre

Obtener desde un branch permitido un inventario completo de `pg_index` para `tenant_system_design` y compararlo con todos los índices creados por la función legacy y sus condiciones de módulo. Comparar nombre, definición, método, unicidad y predicado; no solo nombres.
