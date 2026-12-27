# Bloqueadores y evaluacion: `tenant_system_design`

## Conclusiones de solo lectura

- El tenant existe en el branch temporal de produccion y tiene 44 tablas. Se consulto exclusivamente `tenant_system_design`.
- **Bloqueador critico: falta `tenant_provisioning_manifest`.** La funcion `provision_business_tenant_legacy` rechaza un schema no vacio sin manifiesto y aborta; este tenant tiene objetos, por lo que ejecutar el provisionador directamente no es un procedimiento de migracion viable ni seguro.
- El provisionador declara 122 tablas; 78 no existen en el tenant. Hay 739 columnas, 319 constraints y 217 indices en esas tablas ausentes. Sin manifiesto, no se puede distinguir si corresponden a modulos deshabilitados o a objetos que deben migrarse/archivarse.
- En las tablas compartidas hay 48 columnas faltantes y 19 definiciones diferentes. No hay columnas `NOT NULL` sin default faltantes en tablas compartidas. Las diferencias de tipo/nullability/precision requieren plan de migracion; los datos de las columnas existentes no demuestran que todos los cambios sean inocuos en un futuro conjunto de datos.
- Hay 33 constraints faltantes, 1 definicion distinta y 2 FKs tenant-only. Los tres checks de no-negatividad de `accounts_receivable` no encontraron violaciones. Los 104 constraints existentes estan validados.
- Hay 22 nombres de indices faltantes y 3 tenant-only; tres pares son definiciones equivalentes con nombres distintos. Diecinueve indices no tienen equivalente por nombre/definicion en las tablas actuales. No hay diferencias de definicion para indices con nombre coincidente.

## Validaciones de datos

- **Checks:** `accounts_receivable.amount < 0`, `paid_amount < 0` y `balance < 0`: sin filas violatorias. La constraint distinta de `pos_discounts.applies_to` es mas restrictiva en el tenant (tres valores en vez de cuatro); no se detecta rechazo retroactivo, pero se debe resolver la diferencia funcional antes de habilitar `products_list`.
- **Unicidad:** sin duplicados en `customers.document_number`, `products.code`, `cash_register_openings(date,user_id)`, `pos_orders(order_number, fecha de created_at)` ni `order_collaborators(order_id,collaborator_id)`. El indice parcial nuevo para `accounts_receivable(source_type,source_id)` queda **sin validar** porque sus dos columnas no existen.
- **FK:** no se encontraron huerfanos en `accounts_receivable.customer_id`; el resto de FKs nuevas que dependen de columnas/tablas ausentes no puede validarse todavia. Las constraints FK actuales estan validadas.
- **Secuencias:** el control previo reporto 0 desalineadas (5 usadas alineadas y 17 sin uso); en esta lectura los cinco valores usados coinciden con `max(id)`: categories 7, daily_order_counter 4, expense_categories 8, income_categories 4 y schema_migrations 3.
- **schema_migrations:** contiene las tres versiones esperadas por `provision_business_tenant_seed.sql`: `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments` y `einvoicing_00001-add-p12-base64`. No se detecto incompatibilidad por version.
- **Funciones:** `get_next_order_number` y `update_updated_at_column` coinciden en cuerpo y comportamiento con las plantillas del provisionador. El trigger de `daily_order_counter` tambien coincide. No se encontro divergencia funcional en esos objetos.
- **Tipos de usuario:** los valores observados en `cash_register_openings.user_id` y `cash_register_closing.closing_user_id` son no nulos y tienen forma UUID; aun asi, validar el cast completo durante una migracion controlada.

## Recomendacion

**No esta listo para aplicar el provisionador directamente (Fase 2.5b).** No ejecutar el wrapper sobre este tenant: el control del manifiesto lo rechazara por schema existente sin manifiesto. Primero definir y aprobar un plan de reconciliacion que establezca modulos esperados, destino de las 78 tablas ausentes, transformaciones de las 48 columnas faltantes/19 diferentes, manejo de constraints e indices y validaciones de datos. Despues, preparar una migracion especifica, ensayarla en un branch aislado y volver a comparar antes de cualquier cambio.

## Alcance y estado

Diff exhaustivo de columnas, constraints e indices: **cerrado**. Evaluacion de disponibilidad para migracion: **bloqueada** por ausencia del manifiesto y modulos no recuperables. No se ejecutaron DDL/DML ni cambios de datos en el branch. El branch temporal `br-tiny-sky-aialr70x` fue eliminado y verificado como inexistente.
