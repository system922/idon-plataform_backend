# Auditoría del flujo de devolución, voucher y nota de crédito

**Alcance:** lectura del código actual de `idon-plataform` y `idon-plataform_backend`. No se modificó código de aplicación.

## 1. Conclusión ejecutiva

La pantalla de notas de crédito permite seleccionar una factura autorizada con saldo, elegir devolución total/parcial por líneas y emitir una NC. La emisión crea la nota en estado `pendiente` y agenda el envío/consulta al SRI en segundo plano. La pantalla actualiza los estados pendientes cada 10 segundos. No hay botón de **Devolución** ni de impresión posterior en la fila: solo permite descargar PDF/XML cuando la NC está autorizada y tiene XML firmado. Sin embargo, al crearla sí manda a imprimir un comprobante local con estado `pendiente`, antes de la autorización SRI.

La URL `/app/pos/pos.returns` coincide con la ruta comodín `pos/:feature`, pero esa ruta carga `GenericFeaturePage`, que muestra “Esta sección está en construcción”. No existe allí un formulario POS de devolución ni una conexión con la NC. La ruta explícita `/app/pos/devoluciones-y-cambios` también carga el mismo placeholder.

Hay dos piezas de backend parcialmente reutilizables, pero separadas:

- `applyPhysicalReturn` reconoce clasificaciones físicas y solo genera un movimiento de inventario para `apto_venta`. No tiene una ruta que lo invoque; la búsqueda de referencias del workspace encontró solo su definición.
- `POST /api/inventory/movements` admite el motivo genérico `cust_return` (entrada por devolución de cliente), además de `waste_out`, pero crea un ajuste manual sin relación estructurada con factura, NC, venta ni voucher.

No se encontró una estructura de voucher de cliente con código de seguridad y redención de un solo uso. `credit_note_balances` es un saldo agregado; `refund_requests` modela solicitudes de reembolso de dinero, no un crédito canjeable en caja.

## 2. Diagrama del flujo observado

```text
ACTUAL: EMISIÓN DE NC
Factura autorizada con saldo
  -> elegir factura, total/parcial, líneas/cantidades y motivo
  -> POST /api/einvoicing/credit-notes
  -> INSERT credit_notes (estado pendiente)
     + UPDATE einvoices.credited_amount
  -> trabajo en segundo plano: firmar/enviar/consultar SRI
  -> refresco frontend cada 10 s mientras estado = pendiente o emitida
  -> autorizado + XML firmado: acciones PDF/XML y correo
  -> además, al crear: impresión local inmediata con estado pendiente

ACTUAL: DEVOLUCIÓN POS
/app/pos/pos.returns
  -> ruta comodín pos/:feature
  -> GenericFeaturePage
  -> “Esta sección está en construcción”
  -> no hay formulario, endpoint POS de retorno ni vínculo a NC

ACTUAL: PIEZAS AISLADAS
applyPhysicalReturn(classification, product, quantity)
  -> apto_venta: inventory_movements tipo return
  -> otras clasificaciones: applied=false, sin movimiento

PROPUESTO
NC autorizada
  -> Devolución (con referencia a NC/factura/líneas)
  -> formulario pos.returns: cantidades, condición, bodega y motivo
  -> transacción: registrar retorno + efecto de inventario + voucher
  -> voucher con código seguro, monto y estado no usado
  -> checkout compartido: validar y consumir atómicamente
     voucher <= venta; si voucher > venta, rechazar;
     si voucher < venta, cobrar la diferencia con otro medio
```

## 3. Pantalla `einvoicing.credit_notes`

### Creación y estado SRI

