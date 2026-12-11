# NISSOMARKET — PHASE 2: STOCKFLOW INTEGRATION PLAN

Status: **future design only**. Stockflow does not yet expose a confirmed API. Nothing in this document should be interpreted as an existing integration, and no integration code was written.

## 1. Purpose

Stockflow is expected to become the inventory/warehouse system. Nissomarket is the storefront and order system. This document defines a contract to discuss with the Stockflow team, not an implementation.

## 2. Non-assumptions

We do **not** assume:

- a base URL, API version, auth scheme or webhook format exists;
- Stockflow stores product names, prices, translations or orders;
- Stockflow supports reservations;
- Stockflow can handle decimal quantities for kg/litre;
- Stockflow is available 24/7;
- Stockflow is the source of truth for catalog data;
- Railway can reach Stockflow without allowlisting/VPN;
- retries, idempotency or conflict handling already exist on the Stockflow side.

Any of these must be confirmed in writing before implementation.

## 3. Proposed division of responsibility

| Domain | Source of truth | Direction |
|---|---|---|
| Product identity, names, descriptions, translations | Nissomarket | Nissomarket → Stockflow (reference sync) |
| Categories | Nissomarket | Nissomarket → Stockflow |
| Prices, promotions, currency | Nissomarket | Not editable by Stockflow |
| Physical stock (`on_hand`) | Stockflow (future) | Stockflow → Nissomarket |
| Receipts, transfers, waste, stocktake | Stockflow | Stockflow → Nissomarket |
| Reservations during checkout | Nissomarket | Nissomarket → Stockflow (reserve/release) |
| Sales/deductions | Nissomarket (order) + Stockflow (stock ledger) | Nissomarket → Stockflow; Stockflow confirms |
| Customer/order PII | Nissomarket | Never send to Stockflow unless explicitly required and contracted |
| Low-stock alerts | Stockflow and/or Nissomarket | Both may alert; dedupe by variant/event |

For the interim (before Stockflow is live), `store_inventory` in Nissomarket is authoritative. The integration must not flip this silently.

## 4. Required future API contract (proposal)

Base URL and auth to be agreed. Recommended: HTTPS, service-to-service credentials, signed requests (HMAC) or OAuth2 client credentials, IP allowlist, request IDs. No public anonymous access.

### 4.1 Health and capabilities

`GET /v1/health`

```json
{ "status": "ok", "version": "1.0", "capabilities": ["stock", "reservations", "movements", "webhooks"] }
```

`GET /v1/capabilities` — feature discovery; the integration must not assume reservation support until advertised.

### 4.2 Stock lookup

`GET /v1/stock/{sku}?store=...`

```json
{
  "sku": "NS-tomatoes-cherry",
  "store": "satpayev",
  "on_hand": "12.000",
  "reserved": "2.000",
  "available": "10.000",
  "safety_stock": "0.000",
  "unit": "package",
  "version": 42,
  "updated_at": "2026-12-11T09:00:00Z"
}
```

Batch:

`POST /v1/stock/batch`

```json
{ "store": "satpayev", "skus": ["NS-...", "NS-..."] }
```

Response includes per-SKU result and errors; never fails the whole batch for one unknown SKU.

### 4.3 Reservations

`POST /v1/reservations`

Headers: `Idempotency-Key`.

```json
{
  "reservation_id": "uuid-from-nissomarket",
  "order_number": "NS-SAT-20261211-000123",
  "store": "satpayev",
  "expires_at": "2026-12-11T09:20:00Z",
  "items": [
    { "sku": "NS-tomatoes-cherry", "quantity": "2.000" }
  ]
}
```

Responses:

- `201` created, with reservation status and confirmed quantities;
- `409` insufficient stock, with per-SKU available/requested;
- `422` unsupported unit/quantity;
- `200` idempotent replay with the same reservation.

`POST /v1/reservations/{reservation_id}/release`

```json
{ "reason": "order_cancelled" }
```

`POST /v1/reservations/{reservation_id}/consume`

```json
{ "order_number": "...", "reason": "fulfilled" }
```

All three must be idempotent. A release after consume must not restore stock; return `409 RESERVATION_ALREADY_CONSUMED`.

### 4.4 Movements

`POST /v1/movements` — for receipts/transfers/waste/returns initiated in Stockflow or mirrored from Nissomarket.

```json
{
  "movement_id": "uuid",
  "store": "satpayev",
  "sku": "NS-...",
  "type": "receipt",
  "quantity_delta": "24.000",
  "reference": "invoice-123",
  "occurred_at": "2026-12-11T08:00:00Z",
  "idempotency_key": "..."
}
```

Nissomarket sales are better represented as reservation consumption; if Stockflow requires a separate sale movement, use an idempotency key tied to order item ID.

### 4.5 Webhooks from Stockflow

`POST /api/v1/integrations/stockflow/webhooks`

Events:

- `stock.updated`
- `stock.low`
- `movement.created`
- `reservation.expired`
- `product.unknown` (Stockflow receives an SKU it does not know)

Payload includes event ID, occurred_at, store, SKU, quantities, version and signature. Nissomarket must:

1. Verify signature/timestamp.
2. Store event ID in a dedupe table.
3. Apply in a transaction with version checks.
4. Return `200` quickly; do work asynchronously if needed.
5. Never trust a webhook without signature verification.

### 4.6 Product reference sync

