# Botón Migrar para negocios del administrador

## Alcance

El flujo reconcilia de forma aditiva el esquema `tenant_*` asociado a un negocio
existente. Obtiene el `business_id`, `schema_name`, módulos y funcionalidades
desde el control-plane; el cliente no puede enviar un esquema ni activar módulos
que no estén asignados. No elimina objetos ni datos, y conserva las tablas que
pertenezcan a módulos que ya no estén activos.

La autorización requiere tanto la sesión de administrador de plataforma como
`public.admin_users.role = 'super_admin'`.

## Rutas

- `GET /api/admin/businesses/:businessId/migration-status`: estado, manifiesto,
  conteo de tablas e información de la ejecución más reciente.
- `POST /api/admin/businesses/:businessId/migrate?dryRun=true`: simula la
  reconciliación dentro de una transacción que termina en `ROLLBACK`; devuelve
  tablas, columnas, constraints, índices y filas base que agregaría.
- `POST /api/admin/businesses/:businessId/migrate`: ejecuta la reconciliación.
  El body admite `{ "dryRun": false, "force": false, "modules": [...] }`.
  Si se incluye `modules`, debe coincidir exactamente con los módulos activos
  guardados en el control-plane.

## Ejecución, checkpoints e idempotencia

1. Preparar el esquema del manifiesto.
2. Ejecutar `provision_business_tenant_structure` en modo de reconciliación
   aditiva. El modo conserva la protección estricta del aprovisionamiento
   normal y habilita reconciliar un tenant legacy sin manifiesto. Si la solicitud
   aprobada no existe, se valida el negocio por `schema_name` y se usa un
   propietario activo existente; no se crea una solicitud artificial.
3. Aplicar migraciones versionadas del core solo si corresponden a módulos
   activos, incluyendo dependencias implícitas del provisionador; ejecutar
   después las migraciones de cada módulo activo. Las migraciones opcionales de
   inventario, POS, empleados y activos retornables no se aplican a tenants que
   no tengan esos módulos o dependencias.
4. Ejecutar `provision_business_tenant_seed`, que usa inserciones idempotentes.
5. Recalcular y validar el manifiesto, su firma estructural, el conteo de tablas
   y las filas base requeridas.

Cada fase de escritura tiene su propia transacción y checkpoint en
`public.migration_runs`. Si una fase falla, se revierte esa fase. Las fases
anteriores ya confirmadas permanecen; el estado se registra como `failed` y el
reintento vuelve a aplicar operaciones idempotentes. Se usa un advisory lock por
negocio para evitar ejecuciones concurrentes.

El `force` se registra en la auditoría, pero no omite validaciones ni habilita
operaciones destructivas. La reconciliación permite resolver diferencias del
manifiesto porque su conjunto de operaciones solo agrega o actualiza el
manifiesto.

## Auditoría y manifiesto

`public.migration_runs` almacena `business_id`, esquema, módulos, estado,
duración, resumen/progreso, errores, warnings y administrador ejecutor. El
ejecutor referencia `public.admin_users(id)`, que es la identidad real de los
tokens `admin_idon` en este proyecto. La tabla y sus índices se crean de forma
idempotente mediante `src/db/functions/migration_runs.sql`, que debe instalarse
en cada entorno antes de habilitar los endpoints.

Los eventos de inicio, éxito y error se registran en `public.audit_logs`. El SQL
versionado `src/db/functions/migration_runs.sql` crea esta tabla junto con
`migration_runs`; los endpoints solo verifican que el SQL de soporte esté
instalado y no ejecutan DDL público al consultar estado o preparar un `dryRun`.

El manifiesto conserva `schema_signature` y `tables_created` por compatibilidad
y añade `structural_signature` y `table_count`. La firma excluye la propia tabla
del manifiesto y cubre relaciones, columnas, índices, constraints, triggers,
funciones, enums y secuencias del tenant.

## Interfaz

`src/pages/admin_idon/Clientes.jsx` carga el estado de migración de cada negocio
y muestra un badge persistente: Pendiente, En progreso, Migrado o Error. El
botón abre un modal con módulos y funcionalidades activos, el plan del
`dryRun`, la advertencia de respaldo y el progreso consultado periódicamente
desde `migration-status`. La acción cambia a Re-migrar o Reintentar según el
último resultado.

## Índices y transacciones

`CREATE INDEX CONCURRENTLY` no puede ejecutarse dentro de una transacción
PostgreSQL. Se eligió mantener las fases transaccionales y usar
`CREATE INDEX IF NOT EXISTS` desde el provisionador/migraciones, según la
decisión solicitada. Esto permite revertir la fase actual, pero puede tomar
bloqueos durante la creación de índices; revisar tamaño y actividad del tenant
antes de ejecutar en producción.

## Verificación y límites

