#!/usr/bin/env bash
set -uo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
SUPER='00000000-0000-0000-0000-00000000a001'
PASS=0; FAIL=0
expect_error() {
  local name="$1" sql="$2" pattern="$3" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -qE "$pattern"; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name (rc=$rc)"; printf '%s\n' "$out" | tail -3; FAIL=$((FAIL+1)); fi
}
query_eq() {
  local name="$1" sql="$2" expected="$3" got
  got=$("${PSQL[@]}" -Atc "$sql" 2>/dev/null | tail -1)
  if [ "$got" = "$expected" ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name expected=$expected got=$got"; FAIL=$((FAIL+1)); fi
}

echo '== legacy p_actor entry points are closed =='
expect_error 'app cannot SET ROLE owner' "SET SESSION AUTHORIZATION nissomarket_app; SET ROLE nissomarket_owner;" 'permission denied|must be member'
expect_error 'app cannot SET ROLE migrator' "SET SESSION AUTHORIZATION nissomarket_app; SET ROLE nissomarket_migrator;" 'permission denied|must be member'
expect_error 'app cannot call transition context directly' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_set_transition_context('$SUPER','forged','req');" 'permission denied'
expect_error 'app cannot insert audit rows directly' "SET SESSION AUTHORIZATION nissomarket_app; INSERT INTO audit_logs(store_id,action,entity_type,entity_id) VALUES ('00000000-0000-0000-0000-000000000001','forged','x','x');" 'permission denied'
expect_error 'app cannot use legacy order transition with superadmin UUID' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_transition_order('00000000-0000-0000-0000-00000000d001','confirmed','$SUPER','forged','actor-old-1');" 'permission denied'
expect_error 'app cannot use legacy refund request with superadmin UUID' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_request_refund('00000000-0000-0000-0000-00000000e001',50000,'forged','actor-old-ref','$SUPER','actor-old-2');" 'permission denied'
expect_error 'app cannot use legacy refund transition' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_transition_refund('00000000-0000-0000-0000-00000000a101','approved','$SUPER','forged','actor-old-3');" 'permission denied'
expect_error 'app cannot read auth keys' "SET SESSION AUTHORIZATION nissomarket_app; SELECT count(*) FROM auth_keys;" 'permission denied'
query_eq 'no audit row for legacy forged request' "SELECT count(*) FROM audit_logs WHERE request_id='actor-old-1';" '0'
query_eq 'no refund row for legacy forged request' "SELECT count(*) FROM refunds WHERE idempotency_key='actor-old-ref';" '0'

echo "RESULT PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
