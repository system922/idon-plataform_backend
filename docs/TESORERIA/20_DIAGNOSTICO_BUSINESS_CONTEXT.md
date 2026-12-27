# Diagnóstico: business context en payment-options

Inspección estática del backend `idon-plataform_backend` y del cliente frontend accesible en `C:\Users\JEFFERSON\idon-plataform`. No se modificó código funcional, no se ejecutó SQL ni se accedió a una base de datos. No se consultaron logs ni se reprodujo una petición HTTP real; las causas runtime se señalan como hipótesis.

## Fuente actual del business context

### Middleware aplicado a `/api/treasury`

En `src/app.js:191-193` se declara:

```js
const authBusiness = [authMiddleware, businessContextMiddleware];
const authBusinessBranch = [...authBusiness, branchContextMiddleware];
```

El router se monta en `src/app.js:267` con `...authBusiness`. Por tanto, en orden:

1. `authMiddleware`
2. `businessContextMiddleware`
3. router `treasuryRoutes`
4. middlewares específicos del endpoint
5. handler

La función completa `businessContextMiddleware` (`src/middleware/auth.js:149-194`) es:

```js
export const businessContextMiddleware = (req, res, next) => {
  // Admin platform routes never require a business context
  if (req.path.startsWith('/admin') || req.originalUrl.includes('/api/admin')) {
    return next();
  }

  if (!req.user) {
    return res.status(401).json(errorResponse('Authentication required', 401));
  }

  resolveTenantContext(req)
    .then(async context => {
      if (isOwnerBusinessWideRequest(req)) {
        clearBranchContext(req);
        return next();
      }

      const validation = await revalidateBranchContext(req, context);
      if (!validation.valid) {
        clearBranchContext(req);
        await recordDeniedRequest(req, 'ACCESS_DENIED', {
          subtype: 'BRANCH_ACCESS_DENIED',
          branchId: req.user?.branchId || null,
        }, {
          businessId: context.businessId,
          schemaName: context.schemaName,
          module: 'branch',
          feature: 'branch.access',
          notification: {
            title: 'Acceso no autorizado',
            message: 'Se detectó un intento de acceso fuera de la sucursal permitida.',
            requiredPermissionGroups: [['core.audit_log']],
          },
        });
        return res.status(403).json(errorResponse(
          'Branch or emission point access denied',
          403
        ));
      }
      return next();
    })
    .catch(error => {
      if (error.status) {
        const response = errorResponse(error.message, error.status);
        if (error.code) response.code = error.code;
        return res.status(error.status).json(response);
      }
      return next(error);
    });
};
```

Este middleware **no** responde con el texto literal `Business context required`. Si no puede resolver el negocio, `resolveTenantContext` responde con `403 Authenticated business access required` (`src/utils/tenantHelper.js:85-98`). Si falla la validación de sucursal, responde `403 Branch or emission point access denied`.

### Fuentes que consulta el resolver

`resolveTenantContext` está en `src/utils/tenantHelper.js:42-220`.

