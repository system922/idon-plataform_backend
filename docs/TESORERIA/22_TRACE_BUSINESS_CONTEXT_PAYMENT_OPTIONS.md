# Traza de business context en `payment-options`

## Conclusión ejecutiva

El 400 reportado no se origina al perderse `req.schemaName` en `schemaFor`. El request sí resuelve el contexto y `schemaFor` obtiene correctamente el schema validado. El handler convierte ese valor en identificador SQL quoted (por ejemplo, `"tenant_prueba_final"`) y luego lo pasa incorrectamente como `schemaName` a `getBalance`. `cashCentralService.tenantSchema()` espera el nombre sin quotes y vuelve a aplicar `quoteTenantSchema`; las comillas hacen fallar su regex y produce exactamente `400 { error: "Business context required" }`.

El arreglo mínimo es conservar el identifier quoted para las consultas SQL del handler y pasar el nombre raw, validado y rehidratado (`req.schemaName`) a `getBalance`. No se usan headers ni valores del cliente como fuente del tenant.

## Código y ruta que atienden el request

`src/app.js:102` importa una sola instancia de `src/routes/treasuryRoutes.js`. El router se monta una sola vez en `src/app.js:267` con `authBusiness`, declarado en `:192` como `[authMiddleware, businessContextMiddleware]`.

Orden de ejecución:

1. `authMiddleware` (`src/middleware/auth.js:54-89`).
2. `businessContextMiddleware` (`src/middleware/auth.js:149-194`).
3. `requireFeatureAction('treasury.boxes', 'read')` (`src/routes/treasuryRoutes.js:213-214`).
4. `requireExplicitPaymentScope` (`src/routes/treasuryRoutes.js:215`).
5. `requireTreasuryScope({ scopeFromRequest: true })` (`src/routes/treasuryRoutes.js:216`).
6. Handler del endpoint (`src/routes/treasuryRoutes.js:217-219`, fábrica en `:221-269`).

La ruta `GET /payment-options` está declarada en `src/routes/treasuryRoutes.js:212-219`. Acepta `scope=business|branch`; `branchId` lo valida/deriva el guard de alcance para el scope branch.

En `authMiddleware` (`src/middleware/auth.js:54-89`), el token se verifica antes de copiar estos campos:
`getAccessToken` obtiene la cookie `idon_access_token` o el header Bearer (`src/utils/authCookies.js:4-5,24-30`); `verifyToken` valida el JWT antes de formar `req.user`.

```js
const token = getAccessToken(req);
const decoded = verifyToken(token);
req.user = {
  id: userId,
  userId,
  businessId: decoded.businessId || decoded.business_id || null,
  branchId: decoded.branchId,
  emissionPointId: decoded.emissionPointId,
  schemaName: decoded.schemaName || null,
  roleCode: decoded.roleCode,
  role: decoded.role,
  userType: decoded.userType,
  userSource: decoded.userSource,
  isOwner: hasOwnerIdentity(decoded),
  // otros atributos de usuario
};
```

`businessContextMiddleware` actual completo (`src/middleware/auth.js:149-194`):

