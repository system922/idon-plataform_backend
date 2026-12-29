DO $migration$
BEGIN
  IF to_regclass('"{SCHEMA}".cash_register_openings') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_closing') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_sessions') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_journal_participants') IS NULL THEN
    RAISE EXCEPTION
      'Cash session migration requires openings, closings, sessions, and journal participants in schema {SCHEMA}';
  END IF;

  ALTER TABLE "{SCHEMA}".cash_register_openings
    ADD COLUMN IF NOT EXISTS session_id UUID;

  ALTER TABLE "{SCHEMA}".cash_register_closing
    ADD COLUMN IF NOT EXISTS session_id UUID;

  ALTER TABLE "{SCHEMA}".cash_register_openings
    DROP CONSTRAINT IF EXISTS uq_opening_date_user;

  WITH opening_matches AS (
    SELECT
      o.id AS opening_id,
      s.id AS session_id,
      COUNT(*) OVER (PARTITION BY o.id) AS match_count,
      COUNT(*) OVER (PARTITION BY s.id) AS session_match_count
    FROM "{SCHEMA}".cash_register_openings o
    JOIN "{SCHEMA}".cash_register_sessions s
      ON s.opened_by = o.user_id
     AND s.branch_id = o.branch_id
     AND s.emission_point_id = o.emission_point_id
     AND (s.opened_at AT TIME ZONE 'America/Guayaquil')::date = o.date
     AND ABS(EXTRACT(EPOCH FROM (o.created_at - s.opened_at::timestamp))) <= 1
     AND (o.journey_id IS NULL OR s.journey_id = o.journey_id)
    WHERE o.session_id IS NULL
  )
  UPDATE "{SCHEMA}".cash_register_openings o
  SET session_id = matches.session_id
  FROM opening_matches matches
  WHERE matches.opening_id = o.id
    AND matches.match_count = 1
    AND matches.session_match_count = 1;

  WITH closing_matches AS (
    SELECT
      c.id AS closing_id,
      s.id AS session_id,
      COUNT(*) OVER (PARTITION BY c.id) AS match_count,
      COUNT(*) OVER (PARTITION BY s.id) AS session_match_count
    FROM "{SCHEMA}".cash_register_closing c
    JOIN "{SCHEMA}".cash_register_sessions s
      ON s.opened_by::text = c.closing_user_id::text
     AND s.branch_id = c.branch_id
     AND s.emission_point_id = c.emission_point_id
     AND s.closed_at IS NOT NULL
     AND ABS(EXTRACT(EPOCH FROM (c.created_at - s.closed_at::timestamp))) <= 1
    WHERE c.session_id IS NULL
  )
  UPDATE "{SCHEMA}".cash_register_closing c
  SET session_id = matches.session_id
  FROM closing_matches matches
  WHERE matches.closing_id = c.id
    AND matches.match_count = 1
    AND matches.session_match_count = 1
    AND c.session_id IS NULL;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_openings_session_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_openings')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_openings
      ADD CONSTRAINT cash_register_openings_session_id_fkey
      FOREIGN KEY (session_id)
      REFERENCES "{SCHEMA}".cash_register_sessions(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_closing_session_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_closing')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_closing
      ADD CONSTRAINT cash_register_closing_session_id_fkey
      FOREIGN KEY (session_id)
      REFERENCES "{SCHEMA}".cash_register_sessions(id)
      ON DELETE SET NULL;
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS cash_register_openings_session_id_uq
    ON "{SCHEMA}".cash_register_openings (session_id)
    WHERE session_id IS NOT NULL;

  CREATE UNIQUE INDEX IF NOT EXISTS cash_register_closing_session_id_uq
    ON "{SCHEMA}".cash_register_closing (session_id)
    WHERE session_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS cash_register_openings_branch_point_date_idx
    ON "{SCHEMA}".cash_register_openings (branch_id, emission_point_id, date DESC);
END
$migration$;
