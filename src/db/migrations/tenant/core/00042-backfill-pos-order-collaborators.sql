DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".order_collaborators') IS NULL
     OR to_regclass('"{SCHEMA}".pos_orders') IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = '{SCHEMA}'
         AND table_name = 'pos_orders'
         AND column_name = 'collaborator_id'
     ) THEN
    RETURN;
  END IF;

  INSERT INTO "{SCHEMA}".order_collaborators (order_id, collaborator_id)
  SELECT id, collaborator_id
  FROM "{SCHEMA}".pos_orders
  WHERE collaborator_id IS NOT NULL
  ON CONFLICT (order_id, collaborator_id) DO NOTHING;
END
$migration$;
