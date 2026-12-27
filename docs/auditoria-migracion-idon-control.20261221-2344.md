# Auditoría de migración IDON Control

**Fecha de generación:** 2026-12-21  
**Autor:** Copilot SDK in VS Code (modelo/agente)  
**Nota obligatoria:** "Auditoría de solo lectura. No se ejecutaron cambios en base de datos, código ni configuración."

## 1. Resumen ejecutivo

La migración es **condicionalmente viable** mediante una estrategia shadow/por capas, pero todavía no tiene una base de aprobación suficiente para ejecutar migración de datos sin validaciones adicionales. Producción (`idon-control`) contiene `public` y siete esquemas tenant asociados a negocios; desarrollo (`idon-control-dev`) contiene `public` y `tenant_prueba_final`.

Se excluyen explícitamente odontología y agua. La tenant `tenant_odonto_smart` existe en producción y está inactiva; no debe migrarse ni modificarse. No se confirmó un tenant de agua en el inventario leído, por lo que no debe asumirse su exclusión ni su presencia sin una verificación de nombres y referencias.

**Opción recomendada: D - Shadow/canary por capas**, condicionada a:

1. un diff estructural completo `public` producción/desarrollo y tenant objetivo;
2. conteos exactos y reconciliación por tenant;
3. validación de constraints, secuencias, FKs, duplicados y huérfanos;
4. una ventana de ensayo con reversibilidad y congelación de escrituras;
5. confirmación de identidad, roles, tokens, suscripciones y referencias externas.

## 2. Alcance y método

El alcance solicitado fue el dry-run de producción y desarrollo cubriendo `public` y todos los tenants pertinentes, excluyendo odontología y agua. Se utilizaron únicamente consultas de catálogo y estadísticas de solo lectura disponibles mediante Neon.

No se ejecutaron DDL, DML, migraciones, restores, cambios de ramas ni modificaciones de proyecto/código/configuración. Las estimaciones de `reltuples` y `pg_stat_user_tables` no se trataron como conteos exactos; varias relaciones tienen estimación `-1` o no tienen análisis reciente.

Fuentes confirmadas:

- Producción: proyecto `square-poetry-18090527`, rama `production` (`br-winter-forest-aifksap7`), base `neondb`, PostgreSQL 17.12.
- Desarrollo: proyecto `rough-dream-84402529`, rama `production` (`br-steep-snow-bde2aul4`), base `neondb`, PostgreSQL 18.7.
- Ambas bases reportan UTF8, collation/ctype `C.UTF-8`, zona de sesión `GMT` y `search_path "$user", public`.

## 3. Inventario DB actual

### Producción

| Esquema | Tablas | Tamaño total | Filas estimadas catálogo | Tablas sin estimación catálogo |
|---|---:|---:|---:|---:|
| public | 33 | 3656 kB | 603 | 14 |
| tenant_caelum_coffee | 52 | 11 MB | 2910 | 35 |
| tenant_comidas_rapidas | 61 | 6432 kB | 500 | 36 |
| tenant_odonto_smart | 39 | 3368 kB | 47 | 36 |
| tenant_pruebas | 62 | 2648 kB | 39* | 62 |
| tenant_ranchobravo_s_a_s | 62 | 3632 kB | 44 | 60 |
| tenant_restaurante_de_asados_mileika_2 | 39 | 2556 kB | 32 | 37 |
| tenant_system_design | 44 | 2080 kB | 0 | 44 |

\*La fila de 39 corresponde a `pg_stat_user_tables`, no al catálogo `reltuples`; el catálogo reportó 0 para este tenant.

Negocios registrados en `public.businesses`:

| Negocio | Esquema | Activo | Esquema existe |
|---|---|---|---|
| CAELUM COFFEE | tenant_caelum_coffee | Sí | Sí |
| DEMO IDON V1 | tenant_comidas_rapidas | Sí | Sí |
| ODONTO SMART | tenant_odonto_smart | No | Sí |
| PRUEBAS | tenant_pruebas | Sí | Sí |
| RANCHOBRAVO S.A.S. | tenant_ranchobravo_s_a_s | Sí | Sí |
| RESTAURANTE DE ASADOS MILEIKA 2 | tenant_restaurante_de_asados_mileika_2 | No | Sí |
| SYSTEM DESIGN | tenant_system_design | Sí | Sí |