| Fuente | Uso encontrado |
|---|---|
| JWT | Es la fuente normal: `authMiddleware` lee el access token y asigna `req.user.businessId = decoded.businessId || decoded.business_id`, `req.user.schemaName = decoded.schemaName` y `req.user.branchId = decoded.branchId` (`src/middleware/auth.js:60-86`). El resolver toma `req.user.businessId` como `tokenBusinessId` (`src/utils/tenantHelper.js:55-56`). No usa `tenant_id`. |
| Cookie | El token se transporta normalmente en la cookie HttpOnly `idon_access_token`; `getAccessToken` también acepta `Authorization: Bearer ...` como fallback (`src/utils/authCookies.js:4-5,24-30`). La cookie transporta el JWT; el identificador de negocio se obtiene de sus claims verificados. |
| `X-Business-ID` | El resolver compara `req.headers['x-business-id']` con el negocio del JWT. Para usuario no owner debe coincidir; no sustituye libremente el claim. Para owner se acepta selección por header solo junto con `X-Owner-Context: true` (`src/utils/tenantHelper.js:55-80`). |
| `X-Owner-Context` | Solo habilita el caso de owner con `X-Business-ID`; no es el identificador del negocio por sí mismo (`src/utils/tenantHelper.js:57-80`). |
| Query `businessId` | Solo se acepta como selección especial de owner en rutas `/api/inbox`; no se usa como contexto de `/api/treasury` (`src/utils/tenantHelper.js:47-54`). |
| `X-Branch-Id` / query `branchId` | No determinan el tenant. `X-Branch-Id` se adjunta desde el frontend, pero `resolveTenantContext` no lo lee. En Tesorería, `branchId` de query/parámetros/body lo lee `requireTreasuryScope` como alcance de caja (`src/middleware/requireTreasuryScope.js:16-30`). La sucursal de la sesión también existe como claim `branchId` del JWT y se valida por `branchContextMiddleware` (`src/utils/branchContext.js:119-159`). |
| Sesión servidor / subdominio | No encontré un store de sesión ni inferencia por subdominio en esta ruta. |
| Schema | El resolver busca `schema_name` a partir del `businessId` validado contra `public.businesses` y membresía activa en `public.business_users`; luego asigna `req.businessId`, `req.schemaName` y `req.schema` (`src/utils/tenantHelper.js:100-120,215-219`). No usa `X-DB-Name` como fuente de tenant. |

### Endpoint y orden de su cadena

El endpoint es `GET /api/treasury/payment-options`, definido como `router.get('/payment-options', ...)` en `src/routes/treasuryRoutes.js:207-258`. La cadena interna, en orden, es:

1. `requireFeatureAction('treasury.boxes', 'read')` (`:209`)
2. `requireExplicitPaymentScope` (`:210`), que exige `scope=business` o `scope=branch` (`:169-174`)
3. `requireTreasuryScope({ scopeFromRequest: true })` (`:211`)
4. handler async (`:212-258`)

Parámetros usados:

- `scope`: requerido explícitamente; acepta `business` o `branch`.
- `branchId`: opcional para `business`; para `branch` se usa para resolver/validar el alcance y el handler requiere sucursal (`:218-223`).
- Para `scope=branch`, el handler obtiene cajas y puntos de emisión de la sucursal (`:218-249`).
- Para `scope=business`, la consulta no requiere `branchId` (`:230-234`).

La función `schemaFor` de `src/routes/treasuryRoutes.js:41-45` es donde aparece el **400 exacto**:

```js
function schemaFor(req) {
  const schema = quoteTenantSchema(req.schemaName);
  if (!schema) throw httpError(400, 'Business context required');
  return schema;
}
```

Por tanto, el texto reportado no lo origina directamente el middleware global; en esta ruta sale del handler si `req.schemaName` llega vacío o inválido.

## Login, cambio de negocio/sucursal y refresh

- Login: `src/routes/auth.js:123-147` llama `authService.login` y establece cookies con `setAuthCookies`.
- Con un negocio activo, el login emite claims `businessId` y `schemaName` en el JWT (`src/services/authService.js:848-864`). Los usuarios `schema_employee` también reciben `businessId`, `schemaName` y `branchId` cuando hay una única sucursal asignada (`:1339-1356`).
- Con varios negocios activos, el JWT inicial no incluye `businessId` y el flujo requiere selección (`src/services/authService.js:919-932`). Antes de completar la selección, las rutas de negocio deben fallar; el resolver da `403 Authenticated business access required`, no el 400 observado.
- `POST /api/auth/select-business` recibe `businessId` en el body, valida membresía y establece nuevas cookies (`src/routes/auth.js:216-253`). `authService.selectBusiness` emite un JWT nuevo con `businessId`, `schemaName`, rol e identidad owner (`src/services/authService.js:1472-1544`).
- `POST /api/auth/select-branch` recibe `branchId` en el body, genera un access token conservando los claims del negocio y añadiendo `branchId`, y vuelve a establecer cookies (`src/routes/auth.js:270-394`).
- `POST /api/auth/refresh` toma `idon_refresh_token`, llama `refreshAccessToken` y vuelve a establecer cookies (`src/routes/auth.js:64-75`). `refreshAccessToken` revalida la membresía/sucursal y reemite los claims de negocio y sucursal (`src/services/authService.js:2078-2257,2317-2346`). Existe además un helper legacy `refreshToken(token)` en el servicio, pero la ruta actual llama `refreshAccessToken`.

