DO $migration$
DECLARE
  v_table_name TEXT;
  v_column_name TEXT;
BEGIN
  FOR v_table_name, v_column_name IN
    SELECT table_name, column_name
    FROM (VALUES
      ('products', 'unit_cost'),
      ('raw_materials', 'unit_cost'),
      ('recipes', 'total_cost'),
      ('recipe_ingredients', 'unit_cost'),
      ('recipe_ingredients', 'total_cost'),
      ('inventory_movements', 'unit_cost'),
      ('raw_material_movements', 'unit_cost'),
      ('raw_material_stock', 'average_unit_cost'),
      ('raw_material_fifo_lots', 'unit_cost'),
      ('stock_transfer_items', 'unit_cost'),
      ('production_batches', 'unit_cost'),
      ('production_batches', 'total_cost'),
      ('production_batch_items', 'unit_cost'),
      ('production_batch_items', 'total_cost'),
      ('fifo_lots', 'unit_cost'),
      ('production_batch_item_fifo_allocations', 'unit_cost'),
      ('production_batch_item_fifo_allocations', 'total_cost'),
      ('inventory_movement_fifo_allocations', 'unit_cost'),
      ('inventory_movement_fifo_allocations', 'total_cost')
    ) AS cost_columns(table_name, column_name)
  LOOP
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = '{SCHEMA}'
        AND table_name = v_table_name
        AND column_name = v_column_name
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.%I ALTER COLUMN %I TYPE NUMERIC(16,5) USING %I::NUMERIC(16,5)',
        '{SCHEMA}',
        v_table_name,
        v_column_name,
        v_column_name
      );
    END IF;
  END LOOP;
END
$migration$;
