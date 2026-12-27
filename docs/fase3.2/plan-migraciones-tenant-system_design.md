# Plan de migraciones tenant: `tenant_system_design`

## Estado de historial

`tenant_system_design.schema_migrations` contiene actualmente solo:

- `core_00001-add-pos-order-inventory-processed-at`
- `core_00002-create-receivable-payments`
- `einvoicing_00001-add-p12-base64`

No hay registro de las migraciones tenant `core` 00014 a 00021. En el repositorio hay ocho archivos/versiones tenant en ese rango, porque no existe una migracion `src/db/migrations/tenant/core/00015-*.sql` y existen dos archivos 00018. `control-plane/00015-business-modules.sql` no es una migracion tenant y no debe ejecutarse contra el schema.

## Migraciones ausentes y aplicabilidad

| Version tenant | Estado | Aplicabilidad / dependencia |
|---|---|---|
| `core_00014-water-route-delivery-editing` | Ausente | No aplica al alcance activo: depende de tablas de distribucion de agua, ausentes porque `activos_retornables` no esta activo. El bloque retorna sin cambios si faltan esas tablas. |
| `core_00016-link-order-payments-to-cash-sessions` | Ausente | Aplica a POS. Requiere `pos_payments` y, para agregar la FK, `cash_register_sessions`; agrega `session_id` e indice. |
| `core_00017-expenses-branch-id` | Ausente | Aplica a `expenses` presente. Requiere primero `branches`; agrega FK e indice. |
| `core_00018-accounts-payable-branch-id` | Ausente | Aplica a `accounts_payable` presente. Requiere primero `branches`; agrega FK e indice. |
| `core_00018-employee-branch-assignments` | Ausente | Aplica a POS porque el provisionador crea la tabla de asignaciones en la ruta POS. Requiere `employees`, `branches` y `user_branch_assignments`; crea la tabla e importa asignaciones con `ON CONFLICT DO NOTHING`. |
| `core_00019-employee-schedule-branch-id` | Ausente | Diferir: `employee_schedules` no existe y el modulo `employees` no esta activo. No ejecutar como no-op si se pretende habilitar empleados despues. |
| `core_00020-safe-order-printing` | Ausente | Aplica a POS; requiere `pos_orders` y sus columnas `branch_id`/`emission_point_id` antes de crear el indice de recuperacion. Agrega columnas, checks/indices y actualiza `print_status` segun `printed`. |
| `core_00021-corrective-safe-order-printing` | Ausente | Aplica a POS despues de 00020. Crea `print_consumers`, `print_attempts`, `print_resolutions` y el enlace `print_attempt_id`; requiere `branches`. |

Las versiones 00014 y 00019 son no aplicables ahora; las seis restantes tienen dependencias dentro del alcance activo. 00014 contiene `UPDATE` de datos, pero su guarda devuelve sin cambios en este tenant mientras falten las tablas de agua; 00020 contiene un `UPDATE` y 00018 de asignaciones contiene un `INSERT`. Esta lista es un plan, no ejecucion.

## Orden propuesto

1. Reconciliar primero la estructura base compartida y crear `branches`, `warehouses`, `emission_points` y `user_branch_assignments`, junto con las tablas POS necesarias.
2. Aplicar 00017 y ambos 00018 solo cuando `branches`/tablas relacionadas existan; aplicar 00016 despues de `cash_register_sessions`.
3. Antes de 00020, reconciliar `pos_orders.branch_id` y `emission_point_id`, validar la conversion de `printed` a `print_status` y revisar los datos que su `UPDATE` afectara.
4. Aplicar 00020 y despues 00021; comprobar checks, FK e indices creados y verificar su estado validado.
5. Dejar 00014 y 00019 pendientes mientras sus modulos/tablas no esten en alcance. Si se activan en el futuro, aplicar sus cambios antes de registrar su version como completada.
6. Para las columnas, constraints e indices del diff de Fase 3.1 que no cubren esas migraciones, preparar DDL complementario idempotente basado en los CSV; validar duplicados, nulos y huerfanos antes de cada constraint.

## Riesgo del runner existente

`src/db/migrate.js` siempre recorre el directorio `core` y registra la version despues de cada archivo aunque el `DO` de la migracion haya retornado sin cambios por una tabla ausente. Por ello, correr el runner sobre el schema actual puede marcar 00014/00019 (y otras migraciones con guardas) como aplicadas sin ejecutar su DDL. No usar `migrateTenant` sin primero ordenar las dependencias y resolver este comportamiento de no-op/registro. La migracion 00020 tampoco esta protegida por una guarda de precondiciones y puede fallar si las columnas del indice no existen.

Las 48 columnas, 33 constraints y 22 indices faltantes de Fase 3.1 son el diff de tablas ya presentes. No incluye las 27 tablas funcionales faltantes para modulos activos ni debe mezclarse con los 50 objetos de modulos inactivos.
