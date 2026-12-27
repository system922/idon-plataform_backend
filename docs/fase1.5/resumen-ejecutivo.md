# Resumen ejecutivo — Fase 1.5

**Fecha:** 2026-12-22  
**Nota obligatoria:** "No se modificó ningún otro archivo del proyecto ni se ejecutaron escrituras en base de datos."

## Estado de la ejecución

La fase 1.5 inició con el inventario de tablas y se creó un CSV por tenant productivo, además de CSVs de columnas críticas para las tablas solicitadas. La salida de inventarios completos combinados excedió el límite de salida del entorno; por ello se dividió en archivos por tenant.

No se creó `tenant_odonto_smart` ni se consultó ese tenant.

Los constraints críticos se consultaron en lotes por tenant y tablas críticas, pero el reconciliado/exportación exhaustiva no pudo cerrarse dentro de esta ejecución sin una capacidad de exportación automática desde Neon a archivos de proyecto. Los archivos disponibles no deben interpretarse como diff completo.

## Estado por tenant

| Tenant | Tablas producción | Estado observado | Riesgo/recomendación |
|---|---:|---|---|
| tenant_caelum_coffee | 52 | Alto volumen estimado; datos críticos altos | Migración posible, reconciliación alta |
| tenant_comidas_rapidas | 61 | Datos reales observables | Confirmar naturaleza; no asumir demo |
| tenant_pruebas | 62 | 1 POS, 1 producto y 1 cliente; facturas 0; sin análisis crítico | No vacío; evaluar QA/descartar con dueño |
| tenant_ranchobravo_s_a_s | 62 | CORE crítico estimado vacío; productos 19 | Validar exactos y datos reales |
| tenant_restaurante_de_asados_mileika_2 | 39 | Inactivo con datos críticos | Decidir archive/migrate |
| tenant_system_design | 44 | Bajo volumen crítico; activo | Candidato piloto condicionado |

## Bloqueadores críticos

- Diff exhaustivo por columnas, constraints, índices, triggers, funciones, secuencias y vistas no se puede presentar como cerrado con una sola salida truncada.
- `tenant_prueba_final` no es homólogo por nombre a los tenants productivos.
- Migraciones production/ref no son equivalentes ni directamente superponibles.
- Validar UNIQUE nuevos con consultas de duplicados.
- Validar FK nuevas con huérfanos.
- Validar secuencias vs MAX(id).
- Validar NOT NULL/default, CHECK y colisiones de numeración.

## Conteos críticos conocidos

- `tenant_pruebas.pos_orders`: 1.
- `tenant_pruebas.products`: 1.
- `tenant_pruebas.customers`: 1.
- `tenant_pruebas.einvoices`: estimado 0 y sin análisis.

## Recomendaciones

- Piloto: `tenant_system_design`, sujeto a diff estructural completo y aprobación.
- `tenant_pruebas`: clasificar como QA/prueba con dueño; no descartar por nombre.
- `tenant_restaurante_de_asados_mileika_2`: decidir archivo vs migración con dueño.
- `tenant_comidas_rapidas`: confirmar que no es demo; contiene datos reales observables.
- `tenant_ranchobravo_s_a_s`: validar conteos exactos y uso antes de migrar/archivar.

## SQL de solo lectura usado

```sql
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_type = 'BASE TABLE'
  AND table_schema IN (
    'tenant_caelum_coffee','tenant_comidas_rapidas','tenant_pruebas',
    'tenant_ranchobravo_s_a_s','tenant_restaurante_de_asados_mileika_2',
    'tenant_system_design','tenant_prueba_final'
  )
ORDER BY table_schema, table_name;
```

```sql
SELECT schemaname, relname, n_live_tup, last_analyze, last_autoanalyze
FROM pg_stat_user_tables
WHERE schemaname = 'tenant_pruebas'
  AND relname IN ('pos_orders','products','customers','einvoices','cash_register_sessions');
```

```sql
SELECT 'pos_orders' AS tabla, COUNT(*) FROM tenant_pruebas.pos_orders
UNION ALL
SELECT 'products', COUNT(*) FROM tenant_pruebas.products;
```

## Pendientes de Fase 1.5

- columnas/constraints/índices/triggers por tabla crítica;
- funciones/secuencias/vistas por tenant;
- duplicados y huérfanos;
- alineación de secuencias;
- diff estático exhaustivo contra provisionador;
- exportación del tenant ref sin truncamiento.

## Sub-fase 1.5.A — CERRADA

Se exportaron los constraints de las tablas críticas de los seis tenants productivos:

- `A-constraints-caelum_coffee.csv` (31 constraints).
- `A-constraints-comidas_rapidas.csv` (33).
- `A-constraints-pruebas.csv` (32).
- `A-constraints-ranchobravo_s_a_s.csv` (33).
- `A-constraints-restaurante_de_asados_mileika_2.csv` (29).
- `A-constraints-system_design.csv` (32).

No se consultó `tenant_odonto_smart`. Las consultas por tenant cubrieron las tablas críticas solicitadas y no superaron el límite de salida.

