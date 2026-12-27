# Validación del provisionador contra `tenant_prueba_final`

**Fecha:** 2026-12-21 23:55 (-05:00)  
**Autor:** DBA senior PostgreSQL (Copilot SDK in VS Code)  
**Modo:** Solo lectura / diseño. No se ejecutaron DDL, DML, migraciones ni escrituras.

## Resumen ejecutivo

**Resultado: PARCIAL.** `provision_business_tenant.sql` cubre casi todas las tablas observadas en `tenant_prueba_final`, pero no puede considerarse completo para el nacimiento de un negocio nuevo con la estructura nueva.

Hallazgos principales:

1. Por nombres de tabla, el provisionador cubre todas las tablas de `tenant_prueba_final` salvo `schema_migrations`.
2. El provisionador tiene tablas adicionales frente a `tenant_prueba_final`; varias son módulos opcionales, pero otras deberían considerarse obsoletas/no activadas hasta confirmar su uso.
3. Las columnas multi-sucursal/multi-caja solicitadas están presentes en el provisionador para POS/caja/inventario/facturación en los objetos revisados.
4. `role_permissions` no existe en `tenant_prueba_final` ni en el provisionador; los roles usan `permissions JSONB` en `roles`.
5. La semilla no crea:
   - sucursal `MATRIZ`;
   - punto de emisión `001`;
   - secuencias SRI inicializadas;
   - `schema_migrations`;
   - asignación del creador a `MATRIZ`;
   - rol tenant `manager`;
   - evidente creación/alta de `business_users` del creador.
6. La bodega `CENTRAL` sí se crea por el provisionador.
7. El manifiesto `tenant_provisioning_manifest` sí se crea.
8. Los roles `owner` y `cashier` existen, con matices: se crea `owner`; no `manager`; se crea `admin`, no `manager`; `cashier` sólo si el módulo `pos` está habilitado.
9. Un esquema existente vacío sin manifiesto no es abortado; pasa a aprovisionamiento. Un esquema no vacío sin manifiesto sí aborta. Un manifiesto existente pero distinto aborta por `RAISE EXCEPTION`.
10. El manifiesto firmado se calcula antes de crear el manifiesto y se crea con el resultado.

## 1. Alcance y evidencia

Fuentes revisadas:

- `src/db/functions/provision_business_tenant.sql`.
- `src/db/migrations/tenant/` (archivos core/einvoicing existentes).
- Catálogo Neon de `tenant_prueba_final` mediante `information_schema.tables`.
- Catálogo Neon de columnas solicitadas mediante `information_schema.columns`.

No se comparó por contenido de columnas/constraints/indexes tenant completos; la conclusión sobre tablas se basa en nombres y revisión estática. No se ejecutó ningún cambio.

## 2. Diff de tablas

### 2.1 `tenant_prueba_final` que no aparecen en el provisionador

| Tabla | Resultado |
|---|---|
| `schema_migrations` | No está creada por `provision_business_tenant.sql`; normalmente la crea `migrate.js`/migrador tenant. |

Todas las demás 102 tablas base observadas tienen correspondencia nominal en el provisionador. Debe verificarse que existan con la misma estructura completa; el provisionador puede declarar tablas iguales por nombre pero columnas/constraints distintas a la referencia.

Consulta usada:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'tenant_prueba_final'
  AND table_type = 'BASE TABLE'
