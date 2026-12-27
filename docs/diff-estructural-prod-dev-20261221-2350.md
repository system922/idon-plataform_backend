# Diff estructural producción vs desarrollo — IDON

**Fecha de generación:** 2026-12-21 23:50 (-05:00)  
**Autor:** Copilot SDK in VS Code (modelo/agente DBA senior PostgreSQL)  
**Nota obligatoria:** "Auditoría de solo lectura. No se ejecutaron cambios en base de datos, código ni configuración."

## 1. Resumen ejecutivo

Este informe usa únicamente consultas de catálogo y `SELECT` sobre:

- `idon-control`: proyecto `square-poetry-18090527`, rama `production` (`br-winter-forest-aifksap7`), base `neondb`, PostgreSQL 17.12.
- `idon-control-dev`: proyecto `rough-dream-84402529`, rama `production` (`br-steep-snow-bde2aul4`) (identificador reportado por el entorno), base `neondb`, PostgreSQL 18.7.

> Advertencia: el entorno de desarrollo reporta PostgreSQL 18.7, una versión inusualmente posterior a producción. Algunas diferencias pueden ser atributos propios de PostgreSQL 18 (por ejemplo constraints `NOT NULL` visibles como constraints sintéticos), no migraciones.

### Hallazgos críticos principales

| # | Hallazgo |
|---|---|
| 1 | `public` no es estructuralmente equivalente: producción tiene 33 tablas y desarrollo 30. |
| 2 | Producción tiene sólo en `public`: `password_resets`, `template_features`, `template_modules`, `templates`; desarrollo tiene sólo `subscription_change_history`. |
| 3 | Desarrollo tiene más estructura tenant (103 tablas) que los tenants productivos (39–62 tablas) y no existe un mapeo uno-a-uno válido con un nombre de tenant equivalente. |
| 4 | `tenant_prueba_final` incluye módulos de agua y caja/empleado/sucursal ausentes o incompletos en varios tenants productivos. |
| 5 | `idon_news.id` cambia de `uuid`/`gen_random_uuid()` en producción a `integer`/secuencia en desarrollo. |
| 6 | `billing_history.reference` cambia de `character varying` a `text`; `months_paid` gana default `1` en desarrollo. |
| 7 | Varias columnas de `idon_news` cambian nullability/default: producción permite NULL en varios campos que desarrollo exige/default. |
| 8 | `refresh_tokens.created_at/expires_at/revoked_at` cambia de `timestamp without time zone` a `timestamp with time zone`; además cambian `user_source`, la presencia de `branch_id/business_id` y el número de columnas. |
| 9 | Las migraciones tenant son dispares: producción usa principalmente `einvoicing_00001`, `core_00001/00002`; desarrollo `tenant_prueba_final` registra `core_00014` a `core_00021`. |
| 10 | Extensiones difieren: producción incluye `pg_session_jwt` 0.4.0; desarrollo incluye `pg_session_jwt` 0.5.0 y `pgcrypto` 1.4. |

### Estado de exhaustividad

No se completó un diff automatizado, exportable y reconciliado de **todos** los miles de constraints, índices, triggers, funciones y vistas entre ambos proyectos. Las consultas se ejecutaron desde ambos branches y se consolidaron tablas, columnas `public`, constraints `public`, migraciones y extensiones. El diff tenant de columnas/constraints/índices/triggers/funciones/vistas/secuencias sigue marcado como **pendiente de reconciliación estática completa** y no debe interpretarse como “sin diferencias”. Esto evita afirmar una equivalencia no verificable.

## 2. Metodología y límites

- Solo se usaron catálogos PostgreSQL y `SELECT`.
- No se ejecutaron `ANALYZE`, `VACUUM`, `REINDEX`, `CLUSTER`, DDL ni DML.
- No se usaron `COUNT(*)` sobre tablas grandes; el inventario relacional se obtuvo del catálogo.
- La rama `production` indicada por el usuario se tomó como branch de consulta y no se intentó identificarlo como entorno de tráfico externo.
- Las estimaciones `reltuples` no se usan como conteo exacto.
- Los tenants no son comparables por nombre entre entornos; `tenant_prueba_final` se usa como referencia de desarrollo y no como destino equivalente comprobado de cada tenant productivo.