Bloqueadores visibles: UNIQUE `customers(document_number)`, `products(code)` y `cash_register_openings(date,user_id)`; deben validarse con duplicados en la sub-fase E.

## Sub-fase 1.5.B — CERRADA

Índices exportados:

- `B-indices-caelum_coffee.csv`: 45.
- `B-indices-comidas_rapidas.csv`: 52.
- `B-indices-pruebas.csv`: 52.
- `B-indices-ranchobravo_s_a_s.csv`: 52.
- `B-indices-restaurante_de_asados_mileika_2.csv`: 47.
- `B-indices-system_design.csv`: 52.

Todos los tenants tienen los UNIQUE candidatos:

- `customers(document_number)`;
- `products(code)`;
- `cash_register_openings(date, user_id)`.

No se detectaron índices parciales ni índices basados en expresión en los resultados críticos exportados.

## Sub-fase 1.5.C — PARCIAL

Triggers cerrados: 1 por cada tenant (todos `tgenabled=O`, sobre `daily_order_counter`).

Funciones: consultas realizadas; conteos observados: Caelum 4, Comidas rápidas 4, Pruebas 2, RanchoBravo 2, Mileika 2, System Design 2. Se dejaron archivos `-partial` porque el adaptador no permitió persistir las definiciones largas sin truncamiento.

Secuencias: consultas realizadas; conteos observados: Caelum 20, Comidas rápidas 22, Pruebas 22, RanchoBravo 22, Mileika 2 21, System Design 22. Se dejaron archivos `-partial` porque no se pudieron persistir todas las filas completas de forma verificable.

No se detectaron triggers disabled ni funciones SECURITY DEFINER en los resultados consultados. La alineación secuencia/MAX(id) y secuencias nunca usadas quedan pendientes hasta exportar filas completas.

## Sub-fase 1.5.C2 — PARCIAL

Metadatos de funciones exportados para los seis tenants y definiciones `.sql` creadas por función/overload donde fue posible a partir de las definiciones observadas.

Conteos confirmados de metadatos: Caelum 4, Comidas rápidas 4, Pruebas 2, RanchoBravo 2, Mileika 2, System Design 2. `SECURITY DEFINER = 0` en los resultados consultados.

No se pudo cerrar la exportación completa de secuencias y alineación contra `MAX(id)` en esta sesión. Los archivos `C2-secuencias-*-partial.csv` y `C2-secuencias-alineacion-*-partial.csv` lo señalan explícitamente.

Conteos de secuencias consultados previamente: Caelum 20, Comidas rápidas 22, Pruebas 22, RanchoBravo 22, Mileika 21, System Design 22. No se asignó alineación global sin reconciliación completa.

## Sub-fase 1.5.C3 — PARCIAL

No se pudo cerrar la reconciliación exhaustiva de `pg_sequences.last_value` contra `MAX(id)` para los seis tenants en esta sesión.

Se dejaron [C3-secuencias-alineacion-<tenant>-partial.csv](/C:/Users/JEFFERSON/idon-plataform_backend/docs/fase1.5) para evitar afirmar alineación con valores directos de secuencia que no representan de forma inequívoca el estado `pg_sequences.last_value IS NULL`.

No se reportan misaligned/aligned ni secuencias nunca usadas hasta reconciliación completa.

Se exportaron ownership `pg_depend` para los seis tenants en `C3-secuencias-ownership-<tenant>.csv`.

## Archivos disponibles al corte

- `tablas-<tenant>.csv` para los seis tenants productivos.
- `tablas-prueba_final.csv`.
- `columnas-<tenant>-criticas.csv` para los seis tenants productivos.
- `A-constraints-<tenant>.csv` para los seis tenants productivos.
- `B-indices-<tenant>.csv` para los seis tenants productivos.
- `C-triggers-<tenant>.csv` para los seis tenants productivos.
- `C-funciones-<tenant>-partial.csv` para los seis tenants productivos.
- `C-secuencias-<tenant>-partial.csv` para los seis tenants productivos.
- `resumen-ejecutivo.md`.

## Estado consolidado de bloques solicitados

- **D:** cerrado para vistas/matviews (0 observadas), migraciones exportadas y extensiones globales exportadas.
- **E:** cerrada para UNIQUE candidatos (0 duplicados observados) y huérfanos de las consultas ejecutadas; Mileika 2 quedó parcial porque `receivable_payments` no existe en el catálogo consultado.
- **C3:** parcial; ownership/alignment no se pudo reconciliar exhaustivamente para los seis tenants.
- **F:** parcial; diff estático provisionador no se reconcilió exhaustivamente.

Huérfanos observados:

- Caelum: 2 facturas sin orden POS; otros checks candidatos 0.
- Comidas rápidas: checks ejecutados 0.
- Pruebas: checks ejecutados 0.
- RanchoBravo: checks ejecutados 0.
- Mileika 2: `receivable_payments` ausente; resto ejecutado 0.
- System Design: checks ejecutados 0.

Recomendación: no iniciar Fase 2 hasta cerrar C3 y F. Piloto condicionado: `tenant_system_design`.

