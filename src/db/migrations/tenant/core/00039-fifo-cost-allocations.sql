DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".production_batch_items') IS NOT NULL
     AND to_regclass('"{SCHEMA}".raw_material_fifo_lots') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS "{SCHEMA}".production_batch_item_fifo_allocations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      production_batch_item_id BIGINT NOT NULL
        REFERENCES "{SCHEMA}".production_batch_items(id) ON DELETE CASCADE,
      raw_material_fifo_lot_id UUID NOT NULL
        REFERENCES "{SCHEMA}".raw_material_fifo_lots(id) ON DELETE RESTRICT,
      quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
      unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
      total_cost NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS production_batch_item_fifo_allocations_item_idx
      ON "{SCHEMA}".production_batch_item_fifo_allocations (production_batch_item_id);
    CREATE INDEX IF NOT EXISTS production_batch_item_fifo_allocations_lot_idx
      ON "{SCHEMA}".production_batch_item_fifo_allocations (raw_material_fifo_lot_id);
  END IF;

  IF to_regclass('"{SCHEMA}".inventory_movements') IS NOT NULL
     AND to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS "{SCHEMA}".inventory_movement_fifo_allocations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      inventory_movement_id INTEGER NOT NULL
        REFERENCES "{SCHEMA}".inventory_movements(id) ON DELETE CASCADE,
      fifo_lot_id UUID NOT NULL
        REFERENCES "{SCHEMA}".fifo_lots(id) ON DELETE RESTRICT,
      quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
      unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
      total_cost NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS inventory_movement_fifo_allocations_movement_idx
      ON "{SCHEMA}".inventory_movement_fifo_allocations (inventory_movement_id);
    CREATE INDEX IF NOT EXISTS inventory_movement_fifo_allocations_lot_idx
      ON "{SCHEMA}".inventory_movement_fifo_allocations (fifo_lot_id);
  END IF;

  IF to_regclass('"{SCHEMA}".fifo_lots') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_constraint
       WHERE conrelid = to_regclass('"{SCHEMA}".fifo_lots')
         AND conname = 'fifo_lots_unit_cost_nonnegative_check'
     ) THEN
    ALTER TABLE "{SCHEMA}".fifo_lots
      ADD CONSTRAINT fifo_lots_unit_cost_nonnegative_check CHECK (unit_cost >= 0);
  END IF;
END
$migration$;
