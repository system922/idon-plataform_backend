ALTER TABLE "{SCHEMA}".pos_orders
  ADD COLUMN IF NOT EXISTS inventory_processed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL THEN
    EXECUTE '
      UPDATE "{SCHEMA}".pos_orders AS orders
      SET inventory_processed_at = (
        SELECT MAX(movements.created_at)
        FROM "{SCHEMA}".inventory_movements AS movements
        WHERE movements.type = ''venta''
          AND movements.reference_id::text = orders.id::text
      )
      WHERE orders.inventory_processed_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM "{SCHEMA}".inventory_movements AS movements
          WHERE movements.type = ''venta''
            AND movements.reference_id::text = orders.id::text
        )
    ';
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL
     AND to_regclass('"{SCHEMA}".einvoices') IS NOT NULL
     AND to_regclass('"{SCHEMA}".cash_register_closing') IS NOT NULL THEN
    EXECUTE '
      UPDATE "{SCHEMA}".pos_orders AS orders
      SET inventory_processed_at = (
        SELECT MAX(movements.created_at)
        FROM "{SCHEMA}".pos_order_items AS items
        INNER JOIN "{SCHEMA}".einvoices AS invoices
          ON invoices.order_id = items.order_id
        INNER JOIN "{SCHEMA}".cash_register_closing AS closings
          ON DATE(invoices.emission_date AT TIME ZONE ''America/Guayaquil'') = closings.closing_date
        INNER JOIN "{SCHEMA}".inventory_movements AS movements
          ON movements.reference_id::text = closings.id::text
         AND movements.product_id = items.product_id
         AND movements.type = ''venta''
        WHERE items.order_id = orders.id
      )
      WHERE orders.inventory_processed_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM "{SCHEMA}".pos_order_items AS items
          WHERE items.order_id = orders.id
            AND items.product_id IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "{SCHEMA}".pos_order_items AS items
          WHERE items.order_id = orders.id
            AND items.product_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM "{SCHEMA}".einvoices AS invoices
              INNER JOIN "{SCHEMA}".cash_register_closing AS closings
                ON DATE(invoices.emission_date AT TIME ZONE ''America/Guayaquil'') = closings.closing_date
              INNER JOIN "{SCHEMA}".inventory_movements AS movements
                ON movements.reference_id::text = closings.id::text
               AND movements.product_id = items.product_id
               AND movements.type = ''venta''
              WHERE invoices.order_id = orders.id
            )
        )
    ';
  END IF;
END
$$;
