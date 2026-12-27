# F — Inventario estático del provisionador

Fuente: `src/db/functions/provision_business_tenant.sql`.

## Alcance

El archivo crea core siempre y bloques adicionales condicionados por `v_modules`.

## Objetos base siempre creados

- roles
- users
- settings
- business_profile
- branches
- warehouses
- emission_points
- sri_sequences
- user_branch_assignments
- customers
- categories
- products
- audit_logs

## Tablas por módulos observadas

- empleados: employees, employee_branch_assignments
- agua/activos retornables: water_containers, water_distribution_settings, water_customer_balances, water_distribution_routes, water_distribution_route_items, water_distribution_route_deliveries, water_distribution_delivery_items, water_distributor_bonus_settings, water_distributor_bonus_ledger, water_pos_sales, water_container_movements
- POS/activos: daily_order_counter, pos_discounts, pos_orders, print_consumers, print_attempts, print_resolutions, pos_order_items, pos_payments, pos_order_discounts, coupons, cash_register_journals, cash_register_openings, cash_register_sessions, cash_register_closing, cash_register_journal_participants, incomes_extras, order_collaborators
- inventario: inventory_physical, inventory_physical_categories, inventory_physical_items, inventory_movements, product_stock, recipes, raw_materials, recipe_ingredients, raw_material_movements, raw_material_stock, stock_transfers, stock_transfer_items, production_batches, production_batch_items
- cartera/compras: accounts_receivable, receivable_payments, suppliers, purchase_orders, purchase_order_items_comm, purchase_order_items_man, purchase_order_item_suppliers, purchase_receipts, purchase_receipt_requests, purchase_receipt_items, purchase_receipt_items_comm, purchase_receipt_items_man, raw_material_supplier_history, product_supplier_history, fifo_lots
- contabilidad: expense_categories, expenses, income_categories, incomes, accounts_payable, accounts_payable_payments
- restaurant/delivery/appointments: dining_tables, kitchen_tasks, reservations, delivery_orders, delivery_routes, tracking_gps, services, appointments
- empleados/nómina: worked_hours, attendance_records, employee_schedules, employee_leaves, employee_payrolls, employee_payroll_details
- CRM/loyalty/queue/ecommerce: crm_interactions, crm_custom_segments, email_campaigns, loyalty_points, service_queue, ecommerce_orders, ecommerce_order_items
- notificaciones: notifications, email_templates, email_logs, push_subscriptions, push_notifications_history, scheduled_notifications
- facturación: einvoice_config, einvoices, credit_notes, credit_note_applications, credit_note_balances, refund_requests, debit_notes, einvoice_voids, einvoice_remissions, einvoice_reports, einvoice_retentions
- retail: retail_settings, retail_sessions, retail_session_orders
- reports: reports_cache

## Datos base

- Roles: inserta `owner`, `admin` y `cashier` condicionado a POS. No se encontró inserción explícita de `manager`.
- `CENTRAL`: inserta warehouse CENTRAL.
- No se encontraron seeds de `MATRIZ`, punto `001`, secuencias SRI inicializadas, `business_users` creador-owner, asignación creador-MATRIZ o `schema_migrations`.
- Manifiesto: crea `tenant_provisioning_manifest`.

Estado: inventario nominal estático, no reconciliado columna por columna.
