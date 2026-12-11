# NISSOMARKET — PHASE 2: INVENTORY DESIGN

Status: **design only**. No inventory tables, jobs or integrations exist yet. This document defines rules for the future implementation.

## 1. Current state

There is no stock model today:

- Products are a JSON array.
- No `quantity`, `stock`, `reserved` or availability fields exist.
- The UI always allows adding a product to the cart.
- Checkout is client-side; no stock is checked.
- There is no concept of a store location in the database (only text config).
- Orders live in browser localStorage.

The future model must prevent overselling and support piece, kilogram, litre and package sales.

## 2. Core concepts

| Concept | Definition |
|---|---|
| `on_hand` | Physically present stock that the store controls |
| `reserved` | Quantity held for pending/confirmed orders that have not been fulfilled |
| `safety_stock` | Buffer not offered for sale (owner-configurable, default 0) |
| `available` | `on_hand - reserved - safety_stock`; never stored as a mutable authoritative value |
| Reservation | Temporary hold created during checkout; expires if the order is not confirmed |
| Movement | Immutable ledger entry describing a stock change and its reason |
| Adjustment | Manual correction with a required reason and actor |
| Stocktake | Physical count reconciliation that produces adjustment movements |

`available` may be exposed as a generated/read-only value in queries, but must not be a separately editable column that can drift.

## 3. Scope and granularity

Stock is tracked at **product variant** level, because the same product can be sold as 250 g, 500 g, 1 kg or 1 piece. Each variant has:

- `sale_unit`: `piece`, `kilogram`, `litre`, `package`
- `unit_label` / `package_label`
- `net_content_amount` and `net_content_unit` for display

A stock row is unique per `(store_id, variant_id)`.

For Phase 2 there is one physical store in Satpayev. Two tables are reserved:

- `inventory` — central physical stock per variant (warehouse/aggregate).
- `store_inventory` — sellable stock for a store.

For a single store, both rows are updated in the same transaction, and `store_inventory` is the row locked during checkout. If this duplication is considered unnecessary, the owner may approve collapsing them to one table; that is an open decision. Do not let the two values drift: either update both transactionally or designate one as a read-only projection.

## 4. Units and precision

| Sale unit | Quantity type | Precision | Example |
|---|---|---|---|
| `piece` | Integer | 0 decimals | 2 avocados |
| `package` | Integer | 0 decimals | 3 packs of 500 g |
| `kilogram` | Decimal | 3 decimals | 0.750 kg |
| `litre` | Decimal | 3 decimals | 1.500 l |

Rules:

- Piece/package quantities must be whole numbers. Reject `1.5` for a piece with `INVALID_QUANTITY`.
- Weight/volume can be decimal with 3 places; line totals use integer minor units after explicit rounding.
- Price is per sale unit, not per gram. A 500 g package at 1 290 ₸ has unit price 129 000 minor units for the whole package.
- If loose-weight selling is added later, introduce a separate variant with `sale_unit='kilogram'` and a per-kg price; do not reinterpret a package's stock as grams.
- Display converts base units for the label; storage remains in the variant's sale unit.

## 5. Tables at a glance

See `DATABASE-SCHEMA.md` for full columns.

### 5.1 `inventory`

`variant_id` PK, `on_hand`, `reserved`, `safety_stock`, `version`, `updated_at`.

### 5.2 `store_inventory`

`(store_id, variant_id)` PK, `on_hand`, `reserved`, `safety_stock`, `version`, `updated_at`.

### 5.3 `inventory_movements`

Append-only:

- `movement_type`
- `on_hand_delta`
- `reserved_delta`
- `order_id`, `reference_type`, `reference_id`
- `reason`, `actor_user_id`
- `idempotency_key`
- `created_at`

### 5.4 `stock_reservations`

One row per order item:

- `order_id`, `order_item_id`, `store_id`, `variant_id`
- `quantity`
- `status`: `active`, `released`, `consumed`, `expired`
- `expires_at`, `created_at`, `released_at`, `consumed_at`

`UNIQUE(order_item_id)` prevents duplicate reservations.

## 6. Transaction rules

