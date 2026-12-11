# NISSOMARKET — PHASE 2: STOCKFLOW INTEGRATION PLAN

Status: **mock contract only; integration disabled**. Stockflow has not exposed a confirmed API. Nothing in this document should be interpreted as an existing integration, and no integration code was written. The feature flag `STOCKFLOW_ENABLED` must remain `false` until the contract, mock and reconciliation tests pass.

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

## 2.1 Mock contract and gating

Before any real connection:

- Build a local mock that implements `/v1/capabilities`, `/v1/stock`, `/v1/allocations`, `/v1/reservations`, `/v1/movements` and webhooks.
- Contract tests must cover exclusive allocation, monotonic `allocation_version`, replay protection, offline behavior and reconciliation.
- A contract test must fail if Stockflow returns a generic `available` field without the explicit physical/reservation/allocation fields.
- The production feature flag remains off; no Stockflow credentials are required for Phase 2.
- Passing mock tests does **not** validate the real Stockflow API.

## 3. Proposed division of responsibility

| Domain | Source of truth | Direction |
|---|---|---|
| Product identity, names, descriptions, translations | Nissomarket | Nissomarket → Stockflow (reference sync) |
| Categories | Nissomarket | Nissomarket → Stockflow |
| Prices, promotions, currency | Nissomarket | Not editable by Stockflow |
| Physical stock (`physical_on_hand`) | Stockflow (future) | Stockflow → Nissomarket (allocation + reconciliation) |
| Receipts, transfers, waste, stocktake | Stockflow | Stockflow → Nissomarket (allocation adjustments) |
| Available-to-sell for Nissomarket checkout | **Nissomarket `store_inventory`** | Stockflow grants allocation → Nissomarket; Nissomarket owns local available/reservations |
| Reservations during checkout | Nissomarket | Nissomarket → Stockflow (reservation events) |
| Sales/deductions | Nissomarket order + Stockflow physical ledger | Nissomarket → Stockflow; Stockflow confirms |
| Customer/order PII | Nissomarket | Never send to Stockflow unless explicitly required and contracted |
| Low-stock alerts | Stockflow and/or Nissomarket | Both may alert; dedupe by variant/event |

For the interim (before Stockflow is live), `store_inventory` in Nissomarket is authoritative for both physical and available stock. The integration must not flip this silently.

### 3.1 One authority per question

Do not ask “who owns stock?” without naming the question:

| Question | Authority in MVP | Authority after Stockflow |
|---|---|---|
| How much physical product exists? | Nissomarket `store_inventory.on_hand` | **Stockflow `physical_on_hand`** |
| How much may Nissomarket sell right now? | Nissomarket `store_inventory.available` | **Nissomarket `store_inventory`**, limited by the last Stockflow allocation |
| Which checkout holds a unit? | Nissomarket `stock_reservations` | **Nissomarket `stock_reservations`** |
| Can another sales channel sell the same unit? | Not applicable (one channel) | Requires an atomic Stockflow reservation or exclusive allocation; otherwise **no global guarantee** |
| Receipts/transfers/waste | Nissomarket | Stockflow |

The allocation is the bridge: Stockflow grants a quantity to the store, and Nissomarket cannot sell beyond that quantity. This keeps one authority for Nissomarket’s available-to-sell number while Stockflow remains the physical ledger. In integrated mode, `store_inventory.on_hand` is the allocated sellable on-hand, not a second global physical count.

## 4. Required future API contract (proposal)

Base URL and auth to be agreed. Recommended: HTTPS, service-to-service credentials, signed requests (HMAC) or OAuth2 client credentials, IP allowlist, request IDs. No public anonymous access.

### 4.1 Health and capabilities

`GET /v1/health`

```json
{ "status": "ok", "version": "1.0", "capabilities": ["stock", "reservations", "movements", "webhooks"] }
```

`GET /v1/capabilities` — feature discovery; the integration must not assume reservation or allocation support until advertised. For the allocation model, Stockflow must expose an allocation/grant endpoint or an `allocated_to_nissomarket` field with a monotonic `allocation_version`, plus the unambiguous physical/reservation fields above.

### 4.2 Stock lookup

Field names are intentionally unambiguous. Nissomarket must not consume a generic `available` field.

```json
{
  "sku": "NS-tomatoes-cherry",
  "store": "satpayev",
  "unit": "package",
  "physical_on_hand": "12.000",
  "physical_reserved_total": "4.000",
  "physical_reserved_by_channel": {
    "nissomarket": "2.000",
    "other_channels": "2.000"
  },
  "allocated_to_nissomarket": "8.000",
  "nissomarket_local_reserved": "2.000",
  "nissomarket_safety_stock": "0.000",
  "nissomarket_available_to_sell": "6.000",
  "allocation_version": 17,
  "physical_version": 42,
  "updated_at": "2026-12-11T09:00:00Z"
}
```