## 3. Diff de tablas por capa

### 3.1 `public`

| Categoría | Tablas |
|---|---|
| Producción solamente | `password_resets`, `template_features`, `template_modules`, `templates` |
| Desarrollo solamente | `subscription_change_history` |
| Conteos | Producción 33; desarrollo 30 |

La diferencia cuenta producción=33, desarrollo=30 y no implica una diferencia neta trivial: producción tiene 4 exclusivas, desarrollo tiene 1 exclusiva, pero otras 28 tablas comunes requieren diff de columnas/constraints.

### 3.2 Tenants productivos frente a `tenant_prueba_final`

La tabla siguiente resume el diff por nombre contra el tenant de desarrollo. No presupone que los tenants sean homólogos.

| Esquema producción | Tablas prod | Solo producción frente a dev | Solo desarrollo frente a este esquema |
|---|---:|---|---:|
| `tenant_caelum_coffee` | 52 | `email_logs`, `email_templates`, `notifications`, `pos_receipts`, `purchase_order_items` | 58 |
| `tenant_comidas_rapidas` | 61 | Ninguna | 37 |
| `tenant_odonto_smart` | 39 | 26 odontología/especialización | 94 |
| `tenant_pruebas` | 62 | Ninguna | 37 |
| `tenant_ranchobravo_s_a_s` | 62 | Ninguna | 37 |
| `tenant_restaurante_de_asados_mileika_2` | 39 | `pos_receipts` | 82 |
| `tenant_system_design` | 44 | Ninguna | 57 |

En `tenant_odonto_smart`, producción-only incluye: `agenda_dias`, `agenda_dias_libres`, `agendas`, `categorias_medicamento`, `citas`, `configuracion_general`, `cuotas_ortodoncia`, `especialistas`, `evoluciones_clinicas`, `grupos_agendas`, `horarios_trabajo`, `medicamentos`, `motivos_consulta`, `odontograma_historial`, `odontogramas`, `ortodoncias`, `pacientes`, `pagos_plan`, `periodontogramas`, `plan_pagos_ortodoncia`, `planes_tratamiento`, `plantilla_medicamentos`, `plantillas_recetas`, `tipos_medicamento`, `tratamientos`, `tratamientos_resultados`. Este tenant está inactivo y fue excluido del alcance de migración según el pedido anterior.

### 3.3 Otros exclusivos tenant production

- `tenant_caelum_coffee`: `email_logs`, `email_templates`, `notifications`, `pos_receipts`, `purchase_order_items`.
- `tenant_restaurante_de_asados_mileika_2`: `pos_receipts`.
- Los demás tenants comparados no tienen nombres exclusivos frente a `tenant_prueba_final` en el diff por nombre ejecutado.

## 4. Diff de columnas

### 4.1 `public`

Los nombres siguientes existen sólo en producción:

- `password_resets.*`: 10 columnas.
- `template_features.*`: 6 columnas.
- `template_modules.*`: 5 columnas.
- `templates.*`: 8 columnas.
- Además `refresh_tokens.ip_address`, `refresh_tokens.last_used_at`, `refresh_tokens.user_agent`.

Sólo desarrollo:

- `refresh_tokens.branch_id`, `refresh_tokens.business_id`.
- `subscription_change_history.*`: 9 columnas.

Cambios comunes relevantes:

| Tabla.columna | Producción | Desarrollo |
|---|---|---|
| `billing_history.months_paid` | integer nullable, sin default leído | integer nullable, default `1` |
| `billing_history.reference` | varchar nullable | text nullable |
| `idon_news.content` | text NOT NULL | text nullable |
| `idon_news.icon` | varchar nullable | varchar NOT NULL, default `megaphone` |
| `idon_news.id` | uuid NOT NULL, default `gen_random_uuid()` | integer NOT NULL, default secuencia |
| `idon_news.is_highlight` | boolean nullable, default false | boolean NOT NULL, default false |
| `idon_news.priority` | integer nullable, default 0 | integer NOT NULL, default 10 |
| `idon_news.starts_at` | timestamptz nullable, default now() | timestamptz NOT NULL, default now() |
| `idon_news.type` | varchar NOT NULL, sin default leído | varchar NOT NULL, default `announcement` |
| `idon_news.updated_at` | timestamptz nullable, default now() | timestamptz NOT NULL, default now() |
| `refresh_tokens.created_at` | timestamp sin zona nullable | timestamptz nullable |
| `refresh_tokens.expires_at` | timestamp sin zona NOT NULL | timestamptz NOT NULL |
| `refresh_tokens.revoked_at` | timestamp sin zona nullable | timestamptz nullable |
| `refresh_tokens.user_source` | varchar NOT NULL | varchar nullable, default `user` |

El diff completo de tenants por nombre/tipo/nullability/default no fue materializado en una tabla reconciliada; queda pendiente por el volumen de catálogos y el truncamiento de salida.

## 5. Constraints

En `public`, el catálogo de desarrollo contiene numerosos constraints sintéticos `contype='n'` (`NOT NULL created_at`, etc.) asociados a PostgreSQL 18, mientras que producción no los expuso de la misma forma en el resultado de catálogo usado. Esto puede ser una representación de versión y no una migración semántica; debe confirmarse con `pg_get_constraintdef` y versión exacta.

Cambios críticos ya observados:

- `idon_news` gana constraints NOT NULL en desarrollo sobre `icon`, `id`, `is_highlight`, `priority`, `starts_at`, `title`, `type`, `updated_at`.
- `refresh_tokens.expires_at` y `id` aparecen NOT NULL en ambos catálogos según se requirió; `user_source` cambia de NOT NULL en producción a nullable/default en desarrollo.
- Las tablas exclusivas producción/desarrollo llevan sus propios PK/FK/unique y no deben compararse por nombre aislado.

No se obtuvo una tabla reconciliada completa de todos los constraints tenant debido al volumen (más de 1.000 filas combinadas y límite de salida).

## 6. Índices

Se ejecutó un inventario completo de nombres por catálogo, pero la salida combinada excedió el límite de lectura y no fue reconciliada de extremo a extremo. Pendiente: columnas, access method, uniqueness y parcialidad por índice tenant y `public`.

SQL canónico usado:

```sql
SELECT schemaname, tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname, tablename, indexname;
```

Campos adicionales a derivar:

```sql
SELECT n.nspname AS schema_name,
       t.relname AS table_name,
       ic.relname AS index_name,
       i.indisunique AS is_unique,
       i.indpred IS NOT NULL AS is_partial,
       pg_get_indexdef(i.indexrelid) AS definition,
       am.amname AS access_method
FROM pg_index i
JOIN pg_class ic ON ic.oid=i.indexrelid
JOIN pg_class t ON t.oid=i.indrelid
JOIN pg_namespace n ON n.oid=t.relnamespace
JOIN pg_am am ON am.oid=ic.relam
WHERE n.nspname='public' OR left(n.nspname,7)='tenant_'
ORDER BY n.nspname,t.relname,ic.relname;
```

## 7. Triggers

Se ejecutó el inventario combinado, pero no se exportó un diff reconciliado. SQL canónico:

```sql
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       t.tgname AS trigger_name,
       pg_get_triggerdef(t.oid,true) AS definition,
       t.tgenabled
FROM pg_trigger t
JOIN pg_class c ON c.oid=t.tgrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE NOT t.tgisinternal
  AND (n.nspname='public' OR left(n.nspname,7)='tenant_')
ORDER BY n.nspname,c.relname,t.tgname;
```

## 8. Funciones

Se ejecutó el inventario combinado de nombres, pero no se reconciliaron argumentos, lenguaje y propiedades. SQL canónico:

