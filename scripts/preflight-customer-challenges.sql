-- Preflight before applying the unique active-challenge index.
-- Run on the target database BEFORE the migration that creates
-- customer_challenges_one_active. This script performs no writes.

SELECT
  phone,
  purpose,
  count(*) AS active_challenges
FROM public.customer_verification_challenges
WHERE consumed_at IS NULL
GROUP BY phone, purpose
HAVING count(*) > 1;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.customer_verification_challenges
     WHERE consumed_at IS NULL
     GROUP BY phone, purpose
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_CHALLENGE_ACTIVE_DUPLICATES';
  END IF;
END $$;