`POST /v1/products/upsert` (Stockflow side)

Fields: SKU, name (optional), unit, barcode, category code, active flag. Prices are **not** sent unless Stockflow explicitly needs them for receipts; even then they are reference-only.

Stockflow must not create products in Nissomarket. Unknown SKUs are quarantined and reported.

## 5. Synchronization direction and timing

### 5.1 Initial sync

1. Export Nissomarket product/variant/SKU list.
2. Stockflow imports or maps SKUs.
3. Return a mapping report.
4. Stockflow sends opening stock snapshot per SKU/store.
5. Nissomarket validates SKUs, units and quantities; quarantines mismatches.
6. Only after reconciliation, enable reservations.

### 5.2 Runtime

- Nissomarket → Stockflow: product reference changes (async, low priority), reservations, releases, consumption, returns.
- Stockflow → Nissomarket: stock snapshots, movement confirmations, low-stock events, reservation expiry notifications.
- Reservation flow is synchronous from the buyer’s perspective only if Stockflow meets the latency budget; otherwise use Nissomarket local reservation with async Stockflow confirmation and a documented oversell risk. Owner must choose the mode.

Recommended mode for launch: **Nissomarket owns reservations; Stockflow provides stock snapshots and consumes reservation events.** This keeps checkout fast and avoids two reservation masters. Stockflow remains the physical stock ledger.

## 6. Conflict resolution

| Conflict | Rule |
|---|---|
| Stock snapshot arrives twice | Idempotent by `event_id` + `version`; ignore older version |
| Snapshot version older than local | Reject/ignore, log; never regress local stock blindly |
| Reservation accepted locally but rejected by Stockflow | Mark order `stock_conflict`, alert staff, do not silently cancel; offer substitution/refund |
| Stockflow says 0, local says positive | Prefer freshest version with timestamp; if ambiguous, freeze sales for that SKU and alert |
| Reservation release after consume | Reject; no stock change |
| Duplicate sale movement | Idempotency key per order item; second is no-op |
| Unknown SKU | Quarantine; do not create a product automatically |
| Unit mismatch (kg vs package) | Hard fail; require mapping correction |
| Clock skew | Use event `occurred_at` + server receive time; reject stale events beyond a threshold |
| Partial batch failure | Process per-SKU, return per-item errors; do not mark entire batch failed |

Never use “last write wins” on quantities without a version. Quantities are absolute snapshots or deltas with idempotency, not blind overwrites.

## 7. Retry, outbox and observability

Nissomarket already has the concept of outbox events in the target schema. Use it.

- Transactional outbox: write event in the same transaction as order/reservation change.
- Worker claims events with `FOR UPDATE SKIP LOCKED`.
- Exponential backoff: 1s, 5s, 30s, 2m, 10m, 1h; cap at 24h.
- Max attempts (e.g. 12) → `dead` status + alert.
- Idempotency key on every request.
- Persist request/response summary, not secrets.
- Circuit breaker: if Stockflow error rate > threshold, stop sending and queue; keep local checkout policy explicit.
- Metrics: queue depth, oldest pending event, success/failure rate, latency p95, stock-conflict count.
- Alerts: dead events, reservation conflicts, stock drift, webhook signature failures.
- Replay tool for dead events, with audit trail.

## 8. Security and privacy

- Service credentials stored in secret manager/Railway variables, rotated.
- HMAC signature with timestamp and replay window (e.g. 5 minutes).
- IP allowlist/VPN/private network where possible.
- TLS only; certificate validation enabled.
- Least-privilege scopes (`stock.read`, `stock.write`, `reservations.write`).
- No customer names, phones, addresses or payment data sent unless contractually required.
- Logs redact secrets and PII.
- Separate staging credentials; never point staging at production Stockflow.

## 9. Rollout strategy

1. **Contract agreed and mocked.** Build a fake Stockflow server for tests.
2. **Shadow mode.** Nissomarket sends events but does not use responses for availability; compare with local stock.
3. **Read-only sync.** Stockflow snapshots update a shadow table; staff compares reports.
4. **Reservation pilot.** One category or limited SKUs; monitor conflicts.
5. **Full rollout.** Feature flag; ability to fall back to local `store_inventory` for a defined period.
6. **Decommission local reconciliation** only after 30 days of zero unexplained drift and owner sign-off.

Rollback: disable integration flag, keep local stock authoritative, queue events for later replay, alert Stockflow team.

## 10. Acceptance criteria for integration readiness

- Versioned contract and OpenAPI-like schema shared and reviewed.
- Auth/signature tested, including replay rejection.
- Idempotency tested for reservation/release/consume/movements.
- Batch stock lookup handles unknown SKUs per item.
- Reservation conflict path visible in admin.
- Outbox retries, dead-letter, replay tested.
- No duplicate stock decrement under duplicate webhooks.
- Stock reconciliation report matches for 7 consecutive days in shadow mode.
- Rollback to local stock tested.
- PII review completed.

## 11. Open decisions for owner/Stockflow

- Which system owns physical stock at launch.
- Reservation mode: synchronous Stockflow vs local reservations with async confirm.
- Whether Stockflow supports decimal quantities and package vs kg.
- Webhook vs polling; acceptable latency.
- Authentication method and network path.
- Who creates SKUs/barcodes and how renames are handled.
- What happens when Stockflow is offline during checkout.
- Data retention and audit requirements for stock movements.