### Desarrollo

| Esquema | Tablas | Tamaño total | Filas estimadas catálogo | Tablas sin estimación catálogo |
|---|---:|---:|---:|---:|
| public | 30 | 2848 kB | 387 | 23 |
| tenant_prueba_final | 103 | 7176 kB | 57 | 97 |

El entorno de desarrollo tiene menos tablas `public` que producción (30 frente a 33), pero el tenant de desarrollo tiene más tablas que los tenants productivos inspeccionados (103 frente a 39-62).

## 4. Inventario destino

El destino previsto no fue identificado físicamente como un proyecto Neon separado en el material resumido disponible. Por tanto, el inventario destino debe interpretarse como el esquema objetivo dentro de la operación de migración, no como una base destino confirmada.

Desarrollo puede servir como referencia de preparación, pero no como destino de verdad sin confirmar que su modelo es compatible con producción. Diferencias observadas:

- PostgreSQL producción: 17.12.
- PostgreSQL desarrollo: 18.7.
- Producción `public`: 33 tablas.
- Desarrollo `public`: 30 tablas.
- Producción tiene cuatro tablas `public` que no aparecen en el listado de desarrollo: `password_resets`, `template_features`, `template_modules` y `templates`.
- Desarrollo tiene `subscription_change_history`, que no aparece en el listado de producción leído.
- `refresh_tokens` tiene 12 columnas en producción y 11 en desarrollo.
- La lista completa de diferencias de columnas, tipos, defaults, constraints y datos aún no fue reconciliada.

## 5. Mapa de transformación

| Capa | Transformación propuesta | Estado |
|---|---|---|
| Control plane `public` | Comparar DDL/datos y mapear IDs, tenants, usuarios y suscripciones | Parcial |
| Negocios/schemas tenant | Mapear `public.businesses.schema_name` a esquemas destino | Parcial |
| Tenants activos | Migración por tenant, excluyendo odontología y agua | Pendiente |
| Tenants inactivos | No migrar en alcance inicial salvo dependencia del control plane | Pendiente |
| Tenant de pruebas | Clasificar si es dato real o descartable | Pendiente |
| Usuarios/membresías | Reconciliar `business_users`, owners y roles | Pendiente |
| Secuencias/identificadores | Detectar y ajustar después de carga | Pendiente |
| Facturación/POS | Validar numeración, balances y claves SRI | Pendiente |

El mapeo debe preservarse a nivel de identidad lógica, no sólo por nombre de esquema. Deben documentarse nombres origen/destino, `business_id`, esquema, estado y dependencias.

## 6. Orden topológico

Orden recomendado:

1. Catálogo y extensiones.
2. `public.roles`, usuarios y entidades independientes.
3. `public.businesses`, tipos de negocio y relaciones de membresía.
4. `public.features/modules/templates` y sus relaciones.
5. Suscripciones, pagos y facturación de plataforma.
6. Provisionamiento y creación/verificación de esquemas tenant.
7. Catálogos tenant independientes.
8. sucursales, cajas/puntos de emisión y asignaciones;
9. productos, proveedores, clientes y empleados;
10. inventario, compras y movimientos;
11. POS/órdenes/pagos;
12. facturas electrónicas y numeración;
13. auditoría/relaciones dependientes.

Este orden debe confirmarse contra FKs reales. No se debe migrar datos transaccionales antes de sus catálogos y claves.

## 7. Bloqueadores

Bloqueadores críticos:

- no existe todavía un diff completo de columnas/tipos/defaults/constraints/índices/FKs;
- no hay conteos exactos por tenant ni reconciliación de datos;
- no se confirmó el estado de secuencias y políticas de numeración;
- no se validaron duplicados, huérfanos, balances y estados SRI;
- no se confirmó identidad/tokens/usuarios externos y sus dependencias;
- no se confirmó el destino físico y su versión/configuración;
- no se confirmó exhaustivamente qué esquemas corresponden a agua y cómo excluirlos sin romper el provisionador;
- no se validó compatibilidad PostgreSQL 17 → 18 o viceversa.

## 8. Estrategia recomendada

**Opción D - Shadow/canary por capas**.

Secuencia:

