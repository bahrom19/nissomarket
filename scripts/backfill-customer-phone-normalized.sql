-- Nissomarket 2.0 — Phase 23.1.5B
-- Full customer phone-normalized backfill.
--
-- Run only against an approved database after review.
-- This changes customers.phone_normalized and customers.phone_normalized_state,
-- never customers.phone. It creates no unique normalized index and merges no rows.
-- The helper function is session-local (pg_temp); it is not a persistent DB object.

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.customer_phone_normalization(p_phone text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_raw text := coalesce(p_phone, '');
  v_s text;
  v_has_plus boolean;
  v_depth integer := 0;
  v_ch text;
  v_digits text;
  v_national text;
  v_prefix text;
  v_i integer;
BEGIN
  v_s := replace(v_raw, chr(65279), ' ');
  v_s := regexp_replace(v_s, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  IF v_s = '' THEN
    RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
  END IF;

  v_has_plus := left(v_s, 1) = '+';
  IF v_has_plus THEN
    v_s := substring(v_s from 2);
  END IF;

  IF position('+' in v_s) > 0 THEN
    RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
  END IF;

  -- The application treats U+2010..U+2015 as separators.
  v_s := replace(v_s, chr(8208), '-');
  v_s := replace(v_s, chr(8209), '-');
  v_s := replace(v_s, chr(8210), '-');
  v_s := replace(v_s, chr(8211), '-');
  v_s := replace(v_s, chr(8212), '-');
  v_s := replace(v_s, chr(8213), '-');

  FOR v_i IN 1..length(v_s) LOOP
    v_ch := substr(v_s, v_i, 1);
    IF v_ch = '(' THEN
      v_depth := v_depth + 1;
    ELSIF v_ch = ')' THEN
      v_depth := v_depth - 1;
      IF v_depth < 0 THEN
        RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
      END IF;
    ELSIF v_ch ~ '^[0-9[:space:]-]$' THEN
      NULL;
    ELSE
      RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
    END IF;
  END LOOP;
  IF v_depth <> 0 THEN
    RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
  END IF;

  v_digits := regexp_replace(v_s, '[^0-9]', '', 'g');

  IF v_has_plus THEN
    IF length(v_digits) = 11 AND left(v_digits, 1) = '7' THEN
      v_national := substring(v_digits from 2);
    ELSE
      RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
    END IF;
  ELSIF length(v_digits) = 10 THEN
    v_national := v_digits;
  ELSIF length(v_digits) = 11 AND left(v_digits, 1) IN ('7', '8') THEN
    v_national := substring(v_digits from 2);
  ELSE
    RETURN jsonb_build_object('state', 'invalid', 'normalized', NULL);
  END IF;

  v_prefix := left(v_national, 3);
  IF v_national ~ '^7[0-9]{9}$' AND v_prefix IN (
    '700','701','702','705','706','707','708','747','771','775','776','777','778'
  ) THEN
    RETURN jsonb_build_object('state', 'supported', 'normalized', '+7' || v_national);
  END IF;

  -- Structurally parseable but not an active KZ mobile subscriber number:
  -- fixed, other service, shared, Russian, reserve, 0XX/6XX, unassigned 7XX.
  RETURN jsonb_build_object('state', 'unsupported', 'normalized', NULL);
END;
$$;

UPDATE public.customers c
   SET phone_normalized = n.result ->> 'normalized',
       phone_normalized_state = n.result ->> 'state'
  FROM (
    SELECT id, pg_temp.customer_phone_normalization(phone) AS result
      FROM public.customers
  ) n
 WHERE n.id = c.id;

COMMIT;

-- Aggregate-only readiness report. No raw phone values are returned.
SELECT
  count(*) FILTER (WHERE phone_normalized_state = 'pending') AS pending,
  count(*) FILTER (WHERE phone_normalized_state = 'supported') AS supported,
  count(*) FILTER (WHERE phone_normalized_state = 'unsupported') AS unsupported,
  count(*) FILTER (WHERE phone_normalized_state = 'invalid') AS invalid,
  count(*) AS total_customers
FROM public.customers;

SELECT
  count(*) AS duplicate_groups,
  coalesce(sum(customers), 0) AS customers_in_duplicate_groups,
  coalesce(max(customers), 0) AS max_customers_in_group
FROM (
  SELECT phone_normalized, count(*) AS customers
    FROM public.customers
   WHERE phone_normalized_state = 'supported'
   GROUP BY phone_normalized
  HAVING count(*) > 1
) d;
