# Diseño técnico — Importador legacy a tenant IDON

**Fecha:** 2026-12-22 00:01 (-05:00)  
**Autor:** Arquitectura de datos senior PostgreSQL multi-tenant (Copilot SDK in VS Code)  
**Modo:** Diseño; no se ejecutaron migraciones ni escrituras.

## 1. Objetivo y supuestos

Diseñar un importador reanudable e idempotente desde:

- un esquema legacy por negocio;
- tablas compartidas en `public`; o
- staging autorizado;

hacia un tenant nuevo del tipo `tenant_<business_id>` o el nombre autorizado derivado de `public.businesses.schema_name`.

El diseño no presume que el esquema legacy tenga las mismas claves que el tenant destino.

Supuestos:

1. Cada negocio tiene identidad lógica `business_id`.
2. Existe una allowlist de tablas, schemas y transformaciones.
3. El destino fue provisionado y su estructura fue aprobada.
4. Hay una llave fuente estable o una llave natural aprobada.
5. Los IDs destino pueden ser diferentes de los IDs legacy.
6. Las dependencias circulares se resuelven por fases o FK diferibles.
7. No se permite SQL dinámico construido desde input de usuario.
8. Los datos críticos requieren una ventana de congelación o outbox.

## 2. Arquitectura

Componentes:

1. **Orchestrator:** ejecuta lotes y checkpoints.
2. **Staging:** copia inmutable/transformación por tabla.
3. **Mapper:** crea correspondencias origen/destino.
4. **Loader:** inserta/upserta con idempotencia.
5. **Validator:** conteos, sumas, FKs, duplicados y secuencias.
6. **Audit/control:** run, lote, errores y métricas.

Se recomienda un esquema `migration_control`, separado de `public` y tenants.

## 3. Tabla de correspondencia

### 3.1 SQL propuesto

```sql
CREATE SCHEMA IF NOT EXISTS migration_control;

CREATE TABLE IF NOT EXISTS migration_control.import_mapping (
  tenant text NOT NULL,
  source_table text NOT NULL,
  source_pk text NOT NULL,
  destination_schema text NOT NULL,
  destination_table text NOT NULL,
  destination_pk text,
  source_hash text,
  migration_run uuid NOT NULL,
  batch_id bigint,
  status text NOT NULL DEFAULT 'mapped',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, source_table, source_pk),
  CONSTRAINT import_mapping_status_check
    CHECK (status IN ('mapped','verified','ignored','failed'))
);

CREATE INDEX IF NOT EXISTS import_mapping_destination_idx
  ON migration_control.import_mapping
  (destination_schema, destination_table, destination_pk);

CREATE INDEX IF NOT EXISTS import_mapping_run_idx
  ON migration_control.import_mapping
  (migration_run, tenant, source_table);

CREATE INDEX IF NOT EXISTS import_mapping_status_idx
  ON migration_control.import_mapping
  (tenant, source_table, status);
```

La clave de remapeo es `(tenant, source_table, source_pk)`. `destination_pk` se almacena como texto y se convierte al tipo destino en el SQL del loader.

Para IDs compuestos, `source_pk` debe tener una representación canónica aprobada. Ejemplos:

- JSON canónico para llaves múltiples;
- prefijo de tipo;
- hash únicamente si las colisiones pueden detectarse y auditarse.

No usar `source_table = 'customers'` sin schema; usar identificador cualificado normalizado como `legacy.customers` o `public.users`.

### 3.2 Índices

Además de PK y destination/run/status:

```sql
CREATE INDEX IF NOT EXISTS import_mapping_hash_idx
  ON migration_control.import_mapping (tenant, source_table, source_hash);

CREATE INDEX IF NOT EXISTS import_mapping_failed_idx
  ON migration_control.import_mapping (tenant, status)
  WHERE status IN ('failed','ignored');
```

### 3.3 Uso para remapear FKs