### 6.1 Reservation at checkout

```
BEGIN
  SELECT ... FROM store_inventory
  WHERE store_id = $1 AND variant_id = $2
  FOR UPDATE;

  available = on_hand - reserved - safety_stock;
  IF available < qty THEN ROLLBACK / OUT_OF_STOCK;

  UPDATE store_inventory
  SET reserved = reserved + qty, version = version + 1
  WHERE ...;

  INSERT stock_reservations (... status='active', expires_at=now()+ttl);
  INSERT inventory_movements (... movement_type='reservation',
      on_hand_delta=0, reserved_delta=+qty, order_id, idempotency_key);
  -- also update central inventory.reserved in the same transaction
COMMIT
```

- Lock rows in deterministic `variant_id` order to avoid deadlocks.
- All lines of one order are locked/reserved in one transaction.
- If any line fails, all reservations roll back.
- The reservation TTL is 15–30 minutes, configured by the owner (default 20).
- The order is created with `status='pending'`, `reserved_until=expires_at`.

### 6.2 Confirmation / fulfillment

When the order is fulfilled (handed over or delivered):

```
BEGIN
  SELECT reservation FOR UPDATE;
  IF status <> 'active' THEN
      -- idempotent no-op or conflict, depending on prior state
  END IF;

  UPDATE store_inventory
  SET reserved = reserved - qty,
      on_hand = on_hand - qty,
      version = version + 1;

  UPDATE stock_reservations
  SET status='consumed', consumed_at=now();

  INSERT inventory_movements (... movement_type='sale',
      on_hand_delta=-qty, reserved_delta=-qty,
      idempotency_key='order:<order_id>:consume:<item_id>');
COMMIT
```

- Deduction happens exactly once; the reservation status and idempotency key guard against retries.
- `on_hand` and `reserved` both decrease; the physical item leaves the store.
- Do not deduct at order creation; that would hide stock before payment/confirmation and complicate cancellations.

### 6.3 Release on cancellation/expiry

Before deduction:

```
BEGIN
  SELECT reservation FOR UPDATE;
  IF status = 'active' THEN
     UPDATE store_inventory
     SET reserved = reserved - qty, version = version + 1;
     UPDATE stock_reservations SET status='released', released_at=now();
     INSERT inventory_movements (... 'reservation_release',
        on_hand_delta=0, reserved_delta=-qty,
        idempotency_key='order:<id>:release:<item>');
  END IF;
  UPDATE orders SET status='cancelled'/'expired'
  WHERE id=... AND status='pending';
COMMIT
```

- Repeated release calls must be no-ops, not decrement twice.
- If the order was already deducted, a cancellation becomes a **return**, not a reservation release. Do not increment `on_hand` without a return record and reason.
- Expiry worker uses `FOR UPDATE SKIP LOCKED` over due reservations and is safe with multiple replicas.

### 6.4 Completed orders

- Mark order `completed`, payment `paid` (or cod collected), reservation `consumed`.
- Emit `order.completed` outbox event for analytics/Stockflow.
- Do not keep reservations active after completion.
- `completed` is a terminal operational state; refunds are separate records.

### 6.5 Manual adjustments

- Require `reason` and `actor_user_id`.
- `quantity_delta` may be positive or negative but final `on_hand` must not go below zero.
- Write one movement per adjustment; never edit a previous movement.
- Stocktake creates a single adjustment per variance with a reference to the count session.
- Managers need `inventory.adjust`; cashiers/fulfillment staff may only read.

## 7. Availability rules

- `available = on_hand - reserved - safety_stock`.
- Reject checkout if `available < requested`.
- Show low-stock label when `available <= low_stock_threshold` (configurable, e.g. 3 units or 10%).
- Hide/disable product when `on_hand = 0` unless backorder is explicitly enabled (not in Phase 2).
- `safety_stock` is not a reservation; it reduces availability.
- Negative `on_hand`/`reserved` is forbidden by checks; if an operation would violate, abort.
- For decimal units, compare with the same scale (3 decimals); do not use float.

## 8. Movement catalogue

