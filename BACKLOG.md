# Nissomarket 2.0 — Backlog

## Buyer Auth Cookie Host-Prefix Migration (OPEN — not part of Phase 23.1.6E)

Tracked from Phase 23.1.6D finding M3. Current cookie names remain unchanged for compatibility in Phase 23.1.6E.

- Migrate `nissomarket_customer_session` and `nissomarket_customer_csrf` to `__Host-` prefixed names.
- Require the `__Host-` invariants: `Secure`, `Path=/`, and no `Domain` attribute.
- Define compatibility and invalidation behavior for existing buyer sessions.
- Add a browser test for protocol-relative/domain cookie-tossing from a sibling subdomain.
- Do not roll this into the current buyer-auth HTTP hardening phase without a separate compatibility review.

## Buyer Account Addresses API (BLOCKED — Phase 23.2.1)

The existing `customer_addresses` schema cannot yet support the requested buyer account address API without a separate database-privilege review/migration:

- `nissomarket_auth` and `nissomarket_catalog` have no `SELECT`, `INSERT`, `UPDATE`, or `DELETE` privileges on `public.customer_addresses`.
- `nissomarket_app` has only `SELECT` on the table and is not the application login role used by the API.
- The existing `customer_addresses_one_default` unique index is keyed by `customer_id`, not `account_id`. A legacy default address (`account_id IS NULL`) therefore prevents a buyer account address from becoming the account default, while legacy addresses must remain untouched.

Proposed minimal follow-up migration (not applied; requires separate approval):

- Grant the chosen account API role (`nissomarket_auth` or a dedicated least-privilege role) `SELECT`, `INSERT`, `UPDATE`, `DELETE` on `public.customer_addresses`.
- Replace `customer_addresses_one_default` with two partial unique indexes:
  - one default per `customer_id` where `is_default AND account_id IS NULL`;
  - one default per `account_id` where `is_default AND account_id IS NOT NULL`.
- Add account-address API/service tests against the migrated schema.

No address records, legacy addresses, or customer records were modified in Phase 23.2.1.
