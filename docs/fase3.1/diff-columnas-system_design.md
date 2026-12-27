# Diff exhaustivo de columnas: `tenant_system_design`

Fuente del tenant: snapshot del branch temporal `br-tiny-sky-aialr70x` del proyecto Neon de produccion; base `neondb`, PostgreSQL 17.12. El inventario consultado contiene 44 tablas y 506 columnas. El provisionador declara 122 tablas unicas en 130 bloques de `CREATE TABLE`.

## Resumen

| Categoria | Resultado |
|---|---:|
| Columnas faltantes en tablas presentes | 48 |
| Columnas tenant-only en tablas presentes | 0 |
| Columnas con definicion diferente | 19 |
| Tablas del provisionador ausentes del tenant | 78 |
| Columnas esperadas en esas tablas ausentes | 739, condicionales |

Las 739 columnas asociadas a tablas ausentes estan clasificadas como `table_absent_conditionally` en el CSV. Sin `tenant_provisioning_manifest` no se puede determinar cuales modulos corresponden al tenant; no deben interpretarse como faltantes confirmadas. Todos los nombres y declaraciones esperadas estan en el CSV y en `columnas-provisionador.md`.

## Columnas faltantes en tablas presentes

| Tabla | Columnas |
|---|---|
| `accounts_payable` | `branch_id` |
| `accounts_receivable` | `branch_id`, `emission_point_id`, `session_id`, `source_type`, `source_id` |
| `audit_logs` | `branch_id` |
| `cash_register_closing` | `journey_id`, `branch_id`, `emission_point_id` |
| `cash_register_openings` | `journey_id`, `branch_id`, `emission_point_id` |
| `credit_notes` | `invoice_snapshot`, `fiscal_snapshot`, `branch_id`, `emission_point_id` |
| `einvoices` | `branch_id`, `emission_point_id` |
| `expenses` | `branch_id` |
| `inventory_movements` | `reference_type`, `warehouse_id` |
| `inventory_physical` | `branch_id`, `warehouse_id` |
| `pos_discounts` | `reward_product_id`, `free_quantity` |
| `pos_orders` | `customer_document_number`, `customer_email`, `collaborator_id`, `branch_id`, `emission_point_id`, `session_id`, `journey_id`, `print_status`, `print_consumer_id`, `print_claim_token`, `print_claimed_at`, `print_claim_expires_at`, `print_printing_at`, `print_failed_at`, `print_retry_count`, `print_last_error`, `print_attempt_id` |
| `pos_payments` | `session_id` |
| `raw_material_movements` | `created_by`, `warehouse_id`, `unit_cost` |
| `receivable_payments` | `session_id` |

## Definiciones diferentes

| Tabla.columna | Provisionador | Tenant | Evaluacion |
|---|---|---|---|
| `accounts_receivable.amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | `NUMERIC(10,2) NOT NULL DEFAULT 0` | Menor precision en tenant |
| `accounts_receivable.paid_amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | `NUMERIC(10,2) NULL DEFAULT 0` | Menor precision y nullable en tenant |
| `accounts_receivable.balance` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | `NUMERIC(10,2) NULL DEFAULT 0` | Menor precision y nullable en tenant |
| `accounts_receivable.status` | `VARCHAR(20) NOT NULL DEFAULT 'pending'` | `VARCHAR(20) NULL DEFAULT 'pending'` | Nullable en tenant |
| `accounts_receivable.created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | `TIMESTAMPTZ NULL DEFAULT now()` | Nullable en tenant |
| `accounts_receivable.updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | `TIMESTAMPTZ NULL DEFAULT now()` | Nullable en tenant |
| `cash_register_closing.closing_user_id` | `UUID NOT NULL` | `VARCHAR NOT NULL` | Tipo distinto; valores observados no nulos y con forma UUID |
| `cash_register_openings.user_id` | `UUID NOT NULL` | `VARCHAR NOT NULL` | Tipo distinto; valores observados no nulos y con forma UUID |
| `inventory_movements.quantity` | `NUMERIC(14,3) NOT NULL` | `INTEGER NOT NULL` | Tipo distinto |
| `inventory_physical_items.system_stock` | `NUMERIC(14,3) NOT NULL` | `INTEGER NOT NULL` | Tipo distinto |
| `inventory_physical_items.counted_stock` | `NUMERIC(14,3) NULL` | `INTEGER NULL` | Tipo distinto |
| `inventory_physical_items.difference` | `NUMERIC(14,3) NULL` | `INTEGER NULL` | Tipo distinto |
| `products.stock` | `NUMERIC(14,3) NULL DEFAULT 0` | `INTEGER NULL DEFAULT 0` | Tipo distinto |
| `raw_materials.stock` | `NUMERIC(14,3) NOT NULL DEFAULT 0` | `NUMERIC(12,3) NOT NULL DEFAULT 0` | Menor precision en tenant |
| `raw_materials.unit_cost` | `NUMERIC(14,4) NOT NULL DEFAULT 0` | `NUMERIC(12,2) NOT NULL DEFAULT 0` | Menor precision en tenant |
| `recipe_ingredients.unit_cost` | `NUMERIC(14,4) NULL` | `NUMERIC(12,2) NULL` | Menor precision en tenant |
| `recipe_ingredients.total_cost` | `NUMERIC(14,4) NULL` | `NUMERIC(12,2) NULL` | Menor precision en tenant |
| `recipes.yield_qty` | `NUMERIC(12,3) NULL DEFAULT 1` | `NUMERIC(10,2) NULL DEFAULT 1` | Menor precision en tenant |
| `recipes.total_cost` | `NUMERIC(14,4) NULL DEFAULT 0` | `NUMERIC(12,2) NULL DEFAULT 0` | Menor precision en tenant |

No hay columnas faltantes `NOT NULL` sin default en las tablas compartidas. Las columnas con mayor precision/tipo numerico y el cambio de `VARCHAR` a `UUID` requieren migracion planificada; no equivalen a una simple comparacion de nombres. Las cuatro columnas nullable de `accounts_receivable` se observaron sin nulos en el snapshot, pero la aplicacion de `NOT NULL` debe validarse nuevamente en la ventana de migracion.
