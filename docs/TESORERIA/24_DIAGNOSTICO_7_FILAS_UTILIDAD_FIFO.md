# Diagnóstico de las 7 filas no verificables en Utilidad FIFO

## Alcance y limitación

No se ejecutó SQL ni se consultó la BD. El reporte depende del mismo rango de
fechas y sucursal seleccionados en la pantalla; esos valores no se incluyeron en
el pedido. En la primera consulta, reemplace las fechas de `params` por las del
reporte. Use `NULL::integer` para todas las sucursales o el `branch_id` del filtro.
Con esos parámetros y el mismo código/despliegue, las filas resultantes son las
filas lógicas que el servicio cuenta como no verificables; se espera que sean 7.

## Condiciones exactas en código

- `src/services/salesCostService.js:14-72`,
  `aggregateFifoMovementCosts`: un movimiento no se verifica si `ABS(quantity)` no
  es positivo/válido, `unit_cost` es nulo/inválido/negativo, la asignación tiene
  valores inválidos, no hay asignaciones, la cantidad asignada difiere de
  `ABS(quantity)` por más de `0.0001`, o el costo asignado difiere de
  `ABS(quantity) * unit_cost` por más de `0.0001`.
- `src/services/salesCostService.js:121-180`, `buildOrderProductCosts`: un costo
  directo falla si el grupo de movimientos tiene errores, costo nulo/no finito o
  negativo. Para `cash_journey`, falla si los movimientos no son válidos, no hay
  cantidad POS asociada, la cantidad POS no reconcilia con la cantidad de
  movimientos, o no se encuentra movimiento de jornada. **El costo cero no es una
  condición de fallo.**
- `src/services/salesCostService.js:303-320`: la cantidad POS de una jornada se
  suma de todos los pedidos con ese `journey_id` y producto que no tengan un
  movimiento directo aplicado de tipo `sale`/`venta`. Actualmente esta consulta
  no filtra por `status`, sucursal, fecha ni `inventory_processed_at`.
- `src/services/reportProfitService.js:90-96`: el contador aumenta cuando la fila
  queda con `status === 'cost_unavailable'`, `source === 'missing'`, costo nulo/no
  finito o costo negativo. El cero pasa este filtro; el reporte propaga el estado
  no disponible que devuelve el servicio de costos.

## Consulta 1: reproducir las filas del contador y sus movimientos

La consulta produce una fila por `order_id + product_id` que el reporte contaría,
con los movimientos relacionados en `movement_details` (JSON: cada elemento
incluye `movement_id`, `product_id`, `quantity`, `unit_cost`, `reference_type`,
`reference_id`, `created_at` y motivo de validación). Esto conserva el conteo del
reporte aunque una fila de orden se relacione con más de un movimiento.

