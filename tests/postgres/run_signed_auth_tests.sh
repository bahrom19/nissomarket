#!/usr/bin/env bash
set -uo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
STORE='00000000-0000-0000-0000-000000000001'
ACTOR='00000000-0000-0000-0000-00000000a001'
SESSION='00000000-0000-0000-0000-00000000a101'
KEY1='signed-test-key-1'
KEY2='signed-test-key-2'
SECRET1="$(openssl rand -hex 32)"
SECRET2="$(openssl rand -hex 32)"
PASS=0; FAIL=0

sign_ctx() { printf '%s' "$1" | openssl dgst -sha256 -hmac "$2" -binary | od -An -tx1 | tr -d ' \n'; }
make_ctx() {
  local actor="$1" store="$2" session="$3" issued="$4" expires="$5" nonce="$6" request="$7" key="$8"
  printf 'v1|%s|%s|%s|%s|%s|%s|%s|%s' "$key" "$actor" "$store" "$session" "$issued" "$expires" "$nonce" "$request"
}
check() { local name="$1" rc="$2" out="$3"; if [ "$rc" -eq 0 ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name"; printf '%s\n' "$out" | tail -4; FAIL=$((FAIL+1)); fi; }
expect_error() {
  local name="$1" sql="$2" pattern="$3" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -qE "$pattern"; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name (rc=$rc)"; printf '%s\n' "$out" | tail -3; FAIL=$((FAIL+1)); fi
}
expect_ok() {
  local name="$1" sql="$2" out rc
  out=$("${PSQL[@]}" -c "$sql" 2>&1); rc=$?
  if [ "$rc" -eq 0 ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name"; printf '%s\n' "$out" | tail -3; FAIL=$((FAIL+1)); fi
}
query_eq() {
  local name="$1" sql="$2" expected="$3" got
  got=$("${PSQL[@]}" -Atc "$sql" 2>/dev/null | tail -1)
  if [ "$got" = "$expected" ]; then echo "PASS $name"; PASS=$((PASS+1)); else echo "FAIL $name expected=$expected got=$got"; FAIL=$((FAIL+1)); fi
}

# Setup as DBA: local test key + session. Secrets are generated in memory and
# never written to the repository or logs.
"${PSQL[@]}" -c "INSERT INTO public.auth_keys(key_id,secret,valid_from,valid_until,is_active) VALUES ('$KEY1','$SECRET1',now()-interval '1 minute',now()+interval '1 day',true),('$KEY2','$SECRET2',now()-interval '1 minute',now()+interval '1 day',true) ON CONFLICT (key_id) DO UPDATE SET secret=EXCLUDED.secret, valid_from=EXCLUDED.valid_from, valid_until=EXCLUDED.valid_until, is_active=true;" >/dev/null
"${PSQL[@]}" -c "INSERT INTO public.sessions(id,token_hash,user_id,store_id,csrf_secret,expires_at) VALUES ('$SESSION',encode(public.digest('signed-session-token','sha256'),'hex'),'$ACTOR','$STORE',encode(public.digest('signed-csrf','sha256'),'hex'),now()+interval '2 hours') ON CONFLICT (id) DO UPDATE SET revoked_at=NULL, expires_at=now()+interval '2 hours';" >/dev/null

NOW=$(date +%s); EXP=$((NOW+300)); NONCE="nonce-$(openssl rand -hex 8)"; REQ="req-$(openssl rand -hex 8)"
CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "$NONCE" "$REQ" "$KEY1"); SIG=$(sign_ctx "$CTX" "$SECRET1")

echo '== secret / oracle exposure =='
expect_error 'app cannot read HMAC key table' "SET SESSION AUTHORIZATION nissomarket_app; SELECT count(*) FROM public.auth_keys;" 'permission denied'
expect_error 'app cannot read password hashes' "SET SESSION AUTHORIZATION nissomarket_app; SELECT password_hash FROM public.users LIMIT 1;" 'permission denied'
expect_error 'app cannot read sessions' "SET SESSION AUTHORIZATION nissomarket_app; SELECT count(*) FROM public.sessions;" 'permission denied'
expect_error 'app cannot call verifier directly' "SET SESSION AUTHORIZATION nissomarket_app; SELECT * FROM public.auth_verify_context('$CTX','$SIG',true);" 'permission denied'
expect_error 'app cannot call nonce consumer directly' "SET SESSION AUTHORIZATION nissomarket_app; SELECT public.auth_consume_nonce('$SESSION','$NONCE','$REQ');" 'permission denied'
query_eq 'no DB signing oracle exists' "SELECT count(*) FROM pg_proc WHERE proname IN ('auth_sign_context','auth_issue_context','app_sign_context');" '0'

echo '== signed identity enforcement =='
expect_error 'legacy p_actor order function is not app-callable' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_transition_order('00000000-0000-0000-0000-00000000d001','confirmed','$ACTOR','x','legacy-1');" 'permission denied'
expect_error 'forged signature rejected' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_order('$CTX','$(printf '%064d' 0)','00000000-0000-0000-0000-00000000d001','confirmed','x','forged-1');" 'AUTH_SIGNATURE_INVALID'
expect_error 'store substitution rejected' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_order('$(make_ctx "$ACTOR" '00000000-0000-0000-0000-000000000099' "$SESSION" "$NOW" "$EXP" "$NONCE" "$REQ" "$KEY1")','$(sign_ctx "$(make_ctx "$ACTOR" '00000000-0000-0000-0000-000000000099' "$SESSION" "$NOW" "$EXP" "$NONCE" "$REQ" "$KEY1")" "$SECRET1")','00000000-0000-0000-0000-00000000d001','confirmed','x','store-1');" 'AUTH_SESSION_INVALID'
expect_error 'actor substitution rejected' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_order('$(make_ctx '00000000-0000-0000-0000-00000000a002' "$STORE" "$SESSION" "$NOW" "$EXP" "$NONCE" "$REQ" "$KEY1")','$(sign_ctx "$(make_ctx '00000000-0000-0000-0000-00000000a002' "$STORE" "$SESSION" "$NOW" "$EXP" "$NONCE" "$REQ" "$KEY1")" "$SECRET1")','00000000-0000-0000-0000-00000000d001','confirmed','x','actor-1');" 'AUTH_SESSION_INVALID'
expect_ok 'valid signed order transition' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_order('$CTX','$SIG','00000000-0000-0000-0000-00000000d001','confirmed','signed order','signed-req-1');"
query_eq 'history uses signed actor' "SELECT (count(*) >= 1)::text FROM order_status_history WHERE order_id='00000000-0000-0000-0000-00000000d001' AND actor_user_id='$ACTOR';" 'true'
expect_ok 'same signed request replays operation safely' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_order('$CTX','$SIG','00000000-0000-0000-0000-00000000d001','confirmed','signed order','signed-req-1');"
expect_error 'same request id different payload conflicts' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_order('$CTX','$SIG','00000000-0000-0000-0000-00000000d001','cancelled','different','signed-req-1');" 'AUTH_REQUEST_CONFLICT'

echo '== signed refund critical path =='
REF_NONCE="nonce-ref-$(openssl rand -hex 8)"; REF_REQ="req-ref-$(openssl rand -hex 8)"
REF_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "$REF_NONCE" "$REF_REQ" "$KEY1"); REF_SIG=$(sign_ctx "$REF_CTX" "$SECRET1")
RID=$("${PSQL[@]}" -Atc "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_request_refund('$REF_CTX','$REF_SIG','00000000-0000-0000-0000-00000000e002',50000,'signed refund','signed-ref-1');" 2>/dev/null | tail -1)
if [ -n "$RID" ] && [ "$RID" != "SET" ]; then echo "PASS signed refund request"; PASS=$((PASS+1)); else echo "FAIL signed refund request"; FAIL=$((FAIL+1)); fi
query_eq 'refund stores verified signed actor' "SELECT count(*) FROM refunds WHERE id='$RID' AND requested_by='$ACTOR';" '1'
REPLAY_REF=$("${PSQL[@]}" -Atc "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_request_refund('$REF_CTX','$REF_SIG','00000000-0000-0000-0000-00000000e002',50000,'signed refund','signed-ref-1');" 2>/dev/null | tail -1)
if [ "$REPLAY_REF" = "$RID" ]; then echo "PASS signed refund request replay returns same id"; PASS=$((PASS+1)); else echo "FAIL signed refund replay expected=$RID got=$REPLAY_REF"; FAIL=$((FAIL+1)); fi
AP_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "nonce-ap-$(openssl rand -hex 8)" "req-ap-$(openssl rand -hex 8)" "$KEY1")
PR_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "nonce-pr-$(openssl rand -hex 8)" "req-pr-$(openssl rand -hex 8)" "$KEY1")
SU_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "nonce-su-$(openssl rand -hex 8)" "req-su-$(openssl rand -hex 8)" "$KEY1")
expect_ok 'signed refund approve' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_refund('$AP_CTX','$(sign_ctx "$AP_CTX" "$SECRET1")','$RID','approved','ok','signed-ref-a');"
expect_ok 'signed refund process' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_refund('$PR_CTX','$(sign_ctx "$PR_CTX" "$SECRET1")','$RID','processing','ok','signed-ref-p');"
expect_ok 'signed refund succeed' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_refund('$SU_CTX','$(sign_ctx "$SU_CTX" "$SECRET1")','$RID','succeeded','ok','signed-ref-s','provider-signed');"
query_eq 'signed refund payment status' "SELECT status FROM payments WHERE id='00000000-0000-0000-0000-00000000e002';" 'partially_refunded'

