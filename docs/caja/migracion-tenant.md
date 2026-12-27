# Migración tenant para movimientos de cajón

La migración `core_00024-cash-drawer-session-movements` es aditiva e idempotente.
Agrega contexto de sesión y punto de emisión a `expenses` e `incomes_extras`,
incluye sucursal en ingresos extra y crea `cash_drawer_movements` con claves
foráneas, restricciones de monto y método de pago e índices por sesión.

El provisionador tenant crea la misma estructura para negocios nuevos; la
migración versionada es el mecanismo para tenants existentes. No elimina ni
reescribe registros históricos. Los movimientos nuevos quedan ligados a una
sesión; los egresos históricos conservan contexto nulo.

El provisionador es [`src/db/functions/provision_business_tenant.sql`](../../src/db/functions/provision_business_tenant.sql);
la migración es
[`00024-cash-drawer-session-movements.sql`](../../src/db/migrations/tenant/core/00024-cash-drawer-session-movements.sql)
y el registro de versiones está en
[`src/services/migrationService.js`](../../src/services/migrationService.js).

Aplicar solo mediante el migrador tenant después de confirmar un destino de
desarrollo inequívoco. No ejecutar SQL contra producción ni modificar
`public.modules` o `public.features`.

## Verificación posterior

1. Consultar `schema_migrations` del tenant de prueba y confirmar la versión
   `core_00024-cash-drawer-session-movements`.
2. Revisar columnas, FKs e índices de las tablas nuevas.
3. Confirmar con consultas de solo lectura que no se alteraron tablas públicas
   ni registros preexistentes.
4. Probar apertura, egreso, ingreso y cierre únicamente en un tenant de prueba.

En esta implementación no se aplicó la migración en Neon: el ID indicado fue
presentado por Neon como rama primaria etiquetada `production`, lo que no permite
demostrar que sea un destino de desarrollo aislado.
