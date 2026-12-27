# Diseño técnico — Importador legacy a tenant IDON Control

**Fecha:** 2026-12-21 23:52 (-05:00)  
**Autor:** Arquitectura de datos senior (Copilot SDK in VS Code)  
**Modo:** Diseño; no se ejecutaron migraciones, DDL, DML ni consultas contra datos de negocio.  
**Nota obligatoria:** “Auditoría de diseño. No se ejecutaron migraciones reales ni escrituras en producción.”

## 1. Objetivo y alcance

Diseñar un importador idempotente, reanudable y trazable que copie datos desde:

- un esquema legacy, o
- tablas compartidas de `public`,

hacia un esquema tenant destino. El diseño considera control-plane en `public` y esquemas `tenant_*`, sin depender de una carga masiva por transacción global.

El nombre solicitado `tenant_<business_id>` no coincide necesariamente con los nombres reales existentes (`tenant_caelum_coffee`, `tenant_comidas_rapidas`, etc.). Por tanto, se adopta el siguiente supuesto:

- la identidad física sigue `public.businesses.schema_name`;
- `tenant_<business_id>` se considera un patrón de naming alternativo/target nuevo;
- antes de implementar debe existir una política aprobada para traducir `business_id` a nombre seguro de schema;
- el importador debe rechazar nombres que no hayan sido autorizados y validados contra `public.businesses`.

No se propone migrar odontología ni agua salvo que el alcance se amplíe explícitamente.

## 2. Principios no negociables

1. **Idempotencia:** repetir el mismo lote no duplica filas ni altera datos migrados válidos.
2. **Reanudabilidad:** un lote fallido puede terminarse sin reiniciar tablas completas.
3. **Bajo bloqueo:** carga por ventanas, `FOR UPDATE SKIP LOCKED` opcional y cargas cortas.
4. **Trazabilidad:** origen, destino, hash, estado y lote quedan registrados.
5. **Nunca SQL dinámico no validado:** esquema y tabla se toman de catálogos allowlists.
6. **Transacciones por lote:** no una transacción global para todo el tenant.
7. **Fail-safe:** ante error, el tenant pasa a `failed` y no se permite avanzar a fases posteriores.
8. **Compatible con POS/caja:** las dependencias circulares se cargan con referencias diferibles o fases de backfill.

## 3. Supuestos a validar

- Existe una llave estable de origen por tabla; si no existe, el importador usa una clave natural aprobada o hash de fila.
- Los UUID/PK fuente no son necesariamente compatibles con los tipos destino.
- `public.businesses.schema_name` identifica el tenant legacy/target.
- Los datos legacy pueden estar en `public` compartido o en esquemas legacy.
- El target ya fue provisionado/migrado a la versión estructural aprobada.
- No se presupone que `cash_register_id` exista en todas las estructuras históricas.
- `branch_id`, `emission_point_id`, `cash_register_id/sesion_id` y `user_id` pueden necesitar backfill.
- `accounts_receivable.paid_amount` puede requerir creación de un pago agregado.
- El modelo destino acepta `ON CONFLICT DO NOTHING/UPDATE` según claves documentadas.

## 4. Metadatos de migración

El importador debe usar un esquema privado, preferiblemente `migration_control`, no `public`, para no contaminar el control-plane.

### 4.1 Tabla de correspondencia

Propuesta:

```sql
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
  (tenant, status);
```

Semántica:

- `tenant`: nombre lógico o `business_id`; no mezclar ambos.
- `source_table`: identificador cualificado normalizado.
- `source_pk`: representación estable del PK fuente (`text`).
- `destination_pk`: PK/UUID destino.
- `source_hash`: fingerprint de los campos transformables relevantes.
- `migration_run`: ejecución que creó la asignación.
- `status`: permite auditoría y no borrar trazas ante reintentos.

PK compuesta `(tenant, source_table, source_pk)` evita colisiones entre tenants/tablas.