1. expandir estructura en destino sin borrar ni cambiar contratos existentes;
2. crear shadow/canary y ejecutar migraciones por capas;
3. validar conteos, hashes/reconciliación y flujos críticos;
4. migrar tenants activos seleccionados en lotes;
5. mantener observabilidad y ventana de rollback;
6. contractar sólo después de estabilización y aprobación.

No se recomienda una migración all-at-once ni el uso de desarrollo como destino de producción sin validación independiente. No se recomienda asumir que diferencias de conteos de tablas implican incompatibilidad, ni que `reltuples` representa volumen real.

## 9. Plan de validación

### Pre-migración

- Diff de catálogo completo por esquema.
- Conteos exactos y tamaños reales por tabla.
- Inventario de constraints, FKs, índices, vistas, funciones, triggers y secuencias.
- Muestreo y checksums de datos sensibles y/o identificadores.
- Prueba de restauración y rollback.

### Por capa

- Control plane: negocios, usuarios, membresías, suscripciones y módulos.
- Tenant: catálogos, sucursales/cajas, inventario, transacciones y documentos fiscales.
- Reconciliación: filas origen/destino, totales, IDs externos y referencias huérfanas.

### Criterios de salida

- 100% de tablas críticas inventariadas.
- Cero diferencias no aprobadas de estructura.
- Conteos y totales reconciliados dentro de tolerancia acordada.
- Cero huérfanos críticos.
- Secuencias por encima del máximo existente.
- Flujos POS/factura/SRI validados en entorno autorizado.
- Reversión ensayada.

## 10. Riesgos residuales

| Riesgo | Impacto | Mitigación |
|---|---|---|
| Diferencias de esquema no detectadas | Muy alto | Diff completo y aprobación de contratos |
| Conteos aproximados y no actualizados | Alto | Conteos exactos y muestreo |
| Referencias entre capas | Alto | Topología FK y dry-run por lotes |
| Secuencias desalineadas | Alto | Ajuste y prueba de colisiones |
| PostgreSQL 17/18 | Medio-alto | Pruebas de compatibilidad/DDL |
| Exclusión de agua incompleta | Alto | Inventario de nombres/rutas antes de ejecutar |
| Facturación/numeración fiscal | Muy alto | Congelación, reconciliación y prueba autorizada |
| Datos y secretos externos | Alto | Inventario de dependencias y rotación/validación |

## 11. Acciones recomendadas

1. Aprobar el alcance de tenants activos y una regla explícita para odontología y agua.
2. Crear un destino de ensayo aislado y documentado.
3. Ejecutar diff estructural completo y generar inventarios reproducibles.
4. Ejecutar conteos exactos y reconciliación por tenant.
5. Validar constraints, FKs, secuencias y huérfanos.
6. Ensayar rollback y compatibilidad de aplicación.
7. Definir ventana de congelación y lotes canary.
8. Mantener odontología fuera y verificar que provisionador/migraciones no la alteren.
9. No migrar el tenant de agua ni asumir su ausencia sin confirmar el inventario real.
10. Reunir una aprobación Go/No-Go basada en evidencia.

## Consultas SQL de solo lectura usadas como evidencia

```sql
-- Producción: tamaño y estimaciones por esquema
SELECT n.nspname AS schema_name,
       COUNT(*) AS table_count,
       SUM(pg_catalog.pg_total_relation_size(c.oid)) AS total_bytes,
       pg_catalog.pg_size_pretty(SUM(pg_catalog.pg_total_relation_size(c.oid))) AS total_size,
       SUM(GREATEST(c.reltuples,0))::bigint AS estimated_rows_from_catalog,
       COUNT(*) FILTER (WHERE c.reltuples < 0) AS tables_without_catalog_estimate,
       COUNT(*) FILTER (WHERE c.reltuples >= 1000000) AS tables_estimated_over_1m
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','p')
  AND (n.nspname='public' OR left(n.nspname,7)='tenant_')
GROUP BY n.nspname
ORDER BY n.nspname;
```

