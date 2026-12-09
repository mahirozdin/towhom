---
paths:
  - "backend/crates/auth/**"
  - "backend/crates/connection-manager/**"
  - "backend/crates/storage/**"
---
# Credentials & auth — critical path

- **K1 extra gate:** `npm run verify:task -- <touched crate>` plus the credential-vault access tests and the
  log leak scan (`cargo test -p domain -p storage`: `tests/log.rs`, `tests/log_scan.rs`; backup part TODO P17).
- **Invariants:** I-10 (credentials only in encrypted vault), I-06 (no bodies persisted, ever).
- **Must:**
  - Vault writes go through one service; ciphertext, nonce and key version live in `provider_secrets`, reachable
    only by a dedicated database role.
  - Data-encryption keys are wrapped by a KMS/secret-store key that never enters the database; per-organization
    key reference; rotation and immediate revoke are supported.
  - Decrypt only inside connection-manager workers and only in memory; bounded buffers, timeouts, best-effort
    zeroization.
  - Disconnecting a mailbox deletes its secret immediately, cancels its jobs and removes related agent/webhook access.
  - Accept passwords and app passwords only over TLS; store BYOK keys only after explicit consent.
  - OAuth (provider and product login): system browser, PKCE S256, state + nonce, exact redirect URIs,
    issuer/audience validation, short-lived access tokens, rotating refresh with single-flight, reconnect flow.
  - Product-account identity stays separate from mailbox credentials; recent-authentication step-up for
    high-risk actions; session and device revocation.
  - Connection-manager workers own account leases with fencing epochs: two workers never drive one mailbox.
- **Never:**
  - Log, trace, echo or return a password, app password, OAuth token or BYOK key — not in errors, dead-letter
    rows, audit events or support tooling.
  - Store a provider credential or BYOK key on any client, or expose one through any API response.
  - Write a body, raw MIME, attachment, prompt or embedding to disk, a queue, a job row, a log or a backup;
    jobs carry IDs and pointers only.
  - Collect the product-account password in an embedded credential view.
  - Build a plaintext full-text index on the backend.
- **Traps:**
  - Passwords and app passwords are full-mailbox credentials and cannot be scoped: the most sensitive data in
    the system, and the highest-value target the server-side design accepts.
  - Subject and snippet are content-derived, not harmless: minimized and field-encrypted; lookups use a
    tenant-scoped keyed hash with rotation.
  - RAM-only is best-effort: swap, core dumps, APM and body tracing must be off; if a flow would spill a body,
    stream or use a provider draft instead.
  - A backup restore must re-apply deletion tombstones and revocations — deleted secrets must not come back.
- **Detail:**
  - [Credential vault](../../docs/security/threat-model.md#credential-vault) ·
    [Auth and access](../../docs/security/threat-model.md#auth-and-access) ·
    [Threat model](../../docs/security/threat-model.md#threat-model)
  - [Authentication reality](../../docs/architecture/providers.md#authentication-reality) ·
    [Retention matrix](../../docs/architecture/data-model.md#data-ownership-and-retention-matrix)
  - [ADR-0005](../../docs/adr/0005-server-side-sync-and-credential-vault.md) ·
    [ADR-0007](../../docs/adr/0007-postgres-jobs-outbox-leasing.md) ·
    [ADR-0015](../../docs/adr/0015-retention-deletion-backup-region.md)
