# Validación del provisionador contra `tenant_prueba_final`

**Fecha:** 2026-12-21 23:59 (-05:00)  
**Autor:** DBA senior PostgreSQL (Copilot SDK in VS Code)  
**Modo:** Solo lectura. No se ejecutaron DDL, DML, migraciones ni escrituras.

## Resumen ejecutivo

**Resultado: PARCIAL, no completo.**

- El provisionador tiene correspondencia nominal con 102 de las 103 tablas base de `tenant_prueba_final`; la única tabla de referencia no creada nominalmente por el provisionador es `schema_migrations`.
- El provisionador contiene varias tablas que no existen en `tenant_prueba_final`; no deben declararse obsoletas sin confirmar módulos/código.
- Las columnas solicitadas están creadas nominalmente en los bloques revisados, sujeto a diff estructural completo de tipos, nullability y constraints.
- `role_permissions` no existe ni en `tenant_prueba_final` ni en el provisionador. Los permisos están en `roles.permissions`.
- Falta la creación/seeds de: sucursal `MATRIZ`, punto `001`, asignación del creador, secuencias SRI inicializadas y `schema_migrations`.
- El provisionador crea `CENTRAL`, pero no se encontró en él creación de `MATRIZ`, `001`, secuencias ni alta del creador en `public.business_users`.
- Crea `owner` y `cashier` condicionados a módulos/roles activos, crea `admin`, pero no crea `manager`.
- El rechazo de esquema no vacío sin manifiesto y el manifiesto distinto están implementados. Un esquema existente vacío sin manifiesto no se rechaza necesariamente y puede continuar; un esquema existente no vacío sí aborta.

## 1. Método y evidencia

Fuentes:

- `src/db/functions/provision_business_tenant.sql`.
- `src/db/migrations/tenant/core/` y `src/db/migrations/tenant/einvoicing/`.
- Catálogo de `tenant_prueba_final` en `idon-control-dev`, branch `br-steep-snow-bde2aul4`.

Consulta de tablas del tenant de referencia:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema='tenant_prueba_final'
  AND table_type='BASE TABLE'