ORDER BY table_name;
```

### 2.2 Tablas del provisionador que no están en `tenant_prueba_final`

Las siguientes aparecen en el archivo del provisionador y no en el catálogo leído de `tenant_prueba_final`:

- `appointments`
- `delivery_orders`
- `delivery_routes`
- `tracking_gps`
- `ecommerce_orders`
- `ecommerce_order_items`
- `loyalty_points`
- `notifications`
- `email_templates`
- `email_logs`
- `push_subscriptions`
- `push_notifications_history`
- `scheduled_notifications`
- `retail_settings`
- `retail_sessions`
- `retail_session_orders`
- `reservations`
- `service_queue`
- `services`

También `schema_migrations` no aparece en la extracción de nombres del provisionador, mientras sí existe en desarrollo.

Estas tablas no deben llamarse automáticamente obsoletas: el provisionador parece haberlas creado bajo módulos adicionales. La decisión requiere confirmar módulos habilitados y uso de código. Antes de eliminar, deben clasificarse como opcionales vigentes u obsoletas.

Posibles candidatas a obsolescencia sólo si el módulo fue retirado:

- `ecommerce_*`
- `loyalty_points`
- `notifications`
- `email_templates`, `email_logs`
- `push_*`
- `scheduled_notifications`
- `retail_*`
- `reservations`, `delivery_*`, `tracking_gps`, `appointments`, `services`, `service_queue`

El tenant de referencia no las tiene; puede ser porque no se habilitaron módulos o porque la estructura de referencia fue creada antes/diferente.

### 2.3 Tablas nominalmente iguales que requieren diff estructural

No se afirma equivalencia de columnas sólo por coincidencia de nombre. Prioridad:

- `cash_register_sessions`
- `cash_register_openings`
- `cash_register_closing`
- `cash_register_journals`
- `cash_register_journal_participants`
- `pos_orders`
- `einvoices`
- `sri_sequences`
- `product_stock`
- `warehouses`
- `emission_points`
- `user_branch_assignments`
- `roles`
- `schema_migrations`

## 3. Columnas nuevas solicitadas

### 3.1 Evidencia estática del provisionador

El provisionador contiene:

| Objeto | Campo | Evidencia |
|---|---|---|
| `pos_orders` | `branch_id`, `emission_point_id` | líneas alrededor de 1114 y 1134/1178 |
| `cash_register_sessions` | `branch_id`, `emission_point_id` | líneas alrededor de 1517–1542 |
| `product_stock` | `branch_id` y/o `warehouse_id` | bloque alrededor de 1845 |
| `warehouses` | `branch_id` | bloque alrededor de 444 |
| `emission_points` | `branch_id` | bloque alrededor de 596 |
| `einvoices` | `emission_point_id` | bloque alrededor de 3726–3765 |
| `sri_sequences` | `emission_point_id` | bloque alrededor de 611 |

El inventario de columnas de referencia confirma las tablas y la existencia de campos solicitados, pero se debe revisar cada tipo/nulabilidad/default/constraint contra el provisionador.

Consulta usada:

```sql
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'tenant_prueba_final'
  AND (
    (table_name = 'pos_orders'
      AND column_name IN ('branch_id', 'emission_point_id'))
    OR (table_name = 'cash_register_sessions'
      AND column_name IN ('branch_id', 'emission_point_id'))
    OR (table_name = 'product_stock' AND column_name = 'branch_id')
    OR (table_name = 'warehouses' AND column_name = 'branch_id')
    OR (table_name = 'emission_points' AND column_name = 'branch_id')
    OR (table_name = 'einvoices' AND column_name = 'emission_point_id')
    OR (table_name = 'sri_sequences' AND column_name = 'emission_point_id')
  )
