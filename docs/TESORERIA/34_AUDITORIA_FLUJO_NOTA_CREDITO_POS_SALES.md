# Auditoría del flujo de nota de crédito en POS Ventas

**Fecha:** 26 de diciembre de 2026  
**Alcance:** lectura del código actual en `idon-plataform` y `idon-plataform_backend`. No se modificó código de aplicación.

## Conclusión ejecutiva

La ruta `/app/pos/pos.sales` carga `PosCheckoutPage.jsx`. La pantalla conserva un diseño de pago con nota de crédito, pero el flujo conectado en esa página no está completo: el botón **Buscar** recibe `() => {}` y no hay una llamada activa a `/einvoicing/credit-notes/available` ni otra asignación de notas a `creditNotesAvailable`. Por eso, en el código actual de la ruta, la lista empieza vacía y no se puede seleccionar una NC desde ese control. Hay versiones de respaldo `PosCheckoutPage copy*.jsx` con una búsqueda, pero no son las que carga el router.

Además, si se llega a una nota seleccionada por otro medio, el POS llama a `POST /einvoicing/credit-notes/:id/apply` sin `Idempotency-Key`; la ruta backend rechaza la solicitud si falta esa cabecera. El resto del flujo también está dividido entre transacciones independientes: aplicar la NC, marcar la orden como pagada y emitir la factura de la nueva venta.

## Diagrama del flujo actual

```text
EMISIÓN DE LA NOTA (pantalla de Facturación electrónica, no POS Ventas)
Factura SRI autorizada
  -> elegir factura y detalle
  -> POST /api/einvoicing/credit-notes
  -> transacción: INSERT credit_notes + UPDATE einvoices.credited_amount
  -> envío SRI en segundo plano
  -> impresión local de comprobante de NC en estado pendiente

USO COMO PAGO (flujo previsto en POS Ventas; actualmente incompleto)
Elegir “N. Crédito”
  -> CreditNotePayment (Buscar no carga datos en la ruta activa)
  -> POST /api/einvoicing/credit-notes/:id/apply { amount }
       [requiere Idempotency-Key, no enviada por PosCheckoutPage]
  -> PATCH /api/ordenes/:orderId/status { status: paid, payments: [...] }
  -> POST /api/einvoicing/invoices/emit (factura de la venta nueva)
  -> imprimir ticket/factura de la venta, no la NC
```

## Frontend: POS Ventas