```sql
-- Esquema/plants son ejemplos; usar placeholders/resolved names validados.
INSERT INTO tenant_target.child (parent_id, payload)
SELECT mp.destination_pk::integer, s.payload
FROM legacy.child s
JOIN migration_control.import_mapping mp
  ON mp.tenant = $tenant
 AND mp.source_table = 'legacy.parent'
 AND mp.source_pk = s.parent_source_pk::text
WHERE mp.destination_schema = 'tenant_target'
  AND mp.destination_table = 'parent';
```

Una fila hija sin mapping padre debe ir a cuarentena o bloquearse según criticidad. No se debe convertir el padre faltante silenciosamente a NULL si la FK destino exige valor.

### 3.4 Reanudación

Un mapping confirma que el origen fue procesado. Al reintentar:

1. consultar checkpoint;
2. consultar mapping de origen;
3. omitir origen ya `verified`;
4. reenviar `mapped/failed` o reconciliar destino;
5. crear mappings nuevos sólo después de insertar destino.

## 4. Idempotencia por lote

Clave primaria recomendada:

`(tenant, source_table, source_pk)`

No usar `hash` como clave primaria:

- el hash cambia al actualizar origen;
- crearía filas nuevas en vez de detectar cambios;
- puede ocultar movimientos de PK.

El campo `source_hash` permite detectar cambios:

- hash igual: destino existe -> no-op o verificación;
- hash distinto: conflicto/update según política;
- mapping existe pero destino no existe: reinsertar;
- destino existe sin mapping: conflicto candidato de identidad.

Para origen sin PK estable:

1. clave natural aprobada;
2. si no existe, staging row id estable;
3. si tampoco existe, hash de columnas inmutables y auditoría;
4. no inventar PK por posición/ejecución.

El importador debe usar `ON CONFLICT` sobre una clave destino aprobada y mapping como auditoría.

## 5. Checkpoints

### 5.1 SQL propuesto

```sql
CREATE TABLE IF NOT EXISTS migration_control.import_runs (
  run_id uuid PRIMARY KEY,
  tenant text NOT NULL,
  source_name text NOT NULL,
  destination_schema text NOT NULL,
  status text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  error text,
  CONSTRAINT import_runs_status_check
    CHECK (status IN ('running','completed','failed','paused','rolled_back'))
);

CREATE TABLE IF NOT EXISTS migration_control.import_checkpoints (
  tenant text NOT NULL,
  source_table text NOT NULL,
  run_id uuid NOT NULL REFERENCES migration_control.import_runs(run_id),
  batch_id bigint NOT NULL,
  last_source_pk text,
  last_source_cursor timestamptz,
  status text NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  rows_read bigint NOT NULL DEFAULT 0,
  rows_written bigint NOT NULL DEFAULT 0,
  rows_failed bigint NOT NULL DEFAULT 0,
  error text,
  PRIMARY KEY (tenant, source_table, run_id, batch_id),
  CONSTRAINT import_checkpoints_status_check
    CHECK (status IN ('running','completed','failed','paused','cancelled'))
);

CREATE INDEX IF NOT EXISTS import_checkpoints_resume_idx
  ON migration_control.import_checkpoints
  (tenant, source_table, run_id, status, batch_id);
```

### 5.2 Reanudación

Para cursor numérico:

```sql
SELECT COALESCE(MAX(last_source_pk::bigint), 0)
FROM migration_control.import_checkpoints
WHERE tenant=$tenant
  AND source_table=$source_table
  AND run_id=$run_id
  AND status='completed';
```

Sólo aplicar conversión si `source_pk` es numérico canónico.

Para PK UUID/text, reanudar por cursor estable requiere columna orderable aprobada. Para no tener cursor:

- staging con `source_seq`;
- particiones por lote;
- cursor `(updated_at, source_pk)`.

No asumir que `MAX(text)` representa el siguiente entero.

### 5.3 Completar lote

Un lote pasa `completed` sólo después de:

- commit de destino;
- commit de mappings;
- validaciones del lote;
- actualización de checkpoint.

Si destino y control están en la misma DB, deberían compartirse preferentemente en la misma transacción. Si no es posible, usar reconciliación/retries.

## 6. Orden topológico

### 6.1 Derivación

Derivar el grafo desde `pg_constraint`:

