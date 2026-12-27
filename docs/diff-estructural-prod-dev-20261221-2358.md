# Diff estructural producción vs desarrollo — IDON

**Fecha de generación:** 2026-12-21 23:58 (-05:00)  
**Autor:** DBA senior PostgreSQL (Copilot SDK in VS Code)  
**Nota obligatoria:** "Auditoría de solo lectura. No se ejecutaron cambios en base de datos, código ni configuración."

## 1. Resumen ejecutivo

Se consultaron sobre branches los proyectos:

- producción `idon-control`: `square-poetry-18090527`, branch `br-winter-forest-aifksap7`, PostgreSQL 17.12;
- desarrollo `idon-control-dev`: `rough-dream-84402529`, branch `br-steep-snow-bde2aul4`, PostgreSQL 18.7.

No se usó producción directamente, no se ejecutó DDL/DML ni mantenimiento. El diff completo se pudo consolidar para `public` y se pudieron inventariar todos los tenants, pero la reconciliación fila a fila exhaustiva de todos los objetos tenant excedió los límites de salida y no se exportó automáticamente a un dataset local por las restricciones del entorno. Por ello el informe separa hallazgos confirmados de pendientes estáticos.

### Top 10

| # | Hallazgo |
|---|---|
| 1 | `public` tiene 33 tablas en producción y 30 en desarrollo. |
| 2 | Producción-only `public`: `password_resets`, `template_features`, `template_modules`, `templates`; desarrollo-only: `subscription_change_history`. |
| 3 | `idon_news.id` cambia de UUID/default `gen_random_uuid()` en producción a integer/secuencia en desarrollo. |
| 4 | `idon_news`, `refresh_tokens` y `billing_history` tienen diferencias críticas de tipo, default y/o nullability. |
| 5 | Desarrollo expone constraints `NOT NULL` sintéticos `contype='n'` extensivamente; producción no los mostró en los resultados equivalentes. Puede ser representación/capacidad PostgreSQL 18, no necesariamente diferencia semántica. |
| 6 | Producción tiene `pg_session_jwt` 0.4.0 y desarrollo 0.5.0; desarrollo además tiene `pgcrypto` 1.4. |
| 7 | No existe correspondencia tenant por nombre entre producción y desarrollo. `tenant_prueba_final` no debe asumirse homólogo de un tenant de producción. |
| 8 | Desarrollo tiene `tenant_prueba_final` con 103 tablas; producción 39–62 tablas por tenant. |
| 9 | `schema_migrations` difiere por historia: producción aplica principalmente core 00001/00002/einvoicing 00001; desarrollo 00014–00021, además agua/rutas. |
| 10 | No hay vistas/matviews observadas en los catálogos consultados para `public`/`tenant_*`. |

## 2. Alcance y exhaustividad

Confirmado:

- inventario de tablas `public`;
- columnas `public`;
- tabla por tabla `public`;
- constraints disponibles por catálogo;
- triggers observables;
- funciones observables;
- secuencias, migraciones y extensiones;
- inventario de tablas tenant.

Pendiente de reconciliación exhaustiva:

- diff automático por columnas/constraints/índices de cada tabla tenant;
- diff completo de índices tenant con is_unique/is_partial derivados;
- diff completo de triggers tenant no consultados individualmente;
- diff completo de vistas/matviews por definición;
- diff completo de todas las secuencias tenant entre nombres no homólogos;
- diff completo de functions tenant por bodies/definitions;
- validación de FK destino.

## 3. Diff de tablas

### 3.1 `public`

| Capa | Producción | Desarrollo | Diff |
|---|---:|---:|---|
| `public` | 33 | 30 | 3 tablas menos en desarrollo por conteo |

Producción solamente:

- `password_resets`
- `template_features`
- `template_modules`
- `templates`

Desarrollo solamente:

- `subscription_change_history`

Las 29 tablas comunes deben validarse por diff completo de columnas/constraints/índices.

Nota: el conteo neto no es simplemente producción menos tres o más una exclusiva; 4 tablas exclusivas producción frente a 1 exclusiva desarrollo están presentes en conjuntos parcialmente desplazados.

