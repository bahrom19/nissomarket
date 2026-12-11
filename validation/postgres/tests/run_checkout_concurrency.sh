#!/usr/bin/env bash
set -euo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
mkdir -p "$ROOT/results/checkout"
VARIANTS=(
  "00000000-0000-0000-0000-000000000602"
  "00000000-0000-0000-0000-000000000603"
  "00000000-0000-0000-0000-000000000604"
)
for i in 0 1 2; do
  v="${VARIANTS[$i]}"
  n=$((i+1))
  echo "== checkout race $n variant $v =="
  "${PSQL[@]}" -c "SELECT validation_checkout('$v','NS-SAT-RACE-$n-A','race-$n-a',2)" \
    > "$ROOT/results/checkout/race-$n-a.log" 2>&1 &
  p1=$!
  sleep 0.4
  "${PSQL[@]}" -c "SELECT validation_checkout('$v','NS-SAT-RACE-$n-B','race-$n-b',0)" \
    > "$ROOT/results/checkout/race-$n-b.log" 2>&1 &
  p2=$!
  set +e
  wait "$p1"; e1=$?
  wait "$p2"; e2=$?
  set -e
  echo "session A exit=$e1 session B exit=$e2"
  echo "A: $(tr '\n' ' ' < "$ROOT/results/checkout/race-$n-a.log")"
  echo "B: $(tr '\n' ' ' < "$ROOT/results/checkout/race-$n-b.log")"
  if [ "$e1" -eq 0 ] && [ "$e2" -ne 0 ]; then
    echo "RESULT race $n: PASS (exactly one success)"
  elif [ "$e1" -ne 0 ] && [ "$e2" -eq 0 ]; then
    echo "RESULT race $n: PASS (exactly one success, reversed)"
  else
    echo "RESULT race $n: FAIL"
  fi
done

echo "== final inventory/reservation checks =="
"${PSQL[@]}" -c "
SELECT si.variant_id, si.on_hand, si.reserved,
       (SELECT count(*) FROM orders o JOIN order_items oi ON oi.order_id=o.id
         WHERE oi.variant_id=si.variant_id) AS orders,
       (SELECT count(*) FROM stock_reservations r
         WHERE r.variant_id=si.variant_id) AS reservations,
       (SELECT count(*) FROM inventory_movements m
         WHERE m.variant_id=si.variant_id AND m.movement_type='reservation') AS reservation_movements
FROM store_inventory si
WHERE si.variant_id IN ('00000000-0000-0000-0000-000000000602',
                        '00000000-0000-0000-0000-000000000603',
                        '00000000-0000-0000-0000-000000000604')
ORDER BY si.variant_id;
"