ORDER BY table_name;
```

El resultado contiene 103 tablas base. La extracción estática del provisionador encontró correspondencias nominales para las tablas de referencia excepto `schema_migrations`.

## 2. Diff tabla por tabla

### 2.1 Tablas de referencia presentes en el provisionador

102 tablas presentes nominalmente:

| Tabla | Provisionador | Nota |
|---|---|---|
| accounts_payable | Sí | Condicionado accounting/pos |
| accounts_payable_payments | Sí | Contable |
| accounts_receivable | Sí | pos/accounting/… |
| attendance_records | Sí | employees |
| audit_logs | Sí | core |
| branches | Sí | core |
| business_profile | Sí | core |
| cash_register_closing | Sí | pos |
| cash_register_journal_participants | Sí | pos |
| cash_register_journals | Sí | pos |
| cash_register_openings | Sí | pos |
| cash_register_sessions | Sí | pos |
| categories | Sí | core |
| coupons | Sí | pos |
| credit_note_applications | Sí | einvoicing |
| credit_note_balances | Sí | einvoicing |
| credit_notes | Sí | einvoicing |
| crm_custom_segments | Sí | crm |
| crm_interactions | Sí | crm |
| customers | Sí | core |
| daily_order_counter | Sí | pos/activos_retornables |
| debit_notes | Sí | einvoicing |
| dining_tables | Sí | tables |
| einvoice_config | Sí | einvoicing |
| einvoice_remissions | Sí | einvoicing |
| einvoice_reports | Sí | einvoicing |
| einvoice_retentions | Sí | einvoicing |
| einvoice_voids | Sí | einvoicing |
| einvoices | Sí | einvoicing |
| email_campaigns | Sí | crm |
| emission_points | Sí | core |
| employee_branch_assignments | Sí | employees/pos |
| employee_leaves | Sí | employees |
| employee_payroll_details | Sí | employees |
| employee_payrolls | Sí | employees |
| employee_schedules | Sí | employees |
| employees | Sí | employees/pos |
| expense_categories | Sí | accounting/pos |
| expenses | Sí | accounting/pos |
| fifo_lots | Sí | inventory/purchases |
| income_categories | Sí | accounting |
| incomes | Sí | accounting |
| incomes_extras | Sí | pos |
| inventory_movements | Sí | inventory |
| inventory_physical | Sí | inventory |
| inventory_physical_categories | Sí | inventory |
| inventory_physical_items | Sí | inventory |
| kitchen_tasks | Sí | kitchen |
| order_collaborators | Sí | pos |
| pos_discounts | Sí | pos/activos_retornables |
| pos_order_discounts | Sí | pos/activos_retornables |
| pos_order_items | Sí | pos/activos_retornables |
| pos_orders | Sí | pos/activos_retornables |
| pos_payments | Sí | pos/activos_retornables |
| print_attempts | Sí | pos |
| print_consumers | Sí | pos |
| print_resolutions | Sí | pos |
| product_stock | Sí | inventory |
| product_supplier_history | Sí | compras/suppliers |
| production_batch_items | Sí | inventory |
| production_batches | Sí | inventory |
| products | Sí | core |
| purchase_order_item_suppliers | Sí | purchases |
| purchase_order_items_comm | Sí | purchases |
| purchase_order_items_man | Sí | purchases |
| purchase_orders | Sí | purchases |
| purchase_receipt_items | Sí | purchases |
| purchase_receipt_items_comm | Sí | purchases |
| purchase_receipt_items_man | Sí | purchases |
| purchase_receipt_requests | Sí | purchases |
| purchase_receipts | Sí | purchases |
| raw_material_movements | Sí | inventory |
| raw_material_stock | Sí | inventory |
| raw_material_supplier_history | Sí | purchases |
| raw_materials | Sí | inventory |
| receivable_payments | Sí | contable |
| recipe_ingredients | Sí | inventory |
| recipes | Sí | inventory |
| refund_requests | Sí | einvoicing |
| reports_cache | Sí | reports |
| roles | Sí | core |
| settings | Sí | core |
| sri_sequences | Sí | core |
| stock_transfer_items | Sí | inventory |
| stock_transfers | Sí | inventory |
| suppliers | Sí | suppliers |
| tenant_provisioning_manifest | Sí | provisionador |
| user_branch_assignments | Sí | core |
| users | Sí | core |
| warehouses | Sí | core |
| water_container_movements | Sí | activos_retornables |
| water_containers | Sí | activos_retornables |
| water_customer_balances | Sí | activos_retornables |
| water_distribution_delivery_items | Sí | activos_retornables |
| water_distribution_route_deliveries | Sí | activos_retornables |
| water_distribution_route_items | Sí | activos_retornables |
| water_distribution_routes | Sí | activos_retornables |
| water_distribution_settings | Sí | activos_retornables |
| water_distributor_bonus_ledger | Sí | activos_retornables |
| water_distributor_bonus_settings | Sí | activos_retornables |
| water_pos_sales | Sí | activos_retornables |
| worked_hours | Sí | employees |

El provisionador crea varias de estas bajo módulos opcionales. La presencia nominal no demuestra equivalencia de columnas, constraints, índices o triggers.

### 2.2 Tabla de referencia ausente en el provisionador

| Tabla | Estado |
|---|---|
| `schema_migrations` | Ausente en `provision_business_tenant.sql` |

El migrador fuera de la función puede crear esta tabla (`migrate.js`), pero no forma parte de la provisión de la función revisada.

### 2.3 Tablas del provisionador ausentes en `tenant_prueba_final`

Candidatas presentes en bloques del provisionador y no observadas en el tenant de referencia:

- `appointments`
- `delivery_orders`
- `delivery_routes`
- `ecommerce_order_items`
- `ecommerce_orders`
- `email_logs`
- `email_templates`
- `loyalty_points`
- `notifications`
- `push_notifications_history`
- `push_subscriptions`
- `reservations`
- `retail_session_orders`
- `retail_sessions`
- `retail_settings`
- `scheduled_notifications`
- `service_queue`
- `services`
- `tracking_gps`

No deben llamarse obsoletas automáticamente. Pueden haber sido creadas para módulos no habilitados en `tenant_prueba_final`, retirados o no desplegados. Se requiere confirmar código/módulos antes de eliminar.

## 3. Columnas nuevas

### Evidencia estática

El provisionador contiene:

| Objeto | Columnas | Evidencia |
|---|---|---|
| `pos_orders` | `branch_id`, `emission_point_id` | bloques alrededor de líneas 1114–1190 |
| `cash_register_sessions` | `branch_id`, `emission_point_id` | líneas 1517–1542 |
| `product_stock` | `branch_id`/estructura de warehouse | bloques 1845 y 2170 |
| `warehouses` | `branch_id` | líneas 444–475 |
| `emission_points` | `branch_id` | líneas 596–609 |
| `einvoices` | `emission_point_id` | líneas 3726–3765 |
| `sri_sequences` | `emission_point_id` | líneas 611–618 |

Consulta puntual usada:

```sql
SELECT table_name,column_name,data_type,is_nullable,column_default
FROM information_schema.columns
WHERE table_schema='tenant_prueba_final'
  AND (
    (table_name='pos_orders'
      AND column_name IN ('branch_id','emission_point_id'))
    OR (table_name='cash_register_sessions'
      AND column_name IN ('branch_id','emission_point_id'))
    OR (table_name='product_stock' AND column_name='branch_id')
    OR (table_name='warehouses' AND column_name='branch_id')
    OR (table_name='emission_points' AND column_name='branch_id')
    OR (table_name='einvoices' AND column_name='emission_point_id')
    OR (table_name='sri_sequences' AND column_name='emission_point_id')
  )
