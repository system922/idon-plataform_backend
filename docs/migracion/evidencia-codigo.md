# Evidencia de codigo: Re-migrar / Reconciliar

Revision estatica del backend; las referencias indican los puntos revisados.
No se ejecutaron tests ni consultas SQL.

## 1-2. Fuente activa y comparacion con manifiesto

- [`loadBusinessContext`](../../src/services/migrationService.js#L108) consulta
  `public.business_modules` por `business_id` y `is_active`, y luego consulta
  `public.business_features` de la misma forma. La funcion se llama al entrar
  en `analyzeBusiness`, `executeMigration` y `getMigrationStatus`.
- [`validateModuleSelection`](../../src/services/migrationService.js#L177)
  permite omitir la lista solicitada o exige que coincida exactamente con los
  modulos activos de control-plane.
- El plan de `dryRun` compara tablas, columnas, constraints e indices antes y
  despues de simular; no calcula cambios de catalogos de modulos/features.
  Ver [`simulateMigration`](../../src/services/migrationService.js#L562).
- El provisionador legacy calcula `v_expected_modules` y comprueba el
  manifiesto en el modo normal. `migrationService` activa
  `idon.migration_reconcile`, que evita esa salida estricta para permitir
  reconciliacion aditiva. Referencias:
  [`provision_business_tenant.sql`](../../src/db/functions/provision_business_tenant.sql#L236),
  [`validacion del manifiesto`](../../src/db/functions/provision_business_tenant.sql#L333)
  y [`callStructureProvisioner`](../../src/services/migrationService.js#L520).
- No hay diff persistido `modulesAdded`/features agregadas. El servicio carga
  features para el plan, pero structure y seed reciben solo `business.modules`
  o `creatorUserId`, no la lista de features.

## 3-5. DDL, evolucion estructural y seeds

- `provision_business_tenant_legacy` contiene DDL aditivo con
  `CREATE TABLE IF NOT EXISTS` y bloques condicionados por modulos, por
  ejemplo [`tablas base y extensiones`](../../src/db/functions/provision_business_tenant.sql#L680).
  Solo aplica automaticamente DDL ya codificado en esa funcion o en archivos
  de migracion tenant.
- Hay columnas `ADD COLUMN IF NOT EXISTS`, comprobacion previa de constraints
  y ejemplos de `ADD CONSTRAINT ... NOT VALID` seguido de `VALIDATE CONSTRAINT`
  en [`DDL de POS e inventario`](../../src/db/functions/provision_business_tenant.sql#L1242).
  La practica existe, pero no todas las diferencias posibles se reconcilian
  mediante una introspeccion generica.
- La busqueda estatica no encontro `CREATE INDEX CONCURRENTLY` en los
  provisionadores ni en las migraciones tenant. El provisionador usa
  `CREATE INDEX IF NOT EXISTS` (ejemplo en
  [`indices de clientes`](../../src/db/functions/provision_business_tenant.sql#L718)).
- `provision_business_tenant_seed` incluye seeds base (roles, MATRIZ, punto de
  emision, bodega, secuencias, migraciones y usuario) con
  `ON CONFLICT DO NOTHING` o `NOT EXISTS`: ver
  [`seed SQL`](../../src/db/functions/provision_business_tenant_seed.sql#L14).
  No recibe modulos/features para seleccionar nuevos seeds especificos.
- `migrateTenantModule` aplica archivos SQL versionados del modulo y registra
  `schema_migrations`, usando savepoint por archivo:
  [`migrateTenantModule`](../../src/db/migrate.js#L86). La automatizacion solo
  puede aplicar migraciones que existan en los directorios del repo.

## 6-8. Manifiesto y auditoria

- Al final, el provisionador upsertea `tenant_provisioning_manifest.modules`,
  firmas y conteo: [`upsert del manifiesto`](../../src/db/functions/provision_business_tenant.sql#L4880).
- `finalizeTenantManifest` vuelve a contar tablas, recalcula firma estructural
  y guarda `table_count`, `structural_signature` y `modules`:
  [`finalizeTenantManifest`](../../src/services/migrationService.js#L400).
- La resolucion de dependencias no es identica: JavaScript repite hasta alcanzar
  cierre en [`getProvisionerModules`](../../src/services/migrationService.js#L42);
  `callStructureProvisioner` pasa los modulos crudos
  ([linea 520](../../src/services/migrationService.js#L520)), mientras que SQL
  agrega `einvoicing` para `accounting` despues de su chequeo de `pos`
  ([SQL linea 236](../../src/db/functions/provision_business_tenant.sql#L236)).
  El manifiesto puede representar un conjunto distinto al usado por el runner.
- La fila `migration_runs` inicializa su columna `modules` y summary contiene
  `modules`; no se calcula `modulesAdded`: ver
  [`insercion de auditoria`](../../src/services/migrationService.js#L748)
  y [`summary final`](../../src/services/migrationService.js#L824).

## 7, 9-10. Idempotencia, advertencias y rollback

- La ejecucion real corre las fases `manifest`, `structure`,
  `tenant_migrations`, `seed` y `validation`. Cada fase llama
  `withTransaction`, que hace `BEGIN`/`COMMIT` o `ROLLBACK`:
  [`transacciones por fase`](../../src/services/migrationService.js#L542)
  y [`ejecucion de fases`](../../src/services/migrationService.js#L768).
- Una fase previa completada permanece confirmada si otra falla. El estado
  registra `completedPhases`; sin embargo, el endpoint siguiente no lee un
  checkpoint previo y comienza desde `manifest` otra vez:
  [`estado de error`](../../src/services/migrationService.js#L861).
- Las escrituras son mayormente idempotentes, pero no existe atajo de cero
  cambios: se vuelve a ejecutar toda la secuencia y actualizar manifiesto,
  auditoria y `migration_runs`.
- `warnings` es una lista estatica que asegura que no se borran objetos y que
  tablas de modulos inactivos se conservan. No calcula una lista de objetos
  inactivos por modulo: [`warnings`](../../src/services/migrationService.js#L739).

## 11-13. Aprovisionamiento y tablas de catalogo

- El wrapper de aprovisionamiento normal llama estructura y luego seeds:
  [`wrapper`](../../src/db/functions/provision_business_tenant.sql#L11).
  Las fases del servicio de migracion estan en transacciones explicitas.
- No se encontraron sentencias `INSERT`, `UPDATE`, `DELETE` o `TRUNCATE`
  sobre `public.modules` ni `public.features` en los archivos revisados. Esos
  catalogos se consultan para resolver codigos, etiquetas y modulos asignados.
- El servicio obtiene el esquema del negocio por `business_id`; DDL y firmas se
  limitan a ese esquema, el advisory lock usa ese ID y los registros de
  auditoria guardan ese negocio. No se encontraron DML dirigidos a otros
  `business_id` en la ruta de migracion.

## 14-15. Autorizacion y nombres de esquema

- `requireSuperAdmin` exige fila activa en `public.admin_users` con rol
  `super_admin`, y protege tanto `GET migration-status` como `POST migrate`:
  [`middleware local`](../../src/routes/admin/clients.js#L20),
  [`endpoints`](../../src/routes/admin/clients.js#L629). La aplicacion monta
  estas rutas bajo `authMiddleware` y `adminMiddleware`:
  [`app.js`](../../src/app.js#L187).
- El servicio valida UUID y regex `tenant_*`, carga `schema_name` por ID y
  aplica quoting de identificadores. La funcion de estructura verifica que
  `p_business_id` y `p_schema_name` correspondan:
  [`guard de estructura`](../../src/db/functions/provision_business_tenant_structure.sql#L7).
  El provisionador SQL usa `format('%I', ...)` para identificadores.
- Limitacion de defensa en profundidad: `provision_business_tenant_seed`
  verifica el formato de `p_schema_name`, pero no consulta
  `public.businesses` para comprobar la pareja con `p_business_id` antes de
  insertar `public.business_users`: [`seed function`](../../src/db/functions/provision_business_tenant_seed.sql#L1).
  El endpoint pasa valores obtenidos del mismo contexto de negocio, pero una
  invocacion directa de la funcion SQL no tiene esa proteccion.

## Pruebas y superficies no disponibles

- [`tenant-migrations.test.js`](../../test/tenant-migrations.test.js#L1)
  prueba argumentos de una migracion manual y sustitucion del placeholder de
  esquema; no prueba `migrationService`, `modulesAdded`, fases, auditoria o
  reintentos.
- [`warehouse-migrations.integration.test.js`](../../test/warehouse-migrations.integration.test.js#L1)
  esta acotada a una base de loopback llamada `inventory_test_*`; cubre
  migraciones/provisionamiento de inventario, no la reconciliacion completa
  descrita en esta verificacion.
- No se encontraron `BusinessMigrationModal.jsx` ni `Clientes.jsx` en este
  workspace backend. No se hicieron pruebas de navegador.
