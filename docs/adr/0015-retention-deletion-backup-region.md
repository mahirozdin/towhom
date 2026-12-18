# ADR-0015: Metadata retention, deletion, backup, data region

- **Status:** Proposed defaults
- **Date:** 2026-12-03
- **Sources:** blueprint §9.1, §9.2, §9.3, §9.5, §5.1, §5.4, §6.4, §14.2, §14.5, §18.3, §20.2, §19.3 (ADR-015)
- **Invariants:** I-06, I-15

## Context

- ToWhom's backend reads every message transiently so classification is identical for everyone; it stores
  metadata and classification only. Its privacy promise is "transient processing", not end-to-end
  encryption ([overview](../architecture/overview.md), blueprint §5.1, §14.5).
- Content-derived fields (subject, snippet) are not harmless merely because bodies are absent; backups,
  logs, queues and traces are the usual leak paths ([data model](../architecture/data-model.md), blueprint §9.1).
- Retention numbers, deletion SLA and the official cloud region are proposals awaiting owner confirmation
  ([open items](../reference/open-items.md), blueprint §20.2).

## Decision

Detail: [data model → data ownership and retention matrix](../architecture/data-model.md#data-ownership-and-retention-matrix),
[retention defaults](../architecture/data-model.md#retention-defaults),
[privacy and compliance](../security/privacy-compliance.md), [observability](../operations/observability.md).

- **[DECISION] Never persisted on the backend (I-06):** message bodies, raw MIME, attachments, AI
  prompts/responses and full-body embeddings — not on disk, persistent queues, logs, backups or third-party
  observability. Metadata and classification outputs are persistent; content-derived fields are minimized and
  encrypted.
- **RAM-only limits.** Swap, core dumps, APM and request tracing of bodies are disabled; bounded buffers and
  timeouts; best-effort zeroization (no absolute guarantee). If spilling would be required, stream or use a
  provider draft instead.
- **Backups** contain only permitted metadata, encrypted secrets and billing; a restore re-applies deletion
  tombstones and revocations.
- **[PROPOSED] Retention defaults (configuration-driven):** event replay 7–30 days; redacted logs 7–30 days;
  audit 90 days (longer for organizations by policy); backups 30 days; deletion completed within 30 days
  subject to legal exceptions. Billing ledger: statutory retention.
- **Disconnect and deletion.** Disconnecting a mailbox revokes credentials (secret deleted immediately),
  cancels jobs, deletes its metadata and classification and removes related webhook/agent access. Account
  deletion and export are tested end to end.
- **[DECISION] Account deletion and organizations (owner decision KR44, P17.03).** A personal organization and a
  single-member team organization are erased whole, from other organizations only the membership is removed, and
  the owner of a team organization that still has other active or invited members is refused (`DELETE /v1/me` →
  `409 owner_of_team`) until they remove them, so nobody else's data is lost (an ownership-transfer path is added
  when transfer exists).
- **[PROPOSED] Region and keys.** The official cloud starts in a single EU region; `kms_key_ref` and
  `data_region` columns exist per organization (single region and shared key hierarchy in MVP, see
  [ADR-0010](0010-tenancy-roles-policy-audit.md)).
- **Operations.** Proposed RPO/RTO 1 h / 4 h for metadata (to validate); never a body, subject, key or prompt
  in observability.
- **Client.** Sign-out deletes the local cache by default; purge is transactional; crypto-erase by key
  rotation because secure deletion on SSDs is not guaranteed.
- **No training, opt-in telemetry (I-15).** User mail is never used to train a global model; telemetry is
  aggregate and opt-in, without body, subject or sender.

## Alternatives

- **Persisting bodies or embeddings server-side for search and AI** — rejected: no persistent server-side
  embeddings or vector indexes and no plaintext full-text index on the backend (blueprint §8.6, §9.4).
- **Multi-region or per-tenant KMS at launch** — not in MVP; the schema columns keep it open (5-year vision:
  data region, per-tenant KMS).
- **Status quo of keeping logs/backups unfiltered** — rejected by the retention matrix.

## Consequences

- AI search cannot promise full semantic coverage of the archive.
- Restores must re-apply tombstones and revocations; a restore drill is required.
- Zeroization is best effort; the privacy narrative must say "transient processing", never E2EE.
- Retention and deletion numbers may change on owner confirmation without architectural impact.

## Enforcement

- Acceptance test **E08** (schema scan + log/queue leak scan; export and delete verified) —
  [acceptance matrix](../quality/acceptance-matrix.md); schema scan and log allowlist scan wired in `TODO.md`
  P5, end-to-end deletion/export in P17.
- Database restore-with-purge tests and log/backup leak scans ([testing](../quality/testing.md)), wired in
  `TODO.md` P5; backup-restore drill in P18.
- Telemetry/log schema allowlist for I-15 wired in `TODO.md` P5.
- Critical paths: `.claude/rules/credentials.md`, `.claude/rules/tenancy.md`, `.claude/rules/mime-reader.md`.