ORDER BY table_name,ordinal_position;
```

La existencia en ambos catálogos no sustituye el diff de tipos/constraints; debe hacerse por cada objeto.

### `user_branch_assignments`

Sí: creada con PK `(user_id, branch_id)`, FKs a `users` y `branches`, e índice por `branch_id`. Evidencia: líneas 623–631.

No se encontró inserción para asignar al usuario creador.

### Caja

Sí están creadas:

- `cash_register_sessions`;
- `cash_register_openings`;
- `cash_register_closing`;
- `cash_register_journals`;
- `cash_register_journal_participants`.

La equivalencia estructural completa con `tenant_prueba_final` sigue pendiente.

### Roles y permisos

- `roles` sí existe.
- `permissions` es JSONB en `roles`.
- `role_permissions` no existe en el provisionador ni en `tenant_prueba_final`.

## 4. Datos base

| Elemento | Estado |
|---|---|
| Rol `owner` | Se intenta crear si existen módulos activos |
| Rol `manager` | No; se crea `admin`, no `manager` |
| Rol `cashier` | Sólo si `pos` está habilitado |
| `business_users` creador como owner | No encontrado en la función |
| Usuario tenant creador/asignación MATRIZ | No encontrado |
| sucursal `MATRIZ` | No encontrado |
| punto `001` | No encontrado |
| warehouse `CENTRAL` | Sí, se inserta |
| `sri_sequences` inicializadas | No encontrado |
| `schema_migrations` | No creado por la función |
| Manifiesto | Sí: `tenant_provisioning_manifest` |

El seed de roles depende de módulos activos; si no hay módulos activos el `WHERE EXISTS` puede impedir seeds. El nombre `manager` no aparece como rol sembrado; sí existe `admin`.

La rama `CENTRAL` se crea con `code/name/type/description`, pero no se crean sucursal, punto y secuencias relacionados.

## 5. Rechazo de esquemas existentes

### Sin manifiesto

- Si el esquema contiene relaciones, procedimientos o tipos reconocidos, aborta:
  `Tenant schema ... is non-empty and has no provisioning manifest; refusing to treat it as new`.
- Si existe como schema vacío sin objetos detectados, no se aborta necesariamente y continúa.
- Por tanto no hay rechazo incondicional de “todo esquema existente”.

### Manifiesto diferente

Sí aborta cuando existe manifiesto y difiere:

- `provisioner_version`;
- `modules`;
- firma estructural.

Lanza `55000`.

### Idempotencia

Con manifiesto válido y firma estable retorna `idempotent=true`.

Limitaciones:

- no es idempotencia de seeds completos si faltan MATRIZ/001/creator;
- la firma puede cambiar ante estructuras o tipos no esperados;
- el resultado de una provisión nueva puede declarar `idempotent=false`.

## 6. Faltantes y SQL aditivo propuesto

SQL genérico (no ejecutado). `tenant_target` debe reemplazarse mediante identificador validado/allowlist.

### 6.1 `schema_migrations`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.schema_migrations (
  id SERIAL PRIMARY KEY,
  version varchar(50) NOT NULL UNIQUE,
  module varchar(100) NOT NULL,
  description text,
  applied_at timestamptz DEFAULT now()
);
```