```sql
SELECT n.nspname AS schema_name,
       p.proname,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       l.lanname AS language,
       p.prosecdef,
       pg_get_function_result(p.oid) AS result
FROM pg_proc p
JOIN pg_namespace n ON n.oid=p.pronamespace
JOIN pg_language l ON l.oid=p.prolang
WHERE n.nspname='public' OR left(n.nspname,7)='tenant_'
ORDER BY n.nspname,p.proname,p.oid;
```

## 9. Vistas y vistas materializadas

SQL canónico:

```sql
SELECT schemaname, viewname, definition
FROM pg_views
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,viewname;

SELECT schemaname, matviewname, ispopulated,
       pg_get_viewdef((schemaname||'.'||matviewname)::regclass,true) AS definition
FROM pg_matviews
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,matviewname;
```

No se obtuvo diff reconciliado final por límite de salida.

## 10. Secuencias

SQL canónico:

```sql
SELECT schemaname, sequencename, start_value, increment_by, max_value,
       min_value, cycle, cache_size, last_value
FROM pg_sequences
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,sequencename;
```

El diff de secuencias debe incluir `last_value`, pero no debe tratarse como conteo de filas ni como valor de seguridad sin contexto de owner/ciclo.

## 11. Extensiones

| Entorno | Extensiones observadas |
|---|---|
| Producción | `pg_session_jwt` 0.4.0, `plpgsql` 1.0 |
| Desarrollo | `pg_session_jwt` 0.5.0, `pgcrypto` 1.4, `plpgsql` 1.0 |

SQL usado:

```sql
SELECT extname, extversion
FROM pg_extension
ORDER BY extname;
```

## 12. `schema_migrations`

Todas las tablas tenant productivas tienen `schema_migrations`, y `tenant_prueba_final` también.

Columnas en producción y desarrollo: `id`, `version`, `module`, `description`, `applied_at`; misma estructura semántica observada.

### Producción

| Tenant | Versiones |
|---|---|
| `tenant_caelum_coffee` | `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments`, `einvoicing_00001-add-p12-base64` |
| `tenant_comidas_rapidas` | `einvoicing_00001-add-p12-base64`, `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments` |
| `tenant_odonto_smart` | `einvoicing_00001-add-p12-base64`, `core_00001-add-pos-order-inventory-processed-at` |
| `tenant_pruebas` | `einvoicing_00001-add-p12-base64`, `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments` |
| `tenant_ranchobravo_s_a_s` | `einvoicing_00001-add-p12-base64`, `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments` |
| `tenant_restaurante_de_asados_mileika_2` | `einvoicing_00001-add-p12-base64` |
| `tenant_system_design` | `einvoicing_00001-add-p12-base64`, `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments` |

### Desarrollo

`tenant_prueba_final`: `core_00014-water-route-delivery-editing`, `core_00016-link-order-payments-to-cash-sessions`, `core_00017-expenses-branch-id`, `core_00018-employee-branch-assignments`, `core_00019-employee-schedule-branch-id`, `core_00020-safe-order-printing`, `core_00021-corrective-safe-order-printing`.

## 13. Bloqueadores

- Columnas `NOT NULL` sin default candidatas: `idon_news.id/icon/is_highlight/priority/starts_at/type/updated_at` y varias columnas nuevas de desarrollo. Debe verificarse si tienen datos existentes y cómo se llenan.
- CHECK nuevos: no se obtuvo diff reconciliado completo tenant/`public`.
- UNIQUE nuevos: no se obtuvo diff reconciliado completo tenant/`public`.
- FKs sin destino: no se obtuvo reconciliación completa de referencias tenant.
- `idon_news.id` cambia tipo y representa un riesgo de aplicación/migración de IDs.
- `refresh_tokens` cambia tipos de tiempo y columnas.
- El tenant de desarrollo incluye agua; el usuario excluyó agua y este hecho debe hacerse explícito en cualquier mapeo.
- Odontología existe en producción y está excluida; no debe considerarse automáticamente parte del destino.
- Las diferencias PG17/18 deben separarse de diferencias de modelo.

## 14. Consultas SQL de solo lectura usadas como evidencia

```sql
-- Tablas base por capa
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_type='BASE TABLE'
  AND (table_schema='public' OR left(table_schema,7)='tenant_')
ORDER BY table_schema, table_name;
```

