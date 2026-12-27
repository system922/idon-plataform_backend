# Corrección de las 7 filas de Utilidad FIFO

## Diagnóstico

### Jornadas `cash_journey`

La consulta anterior de `journeyQuantities` sumaba artículos POS de todos los
estados. La evidencia de la jornada `048c8fd8-eef0-40ea-bd2b-1dc2d62984dc`
confirma 9 unidades en movimientos FIFO, frente a 5 pagadas y 4 en pedidos
`draft` con cuenta por cobrar; las 3 `draft` sin cuenta por cobrar (5 unidades)
no fueron consolidadas.

`cashJournalService.js:517-525` construye la regla de crédito: si existe
`accounts_receivable`, permite `draft` solo cuando hay una fila con el mismo
`order_number`. `cashJournalService.js:544-579` exige, además, que el pedido no
esté procesado, pertenezca a la jornada/sucursal (o sesión equivalente) y tenga
producto. Después de crear movimientos, `cashJournalService.js:617-630` marca las
órdenes procesadas. Para reconciliar movimientos ya creados, `salesCostService.js`
debe incluir las órdenes elegibles ya procesadas, pero no los `draft` sin cuenta
por cobrar.

### Water POS

El camino anterior solo agregaba movimientos Water POS por `reference_id` igual
al ID del pedido y sin reconciliar su cantidad con los artículos POS. Las órdenes
indicadas quedaron sin costo porque el lookup no encontró movimientos relacionados
con el producto/ID, o no recibió una fila utilizable. El código de origen de Water
POS registra salidas negativas como tipo `adjustment_out`, referencia
`water_distribution` y referencia ID de la orden
(`waterDistributionController.js:349-399, 4898-4910` y
`fifoService.js:306-390`). El servicio ahora busca esos movimientos por la orden,
usa solo el `unit_cost` registrado, verifica cantidad y conserva un motivo explícito
si no hay vínculo o el costo/cantidad no es válido. No consulta costos maestros.

## Cambios

- `salesCostService.js:254-268, 381-400`: detecta si existe `accounts_receivable`
  y filtra cantidades de jornada con la misma condición de `cashJournalService`:
  pedidos `paid`, más `draft` con cuenta por cobrar vinculada por
  `order_number`. No filtra `inventory_processed_at`: las filas que originaron
  movimientos quedan marcadas procesadas y deben seguir contando en la
  reconciliación de una jornada ya consolidada. Se mantiene `product_id IS NOT
  NULL`.
- `salesCostService.js:75-117, 318-340`: para Water POS agrega por movimiento los
  tipos de referencia `water_distribution`, `water_route_delivery_item` y
  `adjustment_out`; usa `ABS(quantity) * unit_cost` del movimiento y requiere que
  la cantidad agregada coincida con la del producto en el pedido, con tolerancia
  `0.0001`. Costos nulos/negativos/no finitos, cantidad no válida, diferencia de
  cantidad o vínculo ausente dejan `cost_unavailable` con motivo.
- `reportProfitService.js:18-23, 101-118, 169-202`: suma únicamente filas
  verificables para el costo FIFO. Cuando existen tanto filas verificables como
  no verificables, devuelve `status: 'partial'`, `available: true`, la utilidad
  calculada con esos costos, conteos y `unavailableCostRows` con `order_id`,
  `product_id`, origen, estado y motivo. La nota aclara que costo/utilidad son
  parciales; no trata las filas faltantes como costo cero. Si ninguna fila tiene
  costo verificable, deja costo y utilidad en `null`.

## Pruebas ejecutadas

```powershell
node --check src\services\salesCostService.js
node --check src\services\reportProfitService.js
node --check src\services\salesCostService.test.js
node --check src\services\reportProfitService.test.js
node --test src\services\salesCostService.test.js src\services\reportProfitService.test.js
```

Resultado: 21 pruebas aprobadas, 0 fallidas. Casos cubiertos: jornada con
movimientos que incluyen pedidos procesados y `draft` con cuenta por cobrar;
exclusión de `draft` si no existe la tabla de cuentas por cobrar; Water POS
vinculado con costo real, ausencia de movimiento y cantidad no reconciliada;
reporte parcial con costo verificado y motivo por fila no verificable.

## Riesgos y límites

La utilidad en estado parcial se calcula con ventas netas del período menos los
costos FIFO verificables y gastos; por eso es una cifra parcial, no sustituye el
costo faltante. La respuesta expone `status: 'partial'`, nota, conteo y detalle
para que el consumidor no la interprete como completa. La evidencia SQL de la
jornada y las asignaciones fue proporcionada; no se ejecutó SQL ni se tocó la BD.
El estado real de las 3 órdenes Water POS debe confirmarse contra sus movimientos
por `reference_id` en una validación de datos autorizada.
