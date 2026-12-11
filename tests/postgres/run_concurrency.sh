#!/usr/bin/env bash
set -euo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
ACTOR='00000000-0000-0000-0000-00000000a001'
STORE='00000000-0000-0000-0000-000000000001'

echo '== concurrent refund requests: 2 x 60k on 100k payment (e005) =='
"${PSQL[@]}" -c "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_request_refund('00000000-0000-0000-0000-00000000e005',60000,'race A','race-e5-a','$ACTOR','race-e5-a'); RESET SESSION AUTHORIZATION;" > /tmp/foundation-request-a.log 2>&1 & p1=$!
sleep 0.4
"${PSQL[@]}" -c "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_request_refund('00000000-0000-0000-0000-00000000e005',60000,'race B','race-e5-b','$ACTOR','race-e5-b'); RESET SESSION AUTHORIZATION;" > /tmp/foundation-request-b.log 2>&1 & p2=$!
set +e; wait "$p1"; e1=$?; wait "$p2"; e2=$?; set -e
echo "request A exit=$e1"; cat /tmp/foundation-request-a.log
echo "request B exit=$e2"; cat /tmp/foundation-request-b.log
"${PSQL[@]}" -c "SELECT count(*) AS refunds, COALESCE(sum(amount_minor),0) AS reserved FROM public.refunds WHERE payment_id='00000000-0000-0000-0000-00000000e005' AND status IN ('requested','approved','processing','succeeded');"

echo '== concurrent approval of one refund (e006) =='
"${PSQL[@]}" -c "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_request_refund('00000000-0000-0000-0000-00000000e006',50000,'approval fixture','race-e6-request','$ACTOR','e6-request'); RESET SESSION AUTHORIZATION;" >/tmp/foundation-approval-create.log 2>&1
RID="$("${PSQL[@]}" -Atc "SELECT id FROM public.refunds WHERE payment_id='00000000-0000-0000-0000-00000000e006' AND idempotency_key='race-e6-request';")"
echo "refund=$RID"
"${PSQL[@]}" -c "BEGIN; SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$RID','approved','$ACTOR','A','e6-a'); SELECT pg_sleep(2); COMMIT;" >/tmp/foundation-approval-a.log 2>&1 & p1=$!
sleep 0.4
"${PSQL[@]}" -c "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$RID','approved','$ACTOR','B','e6-b'); RESET SESSION AUTHORIZATION;" >/tmp/foundation-approval-b.log 2>&1 & p2=$!
set +e; wait "$p1"; e1=$?; wait "$p2"; e2=$?; set -e
echo "approval A exit=$e1"; cat /tmp/foundation-approval-a.log
echo "approval B exit=$e2"; cat /tmp/foundation-approval-b.log
"${PSQL[@]}" -c "SELECT status, (SELECT count(*) FROM public.refund_status_history h WHERE h.refund_id=r.id) AS history_rows FROM public.refunds r WHERE id='$RID';"

echo '== concurrent same idempotency key =='
KEY='idem-race-key-1'; HASH="$(printf 'canonical-payload' | shasum -a 256 | awk '{print $1}')"
"${PSQL[@]}" -c "BEGIN; SET SESSION AUTHORIZATION nissomarket_app; SELECT app_idempotency_begin('$STORE','checkout','$KEY','$HASH'); SELECT pg_sleep(2); SELECT app_idempotency_complete('$STORE','checkout','$KEY',true,201,'{\"order\":\"one\"}'::jsonb); COMMIT;" >/tmp/foundation-idem-a.log 2>&1 & p1=$!
sleep 0.4
"${PSQL[@]}" -c "BEGIN; SET SESSION AUTHORIZATION nissomarket_app; SELECT app_idempotency_begin('$STORE','checkout','$KEY','$HASH'); COMMIT;" >/tmp/foundation-idem-b.log 2>&1 & p2=$!
set +e; wait "$p1"; e1=$?; wait "$p2"; e2=$?; set -e
echo "idempotency A exit=$e1"; cat /tmp/foundation-idem-a.log
echo "idempotency B exit=$e2"; cat /tmp/foundation-idem-b.log
"${PSQL[@]}" -c "SELECT state, response_status, response_body FROM public.idempotency_keys WHERE store_id='$STORE' AND key='$KEY';"