```sql
WITH
params AS (
  SELECT
    DATE '2026-12-01' AS from_date, -- reemplazar por el inicio del filtro del reporte
    DATE '2026-12-26' AS to_date,   -- reemplazar por el fin del filtro del reporte
    NULL::integer AS branch_id     -- NULL = todas; o el branch_id seleccionado
),
paid_orders AS (
  SELECT o.id, o.journey_id, o.notes
  FROM tenant_prueba_final.pos_orders o
  CROSS JOIN params p
  WHERE o.status = 'paid'
    AND DATE(o.created_at AT TIME ZONE 'America/Guayaquil')
        BETWEEN p.from_date AND p.to_date
    AND (p.branch_id IS NULL OR o.branch_id = p.branch_id)
),
order_items AS (
  SELECT po.id AS order_id, po.journey_id, po.notes AS order_notes,
         oi.product_id, SUM(oi.quantity)::numeric AS order_quantity
  FROM paid_orders po
  JOIN tenant_prueba_final.pos_order_items oi ON oi.order_id = po.id
  WHERE oi.product_id IS NOT NULL
  GROUP BY po.id, po.journey_id, po.notes, oi.product_id
),
relevant_journeys AS (
  SELECT DISTINCT journey_id
  FROM order_items
  WHERE journey_id IS NOT NULL
),
direct_raw AS (
  SELECT im.id AS movement_id, im.reference_id AS order_id, im.product_id,
         im.quantity, ABS(im.quantity)::numeric AS movement_quantity,
         im.unit_cost, im.reference_type, im.created_at,
         COUNT(a.id)::integer AS allocation_count,
         COALESCE(SUM(a.quantity), 0)::numeric AS allocated_quantity,
         COALESCE(SUM(a.total_cost), 0)::numeric AS allocated_total_cost
  FROM tenant_prueba_final.inventory_movements im
  JOIN paid_orders po ON po.id::text = im.reference_id
  LEFT JOIN tenant_prueba_final.inventory_movement_fifo_allocations a
    ON a.inventory_movement_id = im.id
  WHERE (im.reference_type = 'pos_order' OR im.reference_type IS NULL)
    AND im.type IN ('sale', 'venta')
    AND im.applied = TRUE
  GROUP BY im.id, im.reference_id, im.product_id, im.quantity, im.unit_cost,
           im.reference_type, im.created_at
),
direct_checked AS (
  SELECT d.*,
    CASE
      WHEN d.movement_quantity IS NULL
        OR d.movement_quantity::text IN ('NaN', 'Infinity', '-Infinity')
        OR d.movement_quantity <= 0
        THEN 'FIFO movement quantity is invalid.'
      WHEN d.unit_cost IS NULL
        OR d.unit_cost::text IN ('NaN', 'Infinity', '-Infinity')
        OR d.unit_cost < 0
        THEN 'FIFO movement has a NULL or invalid unit_cost.'
      WHEN d.allocated_quantity::text IN ('NaN', 'Infinity', '-Infinity')
        OR d.allocated_total_cost::text IN ('NaN', 'Infinity', '-Infinity')
        OR d.allocated_quantity < 0 OR d.allocated_total_cost < 0
        THEN 'FIFO allocation quantities or costs are invalid.'
      WHEN d.allocation_count = 0
        THEN 'FIFO movement has no allocation rows.'
      WHEN ABS(d.allocated_quantity - d.movement_quantity) > 0.0001
        THEN 'FIFO allocated quantity does not reconcile with the movement.'
      WHEN ABS(d.allocated_total_cost - d.movement_quantity * d.unit_cost) > 0.0001
        THEN 'FIFO allocated cost does not reconcile with the movement unit_cost.'
    END AS movement_reason
  FROM direct_raw d
),
direct_groups AS (
  SELECT order_id, product_id,
         COUNT(*) FILTER (WHERE movement_reason IS NOT NULL) AS invalid_count,
         CASE WHEN BOOL_OR(movement_reason IS NOT NULL) THEN NULL
              ELSE SUM(allocated_total_cost) END AS total_cost,
         STRING_AGG(DISTINCT movement_reason, '; ')
           FILTER (WHERE movement_reason IS NOT NULL) AS failure_reason
  FROM direct_checked
  GROUP BY order_id, product_id
),
water_raw AS (
  SELECT im.id AS movement_id, im.reference_id AS order_id, im.product_id,
         im.quantity, im.unit_cost, im.reference_type, im.created_at
  FROM tenant_prueba_final.inventory_movements im
  JOIN paid_orders po ON po.id::text = im.reference_id
  WHERE im.reference_type IN ('water_distribution', 'water_route_delivery_item')
    AND im.type IN ('sale', 'venta', 'adjustment_out')
    AND im.applied = TRUE
),
water_groups AS (
  SELECT order_id, product_id,
         (SUM(ABS(quantity) * unit_cost)
           FILTER (WHERE unit_cost IS NOT NULL))::numeric AS total_cost,
         COUNT(*) FILTER (WHERE unit_cost IS NULL) AS missing_cost_rows
  FROM water_raw
  GROUP BY order_id, product_id
),
cash_raw AS (
  SELECT im.id AS movement_id, im.reference_id AS journey_id, im.product_id,
         im.quantity, ABS(im.quantity)::numeric AS movement_quantity,
         im.unit_cost, im.reference_type, im.created_at,
         COUNT(a.id)::integer AS allocation_count,
         COALESCE(SUM(a.quantity), 0)::numeric AS allocated_quantity,
         COALESCE(SUM(a.total_cost), 0)::numeric AS allocated_total_cost
  FROM tenant_prueba_final.inventory_movements im
  JOIN relevant_journeys j ON j.journey_id::text = im.reference_id
  LEFT JOIN tenant_prueba_final.inventory_movement_fifo_allocations a
    ON a.inventory_movement_id = im.id
  WHERE im.reference_type = 'cash_journey'
    AND im.type IN ('sale', 'venta')
    AND im.applied = TRUE
  GROUP BY im.id, im.reference_id, im.product_id, im.quantity, im.unit_cost,
           im.reference_type, im.created_at
),
cash_checked AS (
  SELECT c.*,
    CASE
      WHEN c.movement_quantity IS NULL
        OR c.movement_quantity::text IN ('NaN', 'Infinity', '-Infinity')
        OR c.movement_quantity <= 0
        THEN 'FIFO movement quantity is invalid.'
      WHEN c.unit_cost IS NULL
        OR c.unit_cost::text IN ('NaN', 'Infinity', '-Infinity')
        OR c.unit_cost < 0
        THEN 'FIFO movement has a NULL or invalid unit_cost.'
      WHEN c.allocated_quantity::text IN ('NaN', 'Infinity', '-Infinity')
        OR c.allocated_total_cost::text IN ('NaN', 'Infinity', '-Infinity')
        OR c.allocated_quantity < 0 OR c.allocated_total_cost < 0
        THEN 'FIFO allocation quantities or costs are invalid.'
      WHEN c.allocation_count = 0
        THEN 'FIFO movement has no allocation rows.'
      WHEN ABS(c.allocated_quantity - c.movement_quantity) > 0.0001
        THEN 'FIFO allocated quantity does not reconcile with the movement.'
      WHEN ABS(c.allocated_total_cost - c.movement_quantity * c.unit_cost) > 0.0001
        THEN 'FIFO allocated cost does not reconcile with the movement unit_cost.'
    END AS movement_reason
  FROM cash_raw c
),
cash_groups AS (
  SELECT journey_id, product_id,
         COUNT(*) FILTER (WHERE movement_reason IS NOT NULL) AS invalid_count,
         CASE WHEN BOOL_OR(movement_reason IS NOT NULL) THEN NULL
              ELSE SUM(allocated_total_cost) END AS total_cost,
         SUM(movement_quantity)
           FILTER (WHERE movement_quantity > 0) AS total_quantity,
         STRING_AGG(DISTINCT movement_reason, '; ')
           FILTER (WHERE movement_reason IS NOT NULL) AS failure_reason
  FROM cash_checked
  GROUP BY journey_id, product_id
),
journey_quantities AS (
  SELECT o.journey_id, oi.product_id,
         SUM(oi.quantity)::numeric AS total_quantity
  FROM tenant_prueba_final.pos_orders o
  JOIN tenant_prueba_final.pos_order_items oi ON oi.order_id = o.id
  JOIN relevant_journeys j ON j.journey_id = o.journey_id
  WHERE oi.product_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM tenant_prueba_final.inventory_movements dm
      WHERE dm.reference_id = o.id::text
        AND dm.product_id = oi.product_id
        AND dm.type IN ('sale', 'venta')
        AND (dm.reference_type = 'pos_order' OR dm.reference_type IS NULL)
        AND dm.applied = TRUE
    )
  GROUP BY o.journey_id, oi.product_id
),
assessed AS (
  SELECT i.*,
    CASE
      WHEN d.order_id IS NOT NULL THEN 'direct'
      WHEN w.order_id IS NOT NULL THEN 'water'
      WHEN LOWER(COALESCE(i.order_notes, '')) LIKE '%water pos%' THEN 'water_note'
      WHEN c.journey_id IS NOT NULL THEN 'cash_journey'
      ELSE 'missing'
    END AS cost_path,
    CASE
      WHEN d.order_id IS NOT NULL AND d.invalid_count > 0
        THEN d.failure_reason
      WHEN d.order_id IS NOT NULL AND
           (d.total_cost IS NULL OR d.total_cost::text IN ('NaN', 'Infinity', '-Infinity')
            OR d.total_cost < 0)
        THEN 'Direct FIFO cost is NULL or negative.'
      WHEN d.order_id IS NOT NULL THEN NULL
      WHEN w.order_id IS NOT NULL AND
           (w.missing_cost_rows > 0 OR w.total_cost IS NULL
            OR w.total_cost::text IN ('NaN', 'Infinity', '-Infinity')
            OR w.total_cost < 0)
        THEN 'Water POS has NULL or invalid movement unit_cost.'
      WHEN w.order_id IS NOT NULL THEN NULL
      WHEN LOWER(COALESCE(i.order_notes, '')) LIKE '%water pos%'
        THEN 'Water POS has no linked FIFO inventory movement cost.'
      WHEN c.journey_id IS NOT NULL AND c.invalid_count > 0
        THEN c.failure_reason
      WHEN c.journey_id IS NOT NULL AND
           (q.total_quantity IS NULL OR q.total_quantity <= 0)
        THEN 'No linked POS item quantity was found for the cash_journey FIFO cost.'
      WHEN c.journey_id IS NOT NULL AND
           (c.total_quantity IS NULL OR
            ABS(c.total_quantity - q.total_quantity) > 0.0001)
        THEN 'Cash journey FIFO quantity does not reconcile with linked POS items.'
      WHEN c.journey_id IS NOT NULL AND
           (c.total_cost IS NULL OR c.total_cost::text IN ('NaN', 'Infinity', '-Infinity')
            OR c.total_cost < 0)
        THEN 'Cash journey FIFO total cost is NULL or negative.'
      WHEN c.journey_id IS NOT NULL THEN NULL
      ELSE 'No linked FIFO inventory movement cost was found.'
    END AS failure_reason
  FROM order_items i
  LEFT JOIN direct_groups d
    ON d.order_id::text = i.order_id::text AND d.product_id = i.product_id
  LEFT JOIN water_groups w
    ON w.order_id::text = i.order_id::text AND w.product_id = i.product_id
  LEFT JOIN cash_groups c
    ON c.journey_id::text = i.journey_id::text AND c.product_id = i.product_id
  LEFT JOIN journey_quantities q
    ON q.journey_id = i.journey_id AND q.product_id = i.product_id
),
movement_details AS (
  SELECT path, reference_id, product_id,
         JSONB_AGG(JSONB_BUILD_OBJECT(
           'movement_id', movement_id,
           'product_id', product_id,
           'quantity', quantity,
           'unit_cost', unit_cost,
           'reference_type', reference_type,
           'reference_id', reference_id,
           'created_at', created_at,
           'movement_reason', movement_reason
         ) ORDER BY movement_id) AS details
  FROM (
    SELECT 'direct'::text AS path, order_id AS reference_id, product_id,
           movement_id, quantity, unit_cost, reference_type, created_at,
           movement_reason
    FROM direct_checked
    UNION ALL
    SELECT 'water', order_id, product_id, movement_id, quantity, unit_cost,
           reference_type, created_at,
           CASE WHEN unit_cost IS NULL
                THEN 'Water POS movement has NULL unit_cost.' END
    FROM water_raw
    UNION ALL
    SELECT 'cash_journey', journey_id, product_id, movement_id, quantity,
           unit_cost, reference_type, created_at, movement_reason
    FROM cash_checked
  ) m
  GROUP BY path, reference_id, product_id
)
SELECT a.order_id, a.journey_id, a.product_id, a.order_quantity,
       a.cost_path, a.failure_reason,
       md.details AS movement_details
FROM assessed a
LEFT JOIN movement_details md
  ON md.path = a.cost_path
 AND md.reference_id = CASE
       WHEN a.cost_path IN ('direct', 'water') THEN a.order_id::text
       WHEN a.cost_path = 'cash_journey' THEN a.journey_id::text
     END
 AND md.product_id = a.product_id
WHERE a.failure_reason IS NOT NULL
ORDER BY a.journey_id NULLS FIRST, a.order_id, a.product_id;
```

