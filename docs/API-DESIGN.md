# NISSOMARKET — PHASE 2: API DESIGN

Status: **design only**. No endpoint in this document is implemented. The current server still exposes `/api/products` and the legacy admin endpoints described in the audit section.

## 1. Goals

- Keep the existing storefront working during migration.
- Put business rules (prices, delivery, stock, orders) on the server.
- Support the current admin features: product CRUD, image upload, catalog filters.
- Add staff accounts, RBAC, orders, inventory, customers, promotions and audit.
- Provide a stable contract for a future Stockflow integration and, later, a mobile app.

## 2. Conventions

| Item | Decision |
|---|---|
| Base path | `/api/v1` |
| Format | JSON UTF-8; `Content-Type: application/json` |
| IDs | UUID for internal entities; legacy product ID accepted during transition |
| Money | integer minor units (`*_minor`); `1 KZT = 100 tiyn`; currency `KZT` |
| Quantities | numbers with up to 3 decimals; piece/package integers |
| Dates | ISO-8601 UTC |
| Auth | HttpOnly session cookie for staff/customers; CSRF header for mutations |
| Versioning | URL major version; additive changes are backward compatible |
| Pagination | **Cursor-based only**: `?limit=20&cursor=<opaque>`; max 100; responses use `next_cursor`/`has_more`. No `page` parameter. |
| Errors | `{ "error": { "code", "message", "details", "request_id" } }` |
| Request ID | Accept `X-Request-ID` or generate; return it in responses and logs |
| Idempotency | `Idempotency-Key` required for checkout, payment and refund mutations |
| Cache | Public catalog `Cache-Control: public, max-age=30, stale-while-revalidate=60`; private/admin `no-store` |
| CORS | Same-origin only in Phase 2 |
| Rate limit | Per IP + account + route class |

## 3. Authentication and authorization

### 3.1 Staff

- `POST /api/v1/auth/login` — email/phone + password (Argon2id), optional TOTP later.
- `POST /api/v1/auth/logout`
- `GET /api/v1/auth/session`
- Session cookie: `ns_session`, HttpOnly, Secure, SameSite=Lax, 12h idle/7d absolute (owner decision).
- CSRF token issued in session response, required in `X-CSRF-Token` for POST/PUT/PATCH/DELETE.
- Login rate limit: 5 failures/15 min per account+IP; lock after threshold.
- Staff must be assigned to a store; store context from session or `X-Store-ID` with membership check.

### 3.2 Customers

Phase 2 allows guest checkout. Optional customer account endpoints can be added later:

- `POST /api/v1/customer/auth/request-code` (future)
- `POST /api/v1/customer/auth/verify-code` (future)
- `GET /api/v1/customer/orders` (future)

Guest order lookup uses an opaque 256-bit token, never the order number alone. Only a hash is stored; the raw token is returned once at checkout and is not placed in logs.

### 3.3 Permissions

Suggested permission codes:

```
products.read          products.write         products.publish
categories.read        categories.write
images.upload
inventory.read         inventory.adjust
orders.read            orders.update          orders.cancel
payments.read          payments.write
refunds.read           refunds.write          refunds.approve
customers.read         customers.update       privacy.manage
promotions.read        promotions.write
employees.read         employees.write
roles.read             roles.write
analytics.read
audit.read
settings.read          settings.write
```

Roles:

| Role | Default permissions |
|---|---|
| `owner` | all store permissions |
| `manager` | products, categories, inventory, orders, payments/refunds (approval may still require owner), customers, promotions, analytics; no employee/role changes without owner |
| `catalog` | products/categories/images; read inventory/orders |
| `fulfillment` | orders read/update, inventory read/adjust (limited), no prices |
| `support` | orders read, customers read; no stock/price/payment writes |

Permission checks are server-side; UI hiding is not security.

### 3.4 Collection envelope

Every list endpoint returns the same shape, whether public or admin:

```json
{
  "items": [],
  "next_cursor": "opaque-or-null",
  "has_more": false
}
```

- Cursor is opaque and bound to the requested sort/filter set; changing filters invalidates it.
- `limit` defaults to 20, max 100.
- No `page` or server-side `total` in list responses; aggregate counts belong to dedicated endpoints (category counts, dashboard).
- Invalid/expired cursor → `400 INVALID_CURSOR`; do not silently reset to page 1.