echo '== reservation + password storage =='
RES_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "nonce-res-$(openssl rand -hex 8)" "req-res-$(openssl rand -hex 8)" "$KEY1")
expect_ok 'signed reservation transition' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_reservation('$RES_CTX','$(sign_ctx "$RES_CTX" "$SECRET1")','00000000-0000-0000-0000-00000000f001','consumed','ok','signed-res-1');"
expect_error 'legacy p_actor refund function is not app-callable' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_request_refund('00000000-0000-0000-0000-00000000e001',1,'x','legacy-ref','$ACTOR','legacy-ref');" 'permission denied'
expect_error 'non-Argon2 password hash rejected' "INSERT INTO public.users(id,email,full_name,password_hash,status,is_super_admin) VALUES ('00000000-0000-0000-0000-00000000a009','bad@example.invalid','Bad','plaintext-password','active',false);" 'users_password_argon2id'

echo '== expiry / revocation / rotation =='
EXPIRED_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" $((NOW-600)) $((NOW-300)) "nonce-exp-$(openssl rand -hex 8)" "req-exp-$(openssl rand -hex 8)" "$KEY1")
expect_error 'expired signed context rejected' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_payment('$EXPIRED_CTX','$(sign_ctx "$EXPIRED_CTX" "$SECRET1")','00000000-0000-0000-0000-00000000e001','partially_refunded','x','expired-1');" 'AUTH_CONTEXT_EXPIRED'
ROT_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "nonce-rot-$(openssl rand -hex 8)" "req-rot-$(openssl rand -hex 8)" "$KEY2")
expect_ok 'rotated key accepted' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_payment('$ROT_CTX','$(sign_ctx "$ROT_CTX" "$SECRET2")','00000000-0000-0000-0000-00000000e001','partially_refunded','signed payment','signed-pay-1');"
"${PSQL[@]}" -c "UPDATE public.sessions SET revoked_at=now() WHERE id='$SESSION';" >/dev/null
REV_CTX=$(make_ctx "$ACTOR" "$STORE" "$SESSION" "$NOW" "$EXP" "nonce-rev-$(openssl rand -hex 8)" "req-rev-$(openssl rand -hex 8)" "$KEY1")
expect_error 'revoked session rejected' "SET SESSION AUTHORIZATION nissomarket_app; SELECT app_signed_transition_payment('$REV_CTX','$(sign_ctx "$REV_CTX" "$SECRET1")','00000000-0000-0000-0000-00000000e001','refunded','x','revoked-1');" 'AUTH_SESSION_INVALID'

echo "RESULT PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
