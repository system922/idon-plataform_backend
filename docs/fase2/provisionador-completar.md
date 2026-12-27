# Completar el provisionador IDON — SQL aditivo propuesto

**Fecha:** 2026-12-22  
**Modo:** diseño/solo lectura. No se ejecutó DDL, DML, migraciones ni escrituras.

## 1. Conclusión

La afirmación de que las ocho tablas faltan al provisionador debe matizarse:

- `branches`, `warehouses`, `emission_points`, `sri_sequences`, `user_branch_assignments` están declaradas en el provisionador.
- `cash_register_sessions` está declarada dentro del bloque POS.
- `product_stock` está declarada dentro del bloque inventory.
- `tenant_provisioning_manifest` está declarado al final de la función.

Por tanto, no faltan necesariamente de `provision_business_tenant.sql` por nombre. Lo que falta en el tenant legacy observado es que ese tenant no fue provisionado con la estructura completa nueva. Además, varias tablas son condicionadas por módulos y no se crean universalmente.

## 2. Hallazgos del provisionador

### 2.1 Tablas declaradas

Core:

- `roles`, `users`, `settings`, `business_profile`;
- `branches`, `warehouses`, `emission_points`, `sri_sequences`;
- `user_branch_assignments`, `customers`, `categories`, `products`, `audit_logs`.

POS:

- `cash_register_sessions`;
- `cash_register_openings`, `cash_register_closing`;
- `cash_register_journals`, `cash_register_journal_participants`;
- relaciones y constraints hacia POS.

Inventory:

- `product_stock`;
- otras tablas de inventario, recetas y materias primas.

Manifiesto:

- `tenant_provisioning_manifest`.

### 2.2 Condicionamiento por módulos

`cash_register_sessions` se crea dentro del bloque `pos`.

`product_stock` se crea dentro de bloques `inventory`/pos según estructura.

Otros módulos opcionales no deben asumirse siempre creados.

### 2.3 Datos base ausentes

El provisionador no contiene semillas confirmadas para:

- sucursal `MATRIZ`;
- punto `001`;
- inicialización de `sri_sequences`;
- asignación del usuario creador a MATRIZ;
- creación controlada de `business_users` creator-owner;
- rol `manager`;
- `schema_migrations` dentro de la función.

Sí crea warehouse `CENTRAL`.

Sí crea roles `owner`, `admin` y, si POS está habilitado, `cashier`; el seed depende de módulos activos.

Sí crea `tenant_provisioning_manifest`, no `schema_migrations`.

## 3. SQL aditivo propuesto

El SQL siguiente es ejemplo canónico. Debe integrarse dentro de `provision_business_tenant.sql` usando `format('%I', p_schema_name)` y no una interpolación insegura.

### 3.1 Verificación previa

```sql
-- Diseñado, no ejecutado.
DO $do$
DECLARE
  v_schema text := :target_schema;
BEGIN
  IF to_regnamespace(v_schema) IS NULL THEN
    RAISE EXCEPTION 'Tenant schema % no existe', v_schema;
  END IF;
END;
$do$;
```

Este bloque usa placeholder `:target_schema`; un procedimiento real debe usar psql parameterization o una variable PL/pgSQL validada.

### 3.2 `branches`

Si no existe en una provisión antigua:

```sql
CREATE TABLE IF NOT EXISTS tenant_target.branches (
  id SERIAL PRIMARY KEY,
  code VARCHAR(20) NOT NULL,
  name VARCHAR(150) NOT NULL,
  address TEXT,
  phone VARCHAR(50),
  sri_establishment_code VARCHAR(3),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT branches_code_key UNIQUE (code)
);

CREATE UNIQUE INDEX IF NOT EXISTS branches_code_ci_uq
  ON tenant_target.branches (upper(code));
```

