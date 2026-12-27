# Diff exhaustivo de constraints: `tenant_system_design`

Fuente del tenant: snapshot del branch temporal `br-tiny-sky-aialr70x` del proyecto Neon de produccion; base `neondb`, PostgreSQL 17.12. Se exportaron los 104 constraints del tenant. Todos estan validados.

## Resumen

| Categoria | Resultado |
|---|---:|
| Constraints coincidentes por nombre/definicion en tablas presentes | 101 |
| Faltantes en tablas presentes | 33 |
| Definiciones diferentes | 1 |
| Tenant-only | 2 |
| Constraints esperados en tablas ausentes | 319, condicionales |

Los 319 constraints pertenecen a 78 tablas no presentes y se clasifican `table_absent_conditionally` en el CSV, ya que el tenant no conserva el manifiesto con sus modulos. El inventario completo del tenant esta en `constraints-tenant_system_design.csv`.

## Hallazgos

- Los 33 faltantes en tablas presentes incluyen FKs para columnas/relaciones ausentes, los checks de no-negatividad de `accounts_receivable` y restricciones recientes de impresion en `pos_orders`. La lista exacta y definiciones estan en el CSV.
- `accounts_receivable`: los checks `amount >= 0`, `paid_amount >= 0` y `balance >= 0` no encontraron violaciones en los datos consultados.
- `accounts_receivable_customer_id_fkey`: no se encontraron referencias huerfanas. Las demas FKs nuevas que dependen de columnas ausentes no pudieron validarse contra datos inexistentes.
- `pos_discounts_applies_to_check` difiere: el tenant permite `order`, `product`, `category`; el provisionador tambien permite `products_list`. El check existente esta validado y no se observo evidencia de historicos rechazados por la definicion objetivo, pero el tenant actual es mas restrictivo para escrituras futuras.
- Las dos constraints tenant-only son FKs desde `inventory_physical.closed_by_global` y `created_by_global` hacia `users(id)`. Revisar y preservar deliberadamente; no son parte del provisionador.
- Las comprobaciones de duplicados consultadas para `customers.document_number`, `products.code`, apertura de caja por fecha/usuario, pedido por numero/fecha y colaborador por pedido no encontraron duplicados. El indice unico parcial de `accounts_receivable(source_type, source_id)` no es verificable: ambas columnas faltan.

## Conteos por tipo en tenant

44 PK, 15 UNIQUE, 39 FK y 6 CHECK; 104 en total. No se hallaron constraints de exclusion. La exportacion CSV conserva nombre, tipo, validacion, deferrability y definicion.