### 3.2 Tenants

| Esquema | Producción | Desarrollo |
|---|---:|---:|
| `tenant_caelum_coffee` | 52 | — |
| `tenant_comidas_rapidas` | 61 | — |
| `tenant_odonto_smart` | 39 | — |
| `tenant_pruebas` | 62 | — |
| `tenant_ranchobravo_s_a_s` | 62 | — |
| `tenant_restaurante_de_asados_mileika_2` | 39 | — |
| `tenant_system_design` | 44 | — |
| `tenant_prueba_final` | — | 103 |

No existe `tenant_*` homólogo por nombre en desarrollo para los tenants de producción. Por tanto, tabla-existe-prod/no-dev y viceversa no puede expresarse como un único diff neutral sin definir una regla de mapeo/apareamiento. Deben compararse las familias por nombres comunes y/o contra el target aprobado.

## 4. Diff de columnas `public`

### Exclusivas producción

- `password_resets.*` (10 columnas)
- `template_features.*` (6)
- `template_modules.*` (5)
- `templates.*` (8)
- `refresh_tokens.ip_address`, `last_used_at`, `user_agent`

### Exclusivas desarrollo

- `refresh_tokens.branch_id`, `refresh_tokens.business_id`
- `subscription_change_history.*` (9 columnas)

### Cambios comunes confirmados

| Columna | Producción | Desarrollo |
|---|---|---|
| `billing_history.months_paid` | integer nullable, sin default leído | integer nullable, default `1` |
| `billing_history.reference` | varchar nullable | text nullable |
| `idon_news.content` | text NOT NULL | text nullable |
| `idon_news.icon` | varchar nullable | varchar NOT NULL default `megaphone` |
| `idon_news.id` | uuid NOT NULL default `gen_random_uuid()` | integer NOT NULL default secuencia |
| `idon_news.is_highlight` | boolean nullable default false | boolean NOT NULL default false |
| `idon_news.priority` | integer nullable default 0 | integer NOT NULL default 10 |
| `idon_news.starts_at` | timestamptz nullable default now() | timestamptz NOT NULL default now() |
| `idon_news.type` | varchar NOT NULL sin default leído | varchar NOT NULL default `announcement` |
| `idon_news.updated_at` | timestamptz nullable default now() | timestamptz NOT NULL default now() |
| `refresh_tokens.created_at` | timestamp sin zona nullable | timestamptz nullable |
| `refresh_tokens.expires_at` | timestamp sin zona NOT NULL | timestamptz NOT NULL |
| `refresh_tokens.revoked_at` | timestamp sin zona nullable | timestamptz nullable |
| `refresh_tokens.user_source` | varchar NOT NULL | varchar nullable default `user` |

El diff tenant de columnas no se considera concluido.

## 5. Constraints

Se consultaron constraints de `public` y todos los tenants. Las respuestas fueron demasiado grandes para reconciliar sin salida truncada.

Observaciones confirmadas:

- desarrollo `public` contiene constraints `contype='n'` como `*_not_null`, asociados a columnas NOT NULL;
- producción no mostró esos constraints sintéticos con el mismo catálogo/resultados;
- esto puede ser efecto de PostgreSQL/catálogo 18 y requiere normalización antes de clasificar como drift.

Bloqueadores candidatos:

- columnas NOT NULL sin default en `idon_news` desarrollo;
- cambio de `idon_news.id` y posible migración de datos;
- CHECK/UNIQUE/FK tenant no reconciliados;
- posibles constraints nuevos en tenants no comparados.

No se debe afirmar que no hay diferencias CHECK/UNIQUE/FK; no se obtuvo reconciliación final.

## 6. Índices

Se consultaron `pg_indexes` para `public`. Los resultados eran demasiado grandes para reconciliar exhaustivamente en una sola salida y no se exportó un diff normalizado.

Campos a comparar para cada índice:

- nombre;
- tabla;
- columnas;
- tipo/access method;
- unique;
- partial;
- definición.

