# Diff exhaustivo de indices: `tenant_system_design`

Fuente del tenant: snapshot del branch temporal `br-tiny-sky-aialr70x` del proyecto Neon de produccion; base `neondb`, PostgreSQL 17.12. Se exportaron los 145 indices del tenant. El inventario del provisionador incluye indices explicitos y los indices respaldados por constraints.

## Resumen

| Categoria | Resultado |
|---|---:|
| Coincidentes por nombre/definicion en tablas presentes | 142 |
| Faltantes por nombre en tablas presentes | 22 |
| Definiciones diferentes con el mismo nombre | 0 |
| Tenant-only por nombre | 3 |
| Indices esperados en tablas ausentes | 217, condicionales |

Los 217 indices asociados a tablas ausentes estan clasificados como `table_absent_conditionally` en el CSV. La seleccion de modulos no puede reconstruirse porque falta `tenant_provisioning_manifest`.

## Diferencias de nombre con definicion equivalente

Estos tres indices objetivo no aparecen por su nombre esperado, aunque el tenant tiene un indice de igual definicion:

| Tabla | Provisionador | Tenant equivalente |
|---|---|---|
| `inventory_physical_categories` | `tenant_system_design_inventory_physical_categories_inventory_idx` | `tenant_system_design_inventory_physical_categories_inventory_id` |
| `receivable_payments` | `receivable_payments_paid_at_idx` | `idx_receivable_payments_paid_at` |
| `receivable_payments` | `receivable_payments_receivable_id_idx` | `idx_receivable_payments_receivable_id` |

Por tanto, de los 22 nombres faltantes, 3 tienen una definicion equivalente con otro nombre y 19 no tienen indice correspondiente por nombre/definicion. Los tres indices tenant-only anteriores son esos equivalentes, no indices adicionales por definicion.

Entre los faltantes relevantes hay indices sobre columnas ausentes, por ejemplo `pos_orders` (branch, emission point, session y journey), `accounts_receivable` (session y el indice unico parcial source), y `receivable_payments` (session). El indice unico parcial `accounts_receivable(source_type, source_id)` no se puede validar con datos mientras esas columnas no existan. La lista completa, unicidad, parcialidad, access method y definiciones estan en `diff-indices-system_design.csv`; el inventario real esta en `indices-tenant_system_design.csv`.