ORDER BY table_name, ordinal_position;
```

El catálogo de referencia incluye `branch_id`/`emission_point_id` en los objetos solicitados según el alcance de la consulta.

### 3.2 `user_branch_assignments`

Sí está creada por el provisionador:

- PK `(user_id, branch_id)`;
- FK a `users` y `branches`;
- índice por `branch_id`.

Evidencia: `src/db/functions/provision_business_tenant.sql`, alrededor de líneas 623–631.

No se encontraron datos base que asignen al usuario creador.

### 3.3 Caja

El provisionador crea:

- `cash_register_sessions`;
- `cash_register_openings`;
- `cash_register_closing`;
- `cash_register_journals`;
- `cash_register_journal_participants`.

Hay que validar estructura completa y restricciones porque la referencia y el provisionador pueden tener evoluciones posteriores.

### 3.4 Roles / permisos

No existe `role_permissions` en `tenant_prueba_final` ni en el provisionador.

`roles` existe y el provisionador usa `permissions JSONB`.

No existe una tabla separada `role_permissions` en ninguna de las fuentes revisadas.

## 4. Datos base

| Elemento | ¿Provisionador? | Resultado |
|---|---|---|
| Rol `owner` | Sí | Se crea si hay módulos activos. |
| Rol `manager` | No | No se crea; se crea `admin` y no `manager`. |
| Rol `cashier` | Condicional | Sólo si `pos` está habilitado. |
| `business_users` creador-owner | No encontrado | No se encontró alta del creador en el provisionador. Depende de control-plane/previsión externa. |
| Asignación creador-MATRIZ | No | No hay inserción ni sucursal MATRIZ. |
| Punto `001` | No encontrado | La tabla existe, pero no se encontró seed. |
| Warehouse `CENTRAL` | Sí | Inserción `ON CONFLICT DO NOTHING`. |
| `sri_sequences` inicializadas | No encontrado | Tabla creada sin seed encontrado. |
| `schema_migrations` aplicado | No | No crea la tabla ni registra versiones. |
| Manifiesto estructural | Sí | `tenant_provisioning_manifest`, provisión version 3. |

### 4.1 Roles

El provisionador crea:

- `owner`;
- `admin`;
- `cashier` si `pos` está en módulos.

No crea `manager` aunque el objetivo pregunta por ese rol.

El seed `owner/admin/cashier` depende de `WHERE EXISTS (SELECT 1 FROM public.business_modules WHERE ... )`; si no hay módulos activos, los seeds pueden no ejecutarse.

### 4.2 Negocio/usuario creador

No se encontró en el archivo:

- inserción en `public.business_users`;
- resolución de usuario creador;
- asignación tenant;
- usuario tenant ligado al creador.

Puede estar fuera de la función, pero no forma parte del provisionador revisado.

### 4.3 MATRIZ / punto / secuencias

No se encontraron:

- `INSERT INTO branches` para MATRIZ;
- `INSERT INTO emission_points` para `001`;
- seed de `sri_sequences`.

Por tanto, un tenant provisionado puede tener tablas completas pero no poder operar multi-sucursal/punto sin una fase posterior.

### 4.4 Warehouse CENTRAL

Sí:

```text
INSERT INTO <schema>.warehouses
(code, name, type, description)
VALUES ('CENTRAL', 'Bodega Central', 'CENTRAL', ...)
```

con protección de única central.

### 4.5 Manifiesto

El provisionador crea `tenant_provisioning_manifest` con:

- `singleton`;
- `provisioner_version`;
- `modules`;
- `schema_signature`;
- `tables_created`;
- `provisioned_at`.

No usa el nombre alternativo `tenant_manifest`, pero sí cumple el propósito con `tenant_provisioning_manifest`.

## 5. Rechazo de esquemas existentes

### 5.1 Esquema existente sin manifiesto

- Si contiene relaciones/procedimientos/tipos tenant reconocidos, aborta:
  “Tenant schema ... is non-empty and has no provisioning manifest; refusing to treat it as new”.
- Si el schema existe pero está vacío según las comprobaciones, no aborta y continúa con creación.
- Por tanto: **no aborta incondicionalmente cualquier esquema existente**.

### 5.2 Manifiesto difiere

Si existe manifiesto, compara:

- `provisioner_version`;
- módulos esperados;
- firma actual vs almacenada.

Si difiere, lanza `55000` y se niega a mutar.

### 5.3 Idempotencia

Con manifiesto válido y firma estable devuelve éxito e `idempotent=true`.

El resultado final de una provisión nueva declara `idempotent=false`, incluso si internamente usa varios `IF NOT EXISTS/ON CONFLICT`.

Limitaciones:

- firma/manifestión puede fallar ante cambios legítimos de datos o objetos no incluidos;
- no se debe considerar idempotencia de datos si falta seed de sucursal/punto/usuario;
- el `CREATE SCHEMA IF NOT EXISTS` ocurre antes de comprobar objetos.

## 6. Qué falta para un negocio nuevo completo

### 6.1 Faltantes confirmados

1. Crear/registrar `schema_migrations` en el provisionador o garantizar que el workflow de migraciones lo crea inmediatamente.
2. Crear sucursal `MATRIZ`.
3. Crear punto `001` por sucursal/MATRIZ.
4. Inicializar `sri_sequences` document_type esperado.
5. Crear/altas para usuario creador y asignarlo a MATRIZ.
6. Crear/garantizar `business_users` para el creador como owner en control-plane.
7. Sembrar `manager` además de `admin` si el dominio exige ese rol.
8. Marcar/sembrar una sesión/caja legacy si el modelo no permite operación sin ella.
9. Alinear `schema_migrations` y manifiesto con la versión real estructural.

### 6.2 Posibles faltantes estructurales

No se puede afirmar faltantes por nombre porque casi todas las tablas objetivo tienen correspondencia. Sí deben investigarse:

- columnas/constraints difieren aunque el nombre coincide;
- índices adicionales de `tenant_prueba_final`;
- triggers/fks/views/functions/sequences.

### 6.3 SQL aditivo propuesto (no ejecutado)

```sql
-- Ejecutar dentro de una transacción/controlador por tenant.
-- Los identificadores se validan con format('%I') y no se interpolan sin allowlist.