Para IDs compuestos, `source_pk` se serializa de forma canónica, por ejemplo JSONB o `encode(digest(row_to_json(...), 'sha256'),'hex')`, pero no debe convertirse un hash compuesto ambiguo sin incluir separadores/tipos.

### 4.2 Remapeo de FKs

Para insertar una hija:

```sql
INSERT INTO target_schema.child (parent_id, ...)
SELECT m.destination_pk::integer, ...
FROM source_schema.child s
JOIN migration_control.import_mapping m
  ON m.tenant = $1
 AND m.source_table = 'legacy.parent'
 AND m.source_pk = s.parent_source_pk::text
WHERE m.destination_table = 'parent';
```

La función remapea cualquier FK usando `source_table/source_pk`, no IDs locales repetidos. Si no hay mapeo, la fila no se inserta o se pone en cuarentena según la política de la tabla.

### 4.3 Reanudación

Una falla no elimina mappings ya exitosos. Al reiniciar:

1. validar run/tenant;
2. leer checkpoint;
3. ignorar o verificar mappings existentes;
4. continuar desde la siguiente ventana.

## 5. Clave de idempotencia por lote

Clave primaria recomendada:

`(tenant, source_table, source_pk)`

Además:

- `source_hash` para detectar cambios.
- `migration_run` para trazabilidad histórica.

No se recomienda `(tenant, tabla, hash_origen)` como clave primaria, porque un update cambiaría el hash y aparentaría una nueva fila.

### Estrategias

- Si `source_pk` estable: clave estable y hash informativo.
- Si no hay PK estable: clave natural aprobada; si tampoco existe, hash del subconjunto inmutable o fila de staging con llave de ingestión.
- Re-ejecución de lote:
  - hash igual y destino existe: no-op/verify;
  - hash distinto: UPDATE controlado o marcar conflicto;
  - destino existe y mapping no: conflicto de identidad.

El importador no debe hacer upsert silencioso sobre la llave natural salvo que la regla esté aprobada.

## 6. Checkpoints

Tabla propuesta:

```sql
CREATE TABLE IF NOT EXISTS migration_control.import_checkpoints (
  tenant text NOT NULL,
  source_table text NOT NULL,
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
  PRIMARY KEY (tenant, source_table, batch_id),
  CONSTRAINT import_checkpoints_status_check
    CHECK (status IN ('running','completed','failed','paused','cancelled'))
);

CREATE INDEX IF NOT EXISTS import_checkpoints_resume_idx
  ON migration_control.import_checkpoints (tenant, source_table, status, batch_id);

CREATE TABLE IF NOT EXISTS migration_control.import_tenant_state (
  tenant text PRIMARY KEY,
  status text NOT NULL,
  phase text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  error text,
  CONSTRAINT import_tenant_state_status_check
    CHECK (status IN ('pending','running','completed','failed','paused','rolled_back'))
);
```

Para cursor numérico el lote puede ser `WHERE id > last_id ORDER BY id LIMIT batch_size`, con checkpoint al final. Para datos sin ID incremental, usar `(updated_at,id)` y asumir monotonicidad; o una partición/staging con ID de lote.

Un lote se marca `completed` sólo después de:

- commit destino;
- commit/registro de mappings;
- comprobaciones del lote;
- actualización checkpoint.

La tabla de mappings/checkpoints debe registrarse en la misma transacción que los datos, si comparten DB y permisos, o mediante una transacción coordinada/adaptador outbox.

## 7. Éxito, reintento y rollback

Para cada lote:

1. crear checkpoint `running`;
2. leer lote;
3. staging/transformación;
4. insertar/upsert destino;
5. insertar mappings;
6. validar lote;
7. commit;
8. checkpoint `completed`.

Si falla el destino:

- el lote hace rollback;
- checkpoint pasa `failed`;
- mappings no confirmados no se consideran destino válido;
- reintento lee la última ventana completada.

