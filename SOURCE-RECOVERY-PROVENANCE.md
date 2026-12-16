# Nissomarket 2.0 — Source Recovery Provenance

Phase: 22B.1–22B.2  
Recovery branch: `recovery/staging-source-22b`  
Date: 2026-12-16

## Source control point

- Staging deployment: `58223c81-fa2f-4729-82be-acb1b7a72a8b`
- Image digest: `sha256:e86e086daef53dabbfcf010187f544ebed873b518134b145546534f89d7b93da`
- Runtime files: 131
- Runtime SHA-256 verification: 131/131 matched the Phase 20B.5 release manifest and the
  running Staging container.
- Source manifest: `PHASE-20B.5-RELEASE-MANIFEST.json`
  (`af891bc6a2a77f2898787a8cd1b07c17e16c7a56da2c0f841a1237a4ec0a8590`)

Earlier Phase 22A investigation established that the current Staging build has no Git
commit/branch provenance. The deployment metadata records commit `null` and branch `null`.
This branch therefore starts a new, explicit source-recovery lineage; it does not claim that
the existing Staging image was built from this commit.

## Repository lineage

This branch was created as a root recovery branch in a separate repository directory. It is
not based on, rebased onto, merged with, or pushed to `main`. The legacy Production source
on `main` remains untouched. No force push was used.

## Included source

The commit includes:

- the exact 131-file Staging runtime source set (all runtime files verified 131/131),
  including package.json, package-lock.json, 38 SQL migrations plus migration metadata,
  deployed scripts, CSS/JS/assets, PWA files and data/products.json;
- `.dockerignore`;
- existing build/config/support files: Dockerfile, Dockerfile.migrate, railway.toml,
  docker-entrypoint.sh, `.env.staging.example`, README.md, RELEASE-MANIFEST-phase19.json;
- existing scripts (excluding the temporary `scripts/backup-crypto.js.phase187-tmp`);
- `.gitignore`;
- this provenance document.

`assets/uploads/**` is included because those files are part of the 131-file runtime
manifest and running image. Dynamic `/app/storage/uploads`, `/storage/`, `/uploads/`,
backups, database dumps and local staging data are not included.

## Deliberately excluded from this commit

- `tests/` — 10 local test files were excluded from this recovery commit because the current
  auth/product/order tests reference local `/tmp` secret files and contain local disposable
  database credentials. No credential values are reproduced here. Test sanitization and
  `test:auth` repair are Phase 22B.3 work under separate approval.
- `backups/` — ~1.1 GB local backup/test artifacts.
- `staging-data/` — local reference/test data.
- `/storage/` and top-level `/uploads/` — dynamic storage data.
- `.env` and any real credentials, private keys or Railway secrets.
- temporary scripts/files, logs, browser artifacts.

The 1.1 GB backups directory was left in place and was not deleted.

## Build-state caveat

The live Staging image was built by Railpack with Node v18.20.8 using `npm install`; the
committed Dockerfile specifies Node 22.23.1 and the local railway.toml specifies the
Dockerfile builder. The live image therefore is not a byte-verified build of this repository
configuration. No Dockerfile, railway.toml, package.json or package-lock.json was changed in
this phase. Build-path reconciliation requires a separate approval.

## Security controls

- The selected source set was scanned for private keys, tokens, local secret paths,
  credentials and large artifacts before commit.
- No `.env` file was committed; `.env.staging.example` contains placeholders only.
- No database dumps, customer data, backups or dynamic uploads were committed.
- The security scan and its exclusions are documented in
  `PHASE-22B-SECURITY-SCAN-REPORT.md` (outside this repository, with the Phase 22B reports).

## Preservation

Before Git operations, a read-only preservation copy was created outside the repository:
`/Users/bahromzon/.nissomarket-phase22b-source-preservation/`.
It contains the exact runtime archive, the 160-file recovery source archive, the original
release manifest, deployment/image evidence, build log and SHA-256 manifests. The original
local archives and backups remain in place.
