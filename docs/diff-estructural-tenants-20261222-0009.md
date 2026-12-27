# Diff estructural de tenants — producción vs referencia

**Fecha:** 2026-12-22 00:09 (-05:00)  
**Autor:** DBA senior PostgreSQL (Copilot SDK in VS Code)  
**Nota obligatoria:** "Auditoría de solo lectura. No se ejecutaron cambios en base de datos, código ni configuración."

## 1. Alcance y método

Se consultaron branches:

- producción `idon-control`, proyecto `square-poetry-18090527`, branch `br-winter-forest-aifksap7`, PostgreSQL 17.12;
- desarrollo `idon-control-dev`, proyecto `rough-dream-84402529`, branch `br-steep-snow-bde2aul4`, PostgreSQL 18.7.

No se ejecutaron DDL/DML, migraciones, restores, cambios de branch ni mantenimiento.

No se tocó `tenant_odonto_smart`.

La reconciliación exhaustiva cross-project de todas las columnas, constraints, índices, triggers, funciones, secuencias y objetos quedó limitada por el volumen de salida del entorno y por no disponer de una comparación conjunta automática entre proyectos. Las partes obtenidas están marcadas como verificadas; las no reconciliadas como pendientes estáticas/dinámicas.

## 2. Resumen por tenant

| Tenant/negocio | Tablas prod/ref | Constraints | Índices | Triggers | Funciones | Secuencias | Vistas |
|---|---:|---:|---:|---:|---:|---:|---:|
| tenant_caelum_coffee / CAELUM COFFEE | 52 | 125 | 134 | 1 | 4 | 20 | 0 |
| tenant_comidas_rapidas / DEMO IDON V1 | 61 | 173 | 195 | 1 | 4 | 22 | 0 |
| tenant_odonto_smart / ODONTO SMART | 39 excluido | 99 | 161 | 1 | 3 | 3 | 0 |
| tenant_pruebas / PRUEBAS | 62 | 182 | 210 | 1 | 2 | 22 | 0 |
| tenant_ranchobravo_s_a_s / RANCHOBRAVO | 62 | 183 | 210 | 1 | 2 | 22 | 0 |
| tenant_restaurante_de_asados_mileika_2 | 39 | 87 | 118 | 1 | 2 | 21 | 0 |
| tenant_system_design / SYSTEM DESIGN | 44 | 104 | 145 | 1 | 2 | 22 | 0 |
| tenant_prueba_final (ref) | 103 | 922 | 335 | 11 | 6 | 36 | 0 |

No se encontraron vistas/matviews observables en `tenant_prueba_final`.

## 3. Top 10 diferencias/bloqueadores

| # | Hallazgo |
|---|---|
| 1 | No existe mapeo por nombre entre tenants productivos y `tenant_prueba_final`; el diff por nombre de tabla no es equivalencia contractual. |
| 2 | Todos los tenants comparados tienen menos tablas que la referencia (39–62 contra 103). |
| 3 | El catálogo ref contiene tablas nuevas/módulos no presentes en la mayoría de producción: caja multiusuario/caja avanzada, multi-sucursal, compras/recept, nómina/employees, agua y más. |
| 4 | `schema_migrations` de producción y referencia usan históricos incompatibles/no superponibles. |
| 5 | `tenant_pruebas` no está vacío: COUNT exacto confirma 1 `pos_orders` y 1 `products`; no debe descartarse sin criterio de negocio. |
| 6 | `tenant_restaurante_de_asados_mileika_2` está inactivo y tiene datos observables en tablas críticas. |
| 7 | `tenant_comidas_rapidas` tiene datos reales observables (116 POS estimados, 99 facturas estimadas); no debe llamarse demo sin validación adicional. |
| 8 | `tenant_ranchobravo_s_a_s` tiene poca actividad crítica estimada; requiere conteos exactos antes de migrar/descartar. |
| 9 | Diff completo de columnas/constraints/índices/funciones tenant no pudo reconciliarse automáticamente en esta ejecución por límites de salida. |
| 10 | `tenant_odonto_smart` se excluyó y no se debe usar para migración. |