### 6.2 Sucursal MATRIZ

```sql
INSERT INTO tenant_target.branches
  (code, name, sri_establishment_code, active)
SELECT 'MATRIZ', 'MATRIZ', $sri_establishment_code, true
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.branches
  WHERE upper(code)='MATRIZ'
);

CREATE UNIQUE INDEX IF NOT EXISTS branches_code_uq
  ON tenant_target.branches(code);
```

Si el esquema destino ya tiene una sucursal, la política puede preferir renombrarla/mapearla a MATRIZ en vez de crear una segunda.

### 6.3 Punto 001

```sql
INSERT INTO tenant_target.emission_points
  (branch_id, code, description, sri_environment, is_default, active)
SELECT b.id, '001', 'Punto de emisión 001', '1', true, true
FROM tenant_target.branches b
WHERE b.code='MATRIZ'
  AND NOT EXISTS (
    SELECT 1 FROM tenant_target.emission_points ep
    WHERE ep.branch_id=b.id AND ep.code='001'
  );

CREATE UNIQUE INDEX IF NOT EXISTS emission_points_branch_code_uq
  ON tenant_target.emission_points(branch_id, code);

CREATE UNIQUE INDEX IF NOT EXISTS emission_points_default_uq
  ON tenant_target.emission_points(branch_id)
  WHERE is_default;
```

### 6.4 `sri_sequences`

Ejemplo de tipos documentales aprobados:

```sql
INSERT INTO tenant_target.sri_sequences
  (emission_point_id, document_type, current_sequence)
SELECT ep.id, d.document_type, 0
FROM tenant_target.emission_points ep
CROSS JOIN (VALUES ('01'), ('04'), ('05'), ('06'), ('07')) d(document_type)
WHERE ep.branch_id=(SELECT id FROM tenant_target.branches WHERE code='MATRIZ')
  AND ep.code='001'
ON CONFLICT (emission_point_id, document_type) DO NOTHING;

CREATE UNIQUE INDEX IF NOT EXISTS sri_sequences_emission_document_uq
  ON tenant_target.sri_sequences(emission_point_id, document_type);
```

### 6.5 Rol manager

```sql
INSERT INTO tenant_target.roles (name, description, permissions)
SELECT 'manager', 'Gestión operativa', '[]'::jsonb
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.roles WHERE name='manager'
);
```

### 6.6 Asignación creador–MATRIZ

```sql
INSERT INTO tenant_target.user_branch_assignments (user_id, branch_id)
SELECT $creator_user_id::uuid, b.id
FROM tenant_target.branches b
WHERE b.code='MATRIZ'
ON CONFLICT (user_id, branch_id) DO NOTHING;
```

### 6.7 Alta control-plane creador como owner

Las columnas exactas deben confirmarse contra el esquema real:

```sql
INSERT INTO public.business_users
  (business_id, user_id, role_id, is_active)
SELECT b.id, $creator_user_id::uuid, r.id, true
FROM public.businesses b
JOIN public.roles r ON r.code='owner'
WHERE b.id=$business_id::uuid
  AND NOT EXISTS (
    SELECT 1
    FROM public.business_users bu
    WHERE bu.business_id=b.id
      AND bu.user_id=$creator_user_id::uuid
  );
```

### 6.8 Otros faltantes estructurales

Además de los seeds, deben compararse contra `tenant_prueba_final`:

- tipos/defaults/nullability/identity/generated;
- constraints PK/UNIQUE/FK/CHECK/EXCLUSION;
- índices;
- triggers y funciones;
- vistas/matviews;
- secuencias/owners;
- firma/manifiesto.

## 7. Tablas opcionales

### Agua

Tablas presentes/excluidas:

- `water_containers`;
- `water_distribution_settings`;
- `water_customer_balances`;
- `water_distribution_routes`;
- `water_distribution_route_items`;
- `water_distribution_route_deliveries`;
- `water_distribution_delivery_items`;
- `water_distributor_bonus_settings`;
- `water_distributor_bonus_ledger`;
- `water_container_movements`;
- `water_pos_sales`.

El provisionador las crea en bloques condicionados por `activos_retornables` o `pos`; no deben asumirse como core. Agua está excluida del alcance solicitado.

### Odontología

No se observaron tablas odontología en `tenant_prueba_final`, y el provisionador no las creó en el bloque revisado. Están excluidas.

### CRM

- `crm_interactions`;
- `crm_custom_segments`;
- `email_campaigns`.

Condicionadas por módulo `crm`.

### Empleados/nómina

- `employees`;
- `employee_branch_assignments`;
- `employee_schedules`;
- `employee_leaves`;
- `employee_payrolls`;
- `employee_payroll_details`;
- `attendance_records`;
- `worked_hours`.

`employee_branch_assignments` aparece en bloques de employees/pos y nómina bajo `employees`.

### Delivery/restaurantes/appointment

- `dining_tables`, `kitchen_tasks` por `tables`/`kitchen`;
- `delivery_orders` por `delivery`;
- `delivery_routes`, `tracking_gps` por `routes`/`tracking`;
- `services`, `appointments` por `appointments`;
- `reservations` por `reservations`.

El provisionador controla estas tablas por módulo.

### Ecommerce/notificaciones/retail

Están condicionadas por módulos `ecommerce`, `notifications`, `retail`, `loyalty`, `queue`. Varias no están en `tenant_prueba_final`, por lo que no se puede concluir obsolescencia sin confirmar módulos/código.

## 8. Migraciones

Las migraciones tenant no crean toda la estructura base. Complementan/alteran:

- inventario/warehouses;
- caja/sesiones;
- receivables;
- branches;
- printing;
- employee assignments;
- water;
- einvoicing.

El provisionador no crea `schema_migrations`. El migrador externo lo crea, por lo que una provisión nueva puede quedar sin esa tabla a menos que el workflow llame al migrador inmediatamente.

## 9. Obsoletas en provisionador

Clasificación propuesta:

**Posibles vigentes en módulos no habilitados:** 19 tablas adicionales listadas.

**No declarar obsoletas hasta:**

- confirmar que el módulo existe y está retirado;
- confirmar que no existe ruta/código;
- confirmar que `tenant_prueba_final` no habilitó el módulo;
- confirmar reemplazo/renombre.

No hay evidencia suficiente para marcar cualquiera como obsoleta con certeza.

## 10. Conclusión

El provisionador está cerca de cubrir la estructura nominal de `tenant_prueba_final`, pero no alcanza “completo” por:

1. ausencia de `schema_migrations`;
2. ausencia de seeds MATRIZ/001;
3. ausencia de secuencias SRI inicializadas;
4. ausencia de alta/asignación del creador;
5. ausencia de `manager`;
6. gating de seeds y módulos;
7. diff estructural no cerrado con el tenant de referencia.

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

