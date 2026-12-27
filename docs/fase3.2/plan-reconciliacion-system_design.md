# Plan de reconciliacion: `tenant_system_design`

## Decision previa

No aplicar directamente el provisionador al schema actual. El guard de `provision_business_tenant_legacy` rechaza un schema no vacio sin manifiesto; si se inserta un manifiesto con la firma actual, la funcion pasa a la ruta idempotente y **no** crea las tablas que faltan. El wrapper no es una herramienta de upgrade/reconciliacion.

Los modulos activos son `accounting`, `core`, `crm`, `einvoicing`, `inventory`, `pos` y `reports`. Para ese conjunto, el provisionador v3 proyecta 27 tablas funcionales ausentes. Junto a las 44 actuales y el manifiesto, el objetivo preliminar es **72 tablas base**, no 103. No ampliar a 103 sin aprobar otros 31 objetos y sus modulos propietarios.

## Fases propuestas

1. **Cerrar el alcance.** Aprobar el array de modulos ordenado y la matriz de tablas en `tablas-faltantes-por-modulo.md`. Mantener fuera las 50 tablas asociadas a modulos inactivos.
2. **Preparar estructura base.** Planificar creacion de `branches`, `warehouses`, `emission_points`, `sri_sequences` y `user_branch_assignments`; luego las 7 tablas POS, 7 de inventario y 8 de facturacion electronica indicadas en la matriz. Revisar cada FK y funcion/trigger dependiente. No llamar al wrapper con el schema no reconciliado.
3. **Reconciliar tablas existentes.** Resolver las 48 columnas faltantes, 19 diferencias de columnas, 33 constraints faltantes y 22 indices faltantes del diff de Fase 3.1. Aplicar primero columnas/tablas prerequisito; hacer backfill solo con reglas aprobadas; validar nulls, UUID, duplicados y huerfanos antes de `NOT NULL`, UNIQUE o FK. No duplicar los tres indices que ya tienen equivalentes con nombres distintos.
4. **Resolver los objetos divergentes.** Convertir los dos ids de usuario a UUID tras preflight; ampliar los tipos numericos; endurecer las cinco columnas nullable de `accounts_receivable`. Mantener las dos FKs a `public.users` porque coinciden con v3. Alinear el CHECK de descuentos con v3 solo cuando `products_list` sea soportado por la aplicacion.
5. **Aplicar migraciones de forma ordenada.** Priorizar las seis migraciones activas (00016, 00017, ambas 00018, 00020 y 00021) despues de satisfacer sus dependencias. Diferir 00014 y 00019 mientras sus tablas/modulos no existan; resolver antes el riesgo de que el runner registre una version aunque su bloque guardado no haya hecho cambios. Revisar y aprobar por separado los `UPDATE`/`INSERT` de datos de esas migraciones.
6. **Preparar y verificar el manifiesto.** Despues de completar DDL, migraciones y comparacion con el subset activo de v3, crear la tabla de manifiesto, calcular la firma con el algoritmo exacto del provisionador y guardar version 3, los siete modulos ordenados y el conteo base real (72 si el alcance/resultado previsto se confirma). La firma actual `82ba8e08504a42b35a2de74a2f52e679` no sirve como firma final.
7. **Sembrar datos base con aprobacion.** Solo despues de estructura y manifiesto, evaluar `provision_business_tenant_seed`: inserta los roles owner/admin/manager/cashier, la sucursal MATRIZ, punto de emision 001, bodega CENTRAL, secuencias SRI para 01/04/05/06/07 y usuario/asignaciones base. Tambien escribe `public.business_users`; es DML que requiere autorizacion explicita en la futura ventana. No ejecutar durante esta fase de diseno.
8. **Validar sin suponer 103.** Comparar catalogo completo por tablas, columnas, constraints, indices, triggers, funciones y secuencias contra v3 y solo los siete modulos aprobados; comprobar manifiesto y `schema_migrations`; validar conteo de 72 y datos base esperados. El wrapper, si se invoca tras la reconciliacion y manifiesto, solo verificara/idempotencia; no debe considerarse el creador de los objetos faltantes.

## Criterios para autorizar una futura ventana

- Cero diferencias no aprobadas frente al provisionador v3 para el alcance activo.
- Tablas de modulos inactivos no creadas.
- Duplicados, nulos no permitidos y FKs huerfanas resueltos; constraints validados.
- Migraciones con efecto de datos revisadas y medidas antes/despues definidas.
- Firma recalculada tras completar la estructura y comparada externamente; manifiesto solo insertado despues de esa aprobacion.
- Plan de rollback, respaldo/logica de recuperacion y responsables aprobados.

**Resultado actual:** no listo para aplicar el provisionador. Primero se necesita una migracion de reconciliacion especifica para el schema existente y resolver el comportamiento de guard/manifiesto; no se debe forzar el total de 103 tablas.