| Type | `on_hand_delta` | `reserved_delta` | When |
|---|---|---|---|
| `receipt` | +qty | 0 | Supplier delivery |
| `reservation` | 0 | +qty | Checkout created |
| `reservation_release` | 0 | -qty | Cancelled/expired before deduction |
| `sale` | -qty | -qty | Fulfilled order |
| `return` | +qty | 0 | Customer return accepted |
| `adjustment` | ±qty | 0 | Manual correction |
| `stocktake` | ±qty | 0 | Count reconciliation |
| `transfer_in` | +qty | 0 | From another store/warehouse |
| `transfer_out` | -qty | 0 | To another store/warehouse |
| `waste` | -qty | 0 | Expired/damaged goods |

Every movement has actor/reference where applicable. For system jobs, actor is null but reference is explicit.

## 9. Reconciliation

Daily job/queries:

1. `on_hand` equals the sum of `on_hand_delta` plus opening balance.
2. `reserved` equals the sum of active `stock_reservations.quantity`.
3. `store_inventory` equals central allocation for the store (if both tables exist).
4. No order item has an active reservation after completion/cancellation.
5. No `available < 0` across active variants.
6. No movement with an unknown type or missing reason for adjustment.
7. Low-stock report.

Mismatch handling: stop automatic writes for the affected variant, create an incident, reconcile via an explicit adjustment/stocktake. Never “fix” by directly updating a number without a movement.

## 10. Stockflow boundary

Until Stockflow is ready:

- `store_inventory` is the operational source of truth for Nissomarket.
- `inventory` is updated in the same transaction.
- Product/catalog master is Nissomarket.

When Stockflow launches:

- Stockflow is the proposed source of truth for physical stock (`on_hand`/receipts/transfers).
- Nissomarket remains the source of truth for catalog, prices, orders and reservations.
- Nissomarket sends reservations/sales to Stockflow; Stockflow sends stock snapshots and movement confirmations back.
- Conflict resolution and retries are defined in `STOCKFLOW-INTEGRATION-PLAN.md`.
- Do not let two systems independently decrement the same physical stock without an idempotent reservation contract.

## 11. Inventory UI requirements (future)

Admin inventory screen:

- search by product/SKU;
- on_hand, reserved, available, safety stock;
- last movement and updated time;
- low-stock filter;
- receipt/adjustment modal with required reason;
- movement history with actor and reference;
- CSV export for stocktake.

Order screen:

- show reservation status and expiry;
- cancellation action releases or creates a return depending on state;
- completion action consumes reservation;
- warnings if stock is insufficient due to manual adjustment.

## 12. Edge cases

| Case | Rule |
|---|---|
| Two checkouts for last unit | Row lock + conditional update; one succeeds, one `OUT_OF_STOCK` |
| Payment fails after reservation | Keep reservation until TTL; release on explicit cancel/expiry |
| Customer abandons WhatsApp | Order remains `pending` until TTL; then stock released |
| Order cancelled after handover | Return flow; do not just increment stock |
| Product archived with stock | Hide from storefront; keep stock for returns/audit |
| Variant price changes during checkout | Lock/read current price; if mismatch with UI, `PRICE_CHANGED` |
| Decimal rounding | Round line totals then sum; reconcile to order total |
| Duplicate fulfillment webhook | Idempotent movement key; no second deduction |
| Partial fulfillment | Not in Phase 2; if added, split reservations/order items explicitly |
| Stockflow offline | Queue outbox; continue local reservations with alert/feature flag policy |

## 13. Acceptance criteria for implementation

- Concurrent test: 50 buyers, 1 unit → exactly 1 order, 49 `OUT_OF_STOCK`.
- No negative `on_hand`/`reserved` in any test.
- Expiry releases stock exactly once.
- Cancellation before deduction releases; after deduction creates a return.
- Completed order deducts exactly once despite retries.
- Every stock change has a movement with actor/reason.
- Movement sum equals current snapshot for all variants.
- Kilogram/litre decimals and piece/package integers are enforced.
- Admin adjustment requires permission and reason.
- Reconciliation job reports zero unexplained mismatches after test scenarios.