-- 1) Tabla de migraciones si el workflow no la crea.
CREATE TABLE IF NOT EXISTS tenant_target.schema_migrations (
  id SERIAL PRIMARY KEY,
  version varchar(50) NOT NULL UNIQUE,
  module varchar(100) NOT NULL,
  description text,
  applied_at timestamptz DEFAULT now()
);
```

```sql
-- 2) Sucursal MATRIZ. Ajustar establishment code desde negocio si existe.
INSERT INTO tenant_target.branches (code, name, sri_establishment_code, active)
SELECT 'MATRIZ', 'MATRIZ', COALESCE($sri_establishment_code::varchar, '001'), true
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.branches
  WHERE code = 'MATRIZ'
);

CREATE UNIQUE INDEX IF NOT EXISTS branches_code_uq
  ON tenant_target.branches(code);
```

```sql
-- 3) Punto 001 por sucursal MATRIZ.
INSERT INTO tenant_target.emission_points
  (branch_id, code, description, sri_environment, is_default, active)
SELECT b.id, '001', 'Punto de emisión 001', '1', true, true
FROM tenant_target.branches b
WHERE b.code = 'MATRIZ'
  AND NOT EXISTS (
    SELECT 1 FROM tenant_target.emission_points ep
    WHERE ep.branch_id = b.id AND ep.code = '001'
  );

CREATE UNIQUE INDEX IF NOT EXISTS emission_points_default_uq
  ON tenant_target.emission_points(branch_id)
  WHERE is_default;
```

```sql
-- 4) Secuencias SRI inicializadas.
-- Document types de ejemplo; sustituir por el catálogo fiscal aprobado.
INSERT INTO tenant_target.sri_sequences
  (emission_point_id, document_type, current_sequence)
SELECT ep.id, dt.document_type, 0
FROM tenant_target.emission_points ep
CROSS JOIN (VALUES ('01'), ('04'), ('05'), ('06'), ('07')) dt(document_type)
WHERE ep.branch_id = (
  SELECT id FROM tenant_target.branches WHERE code = 'MATRIZ'
)
  AND ep.code = '001'
ON CONFLICT (emission_point_id, document_type) DO NOTHING;

CREATE UNIQUE INDEX IF NOT EXISTS sri_sequences_emission_document_uq
  ON tenant_target.sri_sequences(emission_point_id, document_type);
```

```sql
-- 5) Rol manager si es parte del contrato.
INSERT INTO tenant_target.roles (name, description, permissions)
SELECT 'manager', 'Gestión operativa', '[]'::jsonb
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.roles WHERE name = 'manager'
);
```

```sql
-- 6) Asignación del usuario creador a MATRIZ.
-- $creator_user_id debe resolverse y validarse.
INSERT INTO tenant_target.user_branch_assignments (user_id, branch_id)
SELECT $creator_user_id::uuid, b.id
FROM tenant_target.branches b
WHERE b.code = 'MATRIZ'
ON CONFLICT (user_id, branch_id) DO NOTHING;
```

```sql
-- 7) Alta control-plane del creador como owner.
-- Ejecutar en public y sólo después de validar negocio/usuario/rol.
INSERT INTO public.business_users
  (business_id, user_id, role_id, is_active)
SELECT b.id, $creator_user_id::uuid, r.id, true
FROM public.businesses b
JOIN public.roles r ON r.code = 'owner'
WHERE b.id = $business_id::uuid
  AND NOT EXISTS (
    SELECT 1 FROM public.business_users bu
    WHERE bu.business_id = b.id AND bu.user_id = $creator_user_id::uuid
  );
