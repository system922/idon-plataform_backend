DO $migration$
DECLARE
  v_table_name TEXT;
  v_column_name TEXT;
BEGIN
  FOR v_table_name, v_column_name IN
    SELECT table_name, column_name
    FROM (VALUES
      ('purchase_order_item_suppliers', 'unit_cost'),
      ('purchase_receipt_items', 'unit_cost'),
      ('purchase_receipt_items_comm', 'unit_cost'),
      ('purchase_receipt_items_man', 'unit_cost'),
      ('product_supplier_history', 'last_unit_cost'),
      ('raw_material_supplier_history', 'last_unit_cost')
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
