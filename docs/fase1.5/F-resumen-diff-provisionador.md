# F — Resumen parcial del diff contra provisionador

Estado: **PARCIAL**. No se cerró el inventario estático completo del provisionador ni la reconciliación exhaustiva por tenant en esta ejecución.

Alcance verificable:

- El provisionador contiene bloques core y módulos; el inventario nominal supera 128 CREATE TABLE.
- Los tenants productivos tienen 39–62 tablas y difieren del provisionador/referencia.
- Reconciliación completa de tablas, columnas, constraints, índices, triggers, funciones y secuencias no fue persistida automáticamente en esta sesión.

Evidencia disponible:

- El provisionador declara un conjunto amplio de tablas core y por módulos.
- Los tenants productivos difieren en tablas/estructura y no tienen correspondencia uno-a-uno con `tenant_prueba_final`.
- `tenant_restaurante_de_asados_mileika_2.receivable_payments` no existe en el catálogo consultado, por lo que la consulta candidata quedó parcial.

Bloqueadores:

- diff estructural completo provisionador vs tenant por columnas/constraints/índices/triggers/funciones/secuencias;
- alineación C3 no reconciliada;
- numeración/duplicados adicionales no cerrados;
- migraciones históricas diferentes;
- validación de business-user/MATRIZ/001/SRI pendiente.

Piloto recomendado condicionado: `tenant_system_design`, sujeto a cierre de bloqueadores.