Si falla después de commit destino pero antes de checkpoint, puede haber reintento seguro por mapping/unique. Por ello mapping y checkpoint deben preferentemente participar en la misma transacción o tener reconciliación automática.

Rollback de tenant:

- no truncar tablas genéricas por tenant sin autorización;
- desactivar escrituras;
- marcar `tenant_state='rolled_back'`;
- si el target fue creado para importación, eliminar sólo objetos creados por el run;
- si el target ya tenía datos, rollback por `migration_run/source mapping`, sin borrar datos anteriores;
- preservar mappings/checkpoints y evidencias.

## 8. Orden topológico

### 8.1 Padres antes que hijos

Orden recomendado:

1. `public.businesses`, `users`, `roles`, `modules`, `business_modules`, `business_users`.
2. Tenant: `branches`, `warehouses`, `emission_points`, `sri_sequences`, `roles`, `users`, `user_branch_assignments`.
3. `customers`, `categories`, `suppliers`.
4. `products`.
5. `product_stock`, inventario.
6. Compras/receipts.
7. Caja: `cash_register_sessions/openings/closing`.
8. POS: `pos_orders`, `pos_order_items`, `pos_payments`.
9. Cartera/facturación.

El grafo exacto debe derivarse de `pg_constraint` y no codificarse sólo por nombre.

### 8.2 Dependencia circular POS/caja

Riesgo: `pos_orders` y `cash_register_sessions` pueden referenciarse.

Estrategia:

- cargar sesiones sin FK a orden si la estructura lo permite;
- cargar órdenes con `session_id` deferred o nullable;
- si las constraints son inmediatas, usar DEFERRABLE o insertar Fase A con session_id NULL;
- cargar sesiones y luego backfill de `session_id`;
- validar que no quedan NULL en relaciones obligatorias;
- si no existe cardinalidad histórica, no inferir; crear sesión legacy por sucursal.

No se recomienda desactivar constraints permanentemente.

## 9. Transformaciones por dominio

### 9.1 Control-plane

| Origen | Destino | Transformación |
|---|---|---|
| `businesses` | `public.businesses` | Resolver/crear negocio, schema autorizado y estado |
| `users` | `public.users` | Normalizar email/identidad, preservar origen; resolver duplicados |
| `business_users` | `public.business_users` | Remapear business/user/role |
| `roles` | `public.roles` | Remapear por código antes que por nombre |
| `modules` | `public.modules` | Remapear por código estable |
| `business_modules` | `public.business_modules` | Remapear business/module |

Reglas:

- no actualizar usuarios por email automáticamente si hay colisiones sin política aprobada;
- no migrar secrets/tokens salvo diseño separado;
- business/schema deben existir y corresponder a una única fila.

### 9.2 Core tenant

`branches`, `warehouses`, `emission_points`, `sri_sequences`, `user_branch_assignments`, `roles`, `users`, `customers`, `categories`, `products`.

- roles por código;
- usuarios por identidad externa/email/apertura;
- sucursales por código/nombre natural;
- puntos por sucursal+código;
- asignaciones por pares remapeados;
- clientes/categorías/productos por clave natural aprobada y mapping.

### 9.3 POS/caja

- remapear sucursal/punto/sesión/usuario;
- `pos_order_items` después de órdenes/productos;
- `pos_payments` después de órdenes y sesiones;
- reconstruir sesión sólo si no hay evidencia histórica.
- preferir FACTURA/orden natural para reconciliar.

### 9.4 Inventario/compras

- productos/proveedores primero;
- compras antes de recibos;
- recibos antes de movimientos;
- `product_stock` por bodega/sucursal y unicidad;
- reconciliar sumas de movimientos contra stock.

### 9.5 Cartera

- cuentas primero;
- pagos después;
- si no hay pagos individuales, crear pago agregado sólo mediante flag de backfill.
- no calcular `paid_amount` en forma divergente al saldo y política aprobada.