La consulta replica el contador del reporte por pedido/producto, no por
`inventory_movements`. Si no devuelve 7 filas, confirme las fechas/sucursal del
reporte y que el proceso que atiende la petición tenga desplegado el código actual.

## Consulta 2: jornadas indicadas, movimientos y cantidades POS por estado

Esta consulta enumera los movimientos individualmente y compara sus cantidades y
asignaciones con artículos POS de cada pedido. Agrupa el lado POS por `status`,
marca de inventario procesado y existencia de movimiento directo, para evidenciar
pedidos cancelados/no pagados incluidos por la consulta actual, cantidades
negativas/devoluciones o diferencias de cantidades. No presupone cuáles son los
valores de estado del tenant.

```sql
WITH target_prefixes(prefix) AS (
  VALUES
    ('733d120d-8c54-45a9-9aee-28f60c7f5403'),
    ('048c8fd8-%'),
    ('ad097de7-%')
),
target_journeys(journey_id) AS (
  SELECT DISTINCT o.journey_id
  FROM tenant_prueba_final.pos_orders o
  JOIN target_prefixes p ON o.journey_id::text LIKE p.prefix
  WHERE o.journey_id IS NOT NULL
  UNION
  SELECT DISTINCT im.reference_id::uuid
  FROM tenant_prueba_final.inventory_movements im
  JOIN target_prefixes p ON im.reference_id LIKE p.prefix
  WHERE im.reference_type = 'cash_journey'
),
movement_totals AS (
  SELECT im.reference_id::uuid AS journey_id, im.product_id,
         COUNT(DISTINCT im.id) AS movement_count,
         SUM(ABS(im.quantity))::numeric AS movement_quantity,
         SUM(ABS(im.quantity) * im.unit_cost)
           FILTER (WHERE im.unit_cost IS NOT NULL)::numeric AS movement_cost,
         SUM(a.quantity)::numeric AS allocated_quantity,
         SUM(a.total_cost)::numeric AS allocated_cost,
         JSONB_AGG(JSONB_BUILD_OBJECT(
           'movement_id', im.id,
           'product_id', im.product_id,
           'quantity', im.quantity,
           'unit_cost', im.unit_cost,
           'reference_type', im.reference_type,
           'reference_id', im.reference_id,
           'created_at', im.created_at,
           'allocation_count', COALESCE(a.allocation_count, 0),
           'allocated_quantity', COALESCE(a.allocated_quantity, 0),
           'allocated_total_cost', COALESCE(a.allocated_total_cost, 0)
         ) ORDER BY im.id) AS movement_details
  FROM tenant_prueba_final.inventory_movements im
  JOIN target_journeys j ON j.journey_id::text = im.reference_id
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS allocation_count,
           SUM(x.quantity)::numeric AS allocated_quantity,
           SUM(x.total_cost)::numeric AS allocated_total_cost
    FROM tenant_prueba_final.inventory_movement_fifo_allocations x
    WHERE x.inventory_movement_id = im.id
  ) a ON TRUE
  WHERE im.reference_type = 'cash_journey'
    AND im.type IN ('sale', 'venta')
    AND im.applied = TRUE
  GROUP BY im.reference_id, im.product_id
),
pos_breakdown AS (
  SELECT o.journey_id, oi.product_id, o.status,
         (o.inventory_processed_at IS NOT NULL) AS inventory_processed,
         NOT EXISTS (
           SELECT 1
           FROM tenant_prueba_final.inventory_movements dm
           WHERE dm.reference_id = o.id::text
             AND dm.product_id = oi.product_id
             AND dm.type IN ('sale', 'venta')
             AND (dm.reference_type = 'pos_order' OR dm.reference_type IS NULL)
             AND dm.applied = TRUE
         ) AS has_no_direct_sale,
         COUNT(DISTINCT o.id) AS order_count,
         ARRAY_AGG(DISTINCT o.id) AS order_ids,
         SUM(oi.quantity)::numeric AS pos_quantity,
         SUM(ABS(oi.quantity))::numeric AS pos_absolute_quantity,
         COUNT(*) FILTER (WHERE oi.quantity < 0) AS negative_item_rows
  FROM tenant_prueba_final.pos_orders o
  JOIN tenant_prueba_final.pos_order_items oi ON oi.order_id = o.id
  JOIN target_journeys j ON j.journey_id = o.journey_id
  WHERE oi.product_id IS NOT NULL
  GROUP BY o.journey_id, oi.product_id, o.status,
           (o.inventory_processed_at IS NOT NULL),
           NOT EXISTS (
             SELECT 1
             FROM tenant_prueba_final.inventory_movements dm
             WHERE dm.reference_id = o.id::text
               AND dm.product_id = oi.product_id
               AND dm.type IN ('sale', 'venta')
               AND (dm.reference_type = 'pos_order' OR dm.reference_type IS NULL)
               AND dm.applied = TRUE
           )
)
SELECT COALESCE(m.journey_id, p.journey_id) AS journey_id,
       COALESCE(m.product_id, p.product_id) AS product_id,
       m.movement_count, m.movement_quantity, m.movement_cost,
       m.allocated_quantity, m.allocated_cost, m.movement_details,
       p.status AS pos_status, p.inventory_processed, p.has_no_direct_sale,
       p.order_count, p.order_ids, p.pos_quantity, p.pos_absolute_quantity,
       p.negative_item_rows,
       (m.movement_quantity - p.pos_quantity) AS movement_minus_pos_quantity
FROM movement_totals m
FULL JOIN pos_breakdown p
  ON p.journey_id = m.journey_id AND p.product_id = m.product_id
ORDER BY journey_id, product_id, pos_status, inventory_processed;
```

