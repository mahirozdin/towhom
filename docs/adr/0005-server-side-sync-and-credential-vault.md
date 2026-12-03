# ADR-0005: Server-side sync ownership, no body persistence, credential vault

- **Status:** Accepted
- **Date:** 2026-12-03
- **Sources:** blueprint §5.1–5.2, §9.1, §14.2, §14.1, §14.5, §0.3, §20.3; owner decision D-04
- **Invariants:** I-03, I-06, I-10

## Context

The owner decided that all mail is synchronized through the backend so classification is standardized, built in and free
(D-04). v1.0 already used server-side sync with transient bodies; v2.0 keeps it ([decision log](../reference/decisions.md)).
The trade-off is recorded in the blueprint ([why server-side sync](../architecture/overview.md#why-server-side-sync-recorded-trade-off)):

- **For (decisive):** identical, free classification for everyone, 24/7, devices off; zero inference and zero
  provider-protocol load on clients; a web client is possible (browsers cannot open IMAP/SMTP sockets); one sync
  implementation (Rust) instead of one per client platform; agents, webhooks and push work while clients are offline.
- **Against (accepted cost):** the backend stores full-mailbox credentials for every user (highest-value security target);
  free-tier cost of long-lived connections per mailbox; "Sign in with Google/Microsoft" needs the publisher's own OAuth
  registration ([ADR-0009](0009-provider-presets-and-auth.md)); privacy is "transient processing", not end-to-end encryption;
  an operator outage stops sync for cloud users (self-hosting is the answer).

## Decision

- **[DECISION] Core model** ([core model](../architecture/overview.md#core-model)): the provider is the source of truth and
  performs transport; the backend is the single sync hub (credentials, long-lived connections, transient content processing,
  decision model, metadata, push, AI gateway, agent API, billing); the client talks **only** to the backend over HTTPS +
  WebSocket and makes no provider connections (I-03). Self-hosted is the same backend and client at a custom address
  ([ADR-0013](0013-self-hosted-push-relay-custom-server.md)).
- **[DECISION] No body persistence** (I-06): message bodies, raw MIME, attachments, AI prompts/responses and full-body
  embeddings are never written to backend disk, persistent queues, logs, backups or third-party observability. Metadata and
  classification outputs are persistent. Content-derived fields (subject, snippet) are minimized and encrypted. Full
  retention matrix: [data model](../architecture/data-model.md).
- Limits of RAM-only processing: swap, core dumps, APM and request tracing of bodies are disabled; bounded buffers and
  timeouts; best-effort zeroization (no absolute guarantee). If spilling would be required, stream or use a provider draft.
  Backups contain only permitted metadata, encrypted secrets and billing; a restore re-applies deletion tombstones and revocations.
- **[DESIGN] Credential vault** (I-10; [threat model](../security/threat-model.md)): passwords and app passwords are full-mailbox,
  unscopable credentials and the most sensitive data in the system. Vault writes go through a single service; ciphertext,
  nonce and key version live in a table (`provider_secrets`) reachable only by a dedicated database role; data-encryption
  keys are wrapped by a KMS/secret-store key that never enters the database; per-organization key reference; rotation;
  decryption only in connection-manager workers and only in memory; never logged. Disconnecting a mailbox deletes its secret
  immediately. The provider credential belongs to the mailbox account, not to a user. BYOK keys use the same vault with
  explicit consent ([AI gateway](../architecture/ai-gateway.md)).
- The connect screen states in plain language that the credential is stored encrypted on the chosen backend.
- ToWhom is **not end-to-end encrypted** and never advertises E2EE ([privacy and compliance](../security/privacy-compliance.md)).
- Retention numbers and backup/region defaults: [ADR-0015](0015-retention-deletion-backup-region.md).

## Alternatives

- **Client-side sync (each client connects to the provider).** Rejected: no web client (browsers cannot open IMAP/SMTP
  sockets), one sync implementation per platform, client inference/protocol load, and classification would not be identical
  for every user and device.
- **Serverless/accountless client mode.** Removed from product (D-05; [ADR-0013](0013-self-hosted-push-relay-custom-server.md)).
- **Persisting bodies or a backend full-text/vector index.** Rejected: no plaintext full-text index and no persistent
  embeddings on the backend; AI search is transient ([sync — cache and search](../architecture/sync.md#cache-search-threading-and-attachments)).
- **End-to-end encryption.** Not possible: the backend must read mail transiently; users who distrust the operator self-host.

## Consequences

- Accepted High risk: the backend stores full-mailbox credentials for every user — vault design, penetration test, least
  privilege, self-hosting option ([risks](../reference/risks.md)).
- Accepted Medium risk: free-tier cost of connections + inference per mailbox ([capacity and cost](../benchmarks/capacity-and-cost.md)).
- Operator outage stops sync for cloud users; the client shows the last-sync banner and keeps offline actions.
- Every retry re-fetches bodies from the provider instead of a spool ([ADR-0007](0007-postgres-jobs-outbox-leasing.md)).

## Enforcement

- **E08** privacy: body, attachments and prompts absent from PostgreSQL, queues, backups, logs and traces (schema scan +
  log/queue leak scan) — the "no-body-persistence proof" (I-06). **E07** all devices off.
- Vault access tests and log allowlist scan (I-10); restore-purge tests; penetration test before GA ([testing](../quality/testing.md)).
- I-03: review + client network-layer test (wired in Foundation, TODO P6).
- Path rule `.claude/rules/credentials.md` for `auth`, `connection-manager`, `storage` crates.
- Phase wiring (TODO): vault and storage in P5; connection manager in P8; E07/E08 and penetration test in P17.
