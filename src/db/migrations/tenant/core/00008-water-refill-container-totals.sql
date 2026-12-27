DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".water_distribution_route_items') IS NULL
     OR to_regclass('"{SCHEMA}".water_distribution_route_deliveries') IS NULL
     OR to_regclass('"{SCHEMA}".water_distribution_delivery_items') IS NULL THEN
    RETURN;
  END IF;

  WITH refill_totals AS (
    SELECT d.route_id, i.container_id,
           SUM(i.container_issued)::INTEGER AS issued,
           SUM(i.container_returned)::INTEGER AS returned
    FROM "{SCHEMA}".water_distribution_route_deliveries d
    JOIN "{SCHEMA}".water_distribution_delivery_items i ON i.delivery_id = d.id
    WHERE d.delivery_type = 'refill'
    GROUP BY d.route_id, i.container_id
  )
  DELETE FROM "{SCHEMA}".water_distribution_route_items r
  USING refill_totals f
  WHERE r.route_id = f.route_id
    AND r.container_id = f.container_id
    AND r.quantity_sent = f.issued
    AND r.quantity_returned = f.returned
    AND r.quantity_sold = 0
    AND r.quantity_loaned = 0
    AND r.quantity_lost = 0
    AND r.quantity_broken = 0
    AND r.quantity_decommissioned = 0;

  WITH refill_totals AS (
    SELECT d.route_id, i.container_id,
           SUM(i.container_issued)::INTEGER AS issued,
           SUM(i.container_returned)::INTEGER AS returned
    FROM "{SCHEMA}".water_distribution_route_deliveries d
    JOIN "{SCHEMA}".water_distribution_delivery_items i ON i.delivery_id = d.id
    WHERE d.delivery_type = 'refill'
    GROUP BY d.route_id, i.container_id
  )
  UPDATE "{SCHEMA}".water_distribution_route_items r
  SET quantity_sent = r.quantity_sent - f.issued,
      quantity_returned = r.quantity_returned - f.returned
  FROM refill_totals f
  WHERE r.route_id = f.route_id
    AND r.container_id = f.container_id
    AND r.quantity_sent > f.issued;

  UPDATE "{SCHEMA}".water_distribution_delivery_items i
  SET container_issued = 0,
      container_returned = 0
  FROM "{SCHEMA}".water_distribution_route_deliveries d
  WHERE d.id = i.delivery_id
    AND d.delivery_type = 'refill';
END
$migration$;
