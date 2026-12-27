# Implementación: devolución física y voucher de crédito desde NC

## Resumen

Se conectó el flujo desde una nota de crédito autorizada por el SRI hasta la devolución física, la emisión de un voucher de un solo uso y su cobro en `pos.sales`. La aplicación no ejecutó migraciones ni SQL y no modificó la emisión fiscal SRI ni las anulaciones.

```text
NC autorizada
  -> acción Devolución
  -> /app/pos/pos.returns?credit_note_id=...&invoice_id=...
  -> consulta contexto y cantidades acreditadas pendientes
  -> registra devolución + detalle + movimiento apto_venta + voucher
     en una transacción
  -> devuelve código al cliente y permite imprimir el voucher
  -> POS sales valida titular, vigencia y total
  -> pago transaccional: voucher completo + restante en efectivo/tarjeta/transferencia
  -> pos_payments vincula voucher con orden; solo el restante monetario
     se incorpora a los totales de caja
```

El código del voucher se deriva mediante HMAC de su UUID y un secreto del servidor. La base almacena únicamente SHA-256 del código. Se exige `CUSTOMER_CREDIT_VOUCHER_SECRET` de al menos 32 bytes para emitirlo y recuperar el mismo código en una respuesta idempotente.

## Persistencia y efectos

La migración `src/db/migrations/tenant/core/00040-customer-returns-credit-vouchers.sql` crea:

- `customer_returns`: cabecera de devolución, relacionada con NC, factura, cliente, sucursal y bodega; clave idempotente y huella del payload.
- `customer_return_items`: líneas, cantidades, clasificación y referencia opcional al movimiento de inventario.
- `customer_credit_vouchers`: importe, titular, hash único, estado, expiración opcional y datos de emisión/canje.
- `pos_payments.customer_credit_voucher_id`: vínculo único del pago de voucher con `pos_payments`.
- Claves foráneas condicionales a orden/sesión de caja para conservar la trazabilidad del canje.

El provisionador de tenant (`src/db/functions/provision_business_tenant.sql`) crea la misma estructura para nuevos negocios.

Efecto de inventario actual:

- `apto_venta`: incrementa existencias por `applyPhysicalReturn`, con movimiento `type='return'`, `reference_type='customer_return'` y el UUID de la devolución.
- `cuarentena`, `dañada_no_apta`, `rechazada` y `desecho`: se guardan en el detalle comercial, sin modificar stock vendible ni inventar costos.

No se usa `credit_note_balances` como voucher ni `cust_return` como devolución comercial. El canje no deja saldo remanente: el voucher se consume por su importe completo y se rechaza si excede el total neto de la venta. El asiento del voucher no suma a efectivo, tarjeta o transferencia del cierre; el restante sí.

## Archivos y responsabilidades

### Backend

- `src/services/customerCreditVoucherService.js`
  - `getCreditNoteReturnContext`: permite consultar solo NC autorizadas y limita la bodega a la sucursal de la factura.
  - `createCreditNoteReturn`: bloquea la NC, controla cantidades acreditadas aún no devueltas, registra cabecera/detalle/inventario/voucher en una transacción y devuelve el código solo en la respuesta.
  - `validateCustomerCreditVoucher`: valida código, estado, expiración, titular y regla voucher ≤ venta.
  - `redeemCustomerCreditVoucher`: bloquea el voucher con `FOR UPDATE`, consume una sola vez y acepta reintentos únicamente con la misma orden, idempotency key y huella.
- `src/routes/einvoicing.js`: `GET /credit-notes/:id/return-context` y `POST /credit-notes/:id/returns`, con permisos `pos.returns.read/create`.
- `src/routes/ordenes.js`: `POST /credit-vouchers/validate` y `PATCH /:id/status`; confirma desglose, sucursal, sesión de caja y registra el voucher y medios monetarios dentro de la transacción de pago.
- `src/services/creditNoteService.js`: `applyPhysicalReturn` acepta `desecho`; solo `apto_venta` mueve existencias.
- `src/routes/cashRegister.js`: excluye `credit_voucher` del agregado de transferencias del cierre.
- `src/services/customerCreditVoucherService.test.js`: prueba regla todo-o-nada, código/hash, concurrencia simulada e idempotencia del canje.