El frontend sigue este flujo con `api.post('/auth/select-business', { businessId })` (`src/context/SessionContext.js:691-757`) y `api.post('/auth/select-branch', { branchId })` (`:628-657`). `setBusinessContext` solo actualiza estado en memoria del módulo `api.js` (`src/config/api.js:331-340`); no guarda el tenant en `localStorage`. El cliente usa `withCredentials: true` (`src/config/api.js:153-160`), por lo que las cookies de sesión se envían automáticamente.

## Por qué payment-options falla

`scope=business` y `scope=branch` pasan por el mismo `schemaFor(req)` antes de cualquier consulta de cajas. El fallo idéntico en ambos scopes apunta a `req.schemaName` ausente, no a `branchId` ni a la diferencia entre scopes.

Con el código fuente actual hay una inconsistencia importante con el 400 reportado:

1. El montaje de `/api/treasury` ejecuta `authMiddleware` y `businessContextMiddleware` antes del router (`src/app.js:192,267`).
2. Antes de llamar `schemaFor`, `requireFeatureAction` resuelve el tenant y `requireTreasuryScope` vuelve a llamar `resolveTenantContext` (`src/middleware/requireFeatureAction.js:120-123`; `src/middleware/requireTreasuryScope.js:99-103`).
3. Si falta `businessId` en el JWT, el resolver actual responde `403 Authenticated business access required` (`src/utils/tenantHelper.js:85-98`). Si se resuelve, asigna `req.schemaName` (`:215-219`).
4. No encontré en estas cadenas una asignación que borre `req.schemaName`.

Así, con el router/middlewares de este workspace, el 400 de `schemaFor` parece inalcanzable en el flujo normal. **Hipótesis por confirmar:** el proceso que escucha en `localhost:4000` ejecuta otra copia/versión del backend, no se reinició tras cambios, hay un montaje alternativo, o una capa externa está alterando el request. No se inspeccionó el proceso ni se reprodujo la llamada, así que no se afirma cuál de estas hipótesis es la causa real.

El frontend no usa un cliente especial para Tesorería: `treasuryRequest` llama `fetchWithAuth('/treasury...')` (`src/pages/business/treasury/treasuryApi.js:160-167`), que termina en la instancia Axios `api` (`src/config/api.js:378-399`). El interceptor elimina `X-Business-ID` para peticiones que no traen `X-Owner-Context: true` (`src/config/api.js:196-223`), pero eso es consistente con la arquitectura: el negocio normal debe venir del claim JWT. En consecuencia, agregar `X-Business-ID` genérico al cliente no es el fix recomendado.

## Comparación con rutas que sí usan el contexto normal

Estas rutas usan los mismos grupos globales y el frontend las llama por el mismo `fetchWithAuth`:

| Ruta | Middleware global | Llamada frontend |
|---|---|---|
| `/api/products` | `authBusiness` (`src/app.js:236`) | `fetchWithAuth('/products?all=1')` (`idon-plataform/src/pages/business/InventoryProductsPage.jsx:69`) |
| `/api/customers` | `authBusinessBranch` (`src/app.js:193,235`) | `fetchWithAuth('/customers')` (`idon-plataform/src/pages/business/AccountingReceivablePage.jsx:496`) |
| `/api/inventory` | `authBusinessBranch` (`src/app.js:193,243`) | `fetchWithAuth('/inventory/movements...')` (`idon-plataform/src/pages/business/InventoryAdjustmentsPage.jsx:189`) |

