ALTER TABLE public.carts ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.public_rate_limits (
  bucket_key text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  counter integer NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT public_rate_counter_nonnegative CHECK (counter >= 0)
);
CREATE INDEX IF NOT EXISTS public_rate_limits_expires_idx ON public.public_rate_limits (expires_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.public_rate_limits TO nissomarket_catalog;
  END IF;
END $$;
