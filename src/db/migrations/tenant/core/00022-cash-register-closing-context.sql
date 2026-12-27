DO $migration$
DECLARE
  closing_user_id_type TEXT;
BEGIN
  IF to_regclass('"{SCHEMA}".cash_register_closing') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_sessions') IS NULL
     OR to_regclass('"{SCHEMA}".cash_register_journals') IS NULL
     OR to_regclass('"{SCHEMA}".branches') IS NULL
     OR to_regclass('"{SCHEMA}".emission_points') IS NULL THEN
    RAISE EXCEPTION
      'Cash register context migration requires closing, session, journal, branch, and emission point tables in schema {SCHEMA}';
  END IF;

  ALTER TABLE "{SCHEMA}".cash_register_sessions
    ADD COLUMN IF NOT EXISTS journey_id UUID;

  ALTER TABLE "{SCHEMA}".cash_register_closing
    ADD COLUMN IF NOT EXISTS journey_id UUID,
    ADD COLUMN IF NOT EXISTS branch_id INTEGER,
    ADD COLUMN IF NOT EXISTS emission_point_id INTEGER,
    ADD COLUMN IF NOT EXISTS closing_user_id_legacy TEXT;

  SELECT data_type
    INTO closing_user_id_type
  FROM information_schema.columns
  WHERE table_schema = '{SCHEMA}'
    AND table_name = 'cash_register_closing'
    AND column_name = 'closing_user_id';

  IF closing_user_id_type IS NULL THEN
    RAISE EXCEPTION
      'cash_register_closing.closing_user_id is required in schema {SCHEMA}';
  ELSIF closing_user_id_type IN ('character varying', 'character', 'text') THEN
    IF EXISTS (
      SELECT 1
      FROM "{SCHEMA}".cash_register_closing
      WHERE BTRIM(closing_user_id::text) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ) THEN
      UPDATE "{SCHEMA}".cash_register_closing
      SET closing_user_id_legacy = closing_user_id::text
      WHERE BTRIM(closing_user_id::text) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND closing_user_id_legacy IS NULL;

      ALTER TABLE "{SCHEMA}".cash_register_closing
        ALTER COLUMN closing_user_id DROP NOT NULL;
    END IF;

    ALTER TABLE "{SCHEMA}".cash_register_closing
      ALTER COLUMN closing_user_id TYPE UUID
      USING CASE
        WHEN BTRIM(closing_user_id::text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          THEN BTRIM(closing_user_id::text)::UUID
        ELSE NULL
      END;
  ELSIF closing_user_id_type <> 'uuid' THEN
    RAISE EXCEPTION
      'Unsupported closing_user_id type % in schema {SCHEMA}',
      closing_user_id_type;
  END IF;

  WITH session_matches AS (
    SELECT
      c.id AS closing_id,
      s.journey_id,
      s.branch_id,
      s.emission_point_id,
      COUNT(*) OVER (PARTITION BY c.id) AS match_count
    FROM "{SCHEMA}".cash_register_closing c
    JOIN "{SCHEMA}".cash_register_sessions s
      ON s.opened_by = c.closing_user_id
     AND s.status = 'closed'
     AND (
       COALESCE(s.closed_at, s.opened_at)
       AT TIME ZONE 'America/Guayaquil'
     )::date = c.closing_date
    WHERE c.branch_id IS NULL
       OR c.emission_point_id IS NULL
       OR c.journey_id IS NULL
  )
  UPDATE "{SCHEMA}".cash_register_closing c
  SET journey_id = COALESCE(c.journey_id, matches.journey_id),
      branch_id = COALESCE(c.branch_id, matches.branch_id),
      emission_point_id = COALESCE(c.emission_point_id, matches.emission_point_id)
  FROM session_matches matches
  WHERE matches.closing_id = c.id
    AND matches.match_count = 1;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_sessions_journey_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_sessions')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_sessions
      ADD CONSTRAINT cash_register_sessions_journey_id_fkey
      FOREIGN KEY (journey_id)
      REFERENCES "{SCHEMA}".cash_register_journals(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_closing_journey_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_closing')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_closing
      ADD CONSTRAINT cash_register_closing_journey_id_fkey
      FOREIGN KEY (journey_id)
      REFERENCES "{SCHEMA}".cash_register_journals(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_closing_branch_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_closing')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_closing
      ADD CONSTRAINT cash_register_closing_branch_id_fkey
      FOREIGN KEY (branch_id)
      REFERENCES "{SCHEMA}".branches(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cash_register_closing_emission_point_id_fkey'
      AND conrelid = to_regclass('"{SCHEMA}".cash_register_closing')
  ) THEN
    ALTER TABLE "{SCHEMA}".cash_register_closing
      ADD CONSTRAINT cash_register_closing_emission_point_id_fkey
      FOREIGN KEY (emission_point_id)
      REFERENCES "{SCHEMA}".emission_points(id)
      ON DELETE SET NULL;
  END IF;
END
$migration$;
