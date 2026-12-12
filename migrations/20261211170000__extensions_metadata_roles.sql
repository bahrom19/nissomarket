CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_owner') THEN
    CREATE ROLE nissomarket_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_migrator') THEN
    CREATE ROLE nissomarket_migrator NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_app') THEN
    CREATE ROLE nissomarket_app NOLOGIN;
  END IF;
END
$$;

-- The migrator may SET ROLE to the schema owner; it does not inherit by default.
GRANT nissomarket_owner TO nissomarket_migrator WITH INHERIT FALSE, SET TRUE;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  name text NOT NULL,
  checksum_sha256 char(64) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  applied_by text NOT NULL DEFAULT session_user,
  execution_ms integer,
  success boolean NOT NULL DEFAULT true
);

ALTER TABLE public.schema_migrations OWNER TO nissomarket_owner;
ALTER SCHEMA public OWNER TO nissomarket_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO nissomarket_migrator, nissomarket_app;
