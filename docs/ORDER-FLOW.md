# NISSOMARKET — PHASE 2: SECURE ORDER FLOW

Status: **design only**. No checkout API, database transaction or notification worker has been implemented.

## 1. Current flow (audit)

Today the browser is authoritative:

1. `js/app.js` loads products from `GET /api/products` and falls back to `js/products.js`.
2. Cart lines and quantities live in `localStorage` (`nissomarket_cart_v1`).
3. The browser calculates subtotal, delivery (990 ₸ or free from 20 000 ₸) and total.
4. The form collects name, phone, address, payment method and comment.
5. `buildOrderMessage()` formats the order in the browser.
6. The order is stored in `localStorage` (`nissomarket_orders_v1`, max 60).
7. `window.open('https://wa.me/...?text=...')` opens WhatsApp; the buyer must press “Send”.
8. The server is not involved in order creation and has no order/stock record.

Consequences:

- Prices and stock cannot be trusted.
- Two buyers can buy the last unit.
- Orders can be lost with the browser.
- There is no audit trail or server-side status.
- WhatsApp is both the transport and the accidental “database”.
- Duplicate clicks can create duplicate local orders and duplicate messages.

The target must invert this: **server is authoritative; WhatsApp is only an optional notification channel.**

## 2. Target checkout contract

### 2.1 Endpoint

```
POST /api/v1/checkout
```

Headers:

```
Content-Type: application/json
Idempotency-Key: <client-generated UUID>
X-CSRF-Token: <token>            # required when a customer session cookie exists
```

Guest checkout is allowed. A customer account is optional in Phase 2; the server upserts a `customers` row by normalized E.164 phone.

### 2.2 Request

```json
{
  "store_id": "uuid-or-store-code",
  "locale": "ru",
  "items": [
    { "variant_id": "uuid", "quantity": 2 },
    { "variant_id": "uuid", "quantity": 0.75 }
  ],
  "fulfillment": {
    "type": "delivery",
    "address": {
      "city": "Сатпаев",
      "street": "Мангилик Ел",
      "house": "17",
      "apartment": "12",
      "comment": "Позвонить за 10 минут"
    }
  },
  "customer": {
    "name": "Бахром",
    "phone": "+77001112233",
    "email": null
  },
  "payment_method": "cash",
  "promo_code": null,
  "comment": "Позвоните перед доставкой",
  "consent": {
    "personal_data": true,
    "marketing": false
  }
}
```

Rules:

- `items` is an array of product/variant IDs and quantities only. **The client never sends prices, subtotal, delivery or total.**
- Quantity precision must match the variant’s sale unit: pieces/packages are integers; kilograms/litres allow up to 3 decimals.
- `payment_method` is one of `cash`, `remote`, `qr`, `card_online` (card online later).
- `fulfillment.type` is `delivery` or `pickup`.
- Delivery address is required for delivery, ignored/rejected for pickup.
- Customer name and phone are required; phone normalized to E.164.
- `consent.personal_data` must be true.
- Unknown fields are rejected or ignored with a strict schema; do not allow price overrides.

### 2.3 Success response

`201 Created`:

```json
{
  "order": {
    "order_number": "NS-SAT-20261211-000123",
    "status": "pending",
    "payment_status": "unpaid",
    "currency": "KZT",
    "subtotal_minor": 327000,
    "discount_minor": 0,
    "delivery_minor": 99000,
    "total_minor": 426000,
    "reserved_until": "2026-12-11T10:25:00Z",
    "items": [
      {
        "variant_id": "uuid",
        "name": "Томаты «Черри»",
        "quantity": 2,
        "unit_label": "500 г",
        "unit_price_minor": 129000,
        "line_total_minor": 258000
      }
    ]
  },
  "payment": {
    "method": "cash",
    "instruction": "Оплата при получении"
  },
  "order_token": "opaque-guest-token",
  "order_token_expires_at": "2027-01-10T10:25:00Z",
  "whatsapp_url": "https://wa.me/..."
}
```

`order_token` is a 256-bit CSPRNG random token returned once and required for guest order lookup. Store only `SHA-256/HMAC(order_token)` in `orders.public_token_hash` together with `public_token_expires_at` (default 30 days) and optional revocation. Never log or persist the raw token. The order number alone is not authorization.

### 2.4 Error format

```json
{
  "error": {
    "code": "OUT_OF_STOCK",
    "message": "Недостаточно товара",
    "details": [{ "variant_id": "uuid", "available": 1, "requested": 2 }]
  }
}
```

Status codes:

| HTTP | Code examples | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR`, `UNKNOWN_VARIANT`, `INVALID_QUANTITY` | Bad request |
| 401 | `AUTH_REQUIRED` | Only for authenticated-only actions |
| 403 | `CSRF_FAILED`, `STORE_FORBIDDEN` | Forbidden |
| 404 | `STORE_NOT_FOUND`, `PRODUCT_UNAVAILABLE` | Not found/inactive |
| 409 | `OUT_OF_STOCK`, `IDEMPOTENCY_CONFLICT`, `PRICE_CHANGED` | Conflict |
| 422 | `DELIVERY_UNAVAILABLE`, `MIN_ORDER_NOT_MET`, `PROMO_INVALID` | Business rule |
| 429 | `RATE_LIMITED` | Rate limit |
| 500 | `INTERNAL_ERROR` | Server error |
| 503 | `STORE_CLOSED`, `SERVICE_UNAVAILABLE` | Temporarily unavailable |

## 3. Authoritative pricing

All calculations happen inside the transaction using database rows.

### 3.1 Price selection

```
unit_price_minor = COALESCE(variant.price_minor, product.base_price_minor)
```

- Product must be `status = 'active'` and belong to the store.
- Variant must be `is_active = true`.
- Prices are read after obtaining a consistent transaction snapshot.
- If the client displayed a different price, return `PRICE_CHANGED` with the current cart; never silently charge a different amount.
- `compare_at_price_minor` is display-only, never used for charging.

### 3.2 Delivery

Delivery rules are server-side configuration, not client constants.

For the current store:

| Rule | Value |
|---|---|
| Standard delivery fee | 990 ₸ = 99 000 minor units |
| Free delivery threshold | 20 000 ₸ = 2 000 000 minor units |
| Free delivery condition | `subtotal - item_discount >= threshold` |
| Pickup fee | 0 |
| Delivery scope | Satpayev, store zone |
| Delivery estimate | 1–2 hours |

The delivery calculator must be a single server function used by `/checkout` and `/delivery/quote`, so UI and order totals cannot diverge.

Future zones can be represented in `stores.settings` or a `delivery_zones` table with polygon/radius rules. Do not hardcode Satpayev in multiple handlers.

### 3.3 Promotions

- Validate code, store, active window, min subtotal and usage limits inside the transaction.
- Lock the promotion row (`FOR UPDATE`) to prevent exceeding `max_uses`.
- Compute discount in minor units with a single rounding rule (half-up).
- Record the exact discount on order and redemption.
- Free-delivery promotions set `delivery_minor = 0` but keep the original delivery value for audit.

### 3.4 Rounding

- Calculate each line: `round_half_up(quantity * unit_price_minor)`.
- Sum line totals; subtotal = sum.
- Discount per line or order-level; use one documented policy.
- Total = subtotal - discount + delivery; enforce with DB check.
- Never calculate money with JavaScript `Number` floats on the server; use integer minor units and a small helper. `1 KZT = 100 tiyn`, so `1 290 ₸ = 129000` minor units. If `numeric` is used for intermediate quantity multiplication, round explicitly at the line boundary.

## 4. Transactional order creation

Use `READ COMMITTED` with explicit row locks, or `REPEATABLE READ` with retry on serialization failure. For a single store, `READ COMMITTED` + `SELECT ... FOR UPDATE` is sufficient.

### 4.1 Sequence

```text
BEGIN
  1. Validate idempotency key.
  2. Lock/select store; verify open and currency.
  3. Upsert customer by phone; select customer.
  4. Load variants + products + translations for all item IDs
     (one query, FOR SHARE where appropriate).
  5. Reject missing/inactive/foreign-store products.
  6. Lock store_inventory rows in deterministic variant_id order
     (SELECT ... FOR UPDATE ORDER BY variant_id).
  7. Check available = on_hand - reserved - safety_stock >= qty.
  8. Compute totals server-side, apply promo, delivery.
  9. Generate order number from order_counters with row lock.
 10. Insert order (idempotency key unique).
 11. Insert order_items with snapshots.
 12. Increment reserved for each line; insert stock_reservations.
 13. Insert inventory_movements (reserved_delta).
 14. Insert payment row (pending/unpaid).
 15. Insert order_status_history (null -> pending).
 16. Insert outbox event order.created (WhatsApp optional).
