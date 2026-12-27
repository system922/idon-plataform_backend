# Bloqueadores críticos — tenant_system_design

## 1. Bloqueadores críticos confirmados

1. Faltan las ocho tablas críticas: branches, warehouses, emission_points, sri_sequences, user_branch_assignments, cash_register_sessions, product_stock y tenant_provisioning_manifest.
2. Faltan datos base: MATRIZ, 001, CENTRAL, secuencias SRI, manager y asignación creador-MATRIZ.
3. No existe schema completo de caja/sesión ni product_stock.
4. Faltan triggers de warehouse/product_stock.
5. Faltan/pueden diferir FKs hacia branches/emission_points/sessions.
6. El provisionador puede introducir UNIQUE nuevos document_number/code/date-user; se verificó 0 duplicados en la validación previa, pero no toda la estructura futura.
7. schema_migrations existe con tres migraciones, pero no coincide con 00014–00021 del destino de referencia.

## 2. Secuencias

- 22 secuencias totales.
- 5 aligned.
- 17 never_used.
- 0 misaligned.

No hay bloqueo por secuencia desalineada confirmado. Deben alinearse antes de carga si hay IDs manuales o tablas ausentes.

## 3. Recomendación

No declarar `tenant_system_design` listo para migración hasta:

1. agregar estructura nueva;
2. agregar datos base;
3. cerrar diff columna/constraint/índice exacto;
4. validar huérfanos y UNIQUE adicionales;
5. ensayar provisionador dividido y seeds;
6. validar schema_migrations.

Si se aprueba un piloto después de estos pasos, `tenant_system_design` sigue siendo el candidato más pequeño, pero no está listo hoy.