### Frontend

- `src/pages/business/EinvoicingCreditNotesPage.jsx`: retira la impresión automática de NC pendiente; ofrece Devolución solo con estado `autorizada` y navega con IDs de NC/factura.
- `src/routes/businessRoutes.jsx`: reemplaza el comodín para `pos/pos.returns` por ruta explícita protegida.
- `src/pages/business/PosReturnsPage.jsx`: consulta contexto, permite seleccionar cantidades disponibles, clasificación, bodega y motivo; registra la devolución y muestra/imprime el código.
- `src/components/POS/PaymentForm/CreditVoucherPayment.jsx` y `src/pages/business/PosCheckoutPage.jsx`: validan voucher y cobran el restante por un medio monetario; conservan idempotency key y distinguen los importes en el pago/ticket.
- `src/services/usePrinterService.js`: imprime el voucher y muestra en la factura/ticket los componentes efectivo, tarjeta, transferencia y voucher.
- `src/pages/business/EinvoicingCreditNotesPage.test.jsx`, `src/pages/business/PosReturnsPage.test.jsx` y `src/components/POS/PaymentForm/CreditVoucherPayment.test.jsx`: cubren acción condicionada a autorización, registro del retorno y cobro con restante.

## Validación ejecutada

- Backend: `node --check` en los módulos de servicio/rutas modificados y `node --test src/services/customerCreditVoucherService.test.js`: **4 pruebas aprobadas**.
- Frontend: `react-scripts test --watchAll=false --runInBand` para los tres archivos de prueba focalizados: **3 suites, 4 pruebas aprobadas**.
- Parseo Babel de los módulos JSX/JS modificados: **9 archivos correctos**.
- `git diff --check`: sin errores.
- No se ejecutó build, SQL ni migración.

La prueba de concurrencia de servicio usa un cliente simulado; no sustituye una prueba concurrente real con PostgreSQL. Tampoco hubo pruebas end-to-end de cierre de caja con base de datos.

## Riesgos y pendientes para producción

1. Aplicar primero la migración tenant `00040-customer-returns-credit-vouchers.sql` o provisionar el tenant actualizado. No se aplicó ni se validó contra una base PostgreSQL.
2. Configurar y respaldar `CUSTOMER_CREDIT_VOUCHER_SECRET` en todos los entornos. No rotarlo sin un plan: el hash permite validar códigos existentes, pero un secreto distinto impide volver a derivar el código para reimpresiones/respuestas idempotentes.
3. Confirmar con inventario la política de cuarentena, daño, rechazo y desecho. Hoy esas clasificaciones quedan trazadas, sin movimiento de stock vendible ni de una ubicación separada.
4. El checkout existente envía el descuento desde el cliente. El backend comprueba que importe neto, descuento y pagos coincidan aritméticamente, pero esta implementación no recalcula en servidor promociones/cupones. Antes de producción se debe canonicalizar la autorización del descuento en backend para impedir que una solicitud manipulada reduzca el total de la venta.
5. Confirmar con contabilidad la forma de pago SRI para un voucher; no se modificó el mapeo fiscal base y el pago íntegro por voucher conserva el mapeo existente de `credit_note`.
6. `pos.retail` y `water_pos` aún no consumen este flujo. El servicio de dominio y el formulario de pago son reutilizables, pero cada POS requiere conectar su propio checkout y trazabilidad.
7. Definir si los vouchers tendrán vencimiento y cómo proceder con líneas de NC sin `product_id`; la expiración queda opcional y sin fecha por defecto.