COMMIT
```

### 4.2 Failed reservation

If any line fails, roll back the whole transaction. Never partially reserve an order.

If the order number counter is unavailable, fail the checkout; do not synthesize a random number that could collide.

### 4.3 Idempotency

- Client generates a UUID per checkout attempt and stores it until a terminal response.
- `orders.idempotency_key` has a unique constraint `(store_id, idempotency_key)`.
- Also store a request hash and response in `idempotency_keys` for at least 24 hours.
- Same key + same request hash → return the original response (`200`/`201`, same order).
- Same key + different payload → `409 IDEMPOTENCY_CONFLICT`.
- Retries after a network timeout must not create a second order.
- Server-generated duplicate guard alone is insufficient; request key is required.

### 4.4 Stock authority and Stockflow boundary

For the MVP, `store_inventory` is the **only** authority for on-hand, reserved and available stock. No Stockflow process is involved, so the local row-lock protocol can prevent overselling within Nissomarket.

When Stockflow is introduced:

- Stockflow owns **physical stock**: receipts, transfers, waste, stocktakes and the physical `physical_on_hand` ledger.
- Nissomarket owns **checkout reservations** against an allocated sellable quantity for its store.
- An asynchronous Stockflow event cannot by itself guarantee global oversell prevention across other sales channels. Nissomarket can guarantee only that it will not reserve more than its locally allocated quantity while offline.
- If Stockflow is offline, checkout may continue only from the last confirmed allocation/quota; when it is exhausted, checkout blocks (or a separately approved backorder policy applies). Events queue in the outbox.
- A future atomic reservation API on the Stockflow side is required if the owner wants a global guarantee across all channels. Until then, the documentation must not claim global oversell prevention.
- See `INVENTORY-DESIGN.md` and `STOCKFLOW-INTEGRATION-PLAN.md` for the exact protocol.

## 5. Reservation, expiry and oversell prevention (Nissomarket-local)

These guarantees apply while `store_inventory` is the sole stock authority. They do not guarantee global consistency across other sales channels; see §4.4.

### 5.1 Available stock

```
available = on_hand - reserved - safety_stock
```

- All values are `numeric(14,3)`.
- For piece/package variants, only whole numbers are accepted.
- The check and increment must be one atomic operation:

```sql
UPDATE store_inventory
SET reserved = reserved + $qty,
    version = version + 1,
    updated_at = now()
WHERE store_id = $store AND variant_id = $variant
  AND on_hand - reserved - safety_stock >= $qty
RETURNING reserved, on_hand, safety_stock;
```

If `rowCount = 0`, throw `OUT_OF_STOCK` and roll back.

### 5.2 Reservation lifetime

- `reserved_until = now() + interval '20 minutes'` (owner-configurable, 15–30 min).
- A worker releases expired reservations:
  - lock reservation row `FOR UPDATE`;
  - if still `active` and expired: decrement `reserved`, mark `expired`, write `reservation_release` movement;
  - update order to `expired` if still pending.
- The worker must be idempotent and safe with multiple replicas (`SKIP LOCKED`).

### 5.3 Deduction

When the order is completed/fulfilled:

- `reserved -= qty`, `on_hand -= qty`;
- reservation status `consumed`;
- movement type `sale` with `on_hand_delta = -qty`, `reserved_delta = -qty`;
- exactly once, protected by reservation status and movement idempotency key.

### 5.4 Cancellation

- Before deduction: release reservation, decrement `reserved`, status `cancelled`, movement `reservation_release`.
- After deduction: do **not** silently restore stock; create a `return` movement with reason and actor, and adjust `on_hand` through an approved return flow.
- Cancellation of a paid order requires a refund record against the successful payment(s); it does not set the payment to “refunded” by overwriting history.

### 5.5 Overselling controls

- Row-level locks; no read-then-write without lock.
- `CHECK` constraints on non-negative stock as a last line of defence.
- Unique reservation per order item.
- Transaction retries on deadlock/serialization failure with bounded attempts.
- Never reserve stock from a browser-side count.
- Low-stock alerts at configurable thresholds.
- If the store is closed or pickup is unavailable, reject before reservation.

## 6. Order numbers

Format recommendation:

```
NS-<STORE_CODE>-YYYYMMDD-NNNNNN
```

Example: `NS-SAT-20261211-000123`.

- `NS` = Nissomarket; `SAT` = Satpayev store code; include the store code so multiple stores cannot collide.
- Date in store timezone, not UTC.
- Sequence per store per day via `order_counters` row lock.
- Unique DB constraint on `order_number` globally; the order number includes the unique store code.
- Human-readable and searchable; internal ID remains UUID.
- Do not use random 3-digit numbers as today.

## 7. Order lifecycle

### 7.1 Statuses

```
pending ──► confirmed ──► preparing ──► ready ──► out_for_delivery ──► completed
   │             │              │            │
   └──► expired  └──► cancelled └──► cancelled└──► cancelled