### 3.5 Idempotency contract

- Header: `Idempotency-Key` (UUID/opaque, 1–128 chars).
- Scope: `(store_id, scope, key)`, where scope is `checkout`, `payment` or `refund`.
- Request hash: SHA-256 over canonical JSON (sorted keys, normalized numbers/strings, no volatile headers).
- Same key + same hash: return the stored status/body; do not repeat the side effect. If the first request is still in progress, the second waits on the idempotency row and then replays.
- Same key + different hash: `409 IDEMPOTENCY_CONFLICT`.
- The idempotency row is inserted and locked in the same transaction as the effect. Response status/body/error code are stored before commit.
- Retention: **7 days** from creation; cleanup deletes only expired, non-in-use rows. A reused key after expiry is a new request; audit the event.
- A duplicate request must not create another order, payment, reservation or refund.
- `payments` and `refunds` also have their own unique idempotency constraints as a second line of defence.

## 4. Public storefront API

### 4.1 `GET /api/v1/store`

Returns public store profile: name, city, address, working hours, delivery fee/threshold, payment methods, locales, currency, pickup availability.

```json
{
  "store": {
    "code": "satpayev",
    "name": "Nissomarket",
    "city": "Сатпаев",
    "address": "ул. Мангилик Ел, 17",
    "working_hours": "Без выходных, 09:00–21:00",
    "currency": "KZT",
    "delivery_fee_minor": 99000,
    "free_delivery_from_minor": 2000000,
    "payment_methods": ["cash", "remote", "qr"],
    "locales": ["ru", "kk"]
  }
}
```

### 4.2 `GET /api/v1/categories?locale=ru`

Active root categories with translations and product counts.

```json
{
  "items": [
    {
      "id": "uuid",
      "code": "produce",
      "name": "Овощи, фрукты, зелень",
      "slug": "ovoshchi-frukty-zelen",
      "product_count": 3,
      "sort_order": 1
    }
  ],
  "next_cursor": null,
  "has_more": false
}
```

### 4.3 `GET /api/v1/products`

Query:

```
?locale=ru
&category=produce
&search=томаты
&limit=24
&cursor=<opaque-cursor>
&sort=popular|price_asc|price_desc|new
&available=true
```

Response:

```json
{
  "items": [
    {
      "id": "uuid",
      "legacy_id": "tomatoes-cherry",
      "sku": "NS-tomatoes-cherry",
      "category": { "id": "uuid", "code": "produce", "name": "Овощи, фрукты, зелень" },
      "name": "Томаты «Черри»",
      "short_description": "Сладкие томаты...",
      "price_minor": 129000,
      "compare_at_price_minor": 159000,
      "currency": "KZT",
      "unit": "500 г",
      "badge": "season",
      "image": {
        "url": "/uploads/products/....jpg",
        "alt": "Томаты «Черри»",
        "width": 700,
        "height": 875
      },
      "available": true,
      "stock_status": "in_stock"
    }
  ],
  "has_more": false,
  "next_cursor": null
}
```

Rules:

- Only active products of active store. `sku` in the response is the default variant’s sellable SKU; products do not have a separate SKU.
- Locale fallback: `kk` → `ru`.
- Never expose cost price, internal stock counts or admin fields.
- `available` is boolean; detailed quantity requires `inventory.read`.
- Search supports RU/KZ names and descriptions; `pg_trgm` initially.
- Cursor is opaque (base64url of a sort key + ID) and must not be user-editable SQL. `total` is intentionally not returned for cursor lists; category counts are a separate aggregate.
- Cache for 30s; purge/invalidate on product write.

### 4.4 `GET /api/v1/products/{id}`

Accepts UUID or legacy ID during transition. Returns translations, details, images, variants:

```json
{
  "id": "uuid",
  "legacy_id": "tomatoes-cherry",
  "category": {...},
  "translations": {
    "ru": { "name": "...", "description": "...", "details": ["..."] },
    "kk": { "name": "...", "description": "...", "details": ["..."] }
  },
  "variants": [
    {
      "id": "uuid",
      "variant_key": "default",
      "size_label": null,
      "sku": "NS-tomatoes-cherry",
      "price_minor": 129000,
      "unit_label": "500 г",
      "available": true
    }
  ],
  "images": [...],
  "badge": "season"
}
```

