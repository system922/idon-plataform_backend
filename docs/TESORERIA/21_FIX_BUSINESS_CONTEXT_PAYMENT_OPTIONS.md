# Fix de business context en `payment-options`

**Seguimiento:** el 400 que persistía no provenía de `schemaFor`; la causa posterior en `getBalance` está demostrada en [22_TRACE_BUSINESS_CONTEXT_PAYMENT_OPTIONS.md](./22_TRACE_BUSINESS_CONTEXT_PAYMENT_OPTIONS.md). Ese informe supersede el diagnóstico incompleto de esta nota.

Alcance: corrección backend de resolución del schema para Tesorería. No se ejecutó SQL ni se accedió a una base de datos real. Las consultas de las pruebas están simuladas.

## Fuente actual del business context

`/api/treasury` se monta con `authBusiness` (`src/app.js:192,267`), en este orden:

1. `authMiddleware`.
2. `businessContextMiddleware`.
3. Router de Tesorería y middlewares específicos de cada ruta.

`authMiddleware` (`src/middleware/auth.js:54-89`) obtiene el JWT desde la cookie `idon_access_token` o `Authorization: Bearer` (`src/utils/authCookies.js:24-30`), lo valida y copia los claims verificados a `req.user`: `businessId`, `schemaName` y `branchId` (`src/middleware/auth.js:68-86`).

`businessContextMiddleware` (`src/middleware/auth.js:149-194`) ejecuta `resolveTenantContext(req)` antes de continuar. El resolver verifica la membresía activa y obtiene el `schema_name` del registro del negocio; asigna el contexto validado a `req.businessId`, `req.schemaName` y `req.schema` (`src/utils/tenantHelper.js:43-220`). Para empleados, el schema válido se determina desde los datos del negocio y la membresía, no desde headers del cliente. El claim `schemaName` del JWT no sustituye esa validación.

Después, `requireFeatureAction` vuelve a resolver el contexto (`src/middleware/requireFeatureAction.js:121-123`) y `requireTreasuryScope` también lo consume (`src/middleware/requireTreasuryScope.js:99-103`). Este último configura `req.treasuryRole` y `req.treasuryScope` (`:224-233`); no borra el schema.

`clearBranchContext` solo limpia `branchId` y `emissionPointId` (`src/utils/branchContext.js:162-169`); no elimina `req.schemaName`. La búsqueda de asignaciones/deletes tampoco encontró otro middleware montado en esta cadena que lo borre. La copia legacy `src/middleware/auth copy.js` no forma parte del grupo montado por `src/app.js`.

`quoteTenantSchema` acepta `tenant_prueba_final`: su expresión valida identificadores de 1 a 63 caracteres (`src/utils/tenantSchema.js:1-9`), por lo que ese nombre no es la causa del rechazo.

## Por qué payment-options fallaba

La ruta es `GET /api/treasury/payment-options` (`src/routes/treasuryRoutes.js:212-218`) y exige `scope=business|branch` antes de llamar `requireTreasuryScope`. Antes del cambio, `schemaFor` (`src/routes/treasuryRoutes.js`, anterior `:41-45`) solo hacía `quoteTenantSchema(req.schemaName)` y devolvía 400 si esa propiedad de conveniencia estaba vacía. La validación del negocio y el scope ocurren antes de esa lectura, por lo que ambos scopes llegaban a la misma condición y fallaban igual.

La brecha concreta era depender de una propiedad mutable del request, aunque `resolveTenantContext` ya conserva el objeto de contexto validado en un símbolo privado. En particular, su retorno rápido por caché (`src/utils/tenantHelper.js`, anterior `:43`) devolvía el contexto sin volver a propagar sus campos a `req`. No se encontró un middleware actual que borre `req.schemaName`; el estado exacto del proceso local no fue inspeccionado, así que no se afirma qué componente externo pudo dejar ausente esa propiedad en la petición reportada.

## Cambio aplicado

- `resolveTenantContext` ahora vuelve a aplicar `businessId`, `schemaName` y `schema` al request en la ruta de caché, siempre desde el contexto ya validado (`src/utils/tenantHelper.js:43-49`).
- `schemaFor` ahora es asíncrona y toma el schema del resultado de `resolveTenantContext`, no del claim ni de un header/query. También vuelve a sincronizar las propiedades del request. Un contexto/schema inválido se rechaza como 403; no hay fallback inseguro (`src/routes/treasuryRoutes.js:42-51`).
- Se actualizó el handler de `/payment-options` para esperar esa resolución. La consulta de negocio y sucursal conserva la lógica previa (`src/routes/treasuryRoutes.js:212-266`).
- Se alinearon los demás usos de `schemaFor` en este router con la nueva firma asíncrona.

No se modificaron `requireFeatureAction`, `requireTreasuryScope`, permisos, claims, fuentes de tenant ni lógica de scopes. No se agregó confianza en `X-Business-ID`, `X-DB-Name`, query params o `req.user.schemaName`.

## Pruebas ejecutadas

`test/treasury-routes.test.js` usa consultas simuladas y verifica:

- El handler de payment-options retorna 200 para `scope=business` y `scope=branch` con el usuario `schema_employee`, `businessId`, `schemaName=tenant_prueba_final` y `branchId=1`, incluso si `req.schemaName` no está presente antes de resolver el contexto.
- Falta real de `businessId`: error 403 antes de consultar tablas del tenant.
- Nombre de schema inválido: rechazo 403 en vez de aceptar una entrada que no pase el quoting seguro.

Resultados reportados en esta sesión: `node --test test/treasury-routes.test.js` — 6 pruebas aprobadas, incluidas las tres nuevas. No es una petición HTTP end-to-end contra localhost ni sustituye la validación de feature, permisos, membresía/sucursal y datos en el ambiente.

## Riesgos y validación pendiente

- No se relajó autorización ni se cambió la fuente del tenant. El schema continúa viniendo del resolver que verifica el contexto de negocio.
- No hace falta cambio del frontend para esta corrección.
- Para confirmar el proceso local, verificar nuevamente ambos GET en `localhost:4000` con la sesión actual. La respuesta todavía puede ser 403 si faltan feature/permiso/membresía o acceso a la sucursal; eso sería distinto del 400 de `schemaFor`.
- No se requiere cambio de datos conocido para el fix; no se inspeccionó ni modificó la base de datos.