### 3.3 `warehouses`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.warehouses (
  id SERIAL PRIMARY KEY,
  code VARCHAR(20) NOT NULL,
  name VARCHAR(150) NOT NULL,
  type VARCHAR(20) NOT NULL,
  branch_id INTEGER,
  description TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT warehouses_type_check
    CHECK (type IN ('CENTRAL','SUCURSAL','ADICIONAL')),
  CONSTRAINT warehouses_branch_type_check
    CHECK (
      (type='CENTRAL' AND branch_id IS NULL)
      OR (type='SUCURSAL' AND branch_id IS NOT NULL)
      OR type='ADICIONAL'
    ),
  CONSTRAINT warehouses_central_active_check
    CHECK (type <> 'CENTRAL' OR active = TRUE),
  CONSTRAINT warehouses_branch_id_fkey
    FOREIGN KEY (branch_id) REFERENCES tenant_target.branches(id) ON DELETE RESTRICT,
  CONSTRAINT warehouses_code_format_check
    CHECK (code=upper(btrim(code)) AND code <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_code_ci_uq
  ON tenant_target.warehouses (upper(code));

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_single_central_uq
  ON tenant_target.warehouses (type)
  WHERE type='CENTRAL';
```

### 3.4 `emission_points`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.emission_points (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES tenant_target.branches(id) ON DELETE CASCADE,
  code VARCHAR(3) NOT NULL,
  description VARCHAR(150),
  sri_environment VARCHAR(2) NOT NULL DEFAULT '1',
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (branch_id, code)
);
```

### 3.5 `sri_sequences`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.sri_sequences (
  id SERIAL PRIMARY KEY,
  emission_point_id INTEGER NOT NULL
    REFERENCES tenant_target.emission_points(id) ON DELETE CASCADE,
  document_type VARCHAR(2) NOT NULL,
  current_sequence INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (emission_point_id, document_type)
);
```

### 3.6 `user_branch_assignments`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.user_branch_assignments (
  user_id UUID NOT NULL REFERENCES tenant_target.users(id) ON DELETE CASCADE,
  branch_id INTEGER NOT NULL REFERENCES tenant_target.branches(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, branch_id)
);

CREATE INDEX IF NOT EXISTS user_branch_assignments_branch_idx
  ON tenant_target.user_branch_assignments (branch_id);
```

### 3.7 `cash_register_sessions`

El SQL debe coincidir con la función actual y sus módulos:

```sql
CREATE TABLE IF NOT EXISTS tenant_target.cash_register_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  journey_id UUID,
  branch_id INTEGER NOT NULL
    REFERENCES tenant_target.branches(id) ON DELETE CASCADE,
  emission_point_id INTEGER NOT NULL
    REFERENCES tenant_target.emission_points(id) ON DELETE RESTRICT,
  opened_by UUID NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','closed')),
  opening_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  opening_note TEXT,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  closing_amount NUMERIC(14,2),
  closing_note TEXT
);

CREATE INDEX IF NOT EXISTS cash_register_sessions_open_user_idx
  ON tenant_target.cash_register_sessions
  (branch_id, opened_by, opened_at DESC)
  WHERE status='open';

CREATE UNIQUE INDEX IF NOT EXISTS cash_register_sessions_open_emission_uq
  ON tenant_target.cash_register_sessions (emission_point_id)
  WHERE status='open';
```

En la implementación real debe agregarse `journey_id` FK a `cash_register_journals` si existe y se creó.