### 9.6 Facturación

- `einvoice_config`, puntos y secuencias antes de facturas;
- `einvoices` después de clientes/órdenes/sucursal/punto;
- notas de crédito después de facturas destino;
- claves SRI/identificadores fiscales se conservan, no regeneran;
- secuencia se inicializa de forma segura.

## 10. Backfill de campos nuevos

### 10.1 Sucursal MATRIZ

Crear por tenant si no existe una sucursal legible:

```sql
-- Diseñado, no ejecutado
INSERT INTO tenant_target.branches (code, name, is_active)
SELECT 'MATRIZ', 'MATRIZ', true
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.branches b
  WHERE upper(b.code)='MATRIZ' OR upper(b.name)='MATRIZ'
);
```

Asignar a tablas requeridas sólo después de crear y mapear MATRIZ.

### 10.2 Punto 001

Crear por sucursal si no existe. La unicidad debe ser `(branch_id, code)`:

```sql
-- Diseñado, no ejecutado
INSERT INTO tenant_target.emission_points (branch_id, code, name)
SELECT b.id, '001', 'Punto 001'
FROM tenant_target.branches b
WHERE NOT EXISTS (
  SELECT 1 FROM tenant_target.emission_points ep
  WHERE ep.branch_id=b.id AND ep.code='001'
);
```

Asignar `emission_point_id` a POS/facturas/caja/secuencias según la evidencia legacy.

### 10.3 Caja/sesión

No hay datos: crear una sesión `legacy` por sucursal/punto. Si existen datos históricos de caja:

- crear sesiones por caja natural/hora;
- mapear por reglas aprobadas;
- si no puede resolverse sin ambigüedad, dejarlo en cuarentena.

La sesión legacy debe marcarse inequívocamente en metadata/notas y no usarse como sesión operativa abierta.

### 10.4 Usuario

Orden de resolución:

1. usuario por mapping del `created_by/opened_by/cashier_name`;
2. usuario por identidad normalizada;
3. si no existe y la política permite: usuario sintético `legacy_<tenant>`;
4. si no: dejar `NULL` sólo si el destino lo permite.

No crear un usuario sintético por cada fila.

### 10.5 `product_stock`

Crear una fila CENTRAL por producto con el stock actual legacy:

- crear/identificar bodega CENTRAL;
- resolver sucursal MATRIZ o sucursal explícita;
- no sumar contra filas ya migradas;
- reconciliar stock destino contra source;
- registrar origen como backfill.

### 10.6 `accounts_receivable.paid_amount`

Si existen pagos individuales:

- migrar pagos y recalcular/validar paid_amount.

Si no existen y el legacy sólo contiene saldo pagado:

- crear pago agregado sólo en staging/target marcado como legado;
- `notes = 'saldo inicial migrado'`;
- no convertirlo en pago fiscal si no existe evidencia.

### 10.7 `sri_sequences`

Inicializar con el último número usado por negocio/punto/document type:

- preferir máximo documental autorizado;
- considerar vacío si no hay evidencia;
- secuencia debe ser > máximo usado y no colisionar.

## 11. Validaciones post-lote

Por lote y por tenant:

- conteos origen vs staging vs destino;
- sumas `total`, `paid_amount`, `stock`;
- mappings sin destino;
- orphan checks generadas por todas las FKs;
- duplicados por PK y claves naturales aprobadas;
- hashes divergentes;
- `branch_id IS NULL = 0` en tablas obligatorias;
- `emission_point_id IS NULL = 0` en tablas obligatorias;
- secuencias `last_value >= MAX(id)`;
- checkpoint y mappings reconciliados;
- tenant no pasa a completed si hay críticas.

Ejemplo de validación de orphan por catálogo debe generarse dinámicamente y ejecutarse con tabla allowlist.

## 12. Estrategias de carga y locking