## 4. Estado crítico por tenant

### tenant_pruebas

- `n_live_tup`/stats: customers 1, einvoices 0, pos_orders 1, products 1;
- `last_analyze` y `last_autoanalyze`: NULL en las tablas críticas observadas;
- COUNT exacto pequeño: `pos_orders=1`, `products=1`;
- conclusión: no está vacío; está sin análisis reciente/último;
- recomendación: evaluar como tenant de pruebas/QA con dueño; no descartar por nombre ni asumir vacío.

### tenant_restaurante_de_asados_mileika_2

- negocio inactivo;
- datos críticos estimados: customers 6, invoices 31, pos_orders 37, products 4;
- recomendación: no migrar automáticamente ni descartar; decidir archive/migrate con dueño y ventana.

### tenant_comidas_rapidas

- activo;
- datos críticos estimados: customers 7, invoices 99, pos_orders 116, products 9;
- recomendación: no asumir demo por nombre; confirmar con negocio. Es candidato de migración solo después de validar estructura/datos.

### tenant_system_design

- activo;
- datos críticos estimados: customers 3, invoices 2, pos_orders 2, products 11;
- 44 tablas y baja actividad crítica;
- recomendación: candidato piloto razonable por baja volumetría, pero no automáticamente el mejor hasta validar estructura y propietario.

### tenant_ranchobravo_s_a_s

- activo;
- critical stats: customers 0, invoices 0, pos_orders 0, products 19;
- possible vacío en core crítico, pero no concluyente sin conteos exactos;
- recomendación: validar antes de migrar/archivar.

### tenant_caelum_coffee

- activo;
- datos críticos estimados altos: customers 54, invoices 373, pos_orders 385, products 108;
- candidato migración pero mayor riesgo de volumen/reconciliación.

## 5. Diff de tablas por nombre

El inventario completo se ejecutó por tenant. Comparación por nombre contra `tenant_prueba_final`:

### tenant_caelum_coffee

Producción-only observadas:

- `email_logs`, `email_templates`, `notifications`, `pos_receipts`, `purchase_order_items`.

Referencia-only:

- muchas estructuras nuevas/ausentes en producción, incluyendo cajas, sucursales/puntos, nómina, compras nuevas, inventario/almacenes, agua y reportes.

### tenant_comidas_rapidas

No se encontraron tablas producción-only por el diff por nombre ejecutado.

Referencia-only incluye estructura nueva no presente en el tenant.

### tenant_pruebas

No se encontraron tablas producción-only por el diff por nombre ejecutado.

Referencia-only incluye cajas nuevas, sucursales/puntos, empleados, compras, inventario, agua y otros módulos.

### tenant_ranchobravo_s_a_s

No se encontraron tablas producción-only por el diff por nombre ejecutado.

Referencia-only incluye cajas nuevas, sucursales/puntos, nómina, compras, inventario, agua y otros módulos.

### tenant_restaurante_de_asados_mileika_2

Producción-only:

- `pos_receipts`.

Referencia-only incluye nómina, sucursales/cajas, inventario/compras, agua y estructura moderna.

### tenant_system_design

No se encontraron tablas producción-only por el diff por nombre ejecutado.

Referencia-only incluye nómina, sucursales/cajas, compras, inventario y agua.

### tenant_odonto_smart

Excluido. Contiene tablas odontología producción-only. No se migrará.

## 6. Diferencias de columnas/constraints/objetos

### Estado

Se ejecutaron consultas obligatorias de columnas y catálogo, pero no se exportó un reconciliado completo de todas las filas por tenant y proyecto sin truncamiento. Por tanto:

- columnas: **pendiente de reconciliación exhaustiva**;
- constraints: **pendiente de reconciliación exhaustiva**;
- índices: **pendiente de reconciliación exhaustiva**;
- triggers: inventarios parciales/pendiente diff completo;
- funciones: inventarios parciales/pendiente diff completo;
- secuencias: inventarios parciales/pendiente diff completo;
- vistas/matviews: cero observadas en referencia y pendientes cross-tenant.

No debe afirmarse que no existen diferencias donde no hubo reconciliación.

### Bloqueadores candidatos

1. NOT NULL sin default en referencia no presentes/validadas en producción: pendiente.
2. CHECK nuevos: pendiente de diff reconciliado.
3. UNIQUE nuevos: pendiente de búsqueda de duplicados.
4. FKs nuevas/huérfanos: pendiente de diff y consultas por FK.
5. numeración: pendientes order_number, invoice_number, access_key, barcode, document_number.
6. secuencias: pendientes alineación last_value vs MAX(id).
7. schema_migrations: históricos incompatibles.

## 7. schema_migrations

Producción:

| Tenant | Versiones |
|---|---|
| tenant_caelum_coffee | core 00001, core 00002, einvoicing 00001 |
| tenant_comidas_rapidas | core 00001, core 00002, einvoicing 00001 |
| tenant_pruebas | core 00001, core 00002, einvoicing 00001 |
| tenant_ranchobravo_s_a_s | core 00001, core 00002, einvoicing 00001 |
| tenant_restaurante_de_asados_mileika_2 | einvoicing 00001 |
| tenant_system_design | core 00001, core 00002, einvoicing 00001 |

Referencia `tenant_prueba_final`:

- core_00014-water-route-delivery-editing
- core_00016-link-order-payments-to-cash-sessions
- core_00017-expenses-branch-id
- core_00018-employee-branch-assignments
- core_00019-employee-schedule-branch-id
- core_00020-safe-order-printing
- core_00021-corrective-safe-order-printing

## 8. Recomendaciones

- piloto recomendado: `tenant_system_design`, condicionado a validación de estructura y propietario. Es la opción de menor actividad crítica observada y activo.
- alternativa: ningún tenant debería cortarse sin cerrar diff estructural completo.
- `tenant_pruebas`: no descartar/archivar automáticamente; es un tenant con datos y debe clasificarse.
- `tenant_restaurante_de_asados_mileika_2`: evaluar archive/migrate; inactivo pero con datos.
- `tenant_comidas_rapidas`: confirmar que no es demo; tiene datos reales observables y debe tratarse como tenant real hasta evidencia contraria.
- `tenant_odonto_smart`: excluido.

## 9. SQL de solo lectura usado

```sql
-- Inventario de tablas
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_type='BASE TABLE'
  AND table_schema IN (
    'tenant_caelum_coffee','tenant_comidas_rapidas','tenant_odonto_smart',
    'tenant_pruebas','tenant_ranchobravo_s_a_s',
    'tenant_restaurante_de_asados_mileika_2','tenant_system_design',
    'tenant_prueba_final'
  )
ORDER BY table_schema, table_name;
```

```sql
-- Estadísticas críticas, sin COUNT
SELECT schemaname,relname,n_live_tup,last_analyze,last_autoanalyze
FROM pg_stat_user_tables
WHERE schemaname IN (
  'tenant_caelum_coffee','tenant_comidas_rapidas','tenant_pruebas',
  'tenant_ranchobravo_s_a_s','tenant_restaurante_de_asados_mileika_2',
  'tenant_system_design'
)
AND relname IN ('pos_orders','products','customers','einvoices','cash_register_sessions')
ORDER BY schemaname,relname;
```

```sql
-- COUNT autorizado en tablas críticas pequeñas
SELECT 'tenant_pruebas.pos_orders' AS tabla, COUNT(*) FROM tenant_pruebas.pos_orders;
SELECT 'tenant_pruebas.products' AS tabla, COUNT(*) FROM tenant_pruebas.products;
```