404 for archived/draft/foreign store products.

### 4.5 `POST /api/v1/delivery/quote`

Server-side delivery/pickup quote. Avoid duplicating fee logic in the browser.

Request:

```json
{
  "store_id": "satpayev",
  "fulfillment": "delivery",
  "address": { "city": "Сатпаев", "street": "Мангилик Ел", "house": "17" },
  "items": [{ "variant_id": "uuid", "quantity": 2 }]
}
```

Response:

```json
{
  "delivery_fee_minor": 99000,
  "free_delivery_from_minor": 2000000,
  "is_free": false,
  "estimated_minutes": [60, 120],
  "available": true
}
```

### 4.6 `POST /api/v1/checkout`

Detailed contract in `ORDER-FLOW.md`. The response contains `order_token` exactly once. Generate at least 256 bits of CSPRNG randomness, return it to the buyer, and store only `SHA-256/HMAC(order_token)` in `orders.public_token_hash` with an expiry. Never log the raw token, put it in analytics, or expose it to other customers.

### 4.7 `GET /api/v1/orders/{order_number}?token=...`

Guest order lookup. Requires the 256-bit opaque token; only its hash is stored. Rate-limited, expiring (default 30 days), revocable, and compared in constant time. The order number alone is never authorization.

Response includes status, totals, items, payment status, fulfillment, timestamps, and a public status label. It must not expose other customers’ data or internal notes.

### 4.8 `POST /api/v1/privacy/requests`

Public intake for access, correction, deletion or anonymization requests. Requires identity verification before data is released. Rate-limited and audited.

```json
{
  "request_type": "access",
  "full_name": "...",
  "phone": "+7700...",
  "message": "..."
}
```

Response `202 Accepted` with a request reference; do not reveal whether a phone/customer exists. Staff process through the admin `privacy_requests` workflow. Financial records may be retained where required; explain the basis.

### 4.9 `GET /api/v1/health`

Liveness/readiness: DB connectivity, storage connectivity, migration version. Do not expose secrets or full stack traces.

Current `/api/health` remains during transition.

## 5. Admin API

All admin routes require a staff session, store membership, CSRF on mutations, and permission checks. Prefix `/api/v1/admin`.

### 5.1 Dashboard

`GET /admin/dashboard?range=7d`

Returns:

- orders today/week;
- revenue (paid/completed only; clearly label);
- average order value;
- pending orders;
- low-stock count;
- new customers;
- top products;
- failed notifications.

Permission: `analytics.read`.

### 5.2 Products

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/products` | `products.read` | List with filters; cursor pagination (`limit`, `cursor`) |
| GET | `/products/{id}` | `products.read` | Detail incl. drafts |
| POST | `/products` | `products.write` | Create product + translations + variants |
| PATCH | `/products/{id}` | `products.write` | Partial update, optimistic `version` |
| POST | `/products/{id}/publish` | `products.publish` | Draft → active |
| POST | `/products/{id}/archive` | `products.write` | Active → archived |
| DELETE | `/products/{id}` | `products.write` | Only if no order references; otherwise archive |

Create/update body:

```json
{
  "category_id": "uuid",
  "status": "draft",
  "sale_unit": "package",
  "package_label": "500 г",
  "base_price_minor": 129000,
  "compare_at_price_minor": 159000,
  "badge_code": "season",
  "translations": {
    "ru": { "name": "...", "description": "...", "details": ["..."] },
    "kk": { "name": "...", "description": "...", "details": ["..."] }
  },
  "images": [{ "storage_key": "uploads/...", "alt": "...", "is_primary": true }],
  "variants": [
    { "variant_key": "default", "size_label": null, "sku": "NS-tomatoes-cherry", "unit_label": "500 г", "is_default": true }
  ]
}
```

Compatibility: accept legacy `name`, `description`, `details`, `color`, `price`, `oldPrice`, `image`, `badge`, `sizes` and map server-side during the transition. New clients should use translations/variants. SKU is supplied per variant; there is no product-level SKU. The server enforces `UNIQUE(store_id, sku)` on variants.

### 5.3 Images

`POST /api/v1/admin/images` — multipart or base64 JSON upload; returns `storage_key`, checksum and dimensions. Limits: JPG/PNG/WebP, max 8 MB, decode check, dimensions max 6000×6000. Store outside the app bundle.

`DELETE /api/v1/admin/images/{id}` — only if not referenced as primary or after explicit replacement; delete object asynchronously.

### 5.4 Categories

| Method | Path | Permission |
|---|---|---|
| GET | `/categories` | `categories.read` |
| POST | `/categories` | `categories.write` |
| PATCH | `/categories/{id}` | `categories.write` |
| DELETE | `/categories/{id}` | `categories.write` (only if empty; otherwise archive) |

Body includes `parent_id`, `code`, `sort_order`, translations (ru/kk).

### 5.5 Inventory

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/inventory` | `inventory.read` | Stock list, filters, low-stock |
| GET | `/inventory/{variant_id}` | `inventory.read` | Detail + last movements |
| POST | `/inventory/{variant_id}/receipts` | `inventory.adjust` | Receive stock |
| POST | `/inventory/{variant_id}/adjustments` | `inventory.adjust` | Manual adjustment with reason |
| POST | `/inventory/{variant_id}/stocktake` | `inventory.adjust` | Count reconciliation |
| GET | `/inventory/movements` | `inventory.read` | Paginated ledger |