- La ruta `einvoicing/einvoicing.credit_notes` monta `EinvoicingCreditNotesPage` a través del alias `CreditNotes`: [businessRoutes.jsx](../../../idon-plataform/src/routes/businessRoutes.jsx#L49), [businessRoutes.jsx](../../../idon-plataform/src/routes/businessRoutes.jsx#L966).
- El formulario consulta facturas autorizadas con `GET /einvoicing/invoices?status=autorizada&limit=200` y conserva las que tienen saldo. La selección es por **factura**; cliente y RUC/CI se muestran desde ella. No busca la NC por código: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L274), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L988).
- Se puede escoger NC parcial o total y seleccionar líneas/cantidades disponibles; la pantalla calcula subtotales, descuento e IVA. El motivo puede ser devolución total/parcial, descuento u otro texto. Las opciones “devolución” son motivos fiscales de la NC, no una acción que inicie el retorno físico: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L28), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L131), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L346), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L1040).
- Al enviar, hace `POST /einvoicing/credit-notes` con factura, motivo, productos/cantidades, importes y datos del cliente. El backend llama a `createCreditNote`, programa `emitCreditNote` en segundo plano y devuelve la NC: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L366), [einvoicing.js](../../src/routes/einvoicing.js#L607), [einvoicing.js](../../src/routes/einvoicing.js#L647).
- `createCreditNote` inserta en `credit_notes` con estado `pendiente`, vincula `invoice_id` a `einvoices` y suma el importe a `einvoices.credited_amount`: [creditNoteService.js](../../src/services/creditNoteService.js#L369), [creditNoteService.js](../../src/services/creditNoteService.js#L503), [creditNoteService.js](../../src/services/creditNoteService.js#L530).
- La lista consulta `GET /einvoicing/credit-notes`. Si encuentra notas `pendiente` o `emitida`, la pantalla vuelve a consultarla cada 10 segundos. El servicio de emisión persiste los resultados del SRI como autorizada, rechazada, pendiente o error: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L259), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L292), [einvoicingService.js](../../src/services/einvoicingService.js#L2806), [einvoicingService.js](../../src/services/einvoicingService.js#L2914).

### Acciones e impresión actuales

- En la fila no hay botón **Devolución**. Las acciones son Ver; PDF y XML si `status === 'autorizada'` y `signed_xml` existe; reenvío SRI para estados pendientes/emitida/rechazada/error; y correo para NC autorizada: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L645).
- La descarga PDF se ofrece para una NC autorizada con XML firmado; el endpoint PDF está en `GET /credit-notes/:id/pdf`. XML usa `GET /credit-notes/:id/xml` y el backend también comprueba autorización y XML firmado: [einvoicing.js](../../src/routes/einvoicing.js#L797), [einvoicing.js](../../src/routes/einvoicing.js#L927), [einvoicing.js](../../src/routes/einvoicing.js#L942).
- Independientemente de esas descargas, tras crear la NC el frontend llama a impresión local con `status: 'pendiente'`. El error de impresión se captura silenciosamente cuando QZ no está activo. Por tanto, esa impresión no espera la autorización SRI y no equivale a imprimir el comprobante autorizado: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L379), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L412).
- No aparece código de seguridad ni objeto voucher asociado a la NC en el payload de creación, la fila de acciones o el esquema `credit_notes`.

## 4. Qué existe hoy en `pos.returns` e inventario

