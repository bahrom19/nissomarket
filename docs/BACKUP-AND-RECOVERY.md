# NISSOMARKET — PHASE 2: STORAGE AUDIT, BACKUP AND RECOVERY

Status: **audit and design only**. No backup command in this document was executed, no volume was modified and no production data was copied.

## 1. Executive summary

The current app persists two kinds of data:

1. **Products:** `products.json` on the Railway volume (or `/app/data` if storage fails).
2. **Uploaded images:** files under the uploads directory on the same volume (or `/app/assets/uploads` on fallback).

Orders are **not** stored server-side; they live in the buyer’s browser `localStorage` and in WhatsApp messages. There is no automated backup, no restore drill and no server-side order history.

This is acceptable for a prototype but not for a production marketplace. The highest-risk findings are:

- If `STORAGE_DIR` is missing or the volume is not mounted, the app silently falls back to ephemeral `/app` storage.
- A writable check failure changes paths at runtime; the app keeps returning healthy while writes go to a non-persistent location.
- Corrupt `products.json` is renamed and replaced with seed data, which can hide data loss.
- Uploaded images are not checksummed, versioned or backed up.
- Git contains seed products, not production admin changes.
- There is no tested restore procedure.

## 2. Storage paths: exact behavior from code

`server.js` defines:

```js
const ROOT = __dirname;
const STORAGE_DIR = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : "";
let DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : (STORAGE_DIR || path.join(ROOT, "data"));
let UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : (STORAGE_DIR ? path.join(STORAGE_DIR, "uploads") : path.join(ROOT, "assets", "uploads"));
let PRODUCTS_FILE = path.join(DATA_DIR, "products.json");
```

### 2.1 Path matrix

| Environment | `DATA_DIR` | `PRODUCTS_FILE` | `UPLOAD_DIR` | Persistent? |
|---|---|---|---|---|
| Local repo, no env | `<repo>/data` | `<repo>/data/products.json` | `<repo>/assets/uploads` | Local disk only |
| Railway, `STORAGE_DIR=/app/storage` | `/app/storage` | `/app/storage/products.json` | `/app/storage/uploads` | Only if `/app/storage` is a mounted volume |
| Railway, `STORAGE_DIR` unset | `/app/data` | `/app/data/products.json` | `/app/assets/uploads` | Usually ephemeral container filesystem |
| Explicit `DATA_DIR=/x` | `/x` | `/x/products.json` | default/`UPLOAD_DIR` | Depends on mounts |
| Explicit `UPLOAD_DIR=/y` | default/`DATA_DIR` | depends | `/y` | Depends on mounts |

Important: `DATA_DIR` and `UPLOAD_DIR` are independent. Setting only one can place products and photos on different filesystems/volumes.

### 2.2 What is verified vs unverified

Verified from the repository:

- the path logic above;
- `railway.json` contains only start command, healthcheck and restart policy;
- `.gitignore` contains `storage/`, `.env`, temp/broken files;
- `data/products.json` exists in Git (12 products at audit time);
- `assets/uploads/` contains only `.gitkeep` in the local checkout.

**Not verified from the repository:**

- Railway’s actual `STORAGE_DIR`/`DATA_DIR`/`UPLOAD_DIR` values;
- the actual Railway volume mount path;
- whether `/app/storage` is backed up by Railway;
- whether the production volume currently contains additional products/uploads;
- whether production uses one replica (the UI previously reported one, but this must be checked at deployment time).

Do not state that Railway volumes are configured correctly without checking the Railway dashboard and runtime logs. The repository’s `railway.json` does **not** declare a volume.

### 2.3 Do products and photos share a volume?

- If `STORAGE_DIR=/app/storage` and both derived paths are used, **yes**: `products.json` at the volume root and images under `uploads/`.
- If only `DATA_DIR` or `UPLOAD_DIR` is set, they may not share a volume.
- If `STORAGE_DIR` is not set, neither is guaranteed persistent.
- The code does not verify that both paths are on the same filesystem or volume.