- La ruta `pos/pos.sales` monta `PosCheckoutPage.jsx`: [businessRoutes.jsx](../../../idon-plataform/src/routes/businessRoutes.jsx#L19), [businessRoutes.jsx](../../../idon-plataform/src/routes/businessRoutes.jsx#L251).
- El botón **N. Crédito** selecciona `metodoPagoNormal = 'credit_note'`, y el panel se renderiza con `CreditNotePayment`: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1765), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1847).
- El panel muestra cada nota con `NC#id`, factura de referencia, saldo disponible y motivo; el usuario selecciona una y el monto inicial es `min(saldo, total de venta)`. Permite editar ese monto: [CreditNotePayment.jsx](../../../idon-plataform/src/components/POS/PaymentForm/CreditNotePayment.jsx#L94), [CreditNotePayment.jsx](../../../idon-plataform/src/components/POS/PaymentForm/CreditNotePayment.jsx#L100), [CreditNotePayment.jsx](../../../idon-plataform/src/components/POS/PaymentForm/CreditNotePayment.jsx#L128).
- **Limitación de la ruta activa:** el panel recibe `onLoadCreditNotes={() => {}}`: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1869). `useCheckout` inicializa las notas con `[]` y expone el setter, pero la página activa no las carga: [useCheckout.js](../../../idon-plataform/src/hooks/useCheckout.js#L63), [useCheckout.js](../../../idon-plataform/src/hooks/useCheckout.js#L428). El endpoint de disponibilidad sí existe en backend, pero el `PosCheckoutPage.jsx` activo no lo invoca.
- El endpoint disponible filtra por RUC y/o nombre exacto, requiere saldo positivo, excluye estados `utilizada` y `anulada`, y devuelve hasta 20 notas con referencia, motivo y saldo: [einvoicing.js](../../src/routes/einvoicing.js#L658). No busca por código de NC.
- La rama de cobro calcula `restante = totalVenta - montoNC`, valida que el importe de la NC sea positivo y no supere el saldo, y exige cubrir el restante con efectivo, tarjeta o transferencia. Para efectivo verifica el recibido mínimo y calcula cambio: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1131), [CreditNotePayment.jsx](../../../idon-plataform/src/components/POS/PaymentForm/CreditNotePayment.jsx#L43), [CreditNotePayment.jsx](../../../idon-plataform/src/components/POS/PaymentForm/CreditNotePayment.jsx#L151).
- Si el saldo de la NC supera el total de la venta, el valor por defecto limita la aplicación al total y el saldo no aplicado queda en `credit_notes.remaining_balance`. El flujo no lo entrega en efectivo ni crea una devolución por esa diferencia.
- El POS aplica primero la NC; luego envía el pago y el estado `paid` a la orden, emite la factura de la venta y llama al impresor: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1148), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1166), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1181).
- La factura nueva usa el mapa `credit_note: '01'` y `POST /einvoicing/invoices/emit`: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L237), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L343). El impresor recibe el tipo `invoice` con `metodoPago: 'credit_note'`; no genera el comprobante oficial de la NC: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L395), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L453).
- El payload de impresión coloca `paid` (el total de la venta) en `payment.cash`, pero el flujo NC solo calcula `recibido`/`cambio` si el método es `cash` o `mixto`. El formateador imprime ese valor como **Efectivo** y oculta recibido/cambio para `credit_note`; por tanto, una venta cubierta con NC y efectivo restante puede imprimirse con el desglose incorrecto: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L424), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L447), [usePrinterService.js](../../../idon-plataform/src/services/usePrinterService.js#L847), [usePrinterService.js](../../../idon-plataform/src/services/usePrinterService.js#L856).
- La creación de NC está en otra pantalla: `EinvoicingCreditNotesPage.jsx` selecciona factura y detalle, hace `POST /einvoicing/credit-notes` y solicita impresión local de la NC: [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L379), [EinvoicingCreditNotesPage.jsx](../../../idon-plataform/src/pages/business/EinvoicingCreditNotesPage.jsx#L412). El PDF backend requiere que la NC esté autorizada por el SRI: [einvoicing.js](../../src/routes/einvoicing.js#L797).

## Backend: emisión y aplicación

### Emitir una NC

- `POST /api/einvoicing/credit-notes` recibe `invoice_id`, motivo, detalle y datos del cliente. Llama a `createCreditNote` y programa `emitCreditNote` en segundo plano: [einvoicing.js](../../src/routes/einvoicing.js#L608), [einvoicing.js](../../src/routes/einvoicing.js#L629), [einvoicing.js](../../src/routes/einvoicing.js#L647).
- `createCreditNote` bloquea la factura soporte, valida saldo fiscal y cantidades ya acreditadas, calcula una NC total o parcial, inserta la nota en estado `pendiente` y aumenta `einvoices.credited_amount`: [creditNoteService.js](../../src/services/creditNoteService.js#L384), [creditNoteService.js](../../src/services/creditNoteService.js#L420), [creditNoteService.js](../../src/services/creditNoteService.js#L503), [creditNoteService.js](../../src/services/creditNoteService.js#L529).
- El endpoint de emisión manual `/api/einvoicing/credit-notes/:id/emit` también programa el envío al SRI: [einvoicing.js](../../src/routes/einvoicing.js#L823). La generación/transmisión fiscal se implementa en [einvoicingService.js](../../src/services/einvoicingService.js#L2914).

### Aplicar como pago

- `POST /api/einvoicing/credit-notes/:id/apply` exige `Idempotency-Key` y monto positivo: [einvoicing.js](../../src/routes/einvoicing.js#L704), [einvoicing.js](../../src/routes/einvoicing.js#L720).
- El servicio bloquea la NC (`FOR UPDATE`), valida saldo y clave idempotente, crea una fila `credit_note_applications` y reduce `credit_notes.remaining_balance`: [creditNoteService.js](../../src/services/creditNoteService.js#L548), [creditNoteService.js](../../src/services/creditNoteService.js#L581), [creditNoteService.js](../../src/services/creditNoteService.js#L602), [creditNoteService.js](../../src/services/creditNoteService.js#L685), [creditNoteService.js](../../src/services/creditNoteService.js#L734).
- La aplicación no recibe el ID de la venta nueva. Si no se proporciona `receivable_id`, busca una cuenta por cobrar asociada a la factura original. El exceso sobre esa deuda se agrega a `credit_note_balances`: [creditNoteService.js](../../src/services/creditNoteService.js#L617), [creditNoteService.js](../../src/services/creditNoteService.js#L710).
- En cambio, `PATCH /api/ordenes/:id/status` actualiza `pos_orders.status` y crea filas independientes en `pos_payments`; su esquema no conserva un `credit_note_id` ni una referencia de aplicación: [ordenes.js](../../src/routes/ordenes.js#L681), [ordenes.js](../../src/routes/ordenes.js#L728), [ordenes.js](../../src/routes/ordenes.js#L730), [ordenes.js](../../src/routes/ordenes.js#L858).
- El POS envía el dato de trazabilidad como `reference`, pero este endpoint lee `p.reference_number`; por ello esa referencia `NC#id` no queda en la columna de la fila de pago. El texto de `pos_orders.notes` sí incluye `NC#id`, pero no sustituye una relación estructurada: [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1155), [PosCheckoutPage.jsx](../../../idon-plataform/src/pages/business/PosCheckoutPage.jsx#L1162), [ordenes.js](../../src/routes/ordenes.js#L742).

## Tablas y efectos por subsistema

| Tabla / subsistema | Efecto observado |
|---|---|
| `einvoices` | Factura de soporte y acumulado `credited_amount`; vínculo fiscal con la NC. |
| `credit_notes` | NC, detalle, snapshots, estado SRI, total y `remaining_balance`. |
| `credit_note_applications` | Consumo de la NC, importe, eventual `receivable_id`, clave idempotente y snapshots. No tiene `pos_order_id` ni `pos_payment_id`. |
| `credit_note_balances` | Saldo a favor agregado por cliente; el POS ignora `balanceToCredit` y no se encontró una ruta de POS que lo consuma. |
| `accounts_receivable` | La aplicación puede acreditarse automáticamente contra la cuenta de la factura original. El servicio reconcilia su saldo usando `credit_note_applications`; no crea un `receivable_payment` por sí mismo. |
| `pos_orders` / `pos_payments` | La ruta de estado marca la orden pagada y registra el desglose de pagos, incluyendo `payment_method='credit_note'`. |
| Caja (`cash_register_sessions`, `cash_register_closing`) | La rama de estado no pasa sesión de caja al registro de pago. La migración agrega `pos_payments.session_id`, y el cálculo de cierre filtra por sesión cuando esa columna existe; el pago NC insertado sin sesión puede quedar fuera del cierre. Si se agrega al cierre, el cálculo actual lo agrupa como transferencia por ser método distinto de efectivo/tarjeta/crédito: [00016-link-order-payments-to-cash-sessions.sql](../../src/db/migrations/tenant/core/00016-link-order-payments-to-cash-sessions.sql#L7), [cashRegister.js](../../src/routes/cashRegister.js#L1214), [cashRegister.js](../../src/routes/cashRegister.js#L1222). |
| `cash_central_movements` | La aplicación de NC y el PATCH de estado no insertan directamente movimientos centrales. El servicio de caja central admite `cash`, `card`, `transfer` y `other`, no `credit_note`: [cashCentralService.js](../../src/services/cashCentralService.js#L7). |
| Inventario (`inventory_movements`) | La emisión y aplicación normal de NC no crean entradas de inventario. Existe `applyPhysicalReturn`, que aplica un movimiento `return` solo para clasificación `apto_venta`, pero no está conectado a las rutas de NC: [creditNoteService.js](../../src/services/creditNoteService.js#L759). |

El esquema de tenant declara las tablas de NC y aplicación; `credit_note_applications` solo vincula la nota con una cuenta por cobrar, y `credit_note_balances` guarda un saldo acumulado por cliente: [provision_business_tenant.sql](../../src/db/functions/provision_business_tenant.sql#L4521), [provision_business_tenant.sql](../../src/db/functions/provision_business_tenant.sql#L4615), [provision_business_tenant.sql](../../src/db/functions/provision_business_tenant.sql#L4639).

## Brechas y riesgos para reutilizar en otros POS

1. **El flujo vivo no carga las NC.** Reemplazar el callback vacío por búsqueda explícita al endpoint disponible, vinculada a un cliente identificado. No depender de copias históricas de `PosCheckoutPage`.
2. **La operación no supera la validación del backend.** Enviar una clave idempotente estable por intento a `/apply`; hoy el servidor la requiere y el POS no la adjunta.
3. **Aplicación no vinculada a la venta cobrada.** El backend interpreta la aplicación principalmente como crédito contra la CxC de la factura original. Debe recibir el `sale/order ID` destino y registrar el uso de la NC como una sola asignación de pago.
4. **Riesgo de doble contabilización o consumo sin venta.** `applyCreditNote` confirma una transacción antes del PATCH que crea `pos_payments`; si el segundo paso falla, la NC queda consumida sin pago de venta. En sentido opuesto, el POS no valida `response.ok` del PATCH antes de emitir factura y continuar. No hay una transacción/idempotencia que abarque ambos pasos.
5. **NC pendiente o con error podría usarse.** `/available` filtra por saldo y excluye `utilizada`/`anulada`, pero no exige `autorizada`; `applyCreditNote` tampoco valida estado SRI antes de consumir. Definir y aplicar un estado permitido (idealmente autorizado).
6. **Saldo a favor sin circuito de uso.** `credit_note_balances` es agregado por cliente, pero el POS solo lista NC individuales; la respuesta `balanceToCredit` se ignora y no se ofrece el saldo agregado como medio de pago con su propio ledger.
7. **Trazabilidad débil.** La referencia `NC#id` llega como propiedad `reference`, mientras el backend persiste `reference_number`; `credit_note_applications` carece de vínculo a orden/pago. Usar columnas/relaciones tipadas y mantener auditoría inversa de factura original, NC y venta destino.
8. **Caja y conciliación no reconocen NC como no monetaria.** El pago NC no tiene sesión asociada en esta rama y la fórmula de cierre puede clasificar métodos desconocidos como transferencia. Solo el componente de efectivo de una venta mixta debe afectar el efectivo/cierre bancario; el crédito NC debe conciliarse aparte.
9. **Devolución física separada de la NC fiscal.** Definir si se recibió producto y su clasificación; ejecutar el movimiento de inventario de entrada en una transacción explícita y vinculada a la NC. No inferir stock devuelto únicamente por emitir una NC.
10. **Lógica no reutilizable en los demás POS.** Retail usa `/retail/orders` y sus métodos de pago están limitados a efectivo/tarjeta/transferencia/mixto; Water POS valida `cash/card/transfer` y puede registrar en `water_sale_payments` o `pos_payments`: [PosRetailPage.jsx](../../../idon-plataform/src/pages/business/PosRetailPage.jsx#L1426), [waterDistributionController.js](../../src/controllers/waterDistributionController.js#L3714), [waterDistributionController.js](../../src/controllers/waterDistributionController.js#L3817).
11. **Forma de pago SRI.** El frontend traduce `credit_note` al código `'01'` al emitir la factura de venta. Validar este mapeo con el criterio fiscal aplicable; no confundir el registro de una NC como instrumento de liquidación con el medio efectivo reportado en la factura.

## Propuesta de generalización

- Crear un servicio/API compartido `applyCreditNoteToSale` que en una transacción bloquee la NC, valide estado autorizado, saldo, cliente y alcance de sucursal, registre `credit_note_applications` vinculada a la venta/pago destino, actualice el saldo y escriba el pago de la venta. Aceptar `Idempotency-Key` y devolver el saldo remanente de forma explícita.
- Modelar los pagos como asignaciones reutilizables (`method`, `amount`, `reference`, `credit_note_id`/`application_id`, `cash_session_id`) en vez de notas libres. Diferenciar el importe monetario recibido del importe cubierto por crédito.
- Compartir un selector/componente de NC para `pos.sales`, retail, Water POS y POS general; buscar por identidad única del cliente y ofrecer solo notas autorizadas con saldo. Para Water POS standalone, resolver cómo se representa el pago NC sin perder el vínculo a la venta.
- Mantener la generación fiscal de la NC separada del pago y de la devolución física; registrar la recepción del producto/inventario solo cuando corresponda.
- Agregar pruebas de doble aplicación concurrente, reintentos idempotentes, pago parcial/mixto, remanente NC, fallo entre emisión/aplicación/pago, estado SRI no autorizado, contabilización de caja y devolución de inventario.
