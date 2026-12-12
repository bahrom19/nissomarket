#!/usr/bin/env bash
set -euo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
mkdir -p "$ROOT/results/refund"

echo "== concurrent refund approval =="
"${PSQL[@]}" -c "SELECT validation_approve_refund('00000000-0000-0000-0000-000000000a01','00000000-0000-0000-0000-000000001001',2)" > "$ROOT/results/refund/refund-a.log" 2>&1 &
p1=$!
sleep 0.4
"${PSQL[@]}" -c "SELECT validation_approve_refund('00000000-0000-0000-0000-000000000a02','00000000-0000-0000-0000-000000001001',0)" > "$ROOT/results/refund/refund-b.log" 2>&1 &
p2=$!
set +e
wait "$p1"; e1=$?
wait "$p2"; e2=$?
set -e
echo "refund A exit=$e1: $(tr '\n' ' ' < "$ROOT/results/refund/refund-a.log")"
echo "refund B exit=$e2: $(tr '\n' ' ' < "$ROOT/results/refund/refund-b.log")"
if [ "$e1" -eq 0 ] && [ "$e2" -ne 0 ]; then echo "RESULT refund race: PASS"; else echo "RESULT refund race: FAIL"; fi

echo "== repeat approval on already approved refund =="
set +e
"${PSQL[@]}" -c "SELECT validation_approve_refund('00000000-0000-0000-0000-000000000a01','00000000-0000-0000-0000-000000001001',0)" > "$ROOT/results/refund/refund-repeat.log" 2>&1
e3=$?
set -e
echo "repeat exit=$e3: $(tr '\n' ' ' < "$ROOT/results/refund/refund-repeat.log")"
if [ "$e3" -ne 0 ]; then echo "RESULT repeat approval: PASS (rejected)"; else echo "RESULT repeat approval: FAIL"; fi

echo "== final state =="
"${PSQL[@]}" -c "
SELECT r.id, r.status, r.amount_minor,
       (SELECT count(*) FROM refund_status_history h WHERE h.refund_id=r.id) AS history_rows
FROM refunds r
WHERE r.id IN ('00000000-0000-0000-0000-000000000a01','00000000-0000-0000-0000-000000000a02')
ORDER BY r.id;
"
"${PSQL[@]}" -c "
SELECT p.id, p.status, p.amount_minor,
       (SELECT coalesce(sum(r.amount_minor),0) FROM refunds r
        WHERE r.payment_id=p.id AND r.status IN ('approved','processing','succeeded')) AS approved_total
FROM payments p WHERE p.id='00000000-0000-0000-0000-000000000901';
"
