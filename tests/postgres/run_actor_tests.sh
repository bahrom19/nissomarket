#!/usr/bin/env bash
set -uo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
SUPER='00000000-0000-0000-0000-00000000a001'
REGULAR='00000000-0000-0000-0000-00000000a002'
PASS=0; FAIL=0
expect_error() {
  local name="$1" sql="$2" pattern="$3" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -qE "$pattern"; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name (rc=$rc)"; printf '%s\n' "$out" | tail -2; FAIL=$((FAIL+1)); fi
}
expect_rejected_impersonation() {
  local name="$1" sql="$2" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -ne 0 ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name: impersonation succeeded"; printf '%s\n' "$out" | tail -3; FAIL=$((FAIL+1)); fi
}
query_eq() {
  local name="$1" sql="$2" expected="$3" got
  got=$("${PSQL[@]}" -Atc "$sql" 2>/dev/null | tail -1)
  if [ "$got" = "$expected" ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name expected=$expected got=$got"; FAIL=$((FAIL+1)); fi
}

echo '== role isolation =='
expect_error 'app cannot SET ROLE owner' "SET SESSION AUTHORIZATION nissomarket_app; SET ROLE nissomarket_owner;" 'permission denied|must be member'
expect_error 'app cannot SET ROLE migrator' "SET SESSION AUTHORIZATION nissomarket_app; SET ROLE nissomarket_migrator;" 'permission denied|must be member'
query_eq 'app is not owner member' "SET SESSION AUTHORIZATION nissomarket_app; SELECT pg_has_role('nissomarket_app','nissomarket_owner','member')::text;" 'false'
query_eq 'app is not migrator member' "SET SESSION AUTHORIZATION nissomarket_app; SELECT pg_has_role('nissomarket_app','nissomarket_migrator','member')::text;" 'false'
expect_error 'app cannot call transition context directly' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_set_transition_context('$REGULAR','forged','req');" 'permission denied'
expect_error 'app cannot insert audit rows directly' "SET SESSION AUTHORIZATION nissomarket_app; INSERT INTO audit_logs(store_id,action,entity_type,entity_id) VALUES ('00000000-0000-0000-0000-000000000001','forged','x','x');" 'permission denied'

echo '== actor impersonation =='
expect_error 'regular actor without permission is rejected' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_transition_order('00000000-0000-0000-0000-00000000d003','confirmed','$REGULAR','app call','actor-1');" 'FORBIDDEN'
expect_rejected_impersonation 'app cannot transition order as superadmin' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_transition_order('00000000-0000-0000-0000-00000000d003','confirmed','$SUPER','app call','actor-2');"
expect_rejected_impersonation 'app cannot request refund as superadmin' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_request_refund('00000000-0000-0000-0000-00000000e008',50000,'app forged','actor-refund-1','$SUPER','actor-3');"
query_eq 'no audit rows attributed to forged superadmin' "SELECT count(*) FROM audit_logs WHERE actor_user_id='$SUPER' AND request_id='actor-2';" '0'
query_eq 'no refund rows attributed to forged request key' "SELECT count(*) FROM refunds WHERE idempotency_key='actor-refund-1';" '0'

echo "RESULT PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