```js
export const businessContextMiddleware = (req, res, next) => {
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

Fragmento actual de `schemaFor` (`src/routes/treasuryRoutes.js:42-50`):

```js
export async function schemaFor(req, getTenantContext = resolveTenantContext) {
  const context = await getTenantContext(req);
  const schema = quoteTenantSchema(context?.schemaName);
  if (!schema) throw httpError(403, 'Business context required');
  req.businessId = context.businessId;
  req.schemaName = context.schemaName;
  req.schema = context.schemaName;
  return schema;
}
```

Fragmento actual del handler (`src/routes/treasuryRoutes.js:230-250`):

```js
const schema = await getSchema(req);
// ...
const { rows: boxes } = await dbQuery(
  `SELECT ...
   FROM ${schema}.cash_central_boxes
   ...`
);
const boxesWithBalance = await Promise.all(boxes.map(async box => ({
  ...box,
  balance: await getBalanceForBox({
    schemaName: req.schemaName,
    boxId: box.id,
  })
})));
```

## Literal exacto y origen del 400

En el código actual hay dos literales relevantes dentro de la ruta de tesorería:

- `src/routes/treasuryRoutes.js:45`: `schemaFor` lanza **403**, no 400, si no puede quotear el schema validado. Esta condición no explica el 400 reportado.
- `src/services/cashCentralService.js:17`: `tenantSchema(schemaName)` lanza exactamente **400 `Business context required`** si `quoteTenantSchema(schemaName)` devuelve `null`.

La cadena que produce el 400:

1. `schemaFor` (`src/routes/treasuryRoutes.js:42-50`) llama `resolveTenantContext(req)` y devuelve el schema SQL quoted, `"tenant_prueba_final"`.
2. El handler consulta las cajas y, por cada caja activa encontrada, llama `getBalanceForBox` (`src/routes/treasuryRoutes.js:247-250`).
3. `getBalance` (`src/services/cashCentralService.js:694-704`) recibe `schemaName` y llama `tenantSchema(schemaName)`.
4. `tenantSchema` (`src/services/cashCentralService.js:15-18`) vuelve a aplicar `quoteTenantSchema`. Como recibe el valor con comillas incluidas, el patrón de identificador lo rechaza y ejecuta `serviceError('Business context required', 400)` en `:17`.

El productor de ese 400 está definido así en `src/services/cashCentralService.js:15-18`:

```js
function tenantSchema(schemaName) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  return schema;
}
```

El comportamiento afecta a ambos scopes porque el handler calcula el balance de cada caja tanto para `business` como para `branch`. La consulta real devolvió al menos una caja para que se ejecutara `getBalance`; no se inspeccionó la base de datos para determinar cuántas.

La prueba unitaria reproduce el mismo error llamando `getBalance` con `"tenant_prueba_final"` como valor, y verifica que el handler corregido le pasa `tenant_prueba_final` sin comillas.

## Búsqueda completa del literal en `src/`

Comando usado: `rg -n --no-heading 'Business context required' src`.

Solo `src/services/cashCentralService.js:17` forma parte de la cadena `/api/treasury/payment-options` que produce el 400 descrito. `src/routes/treasuryRoutes.js:45` también contiene el texto, pero su status es 403. Las demás ubicaciones son manejadores de otros routers/controllers o middleware y no son invocados por el montaje de Tesorería:

```text
src/middleware/auth copy.js:81
src/middleware/businessOwner.js:13
src/middleware/cashContext.js:11
src/middleware/validateUserUniqueness.js:71
src/controllers/waterDistributionController.js:31
src/controllers/warehousesController.js:32
src/controllers/userController.js:30,45,59,118,191
src/controllers/roleController.js:48
src/controllers/productosController.js:9
src/controllers/odontologia/tratamientosController.js:16,32,52,73,111,150,194
src/controllers/odontologia/plantillasRecetasController.js:16,34,53,71,95,121,135,154,172,196,225,238,257,275,299,328,341,360,378,402,430
src/controllers/odontologia/planPagosOrtodonciaController.js:17,46,75,104,137,196,266,320,349,413
src/controllers/odontologia/planesTratamientoController.js:15,31,50,72,93,120,145
src/controllers/odontologia/periodontogramasController.js:16,32,58,109,156,197
src/controllers/odontologia/pacientesController.js:19,41,73,103,128,209,297,364
src/controllers/odontologia/ortodonciasUploadController.js:44
src/controllers/odontologia/ortodonciasController.js:19,41,66,98,163,236,288,310
src/controllers/odontologia/odontogramasController.js:16,32,52,82,102,150,189,231,247,273
src/controllers/odontologia/motivosConsultaController.js:7
src/controllers/odontologia/horariosTrabajoController.js:7
src/controllers/odontologia/gruposAgendasController.js:7
src/controllers/odontologia/especialistasController.js:7
src/controllers/odontologia/evolucionesClinicasController.js:15,34,53,72,92,113,140
src/controllers/odontologia/citasController.js:12,25,42,58,77,99,117,138,165,191,213
src/controllers/odontologia/agendasController.js:7
src/controllers/expenseController.js:25,203,256,269,295,403,482,535
src/controllers/discountController.js:23,35,48,63,79,95,106
src/controllers/graphController.js:8,64,81
src/controllers/businessUsersController.js:17
src/controllers/businessStatusController.js:22,141
src/controllers/branchesController.js:32
src/controllers/auditLogController.js:9,80
src/controllers/accountingReceivable.js:61,163,225,465,652,713,732,985
src/routes/auth.js:280,420,842
src/routes/ordenes.js:68,250,357,372,385,410,485,515,542,567,592,627,685,807,921,1002
src/routes/employeesRoutes.js:130,145,191,254,298,335,505,684
src/routes/employeeSchedulesRoutes.js:44,104,129
src/routes/einvoicing.js:179,209,230,251,275,313,343,362,385,425,447,478,514,559,617,663,714,751,780,806,834,873,937,970,1014,1086,1117,1168,1467,1540,1597,1627,1650,1684,1712,1738,1762,1787,1808,1841,1864,1887,1930,1949,1968
src/routes/einvoicing copy.js:40,65,80,94,109,133,150,163,175,187,201,223,251,468,508,579,614,636,673,706,743
src/routes/descuentosRoutes.js:21,85,120,219,302,365,483,546,592
src/routes/dashboardRouter.js:34,196,276
src/routes/customers.js:97,246,333,361,386,455,532,592
src/routes/crmRoutes.js:391,452,514,588,667,729,785,840,907,983
src/routes/accountingPayable.js:40,161,210,280,521,547
src/routes/categoriesRoutes.js:43,73,105,140
src/routes/cashRegister.js:54,604,672,760,1095,1679,1833,1913,2163,2227,2275,2384,2512,2566,2789,2861,3016,3174,3340
src/routes/suppliersRoutes.js:11,42,73
src/routes/inventoryRoutes.js:257,321,540,771,841,912,1021,1139,1241,1301,1606,1784,1890
src/controllers/graphController.js:8,64,81
src/routes/reportsRoutes.js:188,434,483,561,596,696,750,842,1124,1389,1842,1936
src/routes/posSettings.js:26,29,54,57,104,107,153,156,210,214,284,287
src/routes/retail.js:350,815,919
src/routes/posGeneral.js:44,67,136
src/routes/reportsRoutes copy.js:79,190,267,298,438
src/routes/purchaseReceipts.js:601
src/services/cashCentralService.js:17
src/services/creditNoteService.js:388,561,816,893
src/services/saleService.js:207,208
src/services/einvoicingService.js:2916,3251,3872
src/services/receivableService.js:65,146,326,441,442,500,501,757,813
src/routes/treasuryRoutes.js:45
```

## ¿Se perdió `req.schemaName`?

No se encontró una pérdida en la cadena actual:

- `authMiddleware` (`src/middleware/auth.js:54-89`) verifica el token y pone claims en `req.user`; `businessId`, `schemaName` y `branchId` se asignan en `:68-86`.
- `businessContextMiddleware` (`src/middleware/auth.js:149-194`) resuelve el contexto antes de continuar.
- `resolveTenantContext` (`src/utils/tenantHelper.js:43-49` y `:222-224`) mantiene un cache por **objeto request** usando un `Symbol`, y asigna/reasigna `req.businessId`, `req.schemaName` y `req.schema` desde el contexto ya validado. No es una caché por usuario, header ni sesión.
- `requireFeatureAction` vuelve a invocar el resolver (`src/middleware/requireFeatureAction.js:121-123`).
- `requireTreasuryScope` obtiene el mismo contexto (`src/middleware/requireTreasuryScope.js:99-103`) y solo agrega `req.treasuryRole`/`req.treasuryScope` (`:224-233`).
- `revalidateBranchContext` valida la sucursal claim `branchId` (`src/utils/branchContext.js:119-159`); `clearBranchContext` solo borra branch/emission-point (`:162-169`), no el schema.
- `quoteTenantSchema` acepta `tenant_prueba_final`; su función completa está en `src/utils/tenantSchema.js:1-9` y usa `/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/`.

Función completa actual de `quoteTenantSchema`:

```js
export function quoteTenantSchema(schemaName) {
  if (
    typeof schemaName !== 'string' ||
    !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(schemaName)
  ) {
    return null;
  }

  return `"${schemaName}"`;
}
```

El error ocurría porque el handler confundía dos representaciones: `schemaFor` entrega el nombre quoted para interpolarlo como identificador SQL; `getBalance` necesita el nombre raw para quotearlo por sí mismo.

## Proceso y evidencia runtime disponible

- Se observó el PID 16432 (`node.exe`, comando `node src/index.js`, inicio 26/12/2026 10:18:59). La fuente de `treasuryRoutes.js` con el `schemaFor` que usa `resolveTenantContext` tenía `LastWriteTime` 10:14:46, anterior a ese inicio. Junto con el montaje único de `src/app.js`, esto confirma que el fix anterior estaba en el archivo importado antes del arranque; el error 400 restante provenía de la llamada downstream a `getBalance`, no de otra copia de la ruta.
- `GET /health` respondió 200 durante esa comprobación.
- Después, el PID 16432 desapareció y `localhost:4000` dejó de responder. Por ello no se ejecutó la petición autenticada con la cookie real ni se capturó una secuencia de logs del request.
- No se añadieron logs temporales en auth/feature/scope: la evidencia de código localiza el 400 después de `schemaFor`, y no se observó pérdida de `req.schemaName`. Tampoco se registró ni mostró ningún JWT/cookie.

## Cambio aplicado

En `src/routes/treasuryRoutes.js:247-250`, la query SQL sigue usando `schema` (quoted), pero `getBalanceForBox` recibe `req.schemaName` raw, rehidratado por `schemaFor` desde `resolveTenantContext`. No se alteró `cashCentralService`, la autorización, los scopes ni la fuente del tenant.

## Pruebas y validación

Comandos ejecutados:

```powershell
node --check src/routes/treasuryRoutes.js
node --check test/treasury-routes.test.js
node --check src/utils/tenantHelper.js
node --test test/treasury-routes.test.js src/utils/tenantHelper.test.js
git diff --check -- src/routes/treasuryRoutes.js src/utils/tenantHelper.js test/treasury-routes.test.js
```

Resultado: **11 pruebas aprobadas** en `treasury-routes.test.js` y `tenantHelper.test.js`. Las pruebas del handler usan queries simuladas y una caja presente, comprueban 200 en ambos scopes y validan que `getBalance` reciba el schema raw. Otra prueba reproduce el 400 real de `getBalance` al recibir la versión quoted; sin contexto y con schema inválido siguen dando 403.

También se ejecutó por separado `node --test test/cash-central-service.test.js`: 4 aprobadas y 7 fallidas por `Método de pago no soportado: undefined` en fixtures/rutas internas de ese suite. No se modificó ese servicio ni el suite; sus fallos son independientes de la corrección del argumento de schema de `payment-options`.

## GET manual con cookie local

El proceso ya no está escuchando en el puerto 4000 en la última comprobación. Después de iniciar el backend desde `C:\Users\JEFFERSON\idon-plataform_backend`, se puede ejecutar este bloque en PowerShell. El token se solicita localmente; no se debe pegar en chats, tickets ni reportes:

```powershell
$token = Read-Host "Access token de idon_access_token (solo local)"
curl.exe -sS -i --cookie "idon_access_token=$token" "http://localhost:4000/api/treasury/payment-options?scope=business"
curl.exe -sS -i --cookie "idon_access_token=$token" "http://localhost:4000/api/treasury/payment-options?scope=branch&branchId=1"
Remove-Variable token
```

No se ejecutó SQL ni se accedió o modificó la base de datos.