El catálogo tenant tampoco se exportó a un diff reconciliado completo.

## 7. Triggers

Producción observó, entre otros:

- `public.idon_news.update_idon_news_updated_at`;
- triggers `daily_order_counter` en tenants;
- `tenant_odonto_smart.pacientes.trg_set_hc_number`.

Desarrollo observó:

- `public.subscriptions.trg_subscription_row_change_history`;
- `public.subscription_line_items.trg_subscription_module_change_history`;
- `tenant_prueba_final.daily_order_counter.update_daily_order_counter_updated_at`;
- triggers warehouse/inventory en `tenant_prueba_final`;
- otros triggers guard específicos.

El diff completo tenant requiere normalización por nombre de tabla y schema.

## 8. Funciones

Producción `public` observó:

- `any_match`;
- `ecuador_today`;
- `get_active_modules`;
- `migrate_is_taxable_all_schemas`;
- `provision_business_tenant`;
- `update_updated_at_column`.

Desarrollo `public` observó funciones adicionales de `pgcrypto` y las funciones de suscripción. `pgcrypto` está instalado en desarrollo y no en producción.

Funciones tenant observadas difieren por tenant. `tenant_prueba_final` contiene, entre otras:

- `get_next_order_number`;
- guards de warehouse;
- `update_updated_at_column`.

El diff exhaustivo por nombre, argumentos, lenguaje, `prosecdef` y body no se considera cerrado.

## 9. Vistas y vistas materializadas

Las consultas a `pg_views` y `pg_matviews` devolvieron cero filas en ambos branches para los schemas consultados (`public`, `tenant_*`).

Resultado: no se observaron vistas ni vistas materializadas en el alcance consultado.

## 10. Secuencias

Producción:

- múltiples secuencias por tenant;
- `password_resets_id_seq` publica con `last_value=16`;
- no se consolidó el diff completo tenant por límites de salida.

Desarrollo:

- `public.idon_news_id_seq`: start 1, increment 1, last 7;
- `tenant_prueba_final.schema_migrations_id_seq`: last 7;
- numerosas secuencias tenant con last_value null o valores específicos.

El diff completo requiere exportar `pg_sequences` a reconciliación por schema/nombre y owner.

## 11. Extensiones

| Entorno | Extensiones |
|---|---|
| Producción | `pg_session_jwt` 0.4.0, `plpgsql` 1.0 |
| Desarrollo | `pg_session_jwt` 0.5.0, `pgcrypto` 1.4, `plpgsql` 1.0 |

## 12. `schema_migrations`

Producción tiene `schema_migrations` en:

- `tenant_caelum_coffee`
- `tenant_comidas_rapidas`
- `tenant_odonto_smart`
- `tenant_pruebas`
- `tenant_ranchobravo_s_a_s`
- `tenant_restaurante_de_asados_mileika_2`
- `tenant_system_design`

Desarrollo tiene `tenant_prueba_final.schema_migrations`.

Producción observó:

| Tenant | Versiones |
|---|---|
| Caelum | core 00001, core 00002, invoicing 00001 |
| Comidas rápidas | core 00001, core 00002, invoicing 00001 |
| Odonto | core 00001, invoicing 00001 |
| Pruebas | core 00001, core 00002, invoicing 00001 |
| RanchoBravo | core 00001, core 00002, invoicing 00001 |
| Mileika 2 | invoicing 00001 |
| System Design | core 00001, core 00002, invoicing 00001 |

Desarrollo `tenant_prueba_final`:

- core_00014-water-route-delivery-editing
- core_00016-link-order-payments-to-cash-sessions
- core_00017-expenses-branch-id
- core_00018-employee-branch-assignments
- core_00019-employee-schedule-branch-id
- core_00020-safe-order-printing
- core_00021-corrective-safe-order-printing

No existe correspondencia directa de historial; muchos números no aparecen en producción y no se puede asumir que el tenant final debe contener exactamente el mismo set.

## 13. Bloqueadores

