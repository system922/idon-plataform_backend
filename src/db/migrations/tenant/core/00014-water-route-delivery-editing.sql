DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".water_distribution_route_deliveries') IS NULL
     OR to_regclass('"{SCHEMA}".water_distribution_delivery_items') IS NULL
     OR to_regclass('"{SCHEMA}".water_container_movements') IS NULL
     OR to_regclass('"{SCHEMA}".warehouses') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "{SCHEMA}".water_distribution_delivery_items
    ADD COLUMN IF NOT EXISTS liquid_return_warehouse_id INTEGER
      REFERENCES "{SCHEMA}".warehouses(id) ON DELETE SET NULL;

  ALTER TABLE "{SCHEMA}".water_container_movements
    ADD COLUMN IF NOT EXISTS delivery_id UUID
      REFERENCES "{SCHEMA}".water_distribution_route_deliveries(id) ON DELETE SET NULL;

  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL THEN
    UPDATE "{SCHEMA}".water_distribution_delivery_items i
    SET liquid_return_warehouse_id = (
      SELECT MIN(m.warehouse_id)
      FROM "{SCHEMA}".water_distribution_route_deliveries d
      JOIN "{SCHEMA}".water_distribution_routes r ON r.id = d.route_id
      JOIN "{SCHEMA}".inventory_movements m
        ON m.product_id = i.product_id
       AND m.reference_type = 'water_distribution'
       AND m.reference_id = 'Devolución de líquido lleno de ruta de distribuidor'
       AND m.created_at::timestamptz = r.settled_at
      JOIN "{SCHEMA}".warehouses w ON w.id = m.warehouse_id
      WHERE d.id = i.delivery_id
        AND w.branch_id = r.branch_id
        AND w.type IN ('SUCURSAL', 'ADICIONAL')
        AND m.warehouse_id IS NOT NULL
      GROUP BY m.product_id
      HAVING COUNT(DISTINCT m.warehouse_id) = 1
    )
    WHERE i.liquid_quantity_returned > 0
      AND i.liquid_return_warehouse_id IS NULL;
  END IF;

  UPDATE "{SCHEMA}".water_container_movements m
  SET delivery_id = (
    SELECT d.id
    FROM "{SCHEMA}".water_distribution_route_deliveries d
    JOIN "{SCHEMA}".water_distribution_delivery_items i ON i.delivery_id = d.id
    JOIN "{SCHEMA}".water_distribution_routes r ON r.id = d.route_id
    WHERE d.route_id = m.route_id
      AND d.warehouse_id = m.warehouse_id
      AND d.created_at = m.created_at
      AND (r.settled_at IS NULL OR m.created_at < r.settled_at)
      AND i.container_id = m.container_id
      AND (
        (d.delivery_type = 'full'
          AND m.movement_type = 'dispatch'
          AND m.quantity = i.container_issued)
        OR
        (d.delivery_type = 'refill'
          AND m.movement_type IN ('return', 'dispatch')
          AND m.quantity = i.liquid_quantity)
        OR
        (d.delivery_type = 'return'
          AND m.movement_type = 'return'
          AND m.quantity = i.container_returned)
      )
    ORDER BY d.created_at, d.id
    LIMIT 1
  )
  WHERE m.delivery_id IS NULL
    AND m.route_id IS NOT NULL
    AND m.movement_type IN ('return', 'dispatch')
    AND EXISTS (
      SELECT 1
      FROM "{SCHEMA}".water_distribution_route_deliveries d
      JOIN "{SCHEMA}".water_distribution_delivery_items i ON i.delivery_id = d.id
      JOIN "{SCHEMA}".water_distribution_routes r ON r.id = d.route_id
      WHERE d.route_id = m.route_id
        AND d.warehouse_id = m.warehouse_id
        AND d.created_at = m.created_at
        AND (r.settled_at IS NULL OR m.created_at < r.settled_at)
        AND i.container_id = m.container_id
        AND (
          (d.delivery_type = 'full'
            AND m.movement_type = 'dispatch'
            AND m.quantity = i.container_issued)
          OR
          (d.delivery_type = 'refill'
            AND m.movement_type IN ('return', 'dispatch')
            AND m.quantity = i.liquid_quantity)
          OR
          (d.delivery_type = 'return'
            AND m.movement_type = 'return'
            AND m.quantity = i.container_returned)
        )
    );

  CREATE INDEX IF NOT EXISTS water_container_movements_delivery_idx
    ON "{SCHEMA}".water_container_movements (delivery_id);
END
$migration$;
