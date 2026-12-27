# F — Diff provisionador vs tenant_system_design

## Tablas faltantes en tenant_system_design

Bloqueadas para la lista exhaustiva: el provisionador declara tablas y el tenant observado no tiene varias estructuras nuevas. Confirmado por catálogo:

- branches
- warehouses
- emission_points
- sri_sequences
- user_branch_assignments
- cash_register_sessions
- product_stock
- tenant_provisioning_manifest

## Posibles tablas producción-only

Requiere diff nominal exhaustivo contra el inventario provisionador. No debe afirmarse sin reconciliación automática completa.

## Columnas/constraints/índices/triggers

- No se cerró diff exhaustivo por falta de una exportación completa provisionador→inventario estructurado.
- CSVs reales disponibles permiten una comparación parcial de constraints críticas, índices críticos y trigger diario.
- Secuencias: 22 ownership, 5 aligned, 17 never_used, 0 misaligned.

## Datos base

- CENTRAL: no confirmado en tenant (warehouse ausente).
- MATRIZ: ausente (branches ausente).
- 001: ausente (emission_points ausente).
- sri_sequences: ausente.
- user_branch_assignments: ausente.
- roles: existe; owner/manager/cashier/admin no pudo verificarse exhaustivamente.
- business_users: fuera del tenant y no consultado por este alcance.
- schema_migrations: presente con 3 versiones.
