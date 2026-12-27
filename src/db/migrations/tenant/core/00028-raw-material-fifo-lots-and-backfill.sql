DO $migration$
DECLARE
  v_schema TEXT := '{SCHEMA}';
  v_invalid_purchase_count BIGINT;
  v_unmatched_receipt_count BIGINT;
  v_unsupported_movement_count BIGINT;
  v_inserted_lots BIGINT := 0;
  v_updated_items BIGINT := 0;
  v_updated_batches BIGINT := 0;
  v_updated_production_movements BIGINT := 0;
  v_updated_product_lots BIGINT := 0;
  v_updated_cash_journey_movements BIGINT := 0;
  v_batch RECORD;
  v_item RECORD;
  v_movement_summary RECORD;
  v_lot RECORD;
  v_movement RECORD;
  v_remaining NUMERIC;
  v_take NUMERIC;
  v_cost NUMERIC;
  v_item_total NUMERIC;
  v_batch_total NUMERIC;
  v_batch_unit_cost NUMERIC;
  v_fifo_mismatch_count BIGINT;
  v_fifo_mismatch_details TEXT;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "{SCHEMA}".schema_migrations
    WHERE version = 'core_00028-raw-material-fifo-lots-and-backfill'
  ) THEN
    RETURN;
  END IF;

  IF to_regclass(format('%I.%I', v_schema, 'raw_materials')) IS NULL
     OR to_regclass(format('%I.%I', v_schema, 'warehouses')) IS NULL
     OR to_regclass(format('%I.%I', v_schema, 'raw_material_movements')) IS NULL THEN
    RAISE NOTICE 'Raw-material tables are not provisioned in %, skipping FIFO backfill', v_schema;
    RETURN;
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I.raw_material_fifo_lots (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
       warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
       quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
       remaining_quantity NUMERIC(14,3) NOT NULL CHECK (remaining_quantity >= 0 AND remaining_quantity <= quantity),
       unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
       purchase_date DATE NOT NULL,
       source_reference TEXT NOT NULL UNIQUE,
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )',
    v_schema, v_schema, v_schema
  );
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS raw_material_fifo_lots_fifo_idx
     ON %I.raw_material_fifo_lots (raw_material_id, warehouse_id, purchase_date, created_at, id)',
    v_schema
  );

  EXECUTE format(
    'SELECT COUNT(*)
     FROM %I.raw_material_movements
     WHERE movement_type = ''purchase''
       AND (quantity <= 0 OR warehouse_id IS NULL OR unit_cost IS NULL OR unit_cost < 0)',
    v_schema
  ) INTO v_invalid_purchase_count;
  IF v_invalid_purchase_count > 0 THEN
    RAISE EXCEPTION
      'Cannot backfill raw-material FIFO in %: % purchase movements have invalid quantity, warehouse, or unit cost',
      v_schema, v_invalid_purchase_count;
  END IF;

  EXECUTE format(
    'SELECT COUNT(*)
     FROM %I.raw_material_movements
     WHERE movement_type NOT IN (''purchase'', ''production'')
       AND quantity <> 0',
    v_schema
  ) INTO v_unsupported_movement_count;
  IF v_unsupported_movement_count > 0 THEN
    RAISE EXCEPTION
      'Cannot backfill raw-material FIFO in %: % historical adjustment/transfer movements require layer-aware replay first',
      v_schema, v_unsupported_movement_count;
  END IF;

  IF to_regclass(format('%I.%I', v_schema, 'purchase_receipt_items_man')) IS NOT NULL THEN
    EXECUTE format(
      'SELECT COUNT(*)
       FROM %I.purchase_receipt_items_man pri
       WHERE NOT EXISTS (
         SELECT 1
         FROM %I.raw_material_movements rm
         WHERE rm.movement_type = ''purchase''
           AND rm.reference_type = ''purchase_receipt''
           AND rm.reference_id = pri.receipt_id
           AND rm.raw_material_id = pri.raw_material_id
           AND rm.quantity = pri.quantity
           AND round(rm.unit_cost, 2) = pri.unit_cost
       )',
      v_schema, v_schema
    ) INTO v_unmatched_receipt_count;
    IF v_unmatched_receipt_count > 0 THEN
      RAISE EXCEPTION
        'Cannot backfill raw-material FIFO in %: % purchase receipt items have no matching costed warehouse movement',
        v_schema, v_unmatched_receipt_count;
    END IF;
  END IF;

  EXECUTE format(
    'INSERT INTO %I.raw_material_fifo_lots (
       id, raw_material_id, warehouse_id, quantity, remaining_quantity,
       unit_cost, purchase_date, source_reference, created_at, updated_at
     )
     SELECT id, raw_material_id, warehouse_id, quantity, quantity,
            unit_cost, created_at::date,
            ''raw_material_movement:'' || id::text, created_at, NOW()
     FROM %I.raw_material_movements
     WHERE movement_type = ''purchase''
     ON CONFLICT (source_reference) DO NOTHING',
    v_schema, v_schema
  );
  GET DIAGNOSTICS v_inserted_lots = ROW_COUNT;

  IF to_regclass(format('%I.%I', v_schema, 'production_batches')) IS NOT NULL
     AND to_regclass(format('%I.%I', v_schema, 'production_batch_items')) IS NOT NULL THEN
    FOR v_batch IN EXECUTE format(
      'SELECT id, product_id, quantity, created_at
       FROM %I.production_batches
       ORDER BY created_at, id',
      v_schema
    ) LOOP
      v_batch_total := NULL;

      FOR v_item IN EXECUTE format(
        'SELECT id, raw_material_id, quantity
         FROM %I.production_batch_items
         WHERE production_batch_id = $1
         ORDER BY raw_material_id',
        v_schema
      ) USING v_batch.id LOOP
        EXECUTE format(
          'SELECT COUNT(DISTINCT warehouse_id) AS warehouse_count,
                  MIN(warehouse_id) AS warehouse_id,
                  COALESCE(SUM(ABS(quantity)), 0)::numeric AS quantity
           FROM %I.raw_material_movements
           WHERE movement_type = ''production''
             AND reference_type = ''production_batch''
             AND reference_id = $1
             AND raw_material_id = $2',
          v_schema
        ) INTO v_movement_summary USING v_batch.id, v_item.raw_material_id;

        IF v_movement_summary.warehouse_count <> 1
           OR ABS(v_movement_summary.quantity - v_item.quantity) > 0.0005 THEN
          RAISE EXCEPTION
            'Cannot backfill production batch % material %: production movement warehouse/quantity does not match the batch item',
            v_batch.id, v_item.raw_material_id;
        END IF;

        v_remaining := v_item.quantity;
        v_cost := 0;
        FOR v_lot IN EXECUTE format(
          'SELECT id, remaining_quantity, unit_cost
           FROM %I.raw_material_fifo_lots
           WHERE raw_material_id = $1
             AND warehouse_id = $2
             AND created_at <= $3
             AND remaining_quantity > 0
           ORDER BY purchase_date, created_at, id
           FOR UPDATE',
          v_schema
        ) USING v_item.raw_material_id, v_movement_summary.warehouse_id, v_batch.created_at LOOP
          EXIT WHEN v_remaining <= 0.0005;
          v_take := LEAST(v_lot.remaining_quantity, v_remaining);
          v_cost := v_cost + v_take * v_lot.unit_cost;
          v_remaining := v_remaining - v_take;

          EXECUTE format(
            'UPDATE %I.raw_material_fifo_lots
             SET remaining_quantity = $1, updated_at = NOW()
             WHERE id = $2',
            v_schema
          ) USING GREATEST(0, v_lot.remaining_quantity - v_take), v_lot.id;
        END LOOP;

        IF v_remaining > 0.0005 THEN
          RAISE EXCEPTION
            'Raw-material FIFO shortage in production batch %: material %, warehouse %, missing quantity %',
            v_batch.id, v_item.raw_material_id, v_movement_summary.warehouse_id, v_remaining;
        END IF;

        v_item_total := round(v_cost, 4);
        EXECUTE format(
          'UPDATE %I.production_batch_items
           SET unit_cost = $1, total_cost = $2
           WHERE id = $3
             AND (unit_cost IS DISTINCT FROM $1 OR total_cost IS DISTINCT FROM $2)',
          v_schema
        ) USING round(v_cost / v_item.quantity, 4), v_item_total, v_item.id;
        GET DIAGNOSTICS v_fifo_mismatch_count = ROW_COUNT;
        v_updated_items := v_updated_items + v_fifo_mismatch_count;
        v_batch_total := COALESCE(v_batch_total, 0) + v_item_total;

        EXECUTE format(
          'UPDATE %I.raw_material_movements
           SET unit_cost = $1
           WHERE movement_type = ''production''
             AND reference_type = ''production_batch''
             AND reference_id = $2
             AND raw_material_id = $3
             AND unit_cost IS DISTINCT FROM $1',
          v_schema
        ) USING round(v_cost / v_item.quantity, 4), v_batch.id, v_item.raw_material_id;
        GET DIAGNOSTICS v_fifo_mismatch_count = ROW_COUNT;
        v_updated_production_movements := v_updated_production_movements + v_fifo_mismatch_count;
      END LOOP;

      IF v_batch_total IS NULL THEN
        RAISE EXCEPTION 'Production batch % has no ingredient cost rows', v_batch.id;
      END IF;
      v_batch_unit_cost := round(v_batch_total / v_batch.quantity, 4);

      EXECUTE format(
        'UPDATE %I.production_batches
         SET unit_cost = $1, total_cost = $2
         WHERE id = $3
           AND (unit_cost IS DISTINCT FROM $1 OR total_cost IS DISTINCT FROM $2)',
        v_schema
      ) USING v_batch_unit_cost, round(v_batch_total, 4), v_batch.id;
      GET DIAGNOSTICS v_fifo_mismatch_count = ROW_COUNT;
      v_updated_batches := v_updated_batches + v_fifo_mismatch_count;

      IF to_regclass(format('%I.%I', v_schema, 'fifo_lots')) IS NOT NULL THEN
        EXECUTE format(
          'UPDATE %I.fifo_lots
           SET unit_cost = $1, updated_at = NOW()
           WHERE production_batch_id = $2
             AND product_id = $3
             AND unit_cost IS DISTINCT FROM $1',
          v_schema
        ) USING v_batch_unit_cost, v_batch.id, v_batch.product_id;
        GET DIAGNOSTICS v_fifo_mismatch_count = ROW_COUNT;
        v_updated_product_lots := v_updated_product_lots + v_fifo_mismatch_count;
      END IF;

      IF to_regclass(format('%I.%I', v_schema, 'inventory_movements')) IS NOT NULL THEN
        EXECUTE format(
          'UPDATE %I.inventory_movements
           SET unit_cost = $1
           WHERE type = ''production_in''
             AND reference_type = ''production_batch''
             AND reference_id::text = $2::text
             AND product_id = $3
             AND unit_cost IS DISTINCT FROM $1',
          v_schema
        ) USING v_batch_unit_cost, v_batch.id, v_batch.product_id;
      END IF;
    END LOOP;
  END IF;

  IF to_regclass(format('%I.%I', v_schema, 'fifo_lots')) IS NOT NULL
     AND to_regclass(format('%I.%I', v_schema, 'inventory_movements')) IS NOT NULL THEN
    CREATE TEMP TABLE raw_material_fifo_product_replay (
      id UUID PRIMARY KEY,
      product_id UUID NOT NULL,
      warehouse_id INTEGER,
      purchase_date DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      unit_cost NUMERIC NOT NULL,
      remaining_quantity NUMERIC NOT NULL
    ) ON COMMIT DROP;
    CREATE TEMP TABLE raw_material_fifo_journey_costs (
      movement_id BIGINT PRIMARY KEY,
      journey_id TEXT NOT NULL,
      product_id UUID NOT NULL,
      warehouse_id INTEGER,
      quantity NUMERIC NOT NULL,
      total_cost NUMERIC NOT NULL
    ) ON COMMIT DROP;

    EXECUTE format(
      'INSERT INTO pg_temp.raw_material_fifo_product_replay
       (id, product_id, warehouse_id, purchase_date, created_at, unit_cost, remaining_quantity)
       SELECT id, product_id, warehouse_id, purchase_date, created_at, unit_cost, quantity
       FROM %I.fifo_lots',
      v_schema
    );
    CREATE INDEX raw_material_fifo_product_replay_order_idx
      ON raw_material_fifo_product_replay
         (product_id, warehouse_id, purchase_date, created_at, id);

    FOR v_movement IN EXECUTE format(
      'SELECT im.id, im.product_id, im.warehouse_id, ABS(im.quantity)::numeric AS quantity,
              im.type, im.reference_type, im.reference_id, im.created_at
       FROM %I.inventory_movements im
       WHERE im.applied = TRUE
         AND im.quantity < 0
         AND (
           im.type IN (''sale'', ''venta'', ''transfer_out'', ''loss'', ''adjustment_out'', ''production_out'')
           OR (
             im.type = ''adjustment''
             AND im.reference_type = ''manual_adjustment''
             AND NOT EXISTS (
               SELECT 1
               FROM %I.inventory_movements paired
               WHERE paired.product_id = im.product_id
                 AND paired.warehouse_id IS NOT DISTINCT FROM im.warehouse_id
                 AND paired.type = ''adjustment_out''
                 AND paired.reference_type IN (''water_distribution'', ''water_route_delivery_item'')
                 AND paired.quantity = im.quantity
                 AND paired.notes IS NOT DISTINCT FROM im.notes
                 AND paired.created_at = im.created_at
             )
           )
         )
         AND EXISTS (
           SELECT 1
           FROM %I.inventory_movements cj
           WHERE cj.type = ''sale''
             AND cj.reference_type = ''cash_journey''
             AND cj.applied = TRUE
             AND cj.product_id = im.product_id
             AND cj.warehouse_id IS NOT DISTINCT FROM im.warehouse_id
         )
       ORDER BY im.created_at, im.id',
      v_schema, v_schema, v_schema
    ) LOOP
      v_remaining := v_movement.quantity;
      v_cost := 0;
      FOR v_lot IN
        SELECT id, remaining_quantity, unit_cost
        FROM pg_temp.raw_material_fifo_product_replay
        WHERE product_id = v_movement.product_id
          AND warehouse_id IS NOT DISTINCT FROM v_movement.warehouse_id
          AND created_at <= v_movement.created_at
          AND remaining_quantity > 0
        ORDER BY purchase_date, created_at, id
        FOR UPDATE
      LOOP
        EXIT WHEN v_remaining <= 0.0005;
        v_take := LEAST(v_lot.remaining_quantity, v_remaining);
        v_cost := v_cost + v_take * v_lot.unit_cost;
        v_remaining := v_remaining - v_take;
        UPDATE pg_temp.raw_material_fifo_product_replay
        SET remaining_quantity = GREATEST(0, v_lot.remaining_quantity - v_take)
        WHERE id = v_lot.id;
      END LOOP;

      IF v_remaining > 0.0005 THEN
        RAISE EXCEPTION
          'Cannot reconstruct FIFO for inventory movement %: product %, warehouse %, missing quantity %',
          v_movement.id, v_movement.product_id, v_movement.warehouse_id, v_remaining;
      END IF;

      IF v_movement.type = 'sale' AND v_movement.reference_type = 'cash_journey' THEN
        INSERT INTO pg_temp.raw_material_fifo_journey_costs
          (movement_id, journey_id, product_id, warehouse_id, quantity, total_cost)
        VALUES (
          v_movement.id,
          v_movement.reference_id,
          v_movement.product_id,
          v_movement.warehouse_id,
          v_movement.quantity,
          v_cost
        );
      END IF;
    END LOOP;

    EXECUTE format(
      'SELECT COUNT(*)
       FROM pg_temp.raw_material_fifo_product_replay r
       JOIN %I.fifo_lots fl ON fl.id = r.id
       WHERE EXISTS (
         SELECT 1
         FROM %I.inventory_movements cj
         WHERE cj.type = ''sale''
           AND cj.reference_type = ''cash_journey''
           AND cj.applied = TRUE
           AND cj.product_id = r.product_id
           AND cj.warehouse_id IS NOT DISTINCT FROM r.warehouse_id
       )
         AND ABS(r.remaining_quantity - fl.remaining_quantity) > 0.0005',
      v_schema, v_schema
    ) INTO v_fifo_mismatch_count;
    IF v_fifo_mismatch_count > 0 THEN
      EXECUTE format(
        'SELECT string_agg(
           r.id::text || '': simulated='' || r.remaining_quantity::text ||
           '', actual='' || fl.remaining_quantity::text,
           ''; ''
         )
         FROM pg_temp.raw_material_fifo_product_replay r
         JOIN %I.fifo_lots fl ON fl.id = r.id
         WHERE EXISTS (
           SELECT 1
           FROM %I.inventory_movements cj
           WHERE cj.type = ''sale''
             AND cj.reference_type = ''cash_journey''
             AND cj.applied = TRUE
             AND cj.product_id = r.product_id
             AND cj.warehouse_id IS NOT DISTINCT FROM r.warehouse_id
         )
           AND ABS(r.remaining_quantity - fl.remaining_quantity) > 0.0005',
        v_schema, v_schema
      ) INTO v_fifo_mismatch_details;
      RAISE EXCEPTION
        'Cannot reconstruct historical FIFO in %: % product FIFO lots do not reconcile with their remaining quantities',
        v_schema, v_fifo_mismatch_count
        USING DETAIL = v_fifo_mismatch_details;
    END IF;

    EXECUTE format(
      'UPDATE %I.inventory_movements im
       SET unit_cost = round(j.total_cost / j.total_quantity, 4)
       FROM (
         SELECT journey_id, product_id, warehouse_id,
                SUM(quantity) AS total_quantity, SUM(total_cost) AS total_cost
         FROM pg_temp.raw_material_fifo_journey_costs
         GROUP BY journey_id, product_id, warehouse_id
       ) j
       WHERE im.type = ''sale''
         AND im.reference_type = ''cash_journey''
         AND im.applied = TRUE
         AND im.reference_id::text = j.journey_id
         AND im.product_id = j.product_id
         AND im.warehouse_id IS NOT DISTINCT FROM j.warehouse_id
         AND im.unit_cost IS DISTINCT FROM round(j.total_cost / j.total_quantity, 4)',
      v_schema
    );
    GET DIAGNOSTICS v_updated_cash_journey_movements = ROW_COUNT;
  END IF;

  RAISE NOTICE
    'Raw-material FIFO backfill in %: purchase lots inserted %, batch items updated %, batches updated %, production movements updated %, product lots updated %, cash_journey movements updated %',
    v_schema, v_inserted_lots, v_updated_items, v_updated_batches,
    v_updated_production_movements, v_updated_product_lots, v_updated_cash_journey_movements;
END
$migration$;