This must be validated in Railway before relying on “one volume contains everything”.

## 3. Startup and fallback behavior

`ensureWritableStorage()`:

1. Creates `DATA_DIR` and `UPLOAD_DIR`.
2. Checks `W_OK` on both.
3. On failure, if `STORAGE_DIR` is set:
   - logs an error;
   - changes `DATA_DIR` to `<repo>/data`;
   - changes `UPLOAD_DIR` to `<repo>/assets/uploads`;
   - recreates `PRODUCTS_FILE`;
   - **continues running**.
4. If `STORAGE_DIR` is not set, it throws and the process fails.

Consequences of fallback:

- The app can appear healthy while writing to ephemeral storage.
- New uploads/products can disappear on the next restart.
- Existing volume data becomes invisible until restart/repair, creating apparent loss.
- The fallback log may be missed; `/api/health` still returns 200.
- A second process/restart can seed from the project JSON and overwrite expectations.
- Backups taken from the volume will not include fallback writes.

This is a **high-severity operational risk**. Recommended change (future): fail fast in production when `STORAGE_DIR` is configured but unwritable, or expose `storage_mode=fallback` in health and block admin writes. Do not implement silently.

`migrateLocalUploads()` copies non-hidden files from `<repo>/assets/uploads` to `UPLOAD_DIR` at startup, skipping existing names. It:

- does not verify checksums;
- does not overwrite newer files;
- runs every boot;
- can copy stale committed/local files into a volume;
- is not a backup or migration tool.

`readProducts()`:

- if `products.json` is missing, seeds from project `data/products.json` or `js/products.js`;
- if JSON is corrupt, renames it to `products.json.broken-<timestamp>` and seeds;
- writes with temp file + rename (atomic on the same filesystem);
- has no locking across processes/replicas;
- reads on every API request (no cache), which is fine at low volume but couples request latency to disk.

## 4. Upload handling audit

Current flow:

- Admin uploads a base64 data URL via `POST /api/admin/upload`.
- Max request body: 12 MB.
- Max decoded file: 8 MB.
- Accepted types: JPEG, PNG, WebP by magic bytes.
- File is written directly to `UPLOAD_DIR` with a slug + timestamp name.
- Returned path: `uploads/<name>`.
- Served via `/uploads/<name>` with immutable caching.
- No server-side resize/crop; the admin client crops to 4:5 and compresses.
- No checksum stored, no image dimension check, no orphan cleanup, no deletion endpoint.
- No antivirus/decompression-bomb protection.
- Filename is derived from user input but slugified; path traversal is blocked on serving.
- Uploaded files are not backed up separately.
- If write fails midway, a partial file can remain (no temp+rename).

Risk: image-product consistency can break if a file is written but the product save fails, or vice versa. The schema should eventually use object storage + checksums + an orphan cleanup job.

## 5. `.gitignore` audit

Current (as audited):

```text
.DS_Store
node_modules/
.chrome*/
*.log
data/*.tmp
data/*.broken-*
storage/
.env
.env.*
```

Observations:

- `storage/` is ignored; a local storage volume copy would not be committed.
- `data/products.json` is **tracked**; it is seed content, not production truth.
- `data/*.broken-*` is ignored; corruption artifacts stay local but are not offsite.
- `assets/uploads/` is **not** ignored. If local uploads exist, `git add .` could commit customer/product images. Keep only `.gitkeep` and add an explicit ignore rule after a decision. Do not add ignore rules in this design-only phase without owner approval, because it could hide files from an intended deployment.
- `.env` is ignored; no `.env.example` currently exists. Document variable names separately.
- No ignore for OS/editor files beyond `.DS_Store`; not critical.

## 6. Backup requirements

### 6.1 Targets

