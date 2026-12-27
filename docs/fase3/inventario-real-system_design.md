# Inventario real — tenant_system_design

## Tablas

El tenant tiene 44 tablas base según el catálogo consultado en el branch de producción.

Ejemplos:

accounts_payable, accounts_payable_payments, accounts_receivable, audit_logs,
business_profile, cash_register_closing, cash_register_openings, categories,
coupons, credit_notes, crm_custom_segments, crm_interactions, customers,
daily_order_counter, einvoice_config, einvoices, email_campaigns, employees,
expense_categories, expenses, income_categories, incomes, incomes_extras,
inventory_movements, inventory_physical, inventory_physical_categories,
inventory_physical_items, order_collaborators, pos_discounts,
pos_order_discounts, pos_order_items, pos_orders, pos_payments, products,
raw_material_movements, raw_materials, receivable_payments,
recipe_ingredients, recipes, reports_cache, roles, schema_migrations,
settings, users.

## Objetos clave ausentes

Las siguientes tablas no existen en el tenant:

- branches
- warehouses
- emission_points
- sri_sequences
- user_branch_assignments
- cash_register_sessions
- product_stock
- tenant_provisioning_manifest

Además, roles tiene 0 filas en el catálogo consultado y no se confirmaron seeds base.

## Conteos de objetos

- Constraints: 104.
- Índices: 145.
- Triggers: 1.
- Funciones: 2.
- Secuencias: 22.

Los CSV reales disponibles cubren subsets críticos y no el diff exhaustivo completo.
