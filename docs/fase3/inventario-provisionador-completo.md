# Inventario del provisionador dividido — Fase 3

## Archivos revisados

- `src/db/functions/provision_business_tenant.sql` — wrapper y función legacy principal.
- `src/db/functions/provision_business_tenant_structure.sql` — función de estructura; delega a la función legacy.
- `src/db/functions/provision_business_tenant_seed.sql` — seeds de roles, MATRIZ, 001, CENTRAL, SRI, migraciones, usuario y asignaciones.

La función legacy tiene aproximadamente 212 KB y 4380 líneas. No debe considerarse cargada/verificada en el SQL API por el hecho de existir en el repositorio.

## Inventario estático de tablas

Se extrajeron 122 nombres únicos de tablas declaradas por el provisionador legacy dividido por módulos:

- Core: roles, users, settings, business_profile, branches, warehouses, emission_points, sri_sequences, user_branch_assignments, customers, categories, products, audit_logs.
- POS/caja: daily_order_counter, pos_discounts, pos_orders, pos_order_items, pos_payments, print_consumers, print_attempts, print_resolutions, pos_order_discounts, coupons, cash_register_journals, cash_register_openings, cash_register_sessions, cash_register_closing, cash_register_journal_participants, incomes_extras, order_collaborators.
- Inventario: inventory_physical, inventory_physical_categories, inventory_physical_items, inventory_movements, product_stock, recipes, raw_materials, recipe_ingredients, raw_material_movements, raw_material_stock, stock_transfers, stock_transfer_items, production_batches, production_batch_items.
- Compras/proveedores: suppliers, purchase_orders, purchase_order_items_comm, purchase_order_items_man, purchase_order_item_suppliers, purchase_receipts, purchase_receipt_requests, purchase_receipt_items, purchase_receipt_items_comm, purchase_receipt_items_man, raw_material_supplier_history, product_supplier_history, fifo_lots.
- Contabilidad: expense_categories, expenses, income_categories, incomes, accounts_payable, accounts_payable_payments, accounts_receivable, receivable_payments.
- Facturación: einvoice_config, einvoices, credit_notes, credit_note_applications, credit_note_balances, refund_requests, debit_notes, einvoice_voids, einvoice_remissions, einvoice_reports, einvoice_retentions.
- Empleados/nómina: employees, employee_branch_assignments, worked_hours, attendance_records, employee_schedules, employee_leaves, employee_payrolls, employee_payroll_details.
- CRM/restaurante/delivery: crm_interactions, crm_custom_segments, email_campaigns, dining_tables, kitchen_tasks, reservations, delivery_orders, delivery_routes, tracking_gps, services, appointments.
- Ecommerce/notificaciones/retail: loyalty_points, service_queue, ecommerce_orders, ecommerce_order_items, notifications, email_templates, email_logs, push_subscriptions, push_notifications_history, scheduled_notifications, retail_settings, retail_sessions, retail_session_orders.
- Agua/activos: water_containers, water_distribution_settings, water_customer_balances, water_distribution_routes, water_distribution_route_items, water_distribution_route_deliveries, water_distribution_delivery_items, water_distributor_bonus_settings, water_distributor_bonus_ledger, water_container_movements, water_pos_sales.
- Misceláneo: reports_cache, tenant_provisioning_manifest, schema_migrations.

Condición: el legacy crea por módulos; no se debe asumir que las 122 estén en cualquier tenant.

## Constraints, índices, triggers, funciones y secuencias

La estructura dividida no contiene de forma independiente el DDL completo de las tablas: delega a `provision_business_tenant_legacy`. Por tanto no se puede afirmar que el inventario dividido es 103/102 sin cargar y ejecutar la legacy.

El seed crea:

- roles owner/admin/manager/cashier;
- branches MATRIZ;
- emission_points 001;
- warehouses CENTRAL;
- sri_sequences 01/04/05/06/07;
- schema_migrations 3 versiones;
- users creador por ID;
- user_branch_assignments creador/MATRIZ;
- public.business_users owner.

## Datos base

El seed actual usa `format('%I')` y `ON CONFLICT`, pero depende de:

- tenant role owner;
- public.users creador;
- public.roles code='owner';
- tablas branches/emission_points/warehouses/sri_sequences/tenant_provisioning_manifest existentes.