- `businessRoutes.jsx` declara `pos/:feature` y renderiza `GenericFeaturePage`. Por eso `/app/pos/pos.returns` resuelve actualmente como placeholder, no como una página de retorno. La ruta explícita `pos/devoluciones-y-cambios` también apunta al placeholder: [businessRoutes.jsx](../../../idon-plataform/src/routes/businessRoutes.jsx#L306), [GenericFeaturePage.jsx](../../../idon-plataform/src/pages/business/GenericFeaturePage.jsx#L1), [GenericFeaturePage.jsx](../../../idon-plataform/src/pages/business/GenericFeaturePage.jsx#L82).
- En consecuencia, hoy esa pantalla no pide campos, no llama a endpoints y no escribe una tabla de devoluciones POS. No existe en la ruta examinada un selector de NC, cliente, factura, producto, cantidades, clasificación, voucher o código de seguridad.
- `applyPhysicalReturn` acepta `apto_venta`, `cuarentena`, `dañada_no_apta` y `rechazada`. Para las tres últimas devuelve `applied: false`; solo `apto_venta` exige transacción y llama a `applyMovement(type: 'return')`, que ajusta stock e inserta en `inventory_movements`. No se encontró consumidor/ruta para el helper: [creditNoteService.js](../../src/services/creditNoteService.js#L759), [inventoryStockService.js](../../src/services/inventoryStockService.js#L232).
- El catálogo de ajustes tiene `cust_return` (entrada, afecta FIFO) y `waste_out` (salida), entre otros motivos. `POST /api/inventory/movements` aplica el ajuste de stock y registra el movimiento como `manual_adjustment`; no vincula ese movimiento a una factura, NC, retorno POS ni venta: [adjustmentCatalog.js](../../src/services/adjustmentCatalog.js#L1), [inventoryRoutes.js](../../src/routes/inventoryRoutes.js#L86), [inventoryRoutes.js](../../src/routes/inventoryRoutes.js#L1775).
- Así, sí hay códigos reutilizables para reponer inventario o registrar una salida genérica, y una clasificación parcial en el helper. No hay una política completa de “apto/dañado/merma/desecho” conectada a un retorno; cuarentena no administra una ubicación de cuarentena y `dañada_no_apta` no registra por sí sola una salida/merma.

## 5. Estructuras relacionadas y efecto financiero

| Estructura | Uso actual y límite frente al voucher |
|---|---|
| `credit_notes` | NC fiscal, factura original, detalle, cliente, estado SRI, XML y `remaining_balance`. No contiene código de voucher ni estado de canje. |
| `credit_note_applications` | Registra aplicación de NC a una cuenta por cobrar con importe e idempotencia. No representa retorno físico ni vincula un canje a una venta POS. |
| `credit_note_balances` | Saldo agregado a favor por cliente. No identifica NC/retorno individual, no tiene código seguro ni control de un solo uso. |
| `refund_requests` | Solicitudes de reembolso vinculables opcionalmente a NC o CxC; maneja solicitante/aprobador/ejecutor, evidencia, método y estados. No emite un voucher y su transición no consume un código como pago. |
| `inventory_movements` | Movimientos de inventario; puede reflejar `return` o ajustes manuales. No es un registro financiero ni de voucher. |

El esquema declara esas tablas en `provision_business_tenant.sql`: [credit_notes](../../src/db/functions/provision_business_tenant.sql#L4521), [credit_note_applications](../../src/db/functions/provision_business_tenant.sql#L4615), [credit_note_balances](../../src/db/functions/provision_business_tenant.sql#L4639), [refund_requests](../../src/db/functions/provision_business_tenant.sql#L4651).

Existe `POST /credit-notes/:id/apply`, pero aplica la NC a una CxC; si el importe supera la deuda, el excedente se suma al saldo agregado `credit_note_balances`. Este endpoint no crea voucher ni registra un pago de una venta POS: [einvoicing.js](../../src/routes/einvoicing.js#L706), [creditNoteService.js](../../src/services/creditNoteService.js#L548), [creditNoteService.js](../../src/services/creditNoteService.js#L710).

## 6. Brechas y propuesta concreta por archivo/función

1. **Acción de retorno y comprobante autorizado**
   - `src/pages/business/EinvoicingCreditNotesPage.jsx`: agregar acción **Devolución** condicionada a `status === 'autorizada'` y pasar ID de NC/factura. Ofrecer impresión del comprobante SRI autorizado (o abrir su PDF) desde esa acción. Evaluar retirar o diferenciar la impresión automática actual, que imprime como pendiente.
   - `src/routes/businessRoutes.jsx`: reemplazar el comodín para `pos.returns` por una ruta explícita de una página dedicada y conservar cualquier otro feature genérico por separado.

2. **Formulario de devolución**
   - Crear `src/pages/business/PosReturnsPage.jsx`: cargar el contexto NC/factura; presentar cliente y líneas acreditadas; restringir cantidades devueltas a cantidades cubiertas; recoger condición, bodega/sucursal y motivo. Evitar aceptar una NC no autorizada o ya procesada físicamente.
   - Registrar cabecera y detalle de devolución vinculados a NC y factura, con restricciones/idempotencia para impedir devoluciones duplicadas de las mismas unidades.

3. **Inventario atómico y trazable**
   - `src/services/creditNoteService.js`: integrar el helper `applyPhysicalReturn` en un servicio de devolución de dominio, pero ampliar el manejo de cuarentena, daño, merma y desecho para que cada clase produzca su efecto de inventario explícito. El flujo debe usar una sola transacción y guardar referencia al retorno/NC.
   - `src/routes/inventoryRoutes.js` / `src/services/inventoryStockService.js`: reutilizar `applyMovement` y `inventory_movements` para el stock; no usar el endpoint manual `cust_return` como sustituto del registro de devolución comercial, pues no enlaza los documentos.

4. **Voucher seguro de un solo uso**
   - `src/db/functions/provision_business_tenant.sql` y una migración tenant: crear estructura propia de vouchers con vínculo a devolución, NC, factura y cliente; monto, estado, expiración opcional, hash de código, emisión y consumo. No reutilizar `credit_note_balances` como voucher: es saldo agregado.
   - `src/services/creditNoteService.js` o un nuevo `customerCreditVoucherService.js`, más rutas en `src/routes/einvoicing.js`/POS: emitir el voucher después de validar NC autorizada y retorno; validar y consumir atómicamente con bloqueo/idempotencia; registrar venta y pago destino. Rechazar voucher mayor que la venta; si es menor, registrar el saldo con otro medio. No crear ni conservar remanente del voucher.

5. **Pago compartido entre POS**
   - Integrar un selector/servicio común en las páginas y endpoints de `pos.sales`, retail y water POS. En cada checkout, liquidar el voucher y pago restante dentro de la operación transaccional de la venta, con trazabilidad en el pago, caja y auditoría. La entrega/impresión debe incluir código y monto, pero no exponer el hash almacenado.

6. **Pruebas**
   - Cubrir: NC no autorizada, cantidades superiores a las acreditadas, clasificación por destino de inventario, reintento idempotente, dos canjes concurrentes, voucher mayor/menor/igual al total, fallo entre canje y pago, y trazabilidad NC → devolución → voucher → venta/pago.

## Referencias principales

- Frontend: `idon-plataform/src/routes/businessRoutes.jsx`, `src/pages/business/EinvoicingCreditNotesPage.jsx`, `src/pages/business/GenericFeaturePage.jsx`.
- Backend: `src/routes/einvoicing.js`, `src/services/creditNoteService.js`, `src/services/einvoicingService.js`, `src/services/inventoryStockService.js`, `src/routes/inventoryRoutes.js`, `src/services/adjustmentCatalog.js`, `src/db/functions/provision_business_tenant.sql`.
- Antecedente del uso de NC como pago en POS: [34_AUDITORIA_FLUJO_NOTA_CREDITO_POS_SALES.md](./34_AUDITORIA_FLUJO_NOTA_CREDITO_POS_SALES.md).