Semantics:

| Field | Meaning |
|---|---|
| `physical_on_hand` | Physical stock in Stockflow for this SKU/store, across all channels |
| `physical_reserved_total` | Active reservations known to Stockflow, all channels |
| `physical_reserved_by_channel` | Breakdown. `nissomarket` is Stockflow’s view of Nissomarket reservations (may lag); `other_channels` is everything else |
| `allocated_to_nissomarket` | Exclusive cap granted to Nissomarket; **not** reduced by Nissomarket local reservations |
| `nissomarket_local_reserved` | Nissomarket’s authoritative local reservation total |
| `nissomarket_safety_stock` | Local safety buffer |
| `nissomarket_available_to_sell` | `allocated_to_nissomarket - nissomarket_local_reserved - nissomarket_safety_stock`; authoritative for Nissomarket checkout |
| `allocation_version` | Monotonic version of the allocation |
| `physical_version` | Monotonic version of Stockflow physical data |

**Does Stockflow `reserved` include other channels?**

The contract requires `physical_reserved_total` to include **all channels Stockflow knows about**, and `physical_reserved_by_channel` to expose the breakdown. If Stockflow only tracks its own reservation system, it must not call the field a total: the integration is not eligible for allocation mode, because Nissomarket cannot distinguish other-channel holds. In that case, Stockflow may expose `stockflow_reserved_only`, and the owner must either use strong mode or keep Stockflow out of checkout availability.

Nissomarket never uses `physical_reserved_total` to calculate its local available-to-sell. It uses `nissomarket_local_reserved` against the exclusive allocation. The physical reserved figure is for reconciliation and allocation safety.

Mapping to the MVP table:

| Nissomarket field | Stockflow field |
|---|---|
| `store_inventory.on_hand` (integrated mode) | `allocated_to_nissomarket` (the local allocation cap) |
| `store_inventory.reserved` | `nissomarket_local_reserved` (local authority; Stockflow’s copy may lag) |
| `store_inventory.safety_stock` | `nissomarket_safety_stock` |
| computed `available` | `nissomarket_available_to_sell` |
| — | `physical_on_hand` (reconciliation only; never copied as local on-hand) |

The allocation is applied as an `allocation` movement so `on_hand` changes around existing local reservations. `physical_reserved_total` and its channel breakdown are not local fields.

Batch:

`POST /v1/stock/batch`

```json
{ "store": "satpayev", "skus": ["NS-...", "NS-..."] }
```

Response includes the same unambiguous fields per SKU and per-item errors; never fails the whole batch for one unknown SKU. If a field is missing, Nissomarket treats it as a contract violation, not as zero.

### 4.3 Reservations

In **allocation mode**, these calls are asynchronous event mirrors and are not the local authority. In **strong mode**, `POST /v1/reservations` must be atomic and is called before order creation; a timeout fails checkout closed.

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

### 4.6 Allocation grant (required for allocation mode)

`POST /v1/allocations`

Headers: `Idempotency-Key`.

```json
{
  "allocation_id": "uuid",
  "store": "satpayev",
  "allocation_version": 18,
  "items": [
    { "sku": "NS-tomatoes-cherry", "allocated_to_nissomarket": "8.000" }
  ]
}
```

Rules:

- `allocated_to_nissomarket` is the maximum Nissomarket may sell; it is not physical `physical_on_hand`.
- `allocation_version` is monotonic; older versions are ignored.
- The allocation must be exclusive to Nissomarket for the covered SKUs. Overlapping allocations with another channel are a contract violation and can oversell.
- Applying an allocation must not overwrite local `nissomarket_local_reserved`; it adjusts sellable quantity around active reservations.
- If Stockflow cannot guarantee exclusivity, it must not claim global oversell prevention; use strong mode instead.

### 4.7 Product reference sync

`POST /v1/products/upsert` (Stockflow side)

Fields: SKU, name (optional), unit, barcode, category code, active flag. Prices are **not** sent unless Stockflow explicitly needs them for receipts; even then they are reference-only.

Stockflow must not create products in Nissomarket. Unknown SKUs are quarantined and reported.

## 5. Synchronization direction and timing

### 5.1 Initial sync

1. Export Nissomarket product/variant/SKU list.
2. Stockflow imports or maps SKUs.
3. Return a mapping report.
4. Stockflow sends opening physical stock and an initial exclusive allocation per SKU/store.
5. Nissomarket validates SKUs, units and quantities; quarantines mismatches.
6. Nissomarket initializes `store_inventory` only from the approved allocation; it never invents physical stock.
7. Only after reconciliation, enable reservations.

