# Corrección de costo cero verificable en reporte FIFO

## Diagnóstico

`src/services/reportProfitService.js:90-96` cuenta como no verificable una fila si
su estado es `cost_unavailable`, su origen es `missing`, el costo es nulo/no finito
o es negativo. El costo `0` no se rechaza; la causa estaba en la resolución de
costos de `src/services/salesCostService.js`.

Antes del cambio, el servicio agrupaba los movimientos de jornada usando
`inventory_movements.unit_cost`, sin consultar
`inventory_movement_fifo_allocations`. Además, el total de unidades de una jornada
solo incluía órdenes cuyo `inventory_processed_at` no era nulo. Por ello, un costo
cero respaldado por asignaciones no se verificaba por su trazabilidad y la fila
podía terminar como `cost_unavailable` cuando no quedaba una cantidad POS elegible
para asociar con el costo de jornada (`salesCostService.js`, `buildOrderProductCosts`
y la consulta `journeyQuantities`).

Los IDs 2, 3 y 4 son movimientos `cash_journey` y, según los datos suministrados,
sus asignaciones reconcilian. No se consultó la base de datos por restricción; por
tanto, no se puede atribuir a cada ID cuál de las condiciones de asociación de
órdenes activó el estado anterior. El código anterior sí confirma que no leía ni
validaba esas asignaciones.

## Cambio aplicado

- Los movimientos POS directos y `cash_journey` ahora se unen a
  `inventory_movement_fifo_allocations` por `inventory_movement_id`.
- Cada movimiento solo es verificable con `unit_cost` válido (cero incluido), al
  menos una asignación, cantidades reconciliadas con `ABS(im.quantity)` y costos
  reconciliados con `ABS(im.quantity) * im.unit_cost`, con tolerancia `0.0001`.
- Los costos de la jornada se asocian a las órdenes mediante `journey_id`; se
  calcula su cantidad POS sin depender de `inventory_processed_at`, y la cantidad
  total debe reconciliar con la cantidad de movimientos FIFO. Si no, el costo queda
  no disponible con motivo. No hay fallback a costos maestros. El flujo existente
  de Water POS conserva su consulta separada.
- El contrato del reporte se mantiene; el servicio de costo incluye motivos para
  asignaciones ausentes o inconsistentes.

## Validación

Comando ejecutado:

```powershell
node --check src/services/salesCostService.js
node --check src/services/salesCostService.test.js
node --check src/services/reportProfitService.test.js
node --test src/services/salesCostService.test.js src/services/reportProfitService.test.js
```

Resultado: 17 pruebas aprobadas, 0 fallidas. Incluye costo directo cero con
asignaciones válidas, costo cero de `cash_journey`, `unit_cost` nulo sin
asignaciones, no disponibilidad cuando falta costo FIFO, utilidad con costo cero
y conservación del comportamiento Water POS.

No se ejecutó SQL ni se modificaron datos. La validación confirma la lógica del
servicio con pruebas; la lectura en vivo de los movimientos 2, 3 y 4 queda pendiente
de una prueba funcional autorizada en el entorno.

## Riesgos

Si una jornada contiene artículos POS no procesados, su cantidad ahora participa
en la reconciliación de la jornada. La asignación solo se declara disponible si la
cantidad agregada concuerda dentro de `0.0001`; cualquier diferencia mantiene el
costo/utilidad como no disponible, sin estimar ni sustituir costos.
