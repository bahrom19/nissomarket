CREATE TABLE IF NOT EXISTS validation_test_results (
  id bigserial PRIMARY KEY,
  test_name text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('PASS','FAIL','BLOCKED')),
  expected text,
  actual text,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION validation_negative(p_name text, p_sql text, p_expected text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_state text;
BEGIN
  BEGIN
    EXECUTE p_sql;
    INSERT INTO validation_test_results (test_name, status, expected, actual, detail)
    VALUES (p_name, 'FAIL', p_expected, 'NO_ERROR', 'statement unexpectedly succeeded')
    ON CONFLICT (test_name) DO UPDATE
      SET status='FAIL', expected=EXCLUDED.expected, actual=EXCLUDED.actual, detail=EXCLUDED.detail, created_at=now();
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
    INSERT INTO validation_test_results (test_name, status, expected, actual, detail)
    VALUES (
      p_name,
      CASE WHEN v_state = p_expected THEN 'PASS' ELSE 'FAIL' END,
      p_expected, v_state, SQLERRM
    )
    ON CONFLICT (test_name) DO UPDATE
      SET status=CASE WHEN EXCLUDED.actual = EXCLUDED.expected THEN 'PASS' ELSE 'FAIL' END,
          expected=EXCLUDED.expected, actual=EXCLUDED.actual, detail=EXCLUDED.detail, created_at=now();
  END;
END;
$$;

CREATE OR REPLACE FUNCTION validation_positive(p_name text, p_sql text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    INSERT INTO validation_test_results (test_name, status, expected, actual, detail)
    VALUES (p_name, 'PASS', 'SUCCESS', 'SUCCESS', NULL)
    ON CONFLICT (test_name) DO UPDATE
      SET status='PASS', expected='SUCCESS', actual='SUCCESS', detail=NULL, created_at=now();
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO validation_test_results (test_name, status, expected, actual, detail)
    VALUES (p_name, 'FAIL', 'SUCCESS', SQLSTATE, SQLERRM)
    ON CONFLICT (test_name) DO UPDATE
      SET status='FAIL', expected='SUCCESS', actual=EXCLUDED.actual, detail=EXCLUDED.detail, created_at=now();
  END;
END;
$$;
