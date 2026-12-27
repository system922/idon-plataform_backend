# Fix de `inventory_processed_at` en Water POS

## Diagnóstico

En `src/controllers/waterDistributionController.js:5005-5011`, `createSale` marcaba como procesada toda orden `shared_pos`, sin distinguir ventas con `routeId`. La pantalla Water POS envía `routeId` a `POST /water-distribution/sales` (`WaterPosPage.jsx:587-652`). En esa rama no se genera un movimiento FIFO de producto; la marca impedía que la consolidación de jornada encontrara la orden.

La marca de `createSale` dependía solamente de `storageMode === 'shared_pos'`; no dependía del estado comercial ni del tipo de pago. Ahora usa `shouldMarkWaterSaleInventoryProcessed(storageMode, targetRouteId)` (`src/services/waterSaleContext.js:43`), que es verdadera solo para `shared_pos` sin ruta. La rama sin ruta conserva su marca porque antes registra su propio `adjustment_out`; dejarla sin marca permitiría un segundo consumo en la consolidación.

Existe otra marca en `collectRoute` (`src/controllers/waterDistributionController.js:3866-3871`), conectada a `POST /routes/:routeId/collect`. La pantalla WaterPosPage no llama a ese endpoint; esta corrección no lo cambia. Confirmar que no existan consumidores externos de esa ruta antes de producción.

## Consolidación y efectos colaterales

- El cierre de caja llama a `consolidateJourney` cuando cierra el último participante (`src/routes/cashRegister.js:1568-1569`); también hay una ruta explícita de consolidación (`:1854`).
- La consolidación selecciona órdenes con `inventory_processed_at IS NULL`, de la jornada/sucursal correspondiente, con estado `paid` o `draft` con cuenta por cobrar y con `product_id` (`src/services/cashJournalService.js:550-584`). Las órdenes Water POS con ruta conservan el `journey_id` de la sesión. Al final, crea la salida `sale/pos_order`, persiste asignaciones FIFO y marca las órdenes (`:608-631`).
- La operación de stock FIFO por productos no se ejecuta al entregar una ruta: `createRoute` mantiene los movimientos en `water_container_movements`; la rama de ajuste de producto en `createSale` está limitada a `!targetRouteId` (`waterDistributionController.js:4893`). Por eso, diferir los productos líquidos de la ruta hasta el cierre no duplica el ajuste de producto de esa rama.
- Los pedidos de ruta Water POS pueden incluir líneas `sold` de envases. La consolidación ahora excluye específicamente las líneas con `o.notes = 'Water POS'` y `oi.notes = 'sold'` (`cashJournalService.js:553-555, 582-584`); las líneas líquidas siguen siendo elegibles. Esto evita tratarlas como salida FIFO adicional a los movimientos separados de envases retornables.
- El marcador no es consultado por el frontend, facturación SRI ni directamente por los reportes de utilidad/stock. Los reportes de costo leen los movimientos FIFO (`src/services/salesCostService.js:304-409`). La ruta antigua `/process-inventory` en `cashRegister.js:1906-1915` responde `409` antes del código legado que inspecciona el marcador; el cierre activo usa la consolidación de jornada.
- Si FIFO falla en la consolidación, la función lanza el error antes de insertar/ marcar la venta; el caller ejecuta la consolidación dentro de su transacción. No se toca la facturación ni se reescriben ventas históricas.

## Cambio aplicado

1. Se centralizó la política de marcado en `shouldMarkWaterSaleInventoryProcessed`. `createSale` deja sin marca las ventas con ruta y mantiene el comportamiento de ventas compartidas sin ruta y standalone.
2. Se protege la consolidación de los cargos de envases retornables mediante el filtro por notas de la orden Water POS y la línea `sold`; las líneas `liquid` sí se costean al cierre.
3. Las tres ventas históricas no se modificaron ni se hizo backfill.

## Pruebas y validación

- `node --check` pasó para `waterDistributionController.js`, `waterSaleContext.js`, `cashJournalService.js` y sus dos archivos de pruebas.
- `waterSaleContext.test.js`: 5/5 pasaron, incluidos `shared_pos` con/sin ruta y standalone.
- Pruebas focalizadas de `cashJournalService.test.js`: 2/2 pasaron. Cubren la creación del movimiento FIFO `sale/pos_order`, sus asignaciones y que una falta de stock FIFO no llegue a insertar ni marcar el movimiento.
- `salesCostService.test.js` y `reportProfitService.test.js`: 21/21 pasaron.
- La suite completa de `cashJournalService.test.js` tuvo una falla en `journey closing posts positive methods to central box and is idempotent` (`:325`): esperaba `posted` y obtuvo `partial`. Corresponde a la publicación de caja central, fuera de las líneas modificadas; las pruebas focalizadas de consolidación pasan.
- No se ejecutó SQL ni se probó contra una base real.

## Riesgos pendientes antes de producción

- `consolidateJourney` consume desde la bodega activa `SUCURSAL` elegida para la jornada (o una única `ADICIONAL` si no existe `SUCURSAL`); verificar que coincide con la bodega de las entregas de ruta y que contiene lotes FIFO suficientes. No se cambió la selección de bodega.
- Water POS con cargos `sold` de envases queda fuera del movimiento FIFO de productos por diseño de esta corrección; su costo debe seguir tratándose por la política específica de envases retornables. El reporte de utilidad puede mantener costo parcial para esas líneas hasta que exista esa política.
- El endpoint alternativo `POST /routes/:routeId/collect` aún marca órdenes compartidas en `collectRoute`; si se usa fuera de la pantalla inspeccionada, revisar su tratamiento antes de desplegar.
- El cambio afecta solo nuevas consolidaciones; las tres ventas históricas permanecen `cost_unavailable` según lo solicitado.
