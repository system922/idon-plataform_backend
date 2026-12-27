# Auditoría del flujo de cobro Water POS

## Alcance

Auditoría de solo lectura del flujo frontend Water POS, su endpoint backend, inventario FIFO y facturación. No se ejecutó SQL ni se modificó código o base de datos. El único entregable de esta tarea es este documento.

## 1. Flujo que se ejecuta desde «Cobrar»

1. `src/pages/business/activos_retornables/RetornablesRoutesPage.jsx:1632` navega a `/app/pos/pos.water_pos?routeId=<id>`.
2. `src/pages/business/activos_retornables/WaterPosPage.jsx:107` lee `routeId`. La función `collect` (`:587-652`) requiere `checkout.route.id` y envía `POST /water-distribution/sales` con `routeId` (`:622`). Por tanto, este botón registra el cobro de una ruta; no inicia una venta Water POS independiente.
3. Sin `routeId`, la página muestra el estado vacío («Selecciona Cobrar en una ruta liquidada») en vez de un formulario para crear una venta (`WaterPosPage.jsx:775-782`). El endpoint backend acepta `routeId` opcional, pero esa rama sin ruta no es alcanzable desde este botón.
4. `src/app.js:238` monta el router en `/api/water-distribution`; `src/routes/waterDistribution.js:151-155` expone `POST /sales` y lo conecta con `createSale` en `src/controllers/waterDistributionController.js:3936`.
5. En modo `shared_pos`, `createSale` inserta la orden en `pos_orders` (`:4621`), sus líneas en `pos_order_items` (`:4702`), pagos en `pos_payments` (`:4728`) y la fila asociada en `water_pos_sales` (`:4748`). En modo `standalone` persiste en `water_sales`/tablas Water y no crea una orden POS.
6. La factura es una segunda petición desde el frontend: `WaterPosPage.jsx:474-496` llama a `/einvoicing/invoices/emit` después de que se registra la venta. `src/routes/einvoicing.js:359-369` invoca `emitInvoice`. No es parte de la transacción que guarda la venta; si falla o queda pendiente la autorización, el cobro ya existe y la página lo comunica por separado.

## 2. Inventario y diferencias con POS normal

### POS normal compartido

- `src/services/saleService.js:181,483-522` crea la orden, líneas y pagos; no llama a `FIFOService.registerSale`.
- La consolidación activa de jornada está en `src/services/cashJournalService.js:412-623`. Selecciona órdenes elegibles aún no procesadas, consume lotes FIFO, aplica movimiento de tipo `sale` con `reference_type='pos_order'`, persiste asignaciones FIFO y después marca las órdenes procesadas (`:550-623`).
- `src/routes/cashRegister.js:1906-1915` devuelve `409` inmediatamente en `/process-inventory`; el bloque posterior que también contiene `FIFOService.registerSale` (`:2086`) es código inalcanzable de esa ruta y no es el flujo activo.
- `src/services/fifoService.js:188-300` implementa el patrón FIFO de venta: consume lotes, inserta el movimiento `sale/pos_order` y llama a `persistInventoryMovementFifoAllocations`.

### Water POS