```

Los nombres/columnas exactos de `public.roles` y `public.business_users` deben validarse contra el control-plane real antes de ejecutar.

## 7. Tablas opcionales y módulos

El provisionador usa módulos para crear bloques:

- Core siempre crea base.
- POS/caixa depende de `pos`.
- Water depende de módulo(s) water.
- Employees depende de empleados.
- CRM depende de crm.
- Accounting/einvoicing según módulos.
- Delivery/kitchen/tables/retail/ecommerce pueden tener módulos específicos.

No debe afirmarse que todas las tablas opcionales se crean sólo si su módulo está habilitado sin revisar cada bloque. Sí se observa código condicionado por `ANY_MATCH(v_modules, ...)`.

### Agua

Tablas de agua presentes en el provisionador y/o referencia:

- `water_containers`
- `water_distribution_settings`
- `water_customer_balances`
- `water_distribution_routes`
- `water_distribution_route_items`
- `water_distribution_deliveries` / `water_distribution_delivery_items`
- `water_distributor_bonus_settings`
- `water_distributor_bonus_ledger`
- `water_container_movements`
- `water_pos_sales`

El alcance excluye agua. Debe mantenerse fuera de una migración; el provisionador sólo debe crear el conjunto si el módulo water está habilitado.

Nota: el nombre exacto puede variar (`water_distribution_route_deliveries` vs `water_distribution_deliveries`); el catálogo de referencia es la autoridad.

### Odontología

El provisionador no mostró bloques tenant odontología equivalentes a `tenant_odonto_smart` en la extracción revisada. Odontología está excluida.

### CRM

Ejemplos: `crm_interactions`, `crm_custom_segments`, `email_campaigns`.

El provisionador crea módulos CRM según el bloque de módulo correspondiente.

### Empleados/nómina

- `employees`
- `employee_branch_assignments`
- `employee_schedules`
- `employee_leaves`
- `employee_payrolls`
- `employee_payroll_details`
- `attendance_records`
- `worked_hours`

Se crean bajo módulos/bloques específicos y no deben asumirse siempre core.

### Delivery/tables/kitchen

- `dining_tables`
- `kitchen_tasks`
- `delivery_orders`
- `delivery_routes`
- `tracking_gps`

El provisionador contiene algunos de estos bajo módulos. Varias tablas adicionales no existen en `tenant_prueba_final`, por lo que el tenant de referencia puede no haber habilitado esos módulos.

### Retails/ecommerce/notificaciones

Tablas adicionales del provisionador no presentes en `tenant_prueba_final`:

- `retail_*`
- `ecommerce_*`
- `notifications/email/push/scheduled`
- `loyalty_points`

Su presencia depende de módulos, pero no se debe afirmar sin revisar cada módulo exacto.

## 8. Migraciones tenant

Las migraciones de tenant existentes no crean la estructura base completa; complementan:

- inventory-processed-at;
- receivable-payments;
- descuentos;
- warehouses;
- inventario;
- agua;
- caja/sesiones;
- branch backfills;
- safe printing;
- einvoicing p12.

El provisionador puede crear tablas que luego las migraciones alteran, por lo que `schema_migrations` es un artefacto externo del workflow de migración y no necesariamente del provisionador.

Los módulos deben coincidir con el manifiesto y `schema_migrations`; de lo contrario un tenant provisionado puede declarar estructura incompleta.

## 9. Lista priorizada de faltantes

### Críticos

- seed MATRIZ;
- seed punto 001;
- seed secuencias SRI;
- crear/registrar schema_migrations;
- alta public/business_users/owner;
- asignación creador-MATRIZ;
- manager si es requisito;
- reconciliar firma/manifiesto/migraciones.

### Altos

- diff completo de columnas/constraints/índices/triggers.
- política de caja/sesión inicial;
- seed de roles cuando no hay módulos activos;
- manejo de owner/manager/admin/cashier;
- permisos y módulos.

### Medio

- clasificación de tablas extra opcionales/obsoletas;
- retiro o gating de módulos no usados;
- validación de nombre del esquema existente vacío.

## 10. Recomendación

No declarar el provisionador completo hasta:

1. incorporar o garantizar `schema_migrations`;
2. incorporar seeds base aprobados;
3. completar control-plane;
4. ejecutar diff estructural completo contra `tenant_prueba_final`;
5. limpiar/validar módulos opcionales;
6. probar esquema vacío/no vacío/manifiesto.

## 11. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**
