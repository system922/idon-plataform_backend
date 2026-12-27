# Tablas faltantes por modulo: `tenant_system_design`

El tenant tiene 44 tablas base. Contra las 122 tablas declaradas por el provisionador completo, 78 estan ausentes. La matriz siguiente separa lo que la version actual del provisionador declara para los modulos activos de lo que solo aplica a modulos inactivos. La clasificacion se hizo leyendo las condiciones `ANY_MATCH(v_modules, ...)` de `provision_business_tenant.sql`.

## Faltantes esperadas para los modulos activos

| Grupo de provisionamiento | Cantidad | Tablas ausentes |
|---|---:|---|
| Base compartida (`core`) | 5 | `branches`, `emission_points`, `sri_sequences`, `user_branch_assignments`, `warehouses` |
| POS (incluye la asignacion de empleados que el codigo crea con `pos`) | 7 | `cash_register_journal_participants`, `cash_register_journals`, `cash_register_sessions`, `employee_branch_assignments`, `print_attempts`, `print_consumers`, `print_resolutions` |
| Inventario (incluye `fifo_lots`, compartida con compras) | 7 | `fifo_lots`, `product_stock`, `production_batch_items`, `production_batches`, `raw_material_stock`, `stock_transfer_items`, `stock_transfers` |
| Facturacion electronica | 8 | `credit_note_applications`, `credit_note_balances`, `debit_notes`, `einvoice_remissions`, `einvoice_reports`, `einvoice_retentions`, `einvoice_voids`, `refund_requests` |
| Accounting, CRM y reports | 0 | No hay tablas exclusivas ausentes para estos grupos; existen tablas comunes relacionadas, aunque aun hay diferencias de columnas y constraints. |
| **Total de tablas funcionales faltantes con modulos activos** | **27** | |

El modulo `pos` esta activo, por lo que `employee_branch_assignments` se crea en el bloque compartido que habilita empleados para POS; esto no activa el resto del modulo `employees`.

## Faltantes asociados solo a modulos inactivos

| Modulo/condicion | Cantidad | Tablas |
|---|---:|---|
| `employees` (funcionalidades de RR. HH.) | 6 | `attendance_records`, `employee_leaves`, `employee_payroll_details`, `employee_payrolls`, `employee_schedules`, `worked_hours` |
| `activos_retornables` | 11 | `water_container_movements`, `water_containers`, `water_customer_balances`, `water_distribution_delivery_items`, `water_distribution_route_deliveries`, `water_distribution_route_items`, `water_distribution_routes`, `water_distribution_settings`, `water_distributor_bonus_ledger`, `water_distributor_bonus_settings`, `water_pos_sales` |
| `purchases` / `suppliers` | 12 | `product_supplier_history`, `raw_material_supplier_history`, `purchase_order_item_suppliers`, `purchase_order_items_comm`, `purchase_order_items_man`, `purchase_orders`, `purchase_receipt_items`, `purchase_receipt_items_comm`, `purchase_receipt_items_man`, `purchase_receipt_requests`, `purchase_receipts`, `suppliers` |
| `appointments` | 2 | `appointments`, `services` |
| `ecommerce` | 2 | `ecommerce_order_items`, `ecommerce_orders` |
| `notifications` | 6 | `email_logs`, `email_templates`, `notifications`, `push_notifications_history`, `push_subscriptions`, `scheduled_notifications` |
| `retail` | 3 | `retail_session_orders`, `retail_sessions`, `retail_settings` |
| `delivery`, `routes`, `tables`, `kitchen`, `reservations`, `tracking`, `loyalty`, `queue` | 8 | `delivery_orders`, `delivery_routes`, `dining_tables`, `kitchen_tasks`, `loyalty_points`, `reservations`, `service_queue`, `tracking_gps` |
| **Total condicional a modulos inactivos** | **50** | |

Estos 50 objetos no deben crearse solo para alcanzar una cifra de tablas. Su inclusion requiere una activacion de modulo aprobada y sus dependencias correspondientes.

## Manifiesto y conteo esperado

`tenant_provisioning_manifest` es una tabla de control, no un modulo funcional; no existe actualmente y el provisionador la crea al completar el schema. Proyeccion para los modulos activos:

```text
44 tablas actuales + 27 tablas funcionales requeridas + 1 manifiesto = 72 tablas base
```

El numero **103** no se deriva de los modulos activos consultados ni del mapa de tablas del provisionador v3. Supera la proyeccion en 31 tablas y requeriria ampliar el alcance/activar modulos adicionales. El valor final debe recalcularse con `information_schema.tables` despues de una reconciliacion aprobada; no registrar 103 como meta por defecto.