```sql
SELECT connamespace::regnamespace::text AS child_schema,
       conrelid::regclass::text AS child_table,
       confrelid::regclass::text AS parent_table,
       conname
FROM pg_constraint
WHERE contype='f'
  AND (connamespace::regnamespace::text='public'
       OR left(connamespace::regnamespace::text,7)='tenant_')
  AND connamespace::regnamespace::text=$schema;
```

El orden se genera topológicamente y se congela por run.

### 6.2 Orden recomendado

1. control-plane independientes: business types, roles, modules, users.
2. businesses y relaciones users/roles/modules.
3. tenant: branches, warehouses, emission_points, sri_sequences.
4. tenant roles/users/customers/categories/suppliers.
5. user_branch_assignments.
6. products.
7. product_stock/inventory.
8. purchase orders/receipts/items.
9. cajas/sesiones.
10. POS orders/items/payments.
11. cartera/facturación/notas.

El orden exacto debe derivarse de FKs y no por nombre.

### 6.3 Ciclo POS/caja

Para `pos_orders` ↔ `cash_register_sessions`:

- cargar sesiones sin referencia a order si el esquema lo permite;
- cargar órdenes con `session_id` nullable/deferred;
- backfill de `session_id`;
- si FK es inmediata, usar DEFERRABLE o validación por fases.

No desactivar permanentemente constraints.

Si no existe evidencia histórica de caja, crear sesión `legacy` por sucursal/punto y mapear con metadata.

## 7. Transformaciones por dominio

### 7.1 Control-plane

| Dominio | Transformación |
|---|---|
| businesses | Crear/resolver negocio, schema autorizado, estado |
| users | Resolver identidad, normalizar email, no colisionar silenciosamente |
| business_users | Remapear business/user/role |
| roles | Preferir código antes que nombre |
| modules | Remapear por código estable |
| business_modules | Remapear business/module |

No migrar secrets/tokens como parte del lote de datos sin política aprobada.

### 7.2 Core tenant

branches, warehouses, emission_points, sri_sequences, user_branch_assignments, roles, users, customers, categories, products:

- roles por código;
- usuarios por identidad;
- sucursales por código/nombre natural;
- puntos por `(branch_id, code)`;
- productos/categorías/clientes por clave natural aprobada;
- mapping obligatorio antes de remapear hijos.

### 7.3 POS/caja

- branches/puntos/sesiones/usuarios primero;
- pos_orders después de catálogos/sesiones;
- pos_order_items después de orders/products;
- pos_payments después de orders/sessions;
- openings/sessions/closing con reglas temporales.

### 7.4 Inventario/compras

- suppliers/products primero;
- purchase_orders antes de items/receipts;
- purchase_receipts antes de movimientos;
- product_stock reconciliado por warehouse/branch/product;
- no sumar stock sobre filas ya migradas.

### 7.5 Cartera

- accounts_receivable primero;
- receivable_payments después;
- recalcular o validar paid_amount según política;
- si sólo existe saldo agregado, crear pago legacy marcado.

### 7.6 Facturación

- einvoice_config, emisión y sri_sequences antes de einvoices;
- clientes/órdenes/sucursal/punto antes de einvoices;
- credit_notes después de facturas;
- conservar claves fiscales/autorizaciones;
- no regenerar SRI sin evidencia.

## 8. Backfills

### 8.1 MATRIZ

Crear una sucursal `MATRIZ` por negocio si no existe una sucursal autorizada.

```sql
INSERT INTO tenant_target.branches (code, name, active)
SELECT 'MATRIZ', 'MATRIZ', true
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.branches
  WHERE upper(code)='MATRIZ'
);
```

Asignar:

- pos_orders;
- cash_register_sessions;
- product_stock;
- warehouses;
- emission_points;

Sólo si no existe una asignación más específica aprobada.

### 8.2 Punto 001

Crear punto `001` por sucursal:

```sql
INSERT INTO tenant_target.emission_points
  (branch_id, code, description, sri_environment, is_default, active)
SELECT b.id, '001', 'Punto 001', '1', true, true
FROM tenant_target.branches b
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.emission_points ep
  WHERE ep.branch_id=b.id AND ep.code='001'
);
```

