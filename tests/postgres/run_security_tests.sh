#!/usr/bin/env bash
set -uo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
ACTOR='00000000-0000-0000-0000-00000000a001'
STORE='00000000-0000-0000-0000-000000000001'
PASS=0; FAIL=0
"${PSQL[@]}" -c "INSERT INTO public.payments (id,store_id,order_id,method,status,amount_minor,currency) VALUES ('00000000-0000-0000-0000-00000000e003','$STORE','00000000-0000-0000-0000-00000000d001','qr','paid',100000,'KZT') ON CONFLICT (id) DO NOTHING;" >/dev/null
check() { local name="$1" status="$2"; if [ "$status" = "0" ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name"; FAIL=$((FAIL+1)); fi; }
expect_error() {
  local name="$1" sql="$2" pattern="$3" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q "$pattern"; then check "$name" 0; else echo "FAIL $name (rc=$rc)"; printf '%s\n' "$out" | tail -3; FAIL=$((FAIL+1)); fi
}
expect_ok() {
  local name="$1" sql="$2" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -eq 0 ]; then check "$name" 0; else echo "FAIL $name"; printf '%s\n' "$out" | tail -3; FAIL=$((FAIL+1)); fi
}
query_eq() {
  local name="$1" sql="$2" expected="$3" got
  got=$("${PSQL[@]}" -Atc "$sql" 2>/dev/null | tail -1)
  if [ "$got" = "$expected" ]; then check "$name" 0; else echo "FAIL $name expected=$expected got=$got"; FAIL=$((FAIL+1)); fi
}

echo '== roles / privileges =='
expect_error 'app cannot update orders directly' "SET SESSION AUTHORIZATION nissomarket_app; UPDATE public.orders SET status='completed' WHERE id='00000000-0000-0000-0000-00000000d001';" 'permission denied'
expect_error 'app cannot update order_items directly' "SET SESSION AUTHORIZATION nissomarket_app; UPDATE public.order_items SET quantity=2 WHERE id='00000000-0000-0000-0000-00000000d002';" 'permission denied'
expect_error 'app cannot delete order_items' "SET SESSION AUTHORIZATION nissomarket_app; DELETE FROM public.order_items WHERE id='00000000-0000-0000-0000-00000000d002';" 'permission denied'
expect_error 'app cannot read schema_migrations' "SET SESSION AUTHORIZATION nissomarket_app; SELECT count(*) FROM public.schema_migrations;" 'permission denied'
expect_error 'app cannot insert orders directly' "SET SESSION AUTHORIZATION nissomarket_app; INSERT INTO public.orders(store_id,order_number,customer_id,status,payment_status,fulfillment_type,locale,currency,subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,customer_name,customer_phone,idempotency_key) VALUES ('$STORE','FORGED-ORDER','00000000-0000-0000-0000-00000000b001','pending','unpaid','pickup','ru','KZT',0,0,0,0,0,'x','+77000000001','forged-order');" 'permission denied'
expect_error 'app cannot insert order_items directly' "SET SESSION AUTHORIZATION nissomarket_app; INSERT INTO public.order_items(store_id,order_id,line_no,product_id,variant_id,sku,name_ru,quantity,unit_price_minor,line_subtotal_minor,line_discount_minor,line_total_minor) VALUES ('$STORE','00000000-0000-0000-0000-00000000d001',99,'00000000-0000-0000-0000-00000000c001','00000000-0000-0000-0000-00000000c002','NS-FOUNDATION-1','x',1,0,0,0,0);" 'permission denied'
expect_error 'app cannot insert inventory movements directly' "SET SESSION AUTHORIZATION nissomarket_app; INSERT INTO public.inventory_movements(store_id,variant_id,movement_type,on_hand_delta) VALUES ('$STORE','00000000-0000-0000-0000-00000000c002','receipt',1);" 'permission denied'
expect_error 'app cannot insert refunds directly' "SET SESSION AUTHORIZATION nissomarket_app; INSERT INTO public.refunds(store_id,order_id,payment_id,amount_minor,currency,reason,status,idempotency_key) VALUES ('$STORE','00000000-0000-0000-0000-00000000d001','00000000-0000-0000-0000-00000000e007',1000,'KZT','x','requested','direct-refund');" 'permission denied'
expect_error 'owner cannot update order_items' "UPDATE public.order_items SET quantity=2 WHERE id='00000000-0000-0000-0000-00000000d002';" 'append-only table: order_items'
expect_error 'owner cannot mutate order snapshot' "UPDATE public.orders SET customer_name='Changed' WHERE id='00000000-0000-0000-0000-00000000d001';" 'IMMUTABLE_ORDER_SNAPSHOT'
expect_error 'owner cannot delete orders' "DELETE FROM public.orders WHERE id='00000000-0000-0000-0000-00000000d001';" 'append-only table: orders'

echo '== status transitions =='
expect_ok 'valid order transition pending->confirmed' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_order('00000000-0000-0000-0000-00000000d001','confirmed','$ACTOR','ok','s1');"
expect_error 'invalid order transition confirmed->completed' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_order('00000000-0000-0000-0000-00000000d001','completed','$ACTOR','bad','s2');" 'INVALID_TRANSITION'
expect_error 'invalid payment transition paid->failed' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_payment('00000000-0000-0000-0000-00000000e001','failed','$ACTOR','bad','s3');" 'INVALID_TRANSITION'
expect_ok 'valid reservation active->consumed' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_reservation('00000000-0000-0000-0000-00000000f001','consumed','$ACTOR','ok','s4');"
expect_error 'terminal reservation cannot be released' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_reservation('00000000-0000-0000-0000-00000000f001','released','$ACTOR','bad','s5');" 'INVALID_TRANSITION'

echo '== refund accounting =='
RID=$("${PSQL[@]}" -Atc "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_request_refund('00000000-0000-0000-0000-00000000e007',50000,'security refund','security-refund-1','$ACTOR','r1');" | tail -1)
query_eq 'requested reserves 50k' "SELECT remaining_minor FROM public.app_refundable_balance('00000000-0000-0000-0000-00000000e007')" '50000'
expect_error 'requested cannot jump to succeeded' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$RID','succeeded','$ACTOR','bad','r2');" 'INVALID_TRANSITION'
expect_error 'owner direct over-refund is blocked' "INSERT INTO public.refunds(store_id,order_id,payment_id,amount_minor,currency,reason,status,idempotency_key) VALUES ('$STORE','00000000-0000-0000-0000-00000000d001','00000000-0000-0000-0000-00000000e007',120000,'KZT','over','requested','over-direct');" 'REFUND_EXCEEDS_PAYMENT'

echo '== release paths =='
CANCEL_ID=$("${PSQL[@]}" -Atc "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_request_refund('00000000-0000-0000-0000-00000000e001',60000,'cancel','security-cancel','$ACTOR','c1');" | tail -1)
expect_ok 'cancel requested refund' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$CANCEL_ID','cancelled','$ACTOR','cancel','c2');"
query_eq 'cancel restores full balance' "SELECT remaining_minor FROM public.app_refundable_balance('00000000-0000-0000-0000-00000000e001')" '100000'
FAIL_ID=$("${PSQL[@]}" -Atc "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_request_refund('00000000-0000-0000-0000-00000000e003',60000,'fail','security-fail','$ACTOR','f1');" | tail -1)
expect_ok 'approve failed-path refund' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$FAIL_ID','approved','$ACTOR','ok','f2');"
expect_ok 'process failed-path refund' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$FAIL_ID','processing','$ACTOR','ok','f3');"
expect_ok 'fail processing refund' "SET SESSION AUTHORIZATION nissomarket_owner; SELECT app_transition_refund('$FAIL_ID','failed','$ACTOR','provider failed','f4');"
query_eq 'failed refund releases balance' "SELECT remaining_minor FROM public.app_refundable_balance('00000000-0000-0000-0000-00000000e003')" '100000'

echo '== idempotency =='
HASH1=$(printf 'canonical-payload' | shasum -a 256 | awk '{print $1}')
HASH2=$(printf 'different-payload' | shasum -a 256 | awk '{print $1}')
IDEM_KEY="idem-security-$(date +%s)-$$"
expect_ok 'idempotency begin' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_idempotency_begin('$STORE','checkout','$IDEM_KEY','$HASH1');"
expect_ok 'idempotency complete' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_idempotency_complete('$STORE','checkout','$IDEM_KEY',true,201,'{\"ok\":true}'::jsonb);"
query_eq 'same key replay' "SET SESSION AUTHORIZATION nissomarket_app; SELECT (app_idempotency_begin('$STORE','checkout','$IDEM_KEY','$HASH1')).replay::text;" 'true'
expect_error 'different payload conflicts' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_idempotency_begin('$STORE','checkout','$IDEM_KEY','$HASH2');" 'IDEMPOTENCY_CONFLICT'
"${PSQL[@]}" -c "INSERT INTO public.idempotency_keys(store_id,scope,key,request_hash,state,expires_at,completed_at) VALUES ('$STORE','checkout','expired-idem-$IDEM_KEY','$HASH1','completed',now()-interval '1 day',now()-interval '1 day');" >/dev/null
expect_ok 'idempotency cleanup' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_cleanup_idempotency();"
query_eq 'expired key removed' "SELECT count(*) FROM public.idempotency_keys WHERE key='expired-idem-$IDEM_KEY'" '0'

echo "RESULT PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
