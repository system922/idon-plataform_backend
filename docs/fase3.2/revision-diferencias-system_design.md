# Revision manual de diferencias: `tenant_system_design`

La ausencia de `tenant_provisioning_manifest` impide establecer si el schema existente fue creado por esta version del provisionador. No hay evidencia suficiente para llamar intencionales a las divergencias de columnas; se tratan como drift que requiere reconciliacion con el DDL actual v3.

## Columnas: 19 diferencias

| Tabla.columna | Tenant actual | Provisionador v3 | Clasificacion y resolucion propuesta |
|---|---|---|---|
| `accounts_receivable.amount` | `NUMERIC(10,2) NOT NULL DEFAULT 0` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | Drift de precision; ampliar a 12,2 tras confirmar limites y compatibilidad de clientes. |
| `accounts_receivable.paid_amount` | `NUMERIC(10,2) NULL DEFAULT 0` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | Drift de precision y nullability; ampliar, validar no-nulos y establecer `NOT NULL`. |
| `accounts_receivable.balance` | `NUMERIC(10,2) NULL DEFAULT 0` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | Igual que `paid_amount`. |
| `accounts_receivable.status` | `VARCHAR(20) NULL DEFAULT 'pending'` | `VARCHAR(20) NOT NULL DEFAULT 'pending'` | Endurecer a `NOT NULL` despues de confirmar/normalizar nulos. |
| `accounts_receivable.created_at` | `TIMESTAMPTZ NULL DEFAULT now()` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Endurecer a `NOT NULL` despues de validar nulos. |
| `accounts_receivable.updated_at` | `TIMESTAMPTZ NULL DEFAULT now()` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Igual que `created_at`. |
| `cash_register_closing.closing_user_id` | `VARCHAR NOT NULL` | `UUID NOT NULL` | Drift de tipo; preflight actual no encontro nulos ni valores fuera del formato UUID; convertir explicitamente con `USING ...::uuid`. |
| `cash_register_openings.user_id` | `VARCHAR NOT NULL` | `UUID NOT NULL` | Igual; validar todos los valores y dependencias del indice UNIQUE antes del cast. |
| `inventory_movements.quantity` | `INTEGER NOT NULL` | `NUMERIC(14,3) NOT NULL` | Conversion expansiva que preserva enteros; confirmar consumidores y adoptar numeric. |
| `inventory_physical_items.system_stock` | `INTEGER NOT NULL` | `NUMERIC(14,3) NOT NULL` | Conversion expansiva; preservar valores existentes. |
| `inventory_physical_items.counted_stock` | `INTEGER NULL` | `NUMERIC(14,3) NULL` | Conversion expansiva; preservar nulls. |
| `inventory_physical_items.difference` | `INTEGER NULL` | `NUMERIC(14,3) NULL` | Conversion expansiva; preservar nulls. |
| `products.stock` | `INTEGER NULL DEFAULT 0` | `NUMERIC(14,3) NULL DEFAULT 0` | Conversion expansiva; confirma soporte de fracciones en el codigo consumidor. |
| `raw_materials.stock` | `NUMERIC(12,3) NOT NULL DEFAULT 0` | `NUMERIC(14,3) NOT NULL DEFAULT 0` | Ampliar precision; no truncar ni estrechar. |
| `raw_materials.unit_cost` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | `NUMERIC(14,4) NOT NULL DEFAULT 0` | Ampliar precision/escala; verificar representacion y reportes. |
| `recipe_ingredients.unit_cost` | `NUMERIC(12,2) NULL` | `NUMERIC(14,4) NULL` | Ampliar precision/escala; conservar nulls. |
| `recipe_ingredients.total_cost` | `NUMERIC(12,2) NULL` | `NUMERIC(14,4) NULL` | Igual que `unit_cost`. |
| `recipes.yield_qty` | `NUMERIC(10,2) NULL DEFAULT 1` | `NUMERIC(12,3) NULL DEFAULT 1` | Ampliar precision/escala; confirmar consumidores. |
| `recipes.total_cost` | `NUMERIC(12,2) NULL DEFAULT 0` | `NUMERIC(14,4) NULL DEFAULT 0` | Ampliar precision/escala; confirmar consumidores. |

En una consulta reciente al branch temporal, las cinco columnas objetivo de `accounts_receivable` para endurecimiento no tenian nulos y ambos campos de usuario tenian valores no nulos con formato UUID. Esto reduce el riesgo de conversion, pero no sustituye un preflight dentro de la transaccion de migracion. No se detectaron diferencias de default en estas 19 filas.

**Balance:** 0 diferencias confirmadas como intencionales, 19 divergencias de schema que deben reconciliarse con la v3 o documentarse como excepciones aprobadas. La mayoria son ampliaciones de tipo; las conversiones de usuario y `NOT NULL` requieren gates de datos y consumidores.

## Constraints

- La Fase 3.1 clasifico como tenant-only `inventory_physical_created_by_global_fkey` y `inventory_physical_closed_by_global_fkey`. Revision del catalogo filtrado al schema objetivo y del DDL fuente: ambas referencian `public.users(id) ON DELETE SET NULL`, igual que las referencias inline declaradas por el provisionador. Son **equivalentes**, no tenant-only. Preservarlas; no eliminarlas.
- `pos_discounts_applies_to_check` si difiere: tenant permite `order`, `product`, `category`; v3 tambien permite `products_list`. El tenant es mas restrictivo para escrituras futuras. `SELECT DISTINCT applies_to` no devolvio filas en el snapshot (tabla sin valores observados); ampliar el check a la lista de v3 solo al confirmar soporte de `products_list` en la aplicacion.

Por tanto, el conteo revisado es **0 constraints tenant-only reales** y **1 constraint con definicion distinta**. Los dos nombres tenant-only de Fase 3.1 son falsos positivos del extractor, que no reconocio las FKs inline del provisionador.
