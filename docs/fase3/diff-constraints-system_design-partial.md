# Diff parcial de constraints — `tenant_system_design`

## Estado

**Parcial.** El branch de desarrollo autorizado no contiene `tenant_system_design`; no se consultó producción. Se usan exclusivamente como evidencia histórica los archivos existentes de `docs/fase1.5/`.

## Cobertura disponible

- `A-constraints-system_design.csv`: 32 filas de datos. El inventario previo informa 104 constraints, por lo que este CSV no cubre el inventario completo.
- El snapshot registra en `pos_orders` cuatro constraints: PK y FKs hacia `users`, `customers` y `pos_discounts`.
- El SQL vigente del provisionador declara para `pos_orders` tres CHECK nuevos (`pos_orders_print_status_check`, `pos_orders_print_retry_count_check`, `pos_orders_print_consistency_check`) y FKs inline para `collaborator_id`, `branch_id` y `emission_point_id`. Ninguno figura en el snapshot parcial. La FK de `collaborator_id` depende además de la columna ausente en ese snapshot.

No se emite un total global de constraints faltantes ni producción-only: la lista de constraints real está incompleta y faltan los objetos del tenant en el branch consultable.

## Riesgos / trabajo pendiente

- Evaluar los CHECK nuevos contra históricos antes de aplicarlos; el snapshot no contiene los valores de filas.
- Comprobar huérfanos para las FKs nuevas. `E-huerfanos-system_design.csv` registra cero para cuatro verificaciones históricas, pero no cubre las FKs nuevas ni prueba la situación actual.
- Obtener un CSV completo de `pg_constraint` del branch autorizado y cotejar definición, validación y deferrability tabla por tabla.