### 3.8 `product_stock`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.product_stock (
  id BIGSERIAL PRIMARY KEY,
  product_id UUID NOT NULL
    REFERENCES tenant_target.products(id) ON DELETE CASCADE,
  branch_id INTEGER REFERENCES tenant_target.branches(id) ON DELETE RESTRICT,
  warehouse_id INTEGER REFERENCES tenant_target.warehouses(id) ON DELETE RESTRICT,
  quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_stock_location_check
    CHECK (num_nonnulls(branch_id, warehouse_id) <= 1),
  CONSTRAINT product_stock_branch_product_uq
    UNIQUE (branch_id, product_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS product_stock_warehouse_product_uq
  ON tenant_target.product_stock (warehouse_id, product_id)
  WHERE warehouse_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS product_stock_product_idx
  ON tenant_target.product_stock (product_id);

CREATE INDEX IF NOT EXISTS product_stock_warehouse_idx
  ON tenant_target.product_stock (warehouse_id)
  WHERE warehouse_id IS NOT NULL;
```

### 3.9 `tenant_provisioning_manifest`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.tenant_provisioning_manifest (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  provisioner_version INTEGER NOT NULL,
  modules TEXT[] NOT NULL,
  schema_signature TEXT NOT NULL,
  tables_created INTEGER NOT NULL,
  provisioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

La función actual usa `CREATE TABLE` no IF NOT EXISTS para el manifiesto. Debe mantenerse una única estrategia.

### 3.10 `schema_migrations`

```sql
CREATE TABLE IF NOT EXISTS tenant_target.schema_migrations (
  id SERIAL PRIMARY KEY,
  version varchar(50) NOT NULL UNIQUE,
  module varchar(100) NOT NULL,
  description text,
  applied_at timestamptz DEFAULT now()
);
```

## 4. Datos base aditivos

### 4.1 Sucursal MATRIZ

```sql
INSERT INTO tenant_target.branches (code, name, active)
SELECT 'MATRIZ', 'MATRIZ', true
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.branches WHERE upper(code)=upper('MATRIZ')
);

CREATE UNIQUE INDEX IF NOT EXISTS branches_code_ci_uq
  ON tenant_target.branches (upper(code));
```

### 4.2 Warehouse CENTRAL

```sql
INSERT INTO tenant_target.warehouses
  (code, name, type, branch_id, description, active)
SELECT 'CENTRAL', 'Bodega Central', 'CENTRAL', NULL,
       'Bodega central del negocio', true
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.warehouses WHERE type='CENTRAL'
);

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_single_central_uq
  ON tenant_target.warehouses (type)
  WHERE type='CENTRAL';
```

### 4.3 Punto 001

```sql
INSERT INTO tenant_target.emission_points
  (branch_id, code, description, sri_environment, is_default, active)
SELECT b.id, '001', 'Punto de emisión 001', '1', true, true
FROM tenant_target.branches b
WHERE upper(b.code)=upper('MATRIZ')
  AND NOT EXISTS (
    SELECT 1 FROM tenant_target.emission_points ep
    WHERE ep.branch_id=b.id AND ep.code='001'
  );

CREATE UNIQUE INDEX IF NOT EXISTS emission_points_default_uq
  ON tenant_target.emission_points (branch_id)
  WHERE is_default;
```

### 4.4 Secuencias SRI

Tipos documentales son placeholders y deben venir del catálogo fiscal aprobado:

```sql
INSERT INTO tenant_target.sri_sequences
  (emission_point_id, document_type, current_sequence)
SELECT ep.id, d.document_type, 0
FROM tenant_target.emission_points ep
CROSS JOIN (VALUES ('01'),('04'),('05'),('06'),('07')) d(document_type)
WHERE ep.branch_id=(SELECT id FROM tenant_target.branches WHERE upper(code)=upper('MATRIZ'))
  AND ep.code='001'