`api.js` configura `withCredentials: true`; por ello, estas llamadas y las de Tesorería dependen de la cookie JWT. La instancia agrega `X-Branch-Id` desde `sessionStorage`, pero el tenant sigue viniendo del JWT. La evidencia es de código, no una prueba runtime de que las rutas anteriores estén respondiendo correctamente en el entorno reportado.

## Fix propuesto

### Primero: confirmar runtime y claims (recomendado antes de editar)

No añadiría `X-Business-ID` genérico ni relajaría permisos/scope. Antes de cambiar código, confirmar que `localhost:4000` corre este workspace y que la petición lleva el cookie `idon_access_token` recién emitido tras selección del negocio.

### Si el claim está ausente

Completar/renovar la selección con `POST /api/auth/select-business`; backend en `src/routes/auth.js:216-253` y frontend en `idon-plataform/src/context/SessionContext.js:691-757`. La respuesta establece la cookie con un JWT que incluye `businessId` y `schemaName`. Revisar que el navegador acepte `Set-Cookie` y que `withCredentials` esté habilitado.

### Si el claim está presente y el request llega a este backend, pero persiste el 400

Confirmar el montaje ejecutado en el proceso (`src/app.js:191-193,267`) y capturar localmente si `req.schemaName` se pierde entre el middleware y el handler. Si la pérdida se reproduce con el mismo código, el cambio backend mínimo y seguro sería hacer que `schemaFor` en `src/routes/treasuryRoutes.js:41-45` obtenga el schema del contexto ya validado por `resolveTenantContext(req)`, en vez de depender solo de la propiedad ambiental `req.schemaName`. No usar directamente un schema enviado por frontend/header.

Riesgos:

- **Frontend: agregar header genérico:** no coherente; el interceptor actual lo elimina para usuarios normales y aceptar un header como fuente alternativa podría facilitar confusión de tenant.
- **Backend: resolver de nuevo en `schemaFor`:** opción defensiva si se prueba que se pierde `req.schemaName`; debe reutilizar `resolveTenantContext`, no confiar en `X-DB-Name` o en datos del query.
- **Token/sesión: seleccionar negocio y aceptar nuevas cookies:** es el flujo previsto para usuarios con varios negocios. Si el claim falta, es la corrección coherente; si el claim está bien, no explica por sí sola el 400 actual.

### Consultas/comandos de verificación (no ejecutados)

```powershell
rg -n "Business context required|payment-options" src
rg -n "authBusiness|/api/treasury|/api/products|/api/customers|/api/inventory" src/app.js
```

En DevTools → Network, comparar una petición funcional (`/api/products`) y la fallida (`/api/treasury/payment-options`):

- Request URL completa, host/puerto y query string.
- Request Cookies: presencia de `idon_access_token` (no pegar el token en tickets/chats).
- `X-Business-ID`, `X-Owner-Context`, `X-Branch-Id` y `Authorization`; comprobar qué elimina/agrega el interceptor.
- Response status/body y cookies `Set-Cookie` del login, `select-business` y refresh.

Para inspeccionar claims, copiar el access JWT solo dentro del entorno local y decodificar el payload localmente (sin enviarlo a un sitio externo); verificar `businessId`, `schemaName`, `branchId`, `userType` e `isOwner`. La cookie es HttpOnly, por lo que no se lee desde `document.cookie`; se inspecciona desde DevTools. El token es credencial sensible y debe redactarse al compartir capturas.

## Decisiones ❓ antes de implementar

1. ❓ ¿El usuario que falla es owner/admin o empleado y cuál negocio estaba seleccionado en ese momento?
2. ❓ En DevTools, ¿el `idon_access_token` de esa petición contiene `businessId` y `schemaName`, y la respuesta a `select-business` estableció nuevas cookies?
3. ❓ ¿El proceso de `localhost:4000` se inició desde este `idon-plataform_backend` y está ejecutando el código actual de `src/app.js` / `src/routes/treasuryRoutes.js`?