1. **El checkout de ruta evita la generación de movimientos de producto.** `createSale` crea la orden y `water_pos_sales`, pero el bloque de salida de inventario de productos está condicionado a `storageMode === 'shared_pos' && !targetRouteId` (`waterDistributionController.js:4893`). La pantalla «Cobrar» siempre envía `routeId`, así que no ejecuta ese bloque. No se llama a `FIFOService.registerSale` desde `createSale`. Aun así, la ruta compartida marca `pos_orders.inventory_processed_at` (`:5007`), por lo que la consolidación de jornada, que selecciona órdenes con `inventory_processed_at IS NULL`, ya no procesará esa orden.
2. **La rama backend sin ruta usa un ajuste, no una venta POS FIFO.** En esa rama, `changeProductStockAtWarehouse` (`waterDistributionController.js:349-399`) descuenta el stock agregado y llama a `FIFOService.registerAdjustment` (`:395`). Para una salida, `registerAdjustment` consume lotes y crea un movimiento `adjustment_out` con referencia `water_distribution` y el ID de la orden (`fifoService.js:306-390`), pero no persiste `inventory_movement_fifo_allocations`. Después, `createSale` también marca la orden procesada. Este movimiento no equivale al contrato `sale/pos_order` del POS normal.
3. **El carrito no guarda el vínculo FIFO.** `routeMovementId`/`routeMovementIds` se normalizan en `waterDistributionController.js:4171-4189` y se usan después para enlazar `water_container_movements` de envases (`:4795-4822`). En artículos líquidos de la ruta no se asigna un ID de movimiento; en ventas sin ruta estos campos se fuerzan a vacío. `water_pos_sales.cart` se inserta en `:4748` antes de que la rama sin ruta haga su ajuste. Estos campos son vínculos de movimientos de envases retornables; no deben reutilizarse para IDs de `inventory_movements`.

Además, la creación de entrega de ruta (`waterDistributionController.js:createRoute`, aproximadamente `:1750-1950`) registra movimientos de envases en `water_container_movements`. En ese tramo no se crea un movimiento de producto FIFO. Una ruta puede contener entregas desde distintos almacenes; para costear sus cantidades cobradas se debe respetar el almacén y la cantidad neta de cada entrega, no asumir un único almacén de venta.

## 3. Brechas y propuesta de corrección

No se aplicó ningún fix. Antes de implementar, separar explícitamente los dos casos:

- **Venta sin ruta en `shared_pos`:** en `waterDistributionController.js:createSale`, reemplazar el uso del ajuste de salida por el patrón transaccional del POS: descontar una sola vez el stock agregado con `changeProductStock` y llamar a `FIFOService.registerSale(productId, order.id, quantity, warehouseId)`. No llamar también a `changeProductStockAtWarehouse`/`registerAdjustment`, porque consumiría los lotes por segunda vez. Marcar `inventory_processed_at` solo después de crear movimiento y asignaciones correctamente. La función `registerSale` existente ya crea `type='sale'`, `reference_type='pos_order'`, `reference_id=order.id` y las asignaciones.
- **Cobro de ruta desde la pantalla actual:** es el flujo realmente invocado por «Cobrar». Crear el movimiento por las cantidades líquidas cobradas usando sus entregas originales como fuente y el almacén de cada entrega; excluir cantidades devueltas y no procesar dos veces una entrega. Mantener el tratamiento actual de `water_container_movements`. No habilitar a ciegas la rama sin ruta ni consumir lotes con un almacén arbitrario.
- **Carrito/auditoría:** si se necesita el ID del movimiento dentro de `water_pos_sales.cart`, añadir un campo separado (por ejemplo, `inventoryMovementIds`) y actualizar el carrito dentro de la misma transacción una vez creados los movimientos. Mantener `routeMovementId`/`routeMovementIds` exclusivamente para movimientos de envases.
- **Factura:** conservar la emisión SRI posterior al registro, con su estado de pendiente/error; no simular atomicidad entre la transacción local y la autorización externa.
- **Histórico:** no modificar las ventas existentes ni hacer backfill dentro de esta corrección. Cualquier reparación histórica debe ser una tarea separada, con conciliación explícita de stock y costos para prevenir consumos duplicados.

## Riesgos principales

- Generar un `registerSale` adicional sin retirar el ajuste actual puede consumir FIFO/stock dos veces.
- Marcar `inventory_processed_at` antes de que exista el movimiento puede excluir la orden de la consolidación normal sin dejar costo FIFO trazable.
- En rutas con varios almacenes, agregar cantidades por producto y cargar todo contra un solo almacén puede asignar costo FIFO incorrecto.
- Reutilizar campos de movimientos de envases para movimientos FIFO confunde dos inventarios distintos y puede romper la conciliación de retornables.