| Bloqueador | Estado |
|---|---|
| `idon_news.id` UUID→integer | Crítico, requiere estrategia de IDs/datos |
| Nullability/default `idon_news` | Crítico para carga |
| Tipos timestamp `refresh_tokens` | Alto |
| `refresh_tokens` cambia columnas | Alto |
| CHECK/UNIQUE tenant | Pendiente reconciliación |
| FKs sin destino tenant | Pendiente reconciliación |
| constraints NOT NULL sin default tenant | Pendiente reconciliación |
| funciones/triggers tenant completos | Pendiente exportación |
| secuencias tenant completas | Pendiente reconciliación |
| mapeo tenant prod→dev | Bloqueador: no hay homónimo |

## 14. SQL de solo lectura usado

```sql
-- Tablas por capa
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_type='BASE TABLE'
  AND (table_schema='public' OR left(table_schema,7)='tenant_')
ORDER BY table_schema, table_name;
```

```sql
-- Tablas public
SELECT table_name
FROM information_schema.tables
WHERE table_schema='public' AND table_type='BASE TABLE'
ORDER BY table_name;
```

```sql
-- Columnas public
SELECT table_name,column_name,data_type,udt_name,is_nullable,
       column_default,is_identity,is_generated,
       character_maximum_length,numeric_precision,numeric_scale
FROM information_schema.columns
WHERE table_schema='public'
ORDER BY table_name,ordinal_position;
```

```sql
-- Constraints
SELECT n.nspname AS schema_name,
       c.conrelid::regclass::text AS table_name,
       c.conname,c.contype,c.convalidated,
       pg_get_constraintdef(c.oid,true) AS definition
FROM pg_constraint c
JOIN pg_namespace n ON n.oid=c.connamespace
WHERE n.nspname='public' OR left(n.nspname,7)='tenant_'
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
-- Índices detallados
SELECT n.nspname AS schema_name,t.relname AS table_name,
       ic.relname AS index_name,i.indisunique AS is_unique,
       i.indpred IS NOT NULL AS is_partial,
       am.amname AS type,pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class ic ON ic.oid=i.indexrelid
JOIN pg_class t ON t.oid=i.indrelid
JOIN pg_namespace n ON n.oid=t.relnamespace
JOIN pg_am am ON am.oid=ic.relam
WHERE n.nspname='public' OR left(n.nspname,7)='tenant_'
ORDER BY n.nspname,t.relname,ic.relname;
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
       l.lanname AS language,p.prosecdef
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
WHERE schemaname='public' OR left(schemaname,7)='tenant_';

-- Vistas materializadas
SELECT schemaname,matviewname,ispopulated
FROM pg_matviews
WHERE schemaname='public' OR left(schemaname,7)='tenant_';
```

```sql
-- Secuencias
SELECT schemaname,sequencename,start_value,increment_by,
       max_value,min_value,cycle,cache_size,last_value
FROM pg_sequences
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
ORDER BY schemaname,sequencename;
```

```sql
-- Extensiones
SELECT extname,extversion FROM pg_extension ORDER BY extname;
```

```sql
-- schema_migrations por tenant
SELECT version,module,description,applied_at
FROM tenant_prueba_final.schema_migrations
ORDER BY id;
```

## 15. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

## Pendientes de prueba dinámica y reconciliación estática

- Exportar por lotes todas las columnas tenant y reconciliar contra un mapeo tenant aprobado.
- Exportar constraints tenant por lote y normalizar `NOT NULL` sintético PG18.
- Reconciliar CHECK, UNIQUE, FK destino y EXCLUSION.
- Reconciliar índices tenant con columns/type/unique/partial.
- Reconciliar triggers tenant y funciones/procedures por body.
- Reconciliar vistas/matviews por definición.
- Reconciliar secuencias por owner/dependencia y last_value.
- Definir correspondencia negocio tenant producción→tenant destino desarrollo.
- Ejecutar conteos dinámicos sólo autorizados, con límites/muestreo.
- Validar migraciones por tenant contra archivos fuente.
- Validar compatibilidad y diferencias PG17/18.