La consulta usa los prefijos `048c8fd8-` y `ad097de7-` porque esos IDs llegaron
truncados. Si es posible, reemplace cada prefijo por el UUID completo para eliminar
cualquier posibilidad de coincidencia con otro ID.

## Hipótesis y propuesta, sin aplicar

La regresión más probable está en `salesCostService.js:303-320`: se quitó el filtro
`o.inventory_processed_at IS NOT NULL`, y actualmente la suma de jornada incluye
pedidos de cualquier `status`, incluso pedidos no pagados/cancelados, siempre que
no tengan movimiento directo aplicado. El flujo de consolidación en
`cashJournalService.js:544-556` selecciona pedidos pagados (o `draft` con cuenta
por cobrar) y solo los no procesados; el servicio de costos no replica esas
condiciones. Ese conjunto POS más amplio puede producir
`Cash journey FIFO quantity does not reconcile with linked POS items.` y afectar
varias filas del mismo producto/jornada. También podría haber productos POS
faltantes, cantidades negativas o diferencias de cantidad; la consulta 2 los
separa para confirmarlo.

No se aplica un cambio sin ejecutar la consulta. Si la consulta confirma que las
unidades extra pertenecen a estados no cobrables/no consolidados, el cambio
propuesto es alinear `journeyQuantities` con el conjunto que generó los
movimientos: filtrar órdenes elegibles por estado/consolidación y excluir
cantidades que no tengan salida FIFO asociada. No asumiría simplemente
`status = 'paid'`: el proceso de jornada también contempla `draft` con cuenta por
cobrar. Las pruebas deben cubrir estados elegibles/no elegibles y asegurar que la
suma POS concilie con movimientos antes de cambiar producción.

Otra posibilidad es que el reporte marque las siete filas por asignaciones
individuales inválidas; la primera consulta reporta esos motivos por movimiento.
El dato `missing_allocations = 0` solo descarta asignaciones ausentes: no demuestra
por sí solo que cantidad y costo asignados reconcilien para cada movimiento.