Asignar a POS, facturas, caja y secuencias si no hay evidencia distinta.

### 8.3 Caja/sesión

Mapear caja histórica a `cash_register_sessions`. Si no hay datos:

- crear sesión `legacy` por sucursal/punto;
- marcarla como sintética/backfilled;
- no usarla como sesión operativa abierta.

### 8.4 Usuarios

Orden:

1. mapping por `created_by`;
2. `cashier_name/opened_by` normalizado;
3. usuario identidad existente;
4. usuario sintético `legacy_<tenant>` si política lo permite;
5. NULL si el destino lo permite.

No crear un usuario sintético por fila.

### 8.5 Stock CENTRAL

Crear/identificar warehouse CENTRAL y crear stock por producto:

- cantidad = `products.stock` legacy;
- reconciliar contra stock destino;
- no duplicar filas por rerun;
- registrar origen/backfill.

### 8.6 Pago agregado

Si no hay receivable payments individuales:

- crear pago agregado `legacy`;
- `notes='saldo inicial migrado'`;
- marcar como backfill;
- no fingir evidencia fiscal/transaccional.

### 8.7 sri_sequences

Inicializar con máximo utilizado por negocio/punto/documento. La secuencia debe quedar:

`last_value >= máximo usado`

considerando política de rango y no reutilizar.

## 9. Validaciones post-lote

Por lote y por tenant:

- conteos origen/staging/destino;
- sumas `total`, `paid_amount`, `stock`;
- orphan checks por todas las FKs;
- duplicados por PK/claves naturales;
- mappings sin destino;
- branch_id nulo en tablas obligatorias;
- emission_point_id nulo en tablas obligatorias;
- secuencias alineadas;
- hash divergente;
- checkpoint/mapping reconciliado.

Ejemplo SQL de secuencia:

```sql
-- Ejemplo conceptual, no ejecutar
SELECT s.sequencename
FROM pg_sequences s
WHERE s.schemaname='tenant_target'
  AND s.last_value < (
    SELECT COALESCE(MAX(id),0)
    FROM tenant_target.example_table
  );
```

La tabla/columna deben venir de allowlist.

## 10. Errores, rollback y reanudación

### Lote falla a mitad

- rollback SQL del lote;
- checkpoint `failed`;
- run pasa `paused/failed`;
- mappings no confirmados no se consideran válidos;
- reintento desde último lote completed.

Si el commit destino ocurre antes de control, puede haber reintento seguro por destination unique/mapping.

### Rollback

- revocar run a partir de `migration_run`;
- eliminar sólo filas creadas por run si están trazadas;
- revertir backfills marcados;
- no borrar datos preexistentes;
- preservar mappings/checkpoints y evidencia.

### Tenant fallido

- estado `migration_failed`;
- detener siguientes fases;
- error, run, tabla y lote;
- corrección y rerun desde el último checkpoint;
- no saltar fases críticas.

## 11. Bloqueo y observabilidad

Medidas por lote:

- filas read/write/failed;
- throughput filas/segundo;
- duración total;
- lock waits;
- locks alcanzados;
- WAL bytes generado;
- bloat staging;
- retries.

Técnicas:

- lotes 500–5.000 según criticidad;
- `SELECT` por cursor;
- target con locks cortos;
- evitar LOCK TABLE global;
- staging idempotente;
- no una transacción para todo el tenant.

WAL debe medirse mediante mecanismo/estadísticas aprobado, no mediante estimación en el diseño.

## 12. SQL propuesto

### 12.1 Mapping y checkpoint

```sql
CREATE SCHEMA IF NOT EXISTS migration_control;

CREATE TABLE IF NOT EXISTS migration_control.import_mapping (
  tenant text NOT NULL,
  source_table text NOT NULL,
  source_pk text NOT NULL,
  destination_schema text NOT NULL,
  destination_table text NOT NULL,
  destination_pk text,
  source_hash text,
  migration_run uuid NOT NULL,
  batch_id bigint,
  status text NOT NULL DEFAULT 'mapped',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, source_table, source_pk)
);

CREATE TABLE IF NOT EXISTS migration_control.import_checkpoints (
  tenant text NOT NULL,
  source_table text NOT NULL,
  run_id uuid NOT NULL,
  batch_id bigint NOT NULL,
  last_source_pk text,
  status text NOT NULL,
  completed_at timestamptz,
  rows_written bigint NOT NULL DEFAULT 0,
  error text,
  PRIMARY KEY (tenant, source_table, run_id, batch_id)
);
```