```sql
-- Constraints
SELECT n.nspname AS schema_name,
       c.conrelid::regclass::text AS table_name,
       c.conname,c.contype,c.convalidated,c.condeferrable,
       pg_get_constraintdef(c.oid,true) AS definition
FROM pg_constraint c
JOIN pg_namespace n ON n.oid=c.connamespace
WHERE n.nspname LIKE 'tenant_%'
ORDER BY n.nspname,c.conrelid::regclass::text,c.conname;
```

```sql
-- Índices
SELECT n.nspname AS schema_name,t.relname AS table_name,
       ic.relname AS index_name,i.indisunique AS is_unique,
       i.indpred IS NOT NULL AS is_partial,am.amname AS type,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class ic ON ic.oid=i.indexrelid
JOIN pg_class t ON t.oid=i.indrelid
JOIN pg_namespace n ON n.oid=t.relnamespace
JOIN pg_am am ON am.oid=ic.relam
WHERE n.nspname LIKE 'tenant_%'
ORDER BY n.nspname,t.relname,ic.relname;
```

```sql
-- Triggers
SELECT n.nspname AS schema_name,c.relname AS table_name,
       t.tgname,t.tgenabled,t.tgtype,
       pg_get_triggerdef(t.oid,true) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid=t.tgrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE NOT t.tgisinternal AND n.nspname LIKE 'tenant_%'
ORDER BY n.nspname,c.relname,t.tgname;
```

```sql
-- Funciones
SELECT n.nspname AS schema_name,p.proname,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       l.lanname AS language,p.prosecdef,
       pg_get_functiondef(p.oid) AS definition
FROM pg_proc p
JOIN pg_namespace n ON n.oid=p.pronamespace
JOIN pg_language l ON l.oid=p.prolang
WHERE n.nspname LIKE 'tenant_%'
ORDER BY n.nspname,p.proname,p.oid;
```

```sql
-- Secuencias
SELECT schemaname,sequencename,data_type,start_value,min_value,max_value,
       increment_by,cycle,cache_size,last_value
FROM pg_sequences
WHERE schemaname LIKE 'tenant_%'
ORDER BY schemaname,sequencename;
```

```sql
-- Migraciones producción
SELECT 'tenant_caelum_coffee' tenant,version,module
FROM tenant_caelum_coffee.schema_migrations
UNION ALL
SELECT 'tenant_comidas_rapidas',version,module FROM tenant_comidas_rapidas.schema_migrations
UNION ALL
SELECT 'tenant_pruebas',version,module FROM tenant_pruebas.schema_migrations
UNION ALL
SELECT 'tenant_ranchobravo_s_a_s',version,module FROM tenant_ranchobravo_s_a_s.schema_migrations
UNION ALL
SELECT 'tenant_restaurante_de_asados_mileika_2',version,module FROM tenant_restaurante_de_asados_mileika_2.schema_migrations
UNION ALL
SELECT 'tenant_system_design',version,module FROM tenant_system_design.schema_migrations;
```

```sql
-- Migraciones referencia
SELECT version,module
FROM tenant_prueba_final.schema_migrations
ORDER BY id;
```

## 10. Pendientes

- exportar columnas por tenant por lotes y reconciliar contra referencia;
- exportar constraints por tenant/tabla y reconciliar;
- ejecutar búsquedas de duplicados para UNIQUE nuevas;
- consultas de huérfanos para FKs nuevas;
- reconciliar índices/expresiones/partial/unique;
- reconciliar triggers y funciones;
- reconciliar secuencias y owners/dependencias;
- reconciliar vistas/matviews;
- conteos exactos controlados de tenants pequeños/grandes;
- confirmar inactivo con datos y decisión de archive/migrate;
- confirmar demo vs datos reales;
- confirmar piloto con dueño/carga/estructura.

## 11. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