```sql
-- Columnas de una capa
SELECT table_name,column_name,data_type,udt_name,is_nullable,
       column_default,is_identity,is_generated,
       character_maximum_length,numeric_precision,numeric_scale
FROM information_schema.columns
WHERE table_schema='public'
ORDER BY table_name,ordinal_position;
```

```sql
-- Constraints por esquema
SELECT c.conrelid::regclass::text AS table_name,
       c.conname,c.contype,c.convalidated,
       pg_get_constraintdef(c.oid,true) AS definition
FROM pg_constraint c
WHERE c.connamespace='public'::regnamespace
ORDER BY table_name,c.conname;
```

```sql
-- Constraints en todos los tenants
SELECT n.nspname AS schema_name,
       c.conrelid::regclass::text AS table_name,
       c.conname,c.contype,c.convalidated,
       pg_get_constraintdef(c.oid,true) AS definition
FROM pg_constraint c
JOIN pg_namespace n ON n.oid=c.connamespace
WHERE left(n.nspname,7)='tenant_'
ORDER BY n.nspname,c.conrelid::regclass::text,c.conname;
```

```sql
-- Índices
SELECT schemaname,tablename,indexname,indexdef
FROM pg_indexes
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,tablename,indexname;
```

```sql
-- Triggers
SELECT n.nspname AS schema_name,c.relname AS table_name,
       t.tgname AS trigger_name,
       pg_get_triggerdef(t.oid,true) AS definition,t.tgenabled
FROM pg_trigger t
JOIN pg_class c ON c.oid=t.tgrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE NOT t.tgisinternal
  AND (n.nspname='public' OR left(n.nspname,7)='tenant_')
ORDER BY n.nspname,c.relname,t.tgname;
```

```sql
-- Funciones
SELECT n.nspname AS schema_name,p.proname,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       l.lanname AS language,p.prosecdef,
       pg_get_function_result(p.oid) AS result
FROM pg_proc p
JOIN pg_namespace n ON n.oid=p.pronamespace
JOIN pg_language l ON l.oid=p.prolang
WHERE n.nspname='public' OR left(n.nspname,7)='tenant_'
ORDER BY n.nspname,p.proname,p.oid;
```

```sql
-- Vistas
SELECT schemaname,viewname,definition
FROM pg_views
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,viewname;
```

```sql
-- Vistas materializadas
SELECT schemaname,matviewname,ispopulated
FROM pg_matviews
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,matviewname;
```

```sql
-- Secuencias
SELECT schemaname,sequencename,start_value,increment_by,max_value,
       min_value,cycle,cache_size,last_value
FROM pg_sequences
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,sequencename;
```

```sql
-- Extensiones
SELECT extname,extversion FROM pg_extension ORDER BY extname;
```

```sql
-- Migraciones por tenant
SELECT 'tenant_x' AS schema_name, *
FROM tenant_x.schema_migrations
ORDER BY id;
```

## 15. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

## Pendientes de prueba dinámica

- Exportar y reconciliar por lote el diff completo de columnas de cada tenant, con nombre/tipo/nullability/default/identity/generated/longitud/precision/escala.
- Exportar y reconciliar constraints tenant con `convalidated`, tipo, definición y comparación por nombre/definición.
- Identificar CHECK/UNIQUE nuevos y FKs cuyo destino no existe.
- Reconciliar índices: columnas, access method, unique, partial y definición.
- Reconciliar triggers, incluyendo función asociada y enabled state.
- Reconciliar funciones por argumentos, lenguaje y `prosecdef`.
- Reconciliar vistas y materializadas por definición normalizada.
- Reconciliar secuencias `last_value`, owner y dependencias.
- Probar en entorno autorizado si las diferencias PG17/18 son semánticas o sólo de catálogo.
- Contar datos exactos sólo con autorización y no sobre tablas grandes sin muestreo/limites.
- Validar migraciones tenant contra archivos fuente y historial real.
- Ejecutar migración shadow con escritura controlada, rollback y reconciliación fiscal/POS.