```sql
-- Desarrollo: tamaño y estimaciones por esquema
SELECT n.nspname AS schema_name,
       COUNT(*) AS table_count,
       SUM(pg_catalog.pg_total_relation_size(c.oid)) AS total_bytes,
       pg_catalog.pg_size_pretty(SUM(pg_catalog.pg_total_relation_size(c.oid))) AS total_size,
       SUM(GREATEST(c.reltuples,0))::bigint AS estimated_rows_from_catalog,
       COUNT(*) FILTER (WHERE c.reltuples < 0) AS tables_without_catalog_estimate,
       COUNT(*) FILTER (WHERE c.reltuples >= 1000000) AS tables_estimated_over_1m
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','p')
  AND (n.nspname='public' OR left(n.nspname,7)='tenant_')
GROUP BY n.nspname
ORDER BY n.nspname;
```

```sql
-- Producción y desarrollo: estadísticas por esquema
SELECT schemaname,
       COUNT(*) AS tables_in_stats,
       SUM(n_live_tup)::bigint AS estimated_live_rows,
       SUM(n_dead_tup)::bigint AS estimated_dead_rows,
       MAX(last_analyze) AS last_analyze,
       MAX(last_autoanalyze) AS last_autoanalyze
FROM pg_catalog.pg_stat_user_tables
WHERE schemaname='public' OR left(schemaname,7)='tenant_'
GROUP BY schemaname
ORDER BY schemaname;
```

```sql
-- Producción: negocios, esquema y estado
SELECT b.id::text AS business_id,
       b.name,
       b.schema_name,
       b.is_active,
       (n.oid IS NOT NULL) AS schema_exists
FROM public.businesses b
LEFT JOIN pg_catalog.pg_namespace n ON n.nspname=b.schema_name
ORDER BY b.name, b.id;
```

```sql
-- Producción y desarrollo: propietarios de esquemas
SELECT n.nspname AS schema_name,
       pg_catalog.pg_get_userbyid(n.nspowner) AS schema_owner
FROM pg_catalog.pg_namespace n
WHERE n.nspname <> 'information_schema'
  AND n.nspname NOT LIKE 'pg_%'
ORDER BY n.nspname;
```

```sql
-- Producción: tablas base por capa
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_type='BASE TABLE'
  AND (table_schema='public' OR left(table_schema,7)='tenant_')
ORDER BY table_schema, table_name;
```

```sql
-- Desarrollo: tablas base por capa
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_type='BASE TABLE'
  AND (table_schema='public' OR left(table_schema,7)='tenant_')
ORDER BY table_schema, table_name;
```

```sql
-- Producción y desarrollo: tablas public
SELECT table_name
FROM information_schema.tables
WHERE table_schema='public' AND table_type='BASE TABLE'
ORDER BY table_name;
```

```sql
-- Producción y desarrollo: cantidad de columnas por tabla public
SELECT table_name, COUNT(*) AS column_count
FROM information_schema.columns
WHERE table_schema='public'
GROUP BY table_name
ORDER BY table_name;
```

```sql
-- Producción y desarrollo: cantidad de columnas por tabla tenant
SELECT table_schema, table_name, COUNT(*) AS column_count
FROM information_schema.columns
WHERE left(table_schema,7)='tenant_'
GROUP BY table_schema, table_name
ORDER BY table_schema, table_name;
```

Nota sobre evidencia: la salida JSON completa de los inventarios extensos se generó en temporales fuera del proyecto por el límite de salida del entorno. Los resúmenes anteriores se basan en esas lecturas y en las consultas acotadas reproducibles incluidas.

# Pendientes de prueba dinámica

- Conteos exactos (`COUNT(*)`) por todas las tablas críticas y por tenant.
- Diff completo de columnas, tipos, collation, defaults, nullability y identidad.
- Inventario y comparación de PKs, FKs, uniques, checks, índices y particiones.
- Validación de vistas, funciones, triggers y políticas RLS.
- Validación de secuencias frente a máximos y reinicio controlado.
- Detección de duplicados y huérfanos por claves conocidas.
- Reconciliación de balances, cuentas por cobrar/pagar, POS, cajas y facturas.
- Validación de numeración SRI, autorizaciones y claves de acceso.
- Confirmación de nombres/esquemas de agua sin migarlos ni modificar el provisionador.
- Prueba de provisionamiento con tenants no odontología/no agua.
- Prueba de aplicación contra destino shadow.
- Prueba de PostgreSQL 17/18 y compatibilidad de características.
- Prueba de rollback, restore y recuperación ante interrupción.
- Prueba con escritura controlada y congelación en entorno autorizado.