ON CONFLICT (emission_point_id, document_type) DO NOTHING;
```

### 4.5 Rol manager

```sql
INSERT INTO tenant_target.roles (name, description, permissions)
VALUES ('manager','Gestión operativa','[]'::jsonb)
ON CONFLICT (name) DO NOTHING;
```

### 4.6 Asignación creador

```sql
INSERT INTO tenant_target.user_branch_assignments (user_id, branch_id)
SELECT $creator_user_id::uuid, b.id
FROM tenant_target.branches b
WHERE upper(b.code)=upper('MATRIZ')
ON CONFLICT (user_id, branch_id) DO NOTHING;
```

### 4.7 business_users creator-owner

La estructura/control-plane real debe verificarse antes de ejecutar:

```sql
INSERT INTO public.business_users (business_id,user_id,role_id,is_active)
SELECT b.id,$creator_user_id::uuid,r.id,true
FROM public.businesses b
JOIN public.roles r ON r.code='owner'
WHERE b.id=$business_id::uuid
ON CONFLICT DO NOTHING;
```

Si `public.business_users` usa otras columnas/constraints, el SQL debe ajustarse al catálogo real.

## 5. Validación propuesta en branch dev

Solo leer `neondb` y crear/validar en branch autorizado por flujo controlado.

1. Crear una rama Neon temporal o branch de desarrollo autorizado.
2. Ejecutar el provisionador aditivo en entorno de prueba con un negocio controlado.
3. Verificar schema existe y no colisiona.
4. Verificar tablas:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema=$target_schema
  AND table_type='BASE TABLE'
ORDER BY table_name;
```

5. Verificar columnas:

```sql
SELECT table_name,column_name,data_type,is_nullable,column_default
FROM information_schema.columns
WHERE table_schema=$target_schema
  AND table_name IN (
    'branches','warehouses','emission_points','sri_sequences',
    'user_branch_assignments','cash_register_sessions','product_stock',
    'tenant_provisioning_manifest','schema_migrations'
  )
ORDER BY table_name,ordinal_position;
```

6. Verificar seeds:

```sql
SELECT code,name,active FROM target.branches;
SELECT code,name,type,active FROM target.warehouses;
SELECT code,is_default,active FROM target.emission_points;
SELECT document_type,current_sequence FROM target.sri_sequences;
SELECT name FROM target.roles;
SELECT * FROM target.user_branch_assignments;
```

El nombre target debe resolverse sin interpolación insegura.

7. Verificar constraints/índices/triggers/manifiesto.
8. Reejecutar provisión y verificar idempotencia.

No se ejecutó esa prueba; el DDL fue marcado solo en diseño por restricciones.

## 6. Riesgos

- Crear tablas duplicadas o incompatibles con `CREATE TABLE IF NOT EXISTS`.
- Índices/constraints faltantes si la tabla ya existe con estructura vieja.
- `cash_register_sessions.opened_by` no tiene FK en el provisionador actual.
- `journey_id` requiere FK conforme al modelo.
- `branch_id/warehouse_id` pueden dejar ubicaciones ambiguas.
- point 001 y MATRIZ pueden colisionar con datos existentes.
- secuencias SRI pueden no corresponder al catálogo fiscal.
- seed roles depende de módulos activos.
- `schema_migrations` no está integrado en el provisionador y puede divergir del migrador.
- firm/signature/manifiesto puede invalidar idempotencia.
- `public.business_users` requiere mapping exacto y permisos.

## 7. Plan de aplicación

1. Congelar el target y capturar estructura actual.
2. Crear backup/restaurable.
3. Integrar SQL dentro de la función, no ejecutar script externo sin transacción.
4. Crear/alterar tablas padres:
   branches, warehouses, emission_points, sri_sequences;
   roles/users antes de asignaciones.
5. Crear user_branch_assignments.
6. Crear cash_register_sessions/product_stock.
7. Crear schema_migrations y tenant_provisioning_manifest.
8. Insertar seeds.
9. Crear índices, triggers y constraints.
10. Recalcular firma/manifiesto.
11. Validar.
12. Reejecutar en modo idempotente.

## 8. Rollback

- No usar DROP amplio.
- Capturar objetos creados por el patch.
- Revertir seeds por run/tag.
- rollback por tenant/scope.
- si el patch alteró tablas existentes, restaurar desde snapshot o migración reversible.
- no borrar datos productivos.

## 9. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