### 12.2 Upsert destino

```sql
INSERT INTO tenant_target.categories (id, name)
SELECT s.id, s.name
FROM legacy.categories s
WHERE s.id = ANY($source_ids)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name
WHERE tenant_target.categories.name IS DISTINCT FROM EXCLUDED.name;
```

Usar tipos reales y llaves reales; el ejemplo no es ejecutable sin resolución de placeholders.

### 12.3 DO NOTHING

```sql
INSERT INTO tenant_target.categories (id, name)
SELECT s.id, s.name
FROM legacy.categories s
WHERE s.id = ANY($source_ids)
ON CONFLICT (id) DO NOTHING;
```

### 12.4 Mapping después de insert

```sql
INSERT INTO migration_control.import_mapping (
  tenant, source_table, source_pk, destination_schema,
  destination_table, destination_pk, source_hash,
  migration_run, batch_id, status
)
SELECT $tenant, 'legacy.categories', s.id::text, 'tenant_target',
       'categories', d.id::text, $source_hash, $run_id, $batch_id,
       'mapped'
FROM legacy.categories s
JOIN tenant_target.categories d
  ON d.id = s.id
ON CONFLICT (tenant, source_table, source_pk) DO UPDATE
SET destination_pk=EXCLUDED.destination_pk,
    source_hash=EXCLUDED.source_hash,
    migration_run=EXCLUDED.migration_run,
    batch_id=EXCLUDED.batch_id,
    status=EXCLUDED.status,
    updated_at=clock_timestamp();
```

### 12.5 Remapear FK

```sql
INSERT INTO tenant_target.products (category_id, name)
SELECT cm.destination_pk::integer, s.name
FROM legacy.products s
JOIN migration_control.import_mapping cm
  ON cm.tenant=$tenant
 AND cm.source_table='legacy.categories'
 AND cm.source_pk=s.category_id::text
WHERE cm.destination_schema='tenant_target'
  AND cm.destination_table='categories';
```

### 12.6 Checkpoint

```sql
INSERT INTO migration_control.import_checkpoints (
  tenant, source_table, run_id, batch_id,
  last_source_pk, status, completed_at, rows_written
)
VALUES ($tenant, $source_table, $run_id, $batch_id,
        $last_source_pk, 'completed', clock_timestamp(), $rows_written)
ON CONFLICT (tenant, source_table, run_id, batch_id) DO UPDATE
SET last_source_pk=EXCLUDED.last_source_pk,
    status=EXCLUDED.status,
    completed_at=EXCLUDED.completed_at,
    rows_written=EXCLUDED.rows_written;
```

## 13. Riesgos

| Riesgo | Mitigación |
|---|---|
| PK/natural key ambiguo | quarantine y aprobación |
| Datos cambian durante import | snapshot/cursor/hash |
| Ciclos POS/caja | fases/deferred/backfill |
| Lock prolongado | lotes cortos |
| Conflict upsert incorrecto | claves aprobadas |
| Rollback pierde datos | outbox y trazabilidad |
| Pago/SRI inválido | validación fiscal/manual |
| Escritura tenant diferente | reconcile y mapping |

## 14. Checklist

- [ ] allowlist schemas/tablas;
- [ ] derivar grafo FKs;
- [ ] definir PK/cursor por tabla;
- [ ] crear staging/control;
- [ ] implementar mapping;
- [ ] implementar checkpoints;
- [ ] implementar lotes;
- [ ] implementar remapeo FKs;
- [ ] implementar backfills;
- [ ] implementar validadores;
- [ ] implementar rollback por run;
- [ ] métricas y dashboard;
- [ ] pruebas rerun/failover;
- [ ] ciclo POS/caja;
- [ ] aprobación fiscal/financiera.

## 15. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

