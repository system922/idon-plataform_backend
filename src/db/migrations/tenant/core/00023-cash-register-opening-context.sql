DO $migration$
DECLARE
  user_id_type TEXT;
BEGIN
  IF to_regclass('"{SCHEMA}".cash_register_openings') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_sessions') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_journals') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL
     OR to_regclass('"{SCHEMA}".emission_points') IS NULL THEN
    RAISE EXCEPTION
      'Cash register opening context migration requires opening, session, journal, branch, and emission point tables in schema {SCHEMA}';
  END IF;

  ALTER TABLE "{SCHEMA}".cash_register_openings
    ADD COLUMN IF NOT EXISTS journey_id UUID,
    ADD COLUMN IF NOT EXISTS branch_id INTEGER,
    ADD COLUMN IF NOT EXISTS emission_point_id INTEGER;

  SELECT data_type
    INTO user_id_type
  FROM information_schema.columns
  WHERE table_schema = '{SCHEMA}'
    AND table_name = 'cash_register_openings'
    AND column_name = 'user_id';

  IF user_id_type IS NULL THEN
    RAISE EXCEPTION
      'cash_register_openings.user_id is required in schema {SCHEMA}';
  ELSIF user_id_type IN ('character varying', 'character', 'text') THEN
    IF EXISTS (
      SELECT 1
      FROM "{SCHEMA}".cash_register_openings
      WHERE user_id::text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ) THEN
      RAISE EXCEPTION
        'cash_register_openings.user_id contains non-UUID values in schema {SCHEMA}; no rows were changed';
    END IF;

    ALTER TABLE "{SCHEMA}".cash_register_openings
      ALTER COLUMN user_id TYPE UUID
      USING BTRIM(user_id::text)::UUID;
  ELSIF user_id_type <> 'uuid' THEN
    RAISE EXCEPTION
      'Unsupported cash_register_openings.user_id type % in schema {SCHEMA}',
      user_id_type;
  END IF;

  WITH session_matches AS (
    SELECT
      o.id AS opening_id,
      s.journey_id,
      s.branch_id,
      s.emission_point_id,
      COUNT(*) OVER (PARTITION BY o.id) AS match_count
    FROM "{SCHEMA}".cash_register_openings o
    JOIN "{SCHEMA}".cash_register_sessions s
      ON s.opened_by = o.user_id
     AND (s.opened_at AT TIME ZONE 'America/Guayaquil')::date = o.date
    WHERE o.journey_id IS NULL
       OR o.branch_id IS NULL
       OR o.emission_point_id IS NULL
  )
  UPDATE "{SCHEMA}".cash_register_openings o
  SET journey_id = COALESCE(o.journey_id, matches.journey_id),
      branch_id = COALESCE(o.branch_id, matches.branch_id),
      emission_point_id = COALESCE(o.emission_point_id, matches.emission_point_id)
  FROM session_matches matches
  WHERE matches.opening_id = o.id
    AND matches.match_count = 1;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_openings_journey_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_openings')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_openings
      ADD CONSTRAINT cash_register_openings_journey_id_fkey
      FOREIGN KEY (journey_id)
      REFERENCES "{SCHEMA}".cash_register_journals(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_openings_branch_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_openings')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_openings
      ADD CONSTRAINT cash_register_openings_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_openings_emission_point_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_openings')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_openings
      ADD CONSTRAINT cash_register_openings_emission_point_id_fkey
      FOREIGN KEY (emission_point_id)
      REFERENCES "{SCHEMA}".emission_points(id)
      ON DELETE SET NULL;
  END IF;
END
$migration$;