- lotes de 500–5.000 filas según tabla.
- lecturas desde staging para no depender del esquema legacy activo.
- `SELECT` source con cursor estable.
- target con locks cortos.
- no `LOCK TABLE` ni exclusiones largas.
- índices temporales sólo si el plan lo requiere y el riesgo de bloat está aprobado.
- evitar una sola transacción de todas las tablas.

Métricas:

- filas leídas/escritas/fallidas;
- segundos por lote;
- filas/segundo;
- wait events y locks alcanzados;
- WAL generado;
- tamaño bloat/staging;
- duración staging→target.

## 13. SQL propuesto

### 13.1 Mappings y checkpoints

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

CREATE TABLE IF NOT EXISTS migration_control.import_checkpoints (
  tenant text NOT NULL,
  source_table text NOT NULL,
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
  PRIMARY KEY (tenant, source_table, batch_id),
  CONSTRAINT import_checkpoints_status_check
    CHECK (status IN ('running','completed','failed','paused','cancelled'))
);
```

### 13.2 Insert idempotente

```sql
-- Diseñado para una fila; destino_pk es UUID/INTEGER convertido a text.
INSERT INTO tenant_target.customers (
  id, name, document_number
)
SELECT s.id::integer, s.name, s.document_number
FROM legacy.customers s
WHERE s.id = $3
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    document_number = EXCLUDED.document_number
WHERE tenant_target.customers.name IS DISTINCT FROM EXCLUDED.name
   OR tenant_target.customers.document_number IS DISTINCT FROM EXCLUDED.document_number;

INSERT INTO migration_control.import_mapping (
  tenant, source_table, source_pk, destination_schema,
  destination_table, destination_pk, source_hash,
  migration_run, batch_id, status
)
SELECT $1, 'legacy.customers', $3::text, 'tenant_target',
       'customers', c.id::text, $5, $2, $4, 'mapped'
FROM tenant_target.customers c
WHERE c.id = $6
ON CONFLICT (tenant, source_table, source_pk) DO UPDATE
SET destination_pk = EXCLUDED.destination_pk,
    source_hash = EXCLUDED.source_hash,
    migration_run = EXCLUDED.migration_run,
    batch_id = EXCLUDED.batch_id,
    status = EXCLUDED.status,
    updated_at = clock_timestamp();
```

El ejemplo debe reemplazarse por el tipo y nombre reales de PK; `$6` no debe inferirse como un tipo.

### 13.3 `DO NOTHING`

```sql
INSERT INTO tenant_target.categories (id, name)
SELECT s.id::integer, s.name
FROM legacy.categories s
WHERE s.id = ANY($1::bigint[])
ON CONFLICT (id) DO NOTHING;
```

### 13.4 Remapear FK

```sql
INSERT INTO tenant_target.products (category_id, name)
SELECT cm.destination_pk::integer, s.name
FROM legacy.products s
JOIN migration_control.import_mapping cm
  ON cm.tenant = $1
 AND cm.source_table = 'legacy.categories'
 AND cm.source_pk = s.category_id::text
WHERE cm.destination_schema = 'tenant_target'
  AND cm.destination_table = 'categories'
  AND NOT EXISTS (
    SELECT 1
    FROM tenant_target.products d
    WHERE d.legacy_source_pk = s.id::text
  );
```

`legacy_source_pk` no debe agregarse como diseño universal; sólo si el destino no tiene otra clave/idempotencia aprobada.

### 13.5 Checkpoint

```sql
INSERT INTO migration_control.import_checkpoints (
  tenant, source_table, batch_id, last_source_pk,
  status, started_at, rows_read
)
VALUES ($1, $2, $3, $4, 'running', clock_timestamp(), $5)
ON CONFLICT (tenant, source_table, batch_id) DO UPDATE
SET last_source_pk = EXCLUDED.last_source_pk,
    status = EXCLUDED.status,
    started_at = COALESCE(import_checkpoints.started_at, EXCLUDED.started_at),
    rows_read = EXCLUDED.rows_read;