```

Pickup orders skip `out_for_delivery`.

### 7.2 Payment statuses

`unpaid`, `pending`, `partially_paid`, `paid`, `partially_refunded`, `refunded`, `failed`.

Order status and payment status are independent. A cash order can be `confirmed` + `unpaid` until handover.

### 7.3 Allowed transitions

- pending → confirmed | cancelled | expired
- confirmed → preparing | cancelled
- preparing → ready | cancelled
- ready → out_for_delivery | completed (pickup) | cancelled
- out_for_delivery → completed | cancelled (with return flow)
- completed → remains `completed`; a refund is recorded on the payment/refund records, not by changing the order status
- Any transition writes `order_status_history` with actor and reason.

The server rejects invalid transitions with `409 INVALID_TRANSITION`.

## 8. Customer and address handling

- Normalize phone to E.164 before lookup/insert.
- Upsert customer by phone; do not create a duplicate for every checkout.
- Snapshot `customer_name`, `customer_phone`, `delivery_address` on the order.
- Optionally save address to `customer_addresses` only with consent.
- Do not expose full customer list publicly.
- Guest order lookup requires the 256-bit opaque `order_token`; store only its hash and expiry; never use an incremental order number as authorization.
- Logs redact name, phone, address, email, token and free-text comments. Analytics uses hashed customer IDs, not raw PII.
- Staff access is store-scoped and permission-checked.

## 9. Payments and refunds

The checkout creates the order; payments may be recorded immediately or later by staff. An order can have multiple payment rows (cash, remote, QR, future card), each with its own status and provider reference.

- A payment is never a free-text field on the order.
- `payments` rows have their own idempotency key and status history.
- A refund is a separate `refunds` row against one payment; it never edits/deletes the payment.
- Partial refunds are allowed, including multiple refunds per payment. The sum of `succeeded` refunds cannot exceed the payment amount.
- Refund items can allocate a quantity to an order item; restocking requires an explicit return movement.
- Refund transitions: `requested -> approved -> processing -> succeeded`, with `failed`/`cancelled` branches; every transition is audited.
- The order `payment_status` is derived from successful payments minus successful refunds and is not a substitute for the payment ledger.
- Provider references are stored; no card numbers or credentials are stored.
- A refund after handover is allowed only with the owner-approved return policy; it does not roll back the order status silently.

## 10. WhatsApp notification

WhatsApp is optional and asynchronous.

1. Checkout transaction inserts `outbox_events` (`order.created`) with a payload.
2. A worker reads pending events with `FOR UPDATE SKIP LOCKED`.
3. Worker sends a WhatsApp message through the approved provider/Cloud API **or** returns a deep-link fallback for the buyer.
4. Success → `done`; transient failure → retry with exponential backoff; permanent failure → `dead` with alert.
5. The order exists even if WhatsApp fails.
6. The message must not be the only copy of order data.
7. Never send secrets, full address history or payment credentials in logs.

Recommended WhatsApp message payload includes order number, items, total, fulfillment, payment method and a short status link. It is a notification, not an editable source of truth.

## 11. HTTP and abuse protection

- Rate limit checkout by IP, phone and customer: e.g. 5 attempts/10 minutes per phone, 30/hour per IP.
- Reject excessively large carts (e.g. > 100 lines or > 500 units) with 422.
- Validate Content-Type, body size (e.g. 64 KB), string lengths and UTF-8.
- Require CSRF token for cookie-authenticated customers; guest checkout uses origin checks + idempotency + rate limits.
- CORS: same-origin only unless an approved mobile client exists.
- Log request ID, store, order ID and latency; never log raw phone/address in plaintext long-term.
- Maintain an idempotency/abuse table to detect repeated failed attempts.

## 12. Test plan for implementation

- Unit: money rounding, delivery rules, promo calculation, quantity precision.
- Integration: transaction rollback on insufficient stock; duplicate idempotency; concurrent last-item checkout; reservation expiry; cancellation before/after deduction.
- Contract: request/response schemas; error codes.
- E2E: storefront → checkout → order confirmation → admin status update → WhatsApp outbox.
- Failure injection: DB deadlock, worker crash, WhatsApp timeout, duplicate webhook.
- Load: 50 concurrent checkouts on limited stock; no negative stock; exactly one winner per unit.
- Security: tampered prices ignored, CSRF rejection, rate limit, oversized payload, unknown variant, store isolation.

## 13. Non-goals in this phase

- Card acquiring and PCI scope.
- Real-time courier tracking.
- Customer accounts with passwords (guest checkout first).
- Multi-currency.
- Stockflow integration (separate document).
