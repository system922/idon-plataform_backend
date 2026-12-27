# F — Bloqueadores tenant_system_design

## Bloqueadores críticos

1. Faltan branches, warehouses, emission_points, sri_sequences y user_branch_assignments.
2. Faltan cash_register_sessions y product_stock.
3. No se confirmó tenant_provisioning_manifest.
4. No se confirmó MATRIZ, punto 001, CENTRAL ni secuencias SRI inicializadas.
5. Se requiere diff completo provisionador/real de columnas, constraints, índices, triggers y funciones.
6. Migración no está lista hasta reconciliar estructura nueva.

## Datos positivos

- 0 secuencias misaligned.
- 0 vistas/matviews observadas.
- Roles/usuarios/settings/business_profile/tablas core existen nominalmente.
- schema_migrations presente.

## Recomendación

No declarar listo para migración. Es candidato piloto sólo después de completar/cerrar estructuras y datos base.