UPDATE migration_control.import_checkpoints
SET status='completed',
    completed_at=clock_timestamp(),
    rows_written=$5,
    rows_failed=$6
WHERE tenant=$1
  AND source_table=$2
  AND batch_id=$3;
```

### 13.6 Reanudar

```sql
SELECT COALESCE(MAX(last_source_pk), '0')
FROM migration_control.import_checkpoints
WHERE tenant=$1
  AND source_table=$2
  AND status='completed';
```

Para PK text se debe usar un cursor real por tipo, no `MAX(text)` si es un entero codificado.

## 14. Manejo de conflictos

- `source_hash` igual y destino coincidente: no-op.
- `source_hash` cambia: staging conflict o update por política.
- destino tiene datos coincidentes sin mapping: candidate match reportado.
- conflicto natural único: marcar `failed/blocked`, no escoger arbitrariamente.
- reejecución no debe cambiar IDs destino.

## 15. Observabilidad

Eventos mínimos:

- `run_started/run_completed/run_failed`;
- `lot_started/lot_completed/lot_failed`;
- `mapping_created/mapping_conflict`;
- `backfill_created`;
- `validation_failed`.

Campos:

- tenant/run/batch/table;
- timestamp inicio/fin;
- filas leídas/escritas/fallidas;
- duración y throughput;
- locks/wait events;
- bytes/WAL;
- error code/message redacted.

Las métricas de WAL deben obtenerse desde estadísticas autorizadas o snapshot de los movimientos de WAL, sin escribir datos.

## 16. Riesgos

| Riesgo | Impacto | Mitigación |
|---|---|---|
| Naming business_id/schema | Alto | allowlist y autorización pública |
| PK no estable/compuesta | Alto | staging y clave canónica |
| Ciclos POS/caja | Alto | fases de nullable/deferred/backfill |
| Updates de fuente durante lote | Medio-alto | snapshot/cursor y hash |
| Lock prolongado | Alto | lotes cortos y horario |
| Datos sin sucursal/punto | Alto | MATRIZ/001 y cuarentena |
| Usuario/caja legacy ambiguo | Alto | reglas aprobadas/sintético |
| Pago agregado incorrecto | Alto | marcar legado y reconciliar |
| SRI/series incorrectas | Crítico | usar evidencia documental y máximo |
| ON CONFLICT erróneo | Alto | constraints y claves naturales aprobadas |

## 17. Checklist de implementación

- [ ] Definir naming tenant y allowlist.
- [ ] Derivar grafo FK por catálogo.
- [ ] Inventariar PKs y fuentes sin llave.
- [ ] Crear schema/tabla control fuera de tenant.
- [ ] Agregar validación de hashes y cambios.
- [ ] Implementar staging por tabla.
- [ ] Implementar lote/locking/cursor.
- [ ] Implementar remapeo FK.
- [ ] Implementar backfill MATRIZ/001.
- [ ] Implementar sesión/caja legacy.
- [ ] Implementar stock CENTRAL.
- [ ] Implementar pago agregado legacy.
- [ ] Implementar secuencias SRI.
- [ ] Crear validadores por lote.
- [ ] Crear rollback por migration_run.
- [ ] Crear dashboard/métricas.
- [ ] Pruebas de reejecución, falla y reanudación.
- [ ] Prueba de dependencia circular POS/caja.
- [ ] Prueba de concurrencia/bloqueos.
- [ ] Aprobación financiera/fiscal.

## 18. Entregables de implementación

1. Motor de lotes configurable.
2. Módulos de transformación por dominio.
3. Staging schemas/tables.
4. Tablas de control y auditoría.
5. Validadores y reportes.
6. CLI/runbook de reanudación.
7. Pruebas unitarias y de integración.

## 19. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