| Data | Current | Target |
|---|---|---|
| Products/catalog | Volume JSON | PostgreSQL + logical backups/PITR |
| Product images | Volume files | Object storage + checksum manifest + versioning |
| Orders | Browser localStorage/WhatsApp | PostgreSQL + backups |
| Customers | Browser/WhatsApp | PostgreSQL, PII-protected backups |
| Inventory movements | None | PostgreSQL, append-only |
| Config/secrets | Railway variables | Secret manager/escrow; never in Git |
| Code/docs | Git | Git + tagged releases |
| Audit logs | None | PostgreSQL + immutable storage |

### 6.2 RPO/RTO proposal

For the production marketplace:

- **RPO:** ≤ 15 minutes for orders/inventory (PITR), ≤ 24 hours for images/catalog (or object versioning).
- **RTO:** ≤ 2 hours for storefront read; ≤ 4 hours for admin/checkout.
- Before PostgreSQL, a realistic RPO is the last manual volume/JSON export (up to 24 hours) and must be stated to the owner.

These are targets, not current guarantees.

### 6.3 Backup layers

1. **PostgreSQL managed backups** (daily full, WAL/PITR, 7–35 days).
2. **Daily logical dump** (`pg_dump -Fc`) stored encrypted offsite; separate bucket/account.
3. **Object storage versioning** for product images; lifecycle rules; checksum manifest.
4. **Volume snapshot** during the JSON phase; snapshot must include `products.json` and `uploads/` at a consistent point.
5. **Pre-migration backup** (JSON + uploads + DB dump) with a signed checksum list.
6. **Configuration backup**: variable names and non-secret values; secrets in a password manager/escrow.
7. **Git tag** for each deploy; docs branch for design records.

### 6.4 Retention

Suggested initial policy (owner approval required):

- 7 daily, 4 weekly, 12 monthly for database dumps.
- 30 days PITR if budget allows.
- 90 days for pre-migration snapshots.
- Images: versioning 30–90 days; deleted objects retained 30 days.
- Audit logs: 1–3 years, depending on legal/accounting requirements.
- Customer PII: minimize and define deletion/anonymization timeline.

### 6.5 Encryption and access

- Encrypt backups at rest (SSE-KMS or age/GPG) and in transit (TLS).
- Separate backup credentials from app credentials; read-only restore role.
- MFA on the backup provider.
- Restrict downloads; log access.
- Never put backups in the public web root.
- Test restoring to an isolated environment, not over production.

## 7. Restore runbooks

### 7.1 Current JSON + uploads (interim)

Use only after declaring an incident and freezing admin writes.

1. Stop the service (or set maintenance/read-only).
2. Identify the last verified backup set: `products.json`, `uploads/` manifest, checksums.
3. Provision a clean volume/path.
4. Restore `products.json` and uploads; verify SHA-256 manifest.
5. Set `STORAGE_DIR`/paths and start the app in a staging instance first.
6. Check `/api/health`, product count, image URLs, admin login.
7. Point production to the restored storage; keep the damaged volume untouched.
8. Verify storefront and a test order path without sending a real order.
9. Re-enable writes; monitor.

Do not overwrite the only copy. Do not “repair” JSON by reseeding before preserving the corrupt file.

### 7.2 PostgreSQL (future)

1. Declare incident; freeze writes; record timestamp.
2. Create a new database instance or restore to a new name; do not restore over the live DB.
3. Restore base backup + WAL to the target timestamp (PITR).
4. Validate schema migration version, row counts, FK checks, order/payment totals.
5. Restore object storage to the matching point; verify image checksums.
6. Run smoke tests: catalog, checkout with test stock, admin login, order lookup.
7. Switch the app connection string via secret/flag; keep old DB read-only for investigation.
8. Monitor errors, stock reconciliation, order creation.
9. Postmortem with exact RPO/RTO achieved.

### 7.3 Object storage

- Restore versioned objects to a new prefix/bucket.
- Compare manifest count and SHA-256.
- Update `product_images.storage_key` only via a migration, not manual row edits.
- Verify sample and all primary images.

## 8. Backup verification

At least monthly:

- restore the latest DB dump into staging;
- verify migration version, table counts and checksums;
- restore a random sample of images;
- run a read-only storefront smoke test;
- record RTO actual;
- fix failures before the next release.

A backup that has never been restored is not a verified backup.

## 9. Monitoring and alerts

Alert on:

- backup job failure or missed schedule;
- volume usage > 80%;
- database connection/storage errors;
- `storage_mode=fallback` or writable check failure;
- `products.json` parse failure / `.broken-*` creation;
- upload write failure;
- dead outbox events;
- restore drill failure.

Health endpoint should eventually expose DB/storage readiness without secrets. Do not return 200 when persistence is unavailable.

## 10. Privacy and retention

The current system stores order/customer data in browser localStorage and WhatsApp; there is no server-side retention control. The target system must define retention before import.

### 10.1 Personal data inventory

- Customer name, phone, optional email.
- Delivery address and free-text comments.
- Order history and payment/refund references.
- Consent records and privacy requests.
- Staff account data (name, email/phone, password hash, session metadata).
- Operational logs containing IP/user-agent; these are personal data in many jurisdictions.

### 10.2 Access

- Customers may access their own order via the guest token (hash stored; raw token returned once).
- Staff access is permissioned (`customers.read`, `privacy.manage`) and audited.
- Exports and anonymization require owner/manager approval.
- Stockflow receives no customer name, phone, address, email or comments; only SKU/quantity/internal order reference.

### 10.3 Retention proposal (owner approval required)

| Data | Proposed retention |
|---|---|
| Orders, payments, refunds | 5 years for accounting/tax, or the legal minimum |
| Customer name/phone/address | Retain while active; anonymize after inactivity (e.g. 24 months) unless an order/legal hold exists |
| Marketing consent | Until revoked + evidence retention |
| Privacy requests | 3 years after resolution |
| Audit logs | 2 years |
| Application logs | 30–90 days, redacted |
| Backups | 30–90 days; legal hold as required |
| Guest order tokens | 30 days after order completion/cancellation; revoke earlier on request |

These are proposals; legal review is required.

### 10.4 Anonymization and deletion

- Deletion of financial records is generally not allowed while accounting retention applies. Anonymize PII instead and keep a pseudonymous customer ID.
- Replace name/phone/email/address snapshots with null/`[deleted]` where business records permit; retain totals and order items.
- Record the request and completion in `privacy_requests`; audit the actor.
- Propagate deletion/anonymization to backups according to policy; document that immutable backups expire by retention.
- Do not reuse phone numbers as identity after anonymization without re-consent.

### 10.5 Guest tokens and logs

- Generate 256-bit CSPRNG tokens; store SHA-256/HMAC hashes only; expiry and revocation.
- Constant-time comparison; rate-limit lookup; never log or place raw tokens in URLs that are retained by analytics.
- Redact phone, email, address, token and free-text comments from logs, error trackers and Stockflow payloads.

### 10.6 Secure deletion

- Use crypto-shredding or provider deletion for encrypted backups when legally required.
- Verify deletion jobs; keep only the audit record, not the deleted PII.
- Do not delete the only copy of an active incident/audit record.

## 11. Security of backups

- Treat backups as sensitive: they contain PII, order history and possibly customer addresses.
- Encrypt, restrict, audit access, expire per policy.
- Do not email backups or store them in Git.
- Do not include `.env` secrets in the same archive as the database unless encrypted and access-controlled.
- Use separate keys for production/staging.
- Test deletion/anonymization propagation to backups according to policy.

## 12. Immediate recommendations (no code changes in this phase)

1. Verify Railway `STORAGE_DIR`, volume mount and contents via the dashboard before the next release.
2. Export `products.json` + uploads now and store two encrypted copies.
3. Decide whether production uploads live under `uploads/` or `assets/uploads/`; standardize before migration.
4. Add a backup manifest with checksums.
5. Plan a restore drill before PostgreSQL migration.
6. Treat fallback storage as an incident, not a normal mode.
7. Keep the old JSON/uploads for the agreed rollback window.
