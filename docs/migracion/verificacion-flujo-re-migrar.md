# Verificacion estatica de Re-migrar / Reconciliar

**Fecha:** 2026-12-22  
**Alcance:** lectura estatica del backend en este workspace. No se conecto a
ninguna base de datos, no se ejecuto el flujo y no se modificaron archivos de
implementacion.

## Dictamen ejecutivo

**Recomendacion: PARCIAL.** El flujo vuelve a leer los modulos y features
activos, ejecuta el provisionador aditivo, aplica migraciones versionadas,
ejecuta seeds idempotentes, actualiza el manifiesto y registra el resultado.
Puede agregar objetos para modulos cuya estructura ya esta expresamente
codificada en el provisionador o en una migracion tenant.

No es una plataforma generica para incorporar cualquier modulo o feature solo
por activarlo en el control-plane. `business_features` se consulta, pero no se
pasa a las funciones de estructura/seed ni decide DDL. Tampoco se calcula ni
audita un diff `modulesAdded`; las repeticiones ejecutan las fases y no devuelven
un resumen de cero cambios. La prueba dinamica se omitio: requeriria cambiar
asignaciones y ejecutar DDL/DML, y no hay un tenant descartable aislado
disponible en el alcance autorizado.

## Resultado del checklist

| Resultado | Cantidad |
|---|---:|
| Si | 6 |
| No | 1 |
| Parcial / con limitaciones | 8 |

El detalle de las 15 preguntas y sus referencias esta en
[checklist-15-preguntas.csv](./checklist-15-preguntas.csv). La evidencia por
area esta en [evidencia-codigo.md](./evidencia-codigo.md).

## Hallazgos principales

1. **Lectura vigente y aditividad:** cada llamada carga `business_modules` y
   `business_features` activas por `business_id`. En modo reconcile el
   provisionador ejecuta DDL condicionado por los modulos recibidos y actualiza
   el manifiesto. El alcance es solo para modulos y objetos implementados en el
   codigo; no hay descubrimiento automatico de DDL para una nueva fila de
   `public.modules` o `public.features`.
2. **Features:** el servicio las incluye en el plan informativo, pero no las
   transmite a `provision_business_tenant_structure`, a `runTenantMigrations`
   ni a `provision_business_tenant_seed`. Una feature que requiera tablas,
   columnas o seeds propios no queda aprovisionada por el mero hecho de
   activarla.
3. **Dependencias de modulos:** `getProvisionerModules()` en JavaScript calcula
   cierre transitivo, pero `callStructureProvisioner()` envia
   `business.modules` sin expandir. El SQL resuelve dependencias en una sola
   pasada; agrega `einvoicing` para `accounting` despues de comprobar si debe
   agregar `pos`. Por tanto, `accounting` activo sin `einvoicing` puede dejar
   fuera `pos` en estructura aunque el runner JavaScript lo incluya. Conviene
   usar una unica resolucion de dependencias para estructura, migraciones y
   manifiesto.
4. **Cambios de manifiesto:** el provisionador actualiza
   `modules`, `table_count` y firmas al terminar; el servicio recalcula firma y
   conteo. Sin embargo, no genera un diff legible de modulos/features agregados
   o removidos.
5. **Idempotencia y auditoria:** operaciones estructurales y seeds tienen
   guardas idempotentes, pero la ejecucion no tiene un camino de no-op. Vuelve
   a ejecutar todas las fases, actualiza auditoria/manifiesto y no informa
   `modulesAdded` ni contadores de cambios en `summary`.
6. **Fases y reintentos:** cada fase de escritura tiene su propia transaccion.
   Si falla, la fase actual se revierte y las anteriores confirmadas
   permanecen. Un reintento inicia de nuevo desde `manifest`; no lee un
   checkpoint para saltar fases ya completadas.
7. **Modulos desactivados:** el flujo es aditivo y no elimina tablas existentes.
   Registra una advertencia general sobre conservar tablas de modulos inactivos,
   pero no detecta ni enumera que tablas corresponden a cada modulo apagado.
8. **Protecciones:** las rutas requieren `adminMiddleware` y validan
   `public.admin_users.role = 'super_admin'`. La identidad del negocio determina
   el esquema; se aplica regex, comprobacion `business_id`/`schema_name` y
   quoting de identificadores. No se encontraron escrituras sobre
   `public.modules` ni `public.features`.

## Riesgos y recomendacion de extension

- Antes de considerar listo el alta de modulos existentes, unificar el cierre
  de dependencias y verificar estructura, migraciones, seeds y manifiesto con
  el mismo conjunto efectivo de modulos.
- Agregar un diff de modulos/features antes/despues; persistir
  `modulesAdded`, `modulesRemoved` (informativo, sin borrar datos), objetos y
  seeds incorporados en `migration_runs.summary`.
- Definir como se registran migraciones de esquema propias de features y como
  se habilitan seeds nuevos; la lista actual de features no participa del DDL.
- Agregar un no-op verificable cuando no hay cambios, sin omitir validacion de
  firma; conservar auditoria como ejecucion sin cambios si se desea.
- Si se requiere reanudar exactamente desde la fase fallida, persistir y leer el
  checkpoint; hoy el reintento vuelve a correr las fases anteriores de manera
  idempotente.
- Reforzar `provision_business_tenant_seed` para comprobar que
  `p_business_id` y `p_schema_name` pertenecen al mismo negocio, igual que hace
  el provisionador de estructura.

## Limites de esta revision

No se hizo verificacion dinamica, ni consultas a desarrollo/produccion. El
workspace es el backend: no contiene `BusinessMigrationModal.jsx` ni
`Clientes.jsx`, por lo que la experiencia visual no pudo comprobarse. Los
informes solo documentan codigo y pruebas existentes; no afirman que una
reconciliacion real de modulos nuevos haya sido ejecutada.