En desarrollo se identificaron como alcance los siete negocios copiados:
SYSTEM DESIGN, PRUEBA FINAL, DEMO IDON V1, ODONTO SMART, CAELUM COFFEE,
RANCHOBRAVO S.A.S. y RESTAURANTE DE ASADOS MILEIKA 2. PRUEBA CAFETERIA y
PRUEBAS también existen en el branch, pero quedan fuera del alcance.

El plan de `dryRun` informa la cantidad real de tablas del esquema según sus
módulos; no se fija el objetivo universal en 103 tablas. Las migraciones
disponibles en `src/db/migrations/tenant` se aplican si el módulo tiene archivos
versionados. El modal muestra advertencia de respaldo. Un fallo de fase puede
dejar fases anteriores ya confirmadas, pero conserva su checkpoint y es
reintentable.

### Resultados de desarrollo (2026-12-22)

Las siete reconciliaciones se ejecutaron únicamente en `idon-control-dev`,
proyecto `rough-dream-84402529`, branch `br-steep-snow-bde2aul4`,
base `neondb`. Cada ejecución terminó con `status = completed`, manifiesto
presente y válido, conteo de tablas igual a `manifest.table_count` y semillas
requeridas satisfechas:

| Negocio | Esquema | Tablas | Última ejecución |
|---|---|---:|---|
| SYSTEM DESIGN | `tenant_system_design` | 77 | `2f8a26ab-0b1f-4ef4-8136-099352bc94fe` |
| PRUEBA FINAL | `tenant_prueba_final` | 103 | `f03ba66b-31a9-43e8-b9b7-5f366b42e302` |
| DEMO IDON V1 | `tenant_comidas_rapidas` | 96 | `5c3a2a2b-73e8-4960-a36c-cbca2f17c987` |
| ODONTO SMART | `tenant_odonto_smart` | 85 | `b05a626f-eff2-444d-b964-f09b11004002` |
| CAELUM COFFEE | `tenant_caelum_coffee` | 100 | `3a6ef2d7-4549-489e-8f01-916970f7a429` |
| RANCHOBRAVO S.A.S. | `tenant_ranchobravo_s_a_s` | 95 | `ad4ae5b1-79b7-4ad6-acd6-3c05364b248b` |
| RESTAURANTE DE ASADOS MILEIKA 2 | `tenant_restaurante_de_asados_mileika_2` | 77 | `d45d1ffd-4ceb-4f56-b0db-5c13bfc457b2` |

SYSTEM DESIGN se ejecutó tres veces con éxito; la última reconciliación aplicó
los cambios aditivos de la versión final del provisionador y dejó 77 tablas.
Las ejecuciones repetidas no duplicaron filas base. Una primera repetición
anterior a la corrección de triggers falló porque `fifo_lots_guard_warehouse`
ya existía. Se agregó `DROP TRIGGER IF EXISTS` antes de recrear triggers; los
`dryRun` y las repeticiones posteriores pasaron. El registro fallido
`46308259-5049-4caf-a783-32ef4c6f24da` se conserva en `migration_runs` para
auditoría. Tras completar las reconciliaciones finales, `migration_runs`
contenía 16 ejecuciones completadas y ese único intento fallido.

PRUEBA FINAL conservó 103 tablas; sus semillas preexistentes exceden algunos
mínimos (2 puntos `001` y 20 secuencias frente a mínimos de 1 y 5), y se
mantuvieron de forma aditiva. El backend pasó `node --check`. El build frontend
había compilado correctamente; mantiene un warning preexistente de orden CSS.
La validación de los siete negocios se realizó invocando el servicio de
migración en desarrollo; no se hizo una prueba interactiva de clic/autenticación
en navegador.
La suite completa reportó 153 pruebas aprobadas, 10 fallidas y 3 omitidas; los
fallos correspondieron a pruebas de crédito, métricas Redis, ventas y contexto/
alcance, fuera de los archivos de migración modificados.

No se ejecutaron escrituras en producción, `TRUNCATE` ni `DELETE`. Durante las
reconciliaciones no se escribieron `public.modules` ni `public.features`; las
operaciones persistentes se limitaron a los siete esquemas de desarrollo,
`public.migration_runs` y `public.audit_logs` para checkpoints y auditoría.

## Despliegue

1. Revisar y probar el backend y frontend en sus repositorios de desarrollo.
2. Aplicar las definiciones SQL de `src/db/functions/` en el branch de
   desarrollo y verificar `provision_business_tenant_structure`,
   `provision_business_tenant_seed` y `provision_business_tenant`.
3. Ejecutar primero `dryRun` sobre un solo negocio de desarrollo, revisar el
   plan y después ejecutar ese negocio; validar manifiesto, seeds, historial y
   reintento antes de seguir con los otros seis.
4. En producción, desplegar solo después de una aprobación independiente y un
   respaldo reciente. Esta implementación no ejecuta escrituras en producción.
