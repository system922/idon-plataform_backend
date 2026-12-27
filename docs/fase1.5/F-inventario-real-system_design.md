# F — Inventario real de tenant_system_design

## Tablas observadas

El CSV `tablas-system_design.csv` contiene 44 tablas.

Ejemplos relevantes: accounts_payable, accounts_receivable, audit_logs, business_profile, cajas, categorías, CRM, clientes, empleados, facturación, inventario, POS, compras, roles, settings, users.

## Objetos ausentes de destino nuevo en el tenant observado

La consulta de catálogo no encontró:

- branches
- warehouses
- emission_points
- sri_sequences
- user_branch_assignments
- cash_register_sessions
- product_stock
- tenant_provisioning_manifest

## Objetos presentes

- schema_migrations
- roles
- users
- settings
- business_profile

El tenant tiene triggers, funciones y secuencias exportados; el diff exhaustivo de columnas/constraints/índices requiere reconciliación por tabla.