All mutations require `reason` and write `audit_logs` + `inventory_movements`.

### 5.6 Orders

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/orders` | `orders.read` | Filter status/date/customer; cursor pagination |
| GET | `/orders/{id}` | `orders.read` | Full order, payments, history, reservations |
| PATCH | `/orders/{id}/status` | `orders.update` | Valid transition only |
| POST | `/orders/{id}/cancel` | `orders.cancel` | Reason; releases/returns appropriately |
| GET | `/orders/{id}/payments` | `orders.read` | All payments and refundable balances |
| GET | `/orders/{id}/refunds` | `refunds.read` | Refund records and statuses |

Status changes are explicit actions, not arbitrary field edits. Every change writes history and audit. `order_items` and the order’s customer/address/price/total snapshots are immutable; corrections use cancellation/return plus a new order. There is no order-item update endpoint.

Order status set (must match `ORDER-FLOW.md` and the DB check):

```
pending, confirmed, preparing, ready, out_for_delivery, completed, cancelled, expired
```

Allowed transitions:

```
pending -> confirmed | cancelled | expired (expired is system/expiry-worker only)
confirmed -> preparing | cancelled
preparing -> ready | cancelled
ready -> out_for_delivery | completed (pickup) | cancelled
out_for_delivery -> completed | cancelled
completed -> (no order-status rollback; refund is separate)
```

Payment status is separate: `unpaid`, `pending`, `partially_paid`, `paid`, `partially_refunded`, `refunded`, `failed`. A payment row itself uses `pending`, `authorized`, `paid`, `failed`, `cancelled`, `partially_refunded`, `refunded`. Refund status: `requested`, `approved`, `processing`, `succeeded`, `failed`, `cancelled`. `requested`/`approved`/`processing` refunds reserve balance but leave the payment `paid`; only `succeeded` refunds change it to `partially_refunded`/`refunded`.

### 5.7 Payments and refunds

| Method | Path | Permission | Purpose |
|---|---|---|---|
| POST | `/orders/{id}/payments` | `payments.write` | Record a cash/remote/QR payment (multiple allowed) |
| GET | `/payments` | `payments.read` | Cursor list with order/status/date filters |
| GET | `/payments/{id}` | `payments.read` | Payment detail + refunds |
| POST | `/payments/{id}/refunds` | `refunds.write` | Create a full or partial refund against this payment |
| GET | `/refunds` | `refunds.read` | Cursor list with status/payment filters |
| GET | `/refunds/{id}` | `refunds.read` | Detail, items, status history |
| POST | `/refunds/{id}/approve` | `refunds.approve` | Approve; records approver |
| POST | `/refunds/{id}/process` | `refunds.write` | Send to provider or record manual payout |
| POST | `/refunds/{id}/cancel` | `refunds.write` | Cancel before success |
| GET | `/payments/{id}/refundable` | `payments.read` | Remaining refundable amount |

Refund request:

```json
{
  "amount_minor": 50000,
  "reason": "Повреждённый товар",
  "items": [
    { "order_item_id": "uuid", "quantity": 1, "amount_minor": 50000, "restock": true }
  ],
  "idempotency_key": "uuid"
}
```

Rules:

- Multiple payments per order are allowed; a refund belongs to exactly one payment.
- `requested`, `approved` and `processing` **reserve** refundable balance; `succeeded` consumes it; `failed` and `cancelled` release it.
- The refundable balance is `payment.amount - SUM(refunds with requested/approved/processing/succeeded)` computed under a payment-row lock.
- A refund request/approval cannot reserve more than the remaining balance. Concurrent requests/approvals serialize on the payment row.
- Payment status changes to `partially_refunded`/`refunded` only after a `succeeded` refund; requested/approved/processing do not change it.
- `idempotency_key` is required and unique per store. Same key + same canonical payload returns the existing refund; different payload returns `409 IDEMPOTENCY_CONFLICT`.
- Only `approved` refunds can be processed. Processing transitions to `succeeded` or `failed`; provider timeouts remain `processing`.
- A refund never deletes or rewrites the original payment. Provider reference and provider idempotency key are stored separately.
- Restocking requires the inventory return flow and explicit `restock=true`; do not silently increment stock.
- `order_items` is immutable; a correction is a cancellation/return plus a new order.

Response behavior:

| Action | Success | Notes |
|---|---|---|
| `POST /payments/{id}/refunds` | `201 Created` | Returns refund, remaining refundable, status `requested` |
| `POST /refunds/{id}/approve` | `200 OK` | `requested -> approved`; approval permission required |
| `POST /refunds/{id}/process` | `202 Accepted` | `approved -> processing`; provider worker handles the call |
| `POST /refunds/{id}/cancel` | `200 OK` | Releases reserved balance; rejected if provider state is ambiguous |
| `GET /payments/{id}/refundable` | `200 OK` | `{amount_minor, reserved_minor, succeeded_minor, remaining_minor}` |

Error codes: `REFUND_EXCEEDS_PAYMENT` (422), `REFUND_NOT_FOUND`/`PAYMENT_NOT_FOUND` (404), `INVALID_TRANSITION`/`REFUND_ALREADY_PROCESSED` (409), `IDEMPOTENCY_CONFLICT` (409), `PROVIDER_TIMEOUT` (202/unknown, keep `processing`), `FORBIDDEN` (403), `VERSION_CONFLICT` (409).


### 5.8 Customers

| Method | Path | Permission |
|---|---|---|
| GET | `/customers` | `customers.read` |
| GET | `/customers/{id}` | `customers.read` |
| PATCH | `/customers/{id}` | `customers.update` |
| GET | `/customers/{id}/orders` | `orders.read` |
| POST | `/customers/{id}/anonymize` | owner approval |
| POST | `/customers/{id}/privacy-requests` | `customers.update` |
| GET | `/privacy-requests` | owner/`customers.update` |
| GET | `/customers/{id}/export` | owner approval |

PII access is audited. Do not expose customers to unauthenticated endpoints.

Privacy rules:

- Collect only name, phone, delivery address, optional email and consent; no marketing without an explicit opt-in.
- Support access, correction, deletion and anonymization requests with a tracked `privacy_requests` record.
- Anonymize by replacing name/phone/email/address snapshots where legally possible; retain order/payment ledgers with a pseudonymous customer reference.
- Refuse deletion of financial records required by accounting/tax; explain the retention basis.
- Do not send names, phones, addresses, emails or free-text comments to Stockflow. Send only SKU/quantity/order reference and internal IDs.
- Logs must redact phone, email, address, tokens and free-text comments; use request IDs, not raw PII.
- Guest order token: at least 256 bits CSPRNG, returned once, stored only as SHA-256/HMAC hash with expiry; constant-time comparison; rate-limited lookup; revocable.
- Retention: orders/payments/refunds follow accounting/legal retention; customer identifiers are anonymized after the approved inactivity period unless a legal hold applies; privacy-request evidence is retained; logs are 30–90 days and redacted. Final periods require owner/legal approval (see `BACKUP-AND-RECOVERY.md`).

### 5.9 Promotions

| Method | Path | Permission |
|---|---|---|
| GET | `/promotions` | `promotions.read` |
| POST | `/promotions` | `promotions.write` |
| PATCH | `/promotions/{id}` | `promotions.write` |
| POST | `/promotions/{id}/deactivate` | `promotions.write` |
| GET | `/promotions/{id}/redemptions` | `promotions.read` |

### 5.10 Employees and roles

| Method | Path | Permission |
|---|---|---|
| GET | `/employees` | `employees.read` |
| POST | `/employees/invite` | `employees.write` |
| PATCH | `/employees/{id}` | `employees.write` |
| POST | `/employees/{id}/stores` | `employees.write` |
| DELETE | `/employees/{id}/sessions` | `employees.write` |
| GET | `/roles` | `roles.read` |
| POST | `/roles` | `roles.write` |
| PATCH | `/roles/{id}/permissions` | `roles.write` |

Owners cannot remove their own last owner role; prevent lockout.

### 5.11 Analytics and audit

- `GET /admin/analytics/sales?from=&to=&group_by=day|category|product`
- `GET /admin/analytics/inventory`
- `GET /admin/audit?entity_type=&entity_id=&actor=&from=&to=&limit=&cursor=` (cursor)
- `GET /admin/audit` and all admin lists use the same cursor envelope.
- `GET /admin/notifications` (outbox failures)

Analytics must state whether revenue includes pending/unpaid orders. Never mix gross and net silently.

## 6. API-to-UI mapping and migration

| Current UI | Current endpoint | Target |
|---|---|---|
| Catalog load | `GET /api/products` | `GET /api/v1/products` |
| Admin login | `POST /api/admin/login` | `POST /api/v1/auth/login` |
| Admin session | `GET /api/admin/session` | `GET /api/v1/auth/session` |
| Product list admin | `GET /api/admin/products` | `GET /api/v1/admin/products` |
| Add/edit/delete | `POST/PUT/DELETE /api/admin/products` | `POST/PATCH/DELETE /api/v1/admin/products` |
| Image upload | `POST /api/admin/upload` | `POST /api/v1/admin/images` |
| Checkout | client + WhatsApp | `POST /api/v1/checkout` |

Legacy endpoints remain until the new path passes production verification; they can be deprecated with a `Sunset` header and a migration window. Do not delete legacy routes while old cached JS may still call them.

## 7. Validation rules

- Body size: 64 KB for checkout, 12 MB for image upload.
- Strings: trim, reject control characters, enforce lengths.
- Phone: E.164, 10–15 digits.
- Quantity: >0, max per line 999; max 100 lines; enforce unit precision.
- Price: server-derived only; reject any client-supplied price field.
- Locale: `ru`/`kk` only.
- Status transitions: whitelist in service.
- Unknown fields: reject (`additionalProperties: false`) or ignore only where explicitly documented.
- SQL: parameterized queries only; no string interpolation of user input.

## 8. Rate limits (initial proposal)

| Route class | Limit |
|---|---|
| Public catalog | 120 req/min/IP |
| Checkout | 5 req/10 min/phone, 30/hour/IP |
| Order lookup | 20/hour/IP + token required |
| Login | 5 failures/15 min/account, 20/hour/IP |
| Admin mutations | 120/hour/user |
| Image upload | 20/hour/user |
| Webhooks | provider-specific signature + 300/min/IP |

Return `429` with `Retry-After`. Use a shared store (Postgres/Redis) once multiple replicas exist; in-memory counters are not sufficient for horizontal scaling.

## 9. Error and audit obligations

Every mutation returns `request_id`. Audit log records actor, store, action, entity, before/after summaries, IP and request ID for:

- product/category create/update/archive;
- image upload/delete;
- inventory receipt/adjustment/stocktake;
- order status/cancel/payment/refund;
- employee/role changes;
- settings changes;
- customer anonymization.

Never put passwords, session tokens, full card data, raw guest tokens or unnecessary PII in logs. Redact phone, email, address, token and free-text comments; use request IDs and hashed customer references.

## 10. Open API decisions

- Cookie sessions vs bearer tokens for future mobile clients.
- Whether guest customers can create accounts.
- Whether `PATCH` or full `PUT` is preferred for admin forms.
- Public API for Stockflow vs private signed service API.
- Whether product list responses include exact stock or only availability.
- Whether order lookup token is in URL (recommended) or a separate POST.