### 5.2 Runtime (allocation mode)

Chosen mode for a future launch: **allocation mode with local Nissomarket reservations.**

- Stockflow grants/updates an exclusive allocation per store and variant (`allocated_to_nissomarket`, `allocation_version`).
- Nissomarket applies the allocation through an `allocation` movement, not by blindly overwriting a live local `on_hand` that has reservations.
- Checkout locks `store_inventory`, checks local `available`, and reserves locally. It does not wait for Stockflow.
- Nissomarket sends reservation/release/consume events asynchronously to Stockflow with idempotency keys.
- Stockflow confirms physical movements and may reduce future allocations if physical stock is lower.
- Low-stock alerts are deduplicated by variant and event.

What this guarantees:

- **Within Nissomarket:** no oversell beyond the local allocation, because checkout uses one transactional row and `nissomarket_local_reserved`.
- **Across all channels:** no guarantee unless Stockflow provides an atomic reservation API or an exclusive allocation that no other channel can consume. Allocation can still oversell if two channels receive overlapping quotas; the allocation contract must guarantee exclusivity and `physical_reserved_by_channel.other_channels` must be accurate.
- **When Stockflow is offline:** checkout may continue within the last confirmed allocation, then must block. No new allocation is invented. Events queue and replay.

### 5.3 Strong mode (optional, not default)

If the owner requires a global oversell guarantee, Nissomarket must call a synchronous Stockflow atomic reservation endpoint before creating the order. If Stockflow is unavailable or times out, checkout **fails closed** (or uses a small pre-approved reservation buffer). This sacrifices offline checkout. It must not be called “optional” while promising global consistency.

Do not mix the two modes per order.

## 6. Conflict resolution

| Conflict | Rule |
|---|---|
| Stock snapshot arrives twice | Idempotent by `event_id` + `version`; ignore older version |
| Snapshot version older than local | Reject/ignore, log; never regress local stock blindly |
| Reservation accepted locally but rejected by Stockflow | Mark order `stock_conflict`, alert staff, do not silently cancel; offer substitution/refund; future allocations are reduced |
| `physical_on_hand` is 0 but local allocation is positive | Freeze new sales for that SKU, alert staff, let existing reservations finish; do not overwrite local available without an allocation adjustment |
| Two channels receive overlapping allocations | Contract bug; freeze SKU, reconcile, require exclusive allocation or atomic reservations |
| Stockflow allocation version older than local | Ignore; do not regress a newer allocation |
| Allocation applies while reservations active | Apply as an allocation delta that preserves `nissomarket_local_reserved`; if a reduction would make local `on_hand < reserved`, reject/defer and alert |
| Reservation release after consume | Reject; no stock change |
| Duplicate sale movement | Idempotency key per order item; second is no-op |
| Unknown SKU | Quarantine; do not create a product automatically |
| Unit mismatch (kg vs package) | Hard fail; require mapping correction |
| Clock skew | Use event `occurred_at` + server receive time; reject stale events beyond a threshold |
| Partial batch failure | Process per-SKU, return per-item errors; do not mark entire batch failed |

Never use “last write wins” on quantities without a version. Quantities are absolute snapshots or deltas with idempotency, not blind overwrites. The local `reserved` value is never overwritten by a Stockflow snapshot; allocations adjust sellable stock around it.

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

Mock-contract gate (can pass before real API):

1. Mock implements all documented endpoints and error codes.
2. Exclusive allocation + allocation version tests pass.
3. Duplicate reservation/release/consume/movement requests are idempotent.
4. Offline mode continues within the last allocation and blocks when exhausted.
5. Replay/clock-skew/signature tests pass.
6. Reconciliation produces zero unexplained drift on fixtures.

Real-integration gate (cannot pass until Stockflow exists):

1. Contract and auth are signed off by both teams.
2. Real reservation/allocation semantics are proven, including exclusivity.
3. Shadow/allocation reconciliation is stable for the agreed period.
4. Rollback to local stock is tested.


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

- Whether Stockflow supports exclusive allocations and monotonic `allocation_version`.
- Whether the owner accepts local allocation mode (offline checkout possible, no global oversell guarantee) or strong synchronous mode (fail closed when Stockflow is unavailable).
- Whether Stockflow supports decimal quantities and package vs kg.
- Webhook vs polling; acceptable latency.
- Authentication method and network path.
- Who creates SKU/barcodes and how renames are handled.
- Data retention and audit requirements for stock movements.
- Whether Stockflow may receive an internal order reference only (recommended) or any customer data (not recommended).
