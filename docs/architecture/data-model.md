# Data model and retention

> Last updated: 2026-12-30 — P26.05, P25.06, P25.05, P25.04, P25.03, P25.01, P24.02, P23.18, P22.39, P22.34, P22.33, P22.32, P20.26, P22.16, P21.17, P21.15, P20.20, P20.17, P21.12, P21.09, P21.08, P21.07, P21.06, P21.05, P20.15
> Source: blueprint §9.1–§9.5 · Owner of: what data lives where (provider/backend/client), retention defaults, the tenancy model, the PostgreSQL logical schema and the client SQLite schema

Related decisions: [ADR-0005 server-side sync, no body persistence, credential vault](../adr/0005-server-side-sync-and-credential-vault.md) ·
[ADR-0010 tenancy, roles, grants, policy engine, audit](../adr/0010-tenancy-roles-policy-audit.md) ·
[ADR-0015 retention, deletion, backup, data region](../adr/0015-retention-deletion-backup-region.md).
Invariants: I-06, I-09, I-10 (see `AGENTS.md`).

## Data ownership and retention matrix

**[DECISION]** The backend processes mail content transiently; only metadata and classification outputs are persistent. Message bodies, raw MIME, attachments, AI prompts/responses and full-body embeddings are never written to backend disk, persistent queues, logs, backups or third-party observability (invariant **I-06**, verified by acceptance test E08 in [acceptance-matrix.md](../quality/acceptance-matrix.md)). This does not automatically make content-derived fields (subject, snippet) harmless: they are minimized and encrypted.

| Data | Provider | Backend | Client |
|---|---|---|---|
| Raw MIME / body | Source of truth | Transient RAM/stream only | Selected offline scope, encrypted |
| Attachments | Source of truth | Transient stream only | On user download or offline scope, encrypted |
| IDs, folder/flags, timestamps | Source of truth | Required metadata | Cache |
| From / To / Subject | Source of truth | Minimum necessary, field-encrypted, access-controlled | Cache + FTS |
| Snippet, quotes, extracted body text | Source or derived | Not persisted by default | Cache + FTS |
| Category, scores, task outputs, reason codes | — | Persistent derived metadata | Cache |
| Full-text / vector embeddings, AI summaries | — | **Never persisted** | Optional summary cache only |
| Custom box text, automation policy | — | User-saved configuration | Cache |
| Provider credentials (password, app password, OAuth tokens), BYOK keys | Provider-issued | Envelope-encrypted vault | Never stored on the client |
| Device/push tokens, agent grants, audit | — | Minimized and protected | UI state only |
| Billing ledger | — | Statutory retention | Receipt cache |

Provider credentials and BYOK keys follow invariant **I-10**; the vault design is in [threat-model.md](../security/threat-model.md#credential-vault).

### Limits of RAM-only processing

Limits of RAM-only processing: swap, core dumps, APM and request tracing of bodies are disabled; bounded buffers and timeouts; best-effort zeroization (no absolute guarantee). If spilling would be required, stream or use a provider draft instead. Backups contain only permitted metadata, encrypted secrets and billing; a restore re-applies deletion tombstones and revocations.

<sub>Blueprint §9.1</sub>

## Retention defaults

**[PROPOSED], configuration-driven** (see [ADR-0015](../adr/0015-retention-deletion-backup-region.md)):

| Item | Default |
|---|---|
| Event replay | 7–30 days (webhook outbox: 30 days, `towhom_webhook_prune`, P14.22) |
| Redacted logs | 7–30 days |
| Changes to a user's own folders | 90 days (`TOWHOM_FOLDER_HISTORY_DAYS`, 1–3650, P25.04) |
| Audit | 90 days (longer for organizations by policy) |
| Backups | 30 days |
| Deletion | completed within 30 days subject to legal exceptions |

- Disconnecting a mailbox revokes credentials, cancels jobs, deletes its metadata and classification, and removes related webhook/agent access.
- Account deletion and export are tested end to end.
- **Export and deletion request (P12.11, `service::privacy`):** `POST /v1/privacy/export` reads the caller's profile,
  memberships, granted accounts, consent records, live sessions and BYOK metadata; `DELETE /v1/me` (step-up) inserts
  one `deletion_jobs` row (`target_kind = 'user'`, the request organization, one open request per user and
  organization), revokes every session of the user and answers `complete_by` = `requested_at` + 30 days.
- **Pending deletion and the erase runner (P17.03, `service::privacy`, migration `20261218120000_account_erase`).**
  An accepted request makes the user `deleting`: `towhom_auth_resolve_access` and sign-in admit only `active` users,
  so every token and a new sign-in are refused. KR44 ([ADR-0015](../adr/0015-retention-deletion-backup-region.md)):
  the owner of a team organization with another `invited`, `active` or `suspended` member gets `409 owner_of_team`.
  `Service::run_account_deletions` claims open user requests (`towhom_deletion_claim`, cross-tenant, owned by the
  NOLOGIN role `towhom_eraser`; a `running` request untouched for 15 minutes is claimed again) and per membership
  (`towhom_erase_memberships`) either erases the organization whole (personal, or no other member: every mailbox
  account disconnected with its cascade, every other tenant row deleted, tombstoned or revoked, the organization
  tombstoned) or removes only the membership (the P14.21 removal holdings, per-member rows, devices, membership
  tombstone). BYOK keys go through the vault. `towhom_erase_finish` deletes the consent records, tombstones the user
  with its OIDC identity replaced (the identity can sign up again as a new account) and completes every open
  request; audited `privacy.deletion.complete`. Kept: billing (`subscriptions`, `entitlements`, `credit_ledger`),
  `audit_events`, `deletion_jobs`; content-free `webhook_events` age out with the outbox retention. If an owner's
  team has members again at run time the requests become `failed` (audited) for operations and the user is `active`
  again (signs in, removes the members and asks again), never locked in `deleting`.
- **Backups and an erase.** A restore re-applies the erase's tombstones, revocations and hard-delete live sets, so no
  erased user, membership, session, key, mailbox account or organization comes back (E08 test); hard-deleted
  per-member metadata and consent records of an erased user can come back from a backup older than the erase
  (attached to a tombstoned user and membership, never reachable) until that backup ages out (30 days).

Privacy lifecycle obligations beyond these defaults are owned by [privacy-compliance.md](../security/privacy-compliance.md).

<sub>Blueprint §9.2</sub>

## Tenancy model

**[DECISION] Enterprise-ready from the first migration.** MVP has no team UI, but the schema, authorization layer and API are multi-tenant and organization-aware from day one. An individual user is the sole member of an automatically created *personal organization*, so there is exactly one code path (invariant **I-09**, [ADR-0010](../adr/0010-tenancy-roles-policy-audit.md); verified by acceptance test E17 in [acceptance-matrix.md](../quality/acceptance-matrix.md)).

```mermaid
erDiagram
  ORGANIZATION ||--o{ TEAM : has
  ORGANIZATION ||--o{ MEMBERSHIP : has
  USER ||--o{ MEMBERSHIP : holds
  TEAM ||--o{ TEAM_MEMBER : has
  MEMBERSHIP ||--o{ TEAM_MEMBER : joins
  ORGANIZATION ||--o{ MAILBOX_ACCOUNT : owns
  MAILBOX_ACCOUNT ||--o{ MAILBOX_GRANT : shared_via
  MEMBERSHIP ||--o{ MAILBOX_GRANT : receives
  TEAM ||--o{ MAILBOX_GRANT : receives
  ORGANIZATION ||--o{ POLICY : enforces
  ORGANIZATION ||--o{ AUDIT_EVENT : records
  ORGANIZATION ||--o{ IDP_CONFIG : configures
  MAILBOX_ACCOUNT ||--o{ MESSAGE : contains
  MESSAGE ||--o{ ASSIGNMENT : may_have
  MESSAGE ||--o{ INTERNAL_COMMENT : may_have
```

| Concept | Contract |
|---|---|
| Tenant | `organization_id` on every tenant-owned row; PostgreSQL row-level security plus explicit authorization checks; composite foreign keys include the tenant |
| Roles | `owner`, `admin`, `member` at organization level; team-level `lead`, `member`; extensible role → permission map |
| Mailbox account | `kind: personal / shared / delegated`. The provider credential belongs to the mailbox account, not to a user |
| Mailbox grant | `(mailbox_account, grantee: member or team, scope: read / draft / send_as / send_on_behalf / manage)` |
| Shareable objects | Smart boxes, templates, AI policies and automation policies carry `owner_scope: user / team / organization` |
| Collaboration (post-MVP UI) | `assignment`, `internal_comment` (always attached to a thread, never free-standing chat), thread status `open / pending / closed` |
| Policy engine | Organization policies evaluated deterministically: allowed AI providers/models, BYOK allowed or not, agent access, auto-send prohibition, external sharing, retention, notification previews. Every evaluation result is auditable |
| Identity | `idp_config` rows for OIDC/SAML SSO and SCIM (API reserved; implementation post-MVP). Organization-owned mail OAuth client configuration ([providers.md](providers.md), Google Workspace as first enterprise target) |
| Keys and region | `kms_key_ref` and `data_region` columns per organization (single region and shared key hierarchy in MVP) |
| Audit | Immutable `audit_event`: actor (user / agent / automation / system), action, target reference, policy version, approval reference, outcome, request ID, timestamp. Never a body or prompt |

<sub>Blueprint §9.3</sub>

### Authorization

Implementation (P5.04): [`tenancy::authz`](../../backend/crates/tenancy/src/authz.rs). Every request and MCP tool
call runs `authorize(organization, user, permission)`: the user must be active, hold an `active`, undeleted
membership in the undeleted organization, and that membership's role must allow the permission. The check runs
inside the `tenancy::scoped` transaction it hands to the handler, so RLS filters the lookup and all later work
(both lines, never one). A personal organization takes the same path; `create_personal_organization` creates the
user, the organization and the owner membership in one tenant-scoped transaction. Denials do not reveal existence:
a foreign, unknown or deleted organization, a non-member and an invited/suspended/removed member all get `404
not_found`; only an active member whose role lacks the permission gets `403 scope_required`.

Role → permission map (extensible: a new permission is one enum variant and one row):

| Permission | owner | admin | member |
|---|---|---|---|
| `organization.read`, `members.read`, `policies.read`, `devices.own`, `audit.read_own` | ✓ | ✓ | ✓ |
| `mailbox.read`, `mailbox.modify` (P5.13; each account also needs a live grant: any scope to read, `manage` to modify) | ✓ | ✓ | ✓ |
| `organization.manage`, `members.manage`, `teams.manage`, `policies.manage`, `identity.manage`, `mailbox_grants.manage`, `audit.read_organization` | ✓ | ✓ | — |
| `organization.delete` (incl. ownership transfer) | ✓ | — | — |

A role held in one organization never carries into another. Team roles (`lead`, `member`) carry no organization
permission yet; team- and mailbox-scoped grants are checked with the mailbox schema (P5.05).

Route coverage: every REST operation (`generated::OPERATIONS`, from the contract) and every MCP tool
(`contracts/mcp/`) declares its authorization in `server-api` `routes::ROUTES` / `agent-api` `tools::TOOLS`,
`Public` (contract-public only, no tenant data) or `Member(permission)`; there is no unchecked variant, and an
operation without a declaration fails the harness ([testing](../quality/testing.md#database-tests)).

## PostgreSQL logical schema

Migration draft. All tenant-owned tables carry `organization_id` (invariant **I-09**). IDs are UUID/ULID — ToWhom uses time-ordered UUIDv7 (RFC 9562), typed per entity in [`backend/crates/domain/src/id.rs`](../../backend/crates/domain/src/id.rs), generated monotonically from an injected clock and entropy source; timestamps are UTC `timestamptz`; soft delete/tombstones with configurable retention; optimistic `revision BIGINT`. Tables marked **no body** / **no bytes** enforce invariant **I-06**.

| Table | Main columns / indexes / invariants |
|---|---|
| organizations | id, kind (personal/company), name, plan_ref, data_region, kms_key_ref, status; a personal organization has exactly one membership, role owner (trigger) |
| users | id, primary identity (OIDC `identity_issuer` + `identity_subject`, unique; never an email address), status, locale; global, not tenant-owned |
| account_standing | user_id (PK, references users), verified_at, risk_hold_at: the free-tier abuse controls' verification and risk-hold signals (P15.08); global like users; RLS: a user reads only its own row; `towhom_app` has `SELECT` only (no self-verification); written only by the audited operator function `towhom_operator_set_account_standing` (P15.10) |
| memberships | organization_id, user_id, role, status (`invited` grants nothing until accepted; `removed` is a status, never a tombstone), invited_by_membership_id (FK in the tenant, P14.01); unique (org, user); the invitee reads only their own open invitations through `towhom_user_invitations()` (SECURITY DEFINER, [ADR-0026](../adr/0026-membership-invitations-by-product-user-id.md)) |
| teams / team_members | organization_id, name / organization_id, team_id, membership_id, role; unique (team, membership) |
| idp_configs | organization_id, type (oidc/saml/scim/mail_oauth_client), config_enc (encrypted, client secret included), status |
| policies | organization_id, scope (organization/team/user + team_id or membership_id), kind (ai_models/byok/agent_access/auto_send/external_sharing/retention/notification_previews), document (JSON object), revision (= policy version), enabled; `PUT /v1/policies` keeps one live row per target and kind (P14.25, serialized by locking the organization row) |
| devices | organization_id, user_id (a member: FK to memberships), device_id, platform, push_channel (`web_push`/`apns`/`fcm`), push_token_enc (field envelope of the Web Push endpoint + keys or the APNs/FCM token, bound to the row; both or neither), last_seen_at, revoked_at; unique (org, user, device_id) |
| push_events | organization_id, user_id (FK to memberships), mailbox_account_id, message_id, kind (`mail`), event_id (16 random bytes, unique), attempted, accepted; unique (user, message, kind): one wake-up per user and message (P10.08); IDs and counts only |
| mailbox_accounts | id, organization_id, kind, provider_preset, protocol (imap/jmap), external_identity, email_enc, sender_name_enc (the name recipients see, NULL = none, P21.07), servers_enc (per-server presets, P8.25), capabilities (`message_bytes`: the message size its server announced, P21.06), connection_state, secret_ref, disabled_at; unique provider identity per org |
| mailbox_grants | mailbox_account_id, grantee_type, grantee_id, scope, granted_by, expires_at, revoked_at |
| provider_secrets | id, organization_id, ciphertext, nonce, key_version, auth_method, refresh_status; separate DB role |
| byok_secrets | id, organization_id, user_id, provider, base_url?, ciphertext, nonce, key_version, consent_version, consented_at; one per (org, user, provider); vault role only; goes with the membership (P13.04, `20261213000004_byok_secrets`) |
| folders | id, mailbox_account_id, provider_id, name, path? (names from the root to its own, 1–64; NULL = not known, filled by the next listing, P24.02), role, uidvalidity, revision, deleted_at |
| messages | id, mailbox_account_id, provider_key, thread_id, revision, received_at, subject_enc?, flags, size, metadata_version, deleted_at; **no body**; sync_generation (P8.07: snapshot generation that last reported the row) |
| message_locations | message_id, folder_id, provider_uid, label membership, flags |
| participants | message_id, role, address_enc, keyed_lookup_hash, display_name_enc?; BCC scope-restricted |
| threads | id, mailbox_account_id, provider_thread_id?, last_activity, revision, confidence, status; subject_hash? + subject_key_version (P8.08: keyed hash of the normalized subject) |
| message_thread_keys | message_id, kind (`id` / `ref`), key_hash, key_version; keyed hashes of `Message-ID` / `In-Reply-To` / `References`, never the ids (P8.08) |
| attachment_meta | message_id, provider_attachment_id, filename_enc?, size, mime_type; **no bytes** |
| classifications | message_id, message_revision, model_version, taxonomy_version, task_outputs (JSONB), sender_type, confidence, reason_codes, updated_at |
| priorities | user_id, message_id, score, decision, reason_codes, policy_version, message_revision (P9.12), model_decision + model_reason_codes + provenance (P10.01: the model's own result beside the shown one); unique (user, message) |
| user_overrides | user_id, message_id or sender_key, kind (vip/never/screener_allow/screener_deny/correction/category_correction/task_correction, P10.07), value, updated_at; one row per user, target and family (P10.01: sender importance, sender Screener, each message kind) |
| override_requests | organization_id, user_id (FK to memberships), key_hash (SHA-256 of the Idempotency-Key), request_digest (SHA-256 of message + request); unique (user, key): a retried override is a replay, never a newer choice; same key + other request → 409 (P10 review r1); hashes only |
| mailbox_grant_requests | organization_id, membership_id (FK to memberships), key_hash (SHA-256 of the Idempotency-Key), request_digest (SHA-256 of account + grantee + scope + expiry), mailbox_grant_id (the grant inserted or matched; FK, cascades); unique (membership, key): a retried grant creation replays that grant as it is now, so it never restores a revoked grant; same key + other request → 409 (P14.30); hashes only |
| sender_context | user_id, mailbox_account_id, sender_lookup_hash, reply_count, last_contact, decayed counters; **no body** |
| smart_boxes | id, owner_scope, owner_id, name, definition (semantic + filters), version, sort_config, visibility; status `draft`/`active`, create_key + create_digest (per-member create idempotency) (P10.04) |
| user_folders | user_id (FK to memberships), folder_id (made by the client; unique per user, also after a deletion), name_enc, icon, color (0–6), definition_enc, base_definition_enc? and base_paused_at? (the folder at the start of the history), paused_at?, position, pin_position? (1–8), pinned_by? (operation), notify, tombstone (P25.03, [ADR-0037](../adr/0037-user-folders-and-filters.md#what-is-stored-and-where)). The filter is field-encrypted JSON text of [`folder-definition.v1`](../../contracts/folder-schema/folder-definition.v1.schema.json), at most 64 KiB; `domain::folder` reads it, evaluates it and applies and undoes operations (P25.01) |
| folder_placements | user_id, mailbox_account_id, message_id, place (`folder`/`primary`/`none`), folder_id?, base_place, base_folder_id?; unique (user, message); IDs only (P25.03) |
| folder_operations | user_id, seq (per user), key_hash, request_digest, payload_enc (the changes as JSON text, `domain::folder::changes_to_json`), undone_at?; unique (user, key) (P25.03) |
| folder_requests | user_id, key_hash, request_digest; unique (user, key): the Idempotency-Keys of folder changes that are no operation; hashes only (P25.03) |
| semantic_box_matches | box_id, box_version, message_id, message_revision, score, model_version; label_scores (calibrated, per label), matched (P10.04); valid only for the whole key |
| sync_states | mailbox_account_id, folder_scope, cursor_enc, lease_epoch, generation, last_ok; scope `account` = the field-encrypted sync checkpoint of the PostgreSQL `SyncStore` (P8.07) |
| change_log | mailbox_account_id, seq, event_id, kind, entity_id, revision, safe_payload; index (account, seq) |
| change_feed_heads | mailbox_account_id, last_seq, floor_seq, watched_until; one row per account, the `change_seq` allocator |
| jobs | id, mailbox_account_id?, type, ref_id, status, priority (lane), attempts, max_attempts, lease (owner, expiry, token), next_run, coalesce_key, cursor_hint_enc, error_code; **no body** |
| connection_leases | mailbox_account_id (unique), lease_owner, lease_epoch, lease_expires_at; connection-manager account lease (P8.03) |
| job_dead_letters | job_id, mailbox_account_id?, type, ref_id, attempts, error_code, dead_at; IDs and codes only |
| operation_dedupe | mailbox_account_id, key, payload_digest, state, provider_ref?, result_code; recorded action (P5.13): action, message_ids (IDs only, 1–100), target_folder_id?, also_folder_ids? (further folders of a move, IDs only, 1–100, P20.26), from_folder_id? (the label a move also takes away, P22.33), desired_value?, requested_by_membership_id; unique (account, key); send (P8.09): action `send`, draft_id, provider_ref = draft copy, send_state, due_at, attempts; reconcile (P8 review r2/r3): message_id_hash + message_id_key_version (keyed hash of the Message-ID the mail is submitted with), sent_checked_at + sent_checked_folders (pre-submission Sent check); draft removal (P20.04): draft_message_id_hash, draft_removed_at, draft_remove_attempts; missing Sent copy (P20.20): sent_copy_attempts |
| provider_drafts | mailbox_account_id, created_by_membership_id, provider_key, revision; the provider draft reference, **no content** (P8.09) |
| draft_upload_marks | id = the draft (FK to provider_drafts, cascades), upload_digest (SHA-256 of the latest upload or, since P21.15, update request: member, Idempotency-Key, draft, base revision, and for an upload the file name, type and bytes), upload_revision (the revision it saved), written in the commit of that revision; `getDraft` with `save_key` tells by it whose the current revision is; a retried upload whose answer was lost is answered from that revision instead of `409` (P12.34); digest only, **no content** |
| sender_aliases | mailbox_account_id, address_enc (field ciphertext), address_hash + hash_key_version (keyed `sender-alias` lookup), status (unverified/verified/failed; `verified_at` iff verified), created_by_membership_id, revision, tombstone; live (account, address_hash) unique; declared IMAP/SMTP From aliases (P12.21, [ADR-0027](../adr/0027-from-aliases-store-and-verification.md)) |
| scheduled_actions | id, user_id, mailbox_account_id, provider_draft_ref, expected_revision, execute_at, state |
| snoozes / followups | user_id, message_id or thread_id, due_at, state, notified_at (P12.04) |
| working_hours | user_id, time_zone, days (bitmask, Monday = bit 0), start_minute, end_minute (P12.04) |
| assignments / internal_comments | thread_id, assignee or author membership_id, state / body_enc, created_at (tables exist in MVP; no UI) |
| automation_policies / automation_runs | policy definition, triggers, allowed_actions, budget, status, revision; P14.10: create_key + create_digest (creating `Idempotency-Key`, unique per member), update_key + update_digest (last change, for replay) / policy_id, trigger_id, operation_id, state, audit_ref |
| approvals | id, requester (agent/automation), action, exact_payload_hash, mailbox_account_id, recipients_hash, expires_at, decided_by, decision; P14.03: draft_id + draft_revision (the bound draft; cascades with it), idempotency_key, operation_id (the send that used it, single use); P14.16: hash_key_version (both hashes keyed per tenant, HMAC-SHA-256 purposes `approval-payload` / `approval-recipients`; NULL = unkeyed SHA-256 recorded before) |
| agent_grants | id, user_id or organization scope, principal_id, scopes, allowed_accounts, allowed_recipients, expires_at, revoked_at; audience (`rest`/`mcp`), token_hash (SHA-256 of the bearer token, unique; the token is never stored), idempotency_key (unique per member) (P14.02, [agent grants](../api/rest.md#agent-grants-and-scopes)) |
| webhook_endpoints / webhook_deliveries / webhook_events | url_enc, secret_ref (`gen:<n>`, no key material), previous_secret_ref + expiry, filters (event_types, account_ids), enabled, agent_grant_id, verified_at / event_id, endpoint_id, attempt, next_run (lease while delivering), status (+ skipped), last_status_code, redacted_error / event_type, mailbox_account_id, membership_id, sequence, metadata-only data (P14.05) |
| audit_events | organization_id, actor_id, actor_type, action, target_ref, outcome, policy_version, approval_ref, request_id, at; **no body** |
| subscriptions / entitlements | organization_id or user_id, billing_source, plan, status, renewal_at, config_version |
| credit_ledger | owner, event_id, amount_units, reservation_id, type, created_at; unique idempotency ref. Signed units, balance = sum (P15.02: reserve `-units`, capture `-used`, release `+units`; [AI gateway](ai-gateway.md#request-lifecycle-and-credits)) |
| model_registry | model_id, provider, revision, capabilities, cost_config_version, availability |
| consent_records / deletion_jobs | user_id, policy_version, purpose (e.g. `notification_previews`, P10.08: newest record wins, default not granted), status, at, `idempotency_digest` (SHA-256 of the request's key, unique per organization, user and purpose: a retried telemetry choice appends nothing, P17 review r1) / erase workflow state |

Where these tables are used: sync cursors, `change_log`, `jobs`, `operation_dedupe`, `scheduled_actions`, `snoozes` → [sync.md](sync.md); `classifications`, `priorities`, `user_overrides`, `sender_context`, `semantic_box_matches` → [decision-engine.md](decision-engine.md); `automation_*`, `approvals` → [automation.md](automation.md); `agent_grants`, `webhook_*` → [../api/mcp.md](../api/mcp.md), [../api/webhooks.md](../api/webhooks.md); `subscriptions`, `entitlements`, `credit_ledger`, `model_registry` → [ai-gateway.md](ai-gateway.md), [../product/commercial-model.md](../product/commercial-model.md).

### Row conventions

Implemented by the first migration ([`backend/migrations/20261209000000_row_conventions.up.sql`](../../backend/migrations/20261209000000_row_conventions.up.sql), P5.02) and enforced on every migrated schema by the harness lint ([`backend/crates/storage/src/harness.rs`](../../backend/crates/storage/src/harness.rs) `convention_violations`):

- `id` is `uuid` (UUIDv7); `organization_id` is `uuid NOT NULL`; every timestamp is `timestamptz` (no `timestamp without time zone`; every `*_at` column is `timestamptz`).
- `revision BIGINT NOT NULL` is server-owned: writers update with `WHERE id = $1 AND revision = $expected` (0 rows = conflict) and the `towhom_row_conventions` BEFORE UPDATE trigger bumps it by exactly one and refreshes `updated_at`; a write that sets `revision` itself is rejected.
- Soft delete sets `deleted_at`; the row stays as a tombstone until retention purges it (`DELETE`), and the trigger rejects reviving or re-dating it, so a restore that re-applies tombstones cannot be undone by a stale writer ([ADR-0015](../adr/0015-retention-deletion-backup-region.md)). A table with `deleted_at` must also have `revision`.
- A table with `revision` opts in with `SELECT towhom_attach_row_conventions('<table>')` after creating its columns, and again after adding `updated_at` or `deleted_at` (the trigger flags are fixed at attach time; stale flags fail the lint).
- Migrations are reversible `<version>_<name>.up.sql` / `.down.sql` pairs run by SQLx (`storage::migrate`, advisory-locked, checksum-verified); each ships the fresh + upgrade + down proofs and an upgrade seed for every new table ([testing.md](../quality/testing.md#database-tests)).

### Tenant isolation

Implemented by [`backend/migrations/20261209000001_tenancy.up.sql`](../../backend/migrations/20261209000001_tenancy.up.sql) (P5.03) and enforced on every migrated schema by the harness tenant lint (`tenant_violations` in [`harness.rs`](../../backend/crates/storage/src/harness.rs)):

- A table with `organization_id` has row-level security **enabled and forced** (the table owner is filtered too) with a policy; the tenant policies compare `organization_id` with `towhom_current_organization_id()`, the transaction-local setting `towhom.organization_id` that `tenancy::scoped` sets ([`backend/crates/tenancy/src/lib.rs`](../../backend/crates/tenancy/src/lib.rs)). Unset or empty → no row is visible or writable (fail closed). `organizations` is filtered on `id`; `users` (global) shows the user itself (`towhom.user_id`) and members of the current organization, and a user writes only its own row.
- A foreign key between two tenant-owned tables pairs `organization_id` with `organization_id` (composite key against a `UNIQUE (organization_id, id)`), so no row can point into another tenant even with RLS bypassed.
- Enumerations (roles, statuses, policy kinds, platforms) are `text` + `CHECK`, extended by migration.
- RLS is the second line only; the explicit authorization check in the service layer stays mandatory (P5.04). The application must connect as a role without `SUPERUSER` / `BYPASSRLS`.

### Mailbox and message metadata

Implemented by [`backend/migrations/20261209000002_mailbox_metadata.up.sql`](../../backend/migrations/20261209000002_mailbox_metadata.up.sql) (P5.05): `mailbox_accounts`, `mailbox_grants`, `provider_secrets`, `folders`, `threads`, `messages`, `message_locations`, `participants`, `attachment_meta` (`tenancy::MAILBOX_TABLES`), all tenant-owned with forced RLS.

- **No body** (I-06): no body, raw MIME, snippet, attachment-bytes, prompt or embedding column; attachments are `attachment_meta` only and stream from the provider.
- **One account per row family:** folders, threads, messages, locations, participants and attachments carry `mailbox_account_id`, and composite keys `(organization_id, mailbox_account_id, id)` pin a message to its thread's account (threads never span accounts) and a location to a folder of the same account.
- **Provider identity** is unique per organization and protocol through `external_identity_hash` (keyed hash of the normalized login); the address itself is `email_enc`. An email address is never a key; `provider_key` is the canonical text of the domain `ProviderKey`; RFC Message-ID is not unique.
- **Grants** `(mailbox_account, member or team, scope: read / draft / send_as / send_on_behalf / manage)`; one live grant per grantee and scope, a revoked grant frees the slot.
- **Disconnect** is a hard `DELETE FROM mailbox_accounts`: the secret, grants and all metadata go with it (`ON DELETE CASCADE`, [Retention defaults](#retention-defaults)). The account has `disabled_at`, no tombstone. P8.04 runs it behind step-up: the vault deletes the secret first, then one tenant transaction strips the account from `agent_grants.allowed_accounts` (revoking a grant left empty) and `webhook_endpoints.filters.account_ids` (disabling an endpoint left empty) and deletes the row; the acceptance test scans every table with a `mailbox_account_id` column for leftovers ([connect and disconnect](../api/rest.md#connect-and-disconnect)).
- **BCC** participants are stored with `role = 'bcc'` so the read path can restrict them by grant scope; that restriction belongs to the read API's grant checks, not to RLS.

### Role separation

Two cluster roles are created by the P5.05 migration when missing (the migration role needs `CREATEROLE`, or operations create them first; the down migration revokes their privileges and never drops them): `towhom_app` (API and workers, `storage::APP_ROLE`) has DML on every metadata table but **no privilege on `provider_secrets`**; `towhom_vault` (`storage::VAULT_ROLE`) has DML on `provider_secrets` only (I-10). Neither is superuser or `BYPASSRLS`; the vault table is under the same tenant RLS. A later migration grants its new tables to `towhom_app` explicitly. Forced RLS also filters the migration role (owner, not superuser or `BYPASSRLS`), so a migration's data step on a tenant table lifts `FORCE ROW LEVEL SECURITY` for that statement and restores it in the same transaction (`20261209000016`; the older `20261209000005` jobs rewrite assumed a superuser migrator). The harness lint (`role_violations`) fails any other role holding a vault-table privilege, the vault role holding one elsewhere, or either role bypassing RLS; the schema snapshot includes non-owner table and schema grants, so a down migration must restore them. The vault (P5.08) writes `provider_secrets` as `ciphertext` = format byte `0x02` ‖ wrapped-DEK length ‖ wrapped DEK ‖ sealed credential, `nonce` = the credential's 24-byte nonce, `key_version` = the KEK version; its single writer and the decrypt-only-in-connection-manager rule are in the [credential vault](../security/threat-model.md#credential-vault).

### Remaining schema

Implemented by [`backend/migrations/20261209000003_remaining_schema.up.sql`](../../backend/migrations/20261209000003_remaining_schema.up.sql) (P5.06): every other table of the logical schema above (`tenancy::SCHEMA_TABLES`), plus the global `model_registry`.

- **Tenant-owned, one path:** all except `model_registry` carry `organization_id` with forced RLS. Per-user rows (`priorities`, `user_overrides`, `sender_context`, `scheduled_actions`, `snoozes`, `followups`) reference `(organization_id, user_id) → memberships`, so personal state never crosses a tenant. Billing owners (`subscriptions`, `entitlements`, `credit_ledger`) are organizations — an individual owns a personal organization — never a bare user ID; `consent_records` / `deletion_jobs` reference the user directly so they outlive a removed membership.
- **Account cascade:** rows about a message, thread or account carry `mailbox_account_id` and cascade with it (classification, priorities, matches, sync, change log, jobs, dedupe, scheduling, collaboration, automation and its runs, approvals), so a disconnect removes classification too ([Retention defaults](#retention-defaults)).
- **Append-only:** `audit_events`, `credit_ledger`, `consent_records` (`storage::APPEND_ONLY_TABLES`): trigger `towhom_append_only` rejects every UPDATE and `towhom_app` holds only `SELECT, INSERT`; the harness lint fails either missing. `model_registry` is `SELECT`-only for the application.
- **Content-free (I-06):** no body, MIME, snippet, prompt, response or embedding column; `internal_comments.body_enc` is a member's own comment, field-encrypted. Sync cursors and webhook URLs are `*_enc`; senders and recipients appear only as keyed hashes (`sender_hash`, `allowed_recipient_hashes`, `recipients_hash`); webhook signing secrets are `secret_ref` references.
- **Draft-only (I-08):** `automation_policies.allowed_actions` ⊆ {`draft`, `reply_with_template`}; an approval binds `exact_payload_hash`, account and `recipients_hash`, and a decided approval names its decider.
- **Renamed columns:** a per-row counter is always `revision`, so the entity revision in `change_log` is `entity_revision`, the model's in `model_registry` is `model_revision`; the dedupe key is `dedupe_key`, sync `last_ok` is `last_ok_at`.
- **Reminders (P12.04, [`20261213120400_reminders`](../../backend/migrations/20261213120400_reminders.up.sql)):** `snoozes` / `followups` gain `notified_at` (the one push claim per due reminder); `working_hours` is one row per membership (`UNIQUE (organization_id, user_id)`, cascades with it, forced RLS) holding an IANA time zone, a weekday bitmask and a `[start_minute, end_minute)` window. Use: [sync — snooze, follow-up and working hours](sync.md#snooze-follow-up-and-working-hours).
- The cross-tenant job claim path is implemented in [Jobs and outbox](#jobs-and-outbox) (P5.10); the change-sequence allocator is [Change feed](#change-feed) (P5.11).

### Auth sessions

Implemented by [`backend/migrations/20261209000004_auth_sessions.up.sql`](../../backend/migrations/20261209000004_auth_sessions.up.sql) (P5.07, [Product login implementation](../security/threat-model.md#product-login-implementation)): `auth_sessions` (user, device ID, platform, `authenticated_at` for step-up — epoch 0 = the provider named no time, P20.15 —, absolute `expires_at`, `revoked_at` + reason), `auth_codes` (one-time code hash, PKCE challenge, exact redirect URI, redemption and the session it created) and `auth_tokens` (access and refresh token hashes with expiries, `rotated_at`).

- **User-owned, not tenant-owned:** a user is global and one session serves every organization; the organization is checked per request by `tenancy::authz::authorize`. Forced RLS keys on `towhom.user_id` (policy `own_rows`), so the application sees and changes only the acting user's rows; no user bound → nothing.
- **Resolver role:** lookups before the user is known (resolve an access token, redeem a code, rotate a refresh token, find a user by identity) are SECURITY DEFINER functions owned by the NOLOGIN role `towhom_auth_resolver` (policy `auth_resolver` on the three tables, `SELECT` on `users`); each matches one exact hash and never lists rows. `towhom_app` executes them, is not a member of the resolver role, and holds `SELECT, INSERT, UPDATE` on `auth_sessions` but only `SELECT, INSERT` on `auth_codes` / `auth_tokens`, so code and token state changes only through the functions. No `DELETE` grant: expired rows are pruned by a later retention job.
- **Ended by the user (P20.02, migration `20261224010000_session_revoked`; P20.17, `20261225010000_session_revoked_late_retry`):** `towhom_auth_rotate_refresh` answers `revoked` when `revoke_reason` is `sign_out`, `session`, `device` or `all_sessions` and the caller presents the session's newest refresh token (not rotated yet), or retries its rotation with the same key, however late, before a pair of it was used. This wins over expiry and writes nothing. `refresh_reuse`, `code_reuse`, older tokens and plain expiry keep their outcomes.
- **Hashes only:** `*_hash` columns hold SHA-256 of 256-bit random secrets (`length = 32`), never the token, code or PKCE verifier.

### Instance bootstrap

Implemented by [`backend/migrations/20261217180000_instance_bootstrap.up.sql`](../../backend/migrations/20261217180000_instance_bootstrap.up.sql)
(P16.10, owner decision KR42, [admin bootstrap code](../self-hosting/deployment.md#admin-bootstrap-code)):
`instance_bootstrap` holds at most one row (the instance; `singleton` unique): `code_hash` (SHA-256 of the one-time
code while unclaimed, `NULL` after), `issued_at`, `claimed_at` and `admin_user_id` (the instance admin; `NULL` when an
instance with existing users was adopted). Instance-owned, not tenant-owned (no `organization_id`); forced RLS with a
policy only for `towhom_auth_resolver`. `towhom_app` holds no privilege on it and executes only
`towhom_instance_bootstrap_state()` and `towhom_instance_bootstrap_claim(hash, user, at)` (true once, inside the
transaction that creates or finds the user); `towhom_instance_bootstrap_install(…)` is granted only to the role that ran
the migrations (`towhom-migrate`).

### Jobs and outbox

Implemented by [`backend/migrations/20261209000005_jobs.up.sql`](../../backend/migrations/20261209000005_jobs.up.sql) and [`storage::jobs`](../../backend/crates/storage/src/jobs.rs) (P5.10, [ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md), [job record and states](sync.md#job-record-and-states)).

- **States** `ready / running / retry / done / dead` plus `cancelled` (disconnect, downgrade, revocation: `jobs::cancel_account`). The P5.06 values map on upgrade (`queued` → `ready`/`retry`, a pre-upgrade `leased` → runs again, `succeeded` → `done`, `failed` → `dead` with a dead letter). `priority` is the lane: 2 interactive, 1 catch-up, 0 backfill.
- **Outbox:** `jobs::enqueue` is an `INSERT` in the caller's tenant transaction, so the job commits or rolls back with the change that caused it, under tenant RLS.
- **Scheduler role:** claiming crosses tenants, so `towhom_jobs_reap`, `_claim`, `_heartbeat`, `_complete` and `_fail` are SECURITY DEFINER functions owned by the NOLOGIN role `towhom_job_scheduler` (`storage::JOB_SCHEDULER_ROLE`; policy `job_scheduler` on `jobs` and `job_dead_letters`). `towhom_app` executes them and is not a member. It holds only `SELECT, DELETE` on `job_dead_letters`, so dead letters are written only by the functions.
- **Leases and fencing:** every claim counts an attempt and issues a fresh UUIDv7 `lease_token`. Complete, fail and heartbeat must present it, so a worker that crashed or stalled before its ack cannot ack after its lease expired and was taken over. Expired leases go back to `retry` at once, or to `dead` (`lease_expired`) when the attempts are used up.
- **Order:** lane first. Inside a lane each organization's oldest due job comes before any organization's second (fair share over a bounded candidate window), then the due time. `FOR UPDATE SKIP LOCKED` lets workers run side by side.
- **Coalescing:** `coalesce_key` = `type:account:ref` (IDs only). A new hint merges into the one pending job with that key: the higher lane and the earlier due time win, a `retry` job keeps its backoff, and the newer cursor hint replaces the older one. A running job never absorbs a hint, and the next job with its key waits until it ends.
- **Retry:** `jobs::Backoff` uses equal-jitter exponential delays (default 1 s base, 15 min cap), never shorter than the provider's `Retry-After` (clamped to 24 h). Type and error codes match `[a-z0-9_.-]{1,64}` in Rust and in SQL checks, so a job row or dead letter cannot hold free text.
- Not yet: pruning of `done`/`cancelled` rows (retention job) and requeueing dead letters from operator tooling.

### Connection leases

Implemented by [`backend/migrations/20261209000009_connection_leases.up.sql`](../../backend/migrations/20261209000009_connection_leases.up.sql) and [`connection_manager::lease`](../../backend/crates/connection-manager/src/lease.rs) (P8.03, [ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md)).

- **One driver per mailbox:** `connection_leases` holds one row per account (tenant RLS, account cascade). `towhom_conn_lease_claim` hands free or expired leases of connectable accounts (`pending`, `connected`, `degraded`, not disabled) to a worker, fair share across organizations, `FOR UPDATE SKIP LOCKED`; every takeover increments `lease_epoch`. Its `p_exclude` leaves out the accounts the calling process still drives (P20.07, [`20261224030000`](../../backend/migrations/20261224030000_lease_claim_exclusion.up.sql)): their epoch stays even when the lease expired, and another worker can still take them. `_renew` and `_release` need the owner and epoch.
- **Fencing:** `lease::fence` (`towhom_conn_lease_fence`) runs in the caller's tenant transaction, checks owner, epoch, expiry and organization, and holds a share lock until commit, so a takeover cannot interleave with the fenced writes. `lease::advance_cursor` fences, then writes `sync_states` and stamps `lease_epoch`, which never goes backwards.
- **Scheduler role:** the functions are SECURITY DEFINER, owned by the NOLOGIN role `towhom_connection_scheduler` (policy `connection_scheduler`; reads only `id, organization_id, connection_state, disabled_at` of `mailbox_accounts`). `towhom_app` executes them and holds only `SELECT` on `connection_leases`.

### Change feed

Implemented by [`backend/migrations/20261209000006_change_feed.up.sql`](../../backend/migrations/20261209000006_change_feed.up.sql) and [`storage::changes`](../../backend/crates/storage/src/changes.rs) (P5.11, [cursor and commit rules](sync.md#cursor-and-commit-rules)).

- **Allocator:** `change_feed_heads` holds one row per account (`last_seq`, `floor_seq`; tenant RLS, account cascade, backfilled from existing `change_log` rows on upgrade). `changes::append` runs in the caller's tenant transaction, locks the head row until commit and writes `last_seq + 1`, so per-account sequence numbers become visible in commit order and the head never moves back (also across pruning).
- **Dedupe:** `event_id` is unique; appending an existing event changes nothing (`Appended::Duplicate`, its position only when the row is visible to the caller).
- **Content-free (I-06):** `kind` and payload keys are codes, payload values are IDs, counts, flags or static codes (`SafePayload`); free text is refused before SQL. A repeatable ID field (`SafePayload::with_ids`, e.g. a message's `folder_id` set, at most 256 IDs) is stored as a JSON array and handed to clients as one field per ID (P8.07).
- **Reading and pruning:** `changes::changes_after` pages after a position up to the head read with the page; `prune_through` deletes up to a position and raises `floor_seq`. A position below the floor or beyond the head is `reset_required`.
- **Wake-up:** each append runs `pg_notify('towhom_change_feed', '<organization>:<account>:<seq>')`, delivered on commit only.
- **Watched (P21.17):** `watched_until` says until when somebody has the app open on the account; NULL = never. It holds a time only and is overwritten, never kept as history ([who writes and reads it](sync.md#watched-accounts-p2117)).
- `towhom_app` holds `SELECT, INSERT, UPDATE` on `change_feed_heads` (no `DELETE`: the account cascade removes it). Not yet: the tombstone-retention job that calls `prune_through`.

### Sync store (P8.07)

Implemented by [`backend/migrations/20261209000010_sync_generation.up.sql`](../../backend/migrations/20261209000010_sync_generation.up.sql) and [`provider_sync::pg`](../../backend/crates/provider-sync/src/pg.rs) ([sync](sync.md#delta-pipeline-store-backfill-and-batch-p807)).

- `messages.sync_generation` (default 1, index on live rows per account) records the snapshot generation that last reported a row; a generation's last page tombstones the account's live rows below it. Rows of a reported but unchanged message only get the new generation (no event). A row whose message ToWhom moved gets the generation being written, together with its new `provider_key` and location ([P20.10](sync.md#moved-messages-keep-their-row-p2010)).
- `provider_key` text: `imap:<folder>:<uidvalidity>:<uid>[:<X-GM-MSGID>]` (on Gmail the message's canonical copy; its other folders are only `message_locations`, [P20.11](sync.md#one-gmail-message-is-one-row-p2011)) or `jmap:<Email id>` ([`provider_sync::key`](../../backend/crates/provider-sync/src/key.rs)).
- Messages, locations, threads, change events and the checkpoint (`sync_states`, scope `account`, field-encrypted, bound to the account) commit in one fenced tenant transaction as `towhom_app`; tombstones are never revived, a re-delivered key gets a new row.

### Threading keys (P8.08)

Implemented by [`backend/migrations/20261209000011_threading.up.sql`](../../backend/migrations/20261209000011_threading.up.sql) and [`provider_sync::threading`](../../backend/crates/provider-sync/src/threading.rs) ([sync — threading](sync.md#threading)).

- `message_thread_keys`: one row per threading id of a message (its own `Message-ID` = `id`, each `In-Reply-To` / `References` id = `ref`) as a tenant-scoped keyed hash (`storage::field`, purpose `message-id`, 32 bytes) with its key version; unique per (message, kind, version, hash), index (account, key_hash), composite tenant FK to `messages` with cascade, forced RLS, `towhom_app` read/write. No header value is stored (I-06).
- `threads.subject_hash` / `subject_key_version` (both or neither; partial index on live rows per account): keyed hash (purpose `thread-subject`) of the founding message's normalized subject, for the low-confidence fallback only.

### Drafts and sends (P8.09)

Implemented by [`backend/migrations/20261209000012_send_state.up.sql`](../../backend/migrations/20261209000012_send_state.up.sql) and [`provider_sync::pg::PgSendStore`](../../backend/crates/provider-sync/src/send_pg.rs) ([sync — drafts and send engine](sync.md#drafts-and-send-engine-p809)).

- `provider_drafts`: the provider key of a draft's current copy, the composing membership (composite tenant FK) and the optimistic `revision`; cascade with the account, forced RLS, `towhom_app` read/write. Never the draft's content (I-06). `DELETE /v1/drafts/{id}` removes the row, and its ended sends and approval requests cascade (P21.05).
- `operation_dedupe` action `send`: `draft_id` (composite tenant FK, cascade), `provider_ref` (the copy being sent), `send_state` (§8.5 codes), `due_at`, `attempts`; the shape check requires draft, copy and requesting membership for a send and keeps message actions as before. `operation_dedupe_one_live_send_idx` (unique `draft_id` where the send is not `cancelled` / `permanent` / `provider_draft`) allows one live or possibly delivered send per draft; `operation_dedupe_send_due_idx` serves the due scan. Migration `20261209000015_send_reconcile` adds `message_id_hash` / `message_id_key_version` (keyed `message-id` hash of the submitted draft's own `Message-ID`; never the id) and `submitted_at`; `20261209000016_send_sent_check` replaces `submitted_at` with `sent_checked_at` (database time before the provider check) and `sent_checked_folders` (the Sent folders checked), all set together and only when the provider confirmed right before the submission that no Sent folder held that Message-ID (000016 clears hashes recorded without that check); `operation_dedupe_send_reconcile_idx` serves the Sent reconciliation of `accepted` / `unknown_outcome` sends. Migration `20261224020000_sent_draft_removal` (P20.04) adds `draft_message_id_hash` (keyed hash of the draft's own id; `message_id_hash` now is that of the submitted mail), `draft_removed_at` (the draft of a reconciled send is settled; sends reconciled before the migration are marked) and `draft_remove_attempts`; `operation_dedupe_draft_removal_idx` serves the open removals. Migration `20261225020000_sent_copy_attempts` (P20.20) adds `sent_copy_attempts`: tries to file the Sent copy of an `accepted` send, set to the limit when there is nothing to file. The `provider_drafts` row stays: deleting it would cascade to the send.
- P12.21 ([`20261217220000_sender_aliases.up.sql`](../../backend/migrations/20261217220000_sender_aliases.up.sql), [ADR-0027](../adr/0027-from-aliases-store-and-verification.md)): `sender_aliases` holds an IMAP/SMTP account's declared From aliases, the address field-encrypted and found by a keyed hash; composite tenant FKs to the account (cascade) and the declaring membership, forced RLS, `towhom_app` select/insert/update (removal is a tombstone). JMAP identities are never stored.
- P25.03 ([`20261229020000_user_folders.up.sql`](../../backend/migrations/20261229020000_user_folders.up.sql), [ADR-0037](../adr/0037-user-folders-and-filters.md)): a user's own folders in four tables, all with forced RLS, a composite FK to the membership (cascade) and `towhom_app` select/insert/update/delete. Nothing in them is sent to a provider.
  - Name, filter and history payload are field-encrypted, each bound to its column and row. No hash of a name exists: "name in use" is decided by decrypting the at most 200 names. `request_digest` is keyed (`folder-request`), because a plain hash of a short name could be guessed.
  - One writer per user: every write takes the transaction advisory lock `towhom-folders:<organization>:<user>` first. The eight pins also hold without the service: `CHECK (pin_position BETWEEN 1 AND 8)` and a unique (user, pin_position) that is checked at commit, so that a swap may pass through.
  - A placement goes with its mailbox and message row (cascade); a deleted message keeps its row, so every reader joins live messages. A deleted folder keeps a tombstone, which row conventions never revive.
- P25.04 (`service::folder_operations`, [`20261230010000_folder_history.up.sql`](../../backend/migrations/20261230010000_folder_history.up.sql)): the state of a user's folders is the start (`base_*` columns) plus the operations that are not undone, in `seq` order. An operation, its row and the rows it changes commit together.
  - **Undo** makes the state again from the start without that operation and writes what differs. The undo of a deletion replaces the tombstone by a new row (new `id`, same `folder_id`, encrypted again).
  - **History.** Operations older than `TOWHOM_FOLDER_HISTORY_DAYS` are applied to the start and deleted: at the user's next write, else by the hourly sweep of the API process. The row is replaced under the same `id` and `revision`, because a new start is no change of the folder and must not make an open editor stale.
  - **The sweep** also deletes request keys of that age, tombstones that no operation can bring back, and placements of messages deleted that long ago. `towhom_folder_history_due` (SECURITY DEFINER, owner `towhom_job_scheduler`, column `SELECT` only) names the users to visit, as (organization, user) pairs; the work runs as `towhom_app` inside each tenant under the user's lock. A user whose rows cannot be read is skipped, never the others.
- P8.10 ([`20261209000013_scheduled_send.up.sql`](../../backend/migrations/20261209000013_scheduled_send.up.sql)): `scheduled_for` (the time the user chose; NULL for an immediate send; only sends carry it and `scheduled` requires it) stays through pause and retry so downgrade/revocation/disconnect cancels exactly the scheduled sends; the due index also covers `scheduled`.

### Audit trail and operator access

Implemented by [`backend/migrations/20261209000008_audit_operator.up.sql`](../../backend/migrations/20261209000008_audit_operator.up.sql) and [`storage::audit`](../../backend/crates/storage/src/audit.rs) (P5.15, [ADR-0010](../adr/0010-tenancy-roles-policy-audit.md), [auth and access](../security/threat-model.md#auth-and-access)).

- **Writer:** `audit::record` inserts one `audit_events` row in the caller's tenant transaction, so the event commits or rolls back with the action and RLS keeps it in the caller's organization (another tenant or no tenant → refused). Fields are the §9.3 set: actor (`user` / `agent` / `automation` / `system`, ID NULL only for system), action, target, outcome, policy version, approval, request ID, time; the ID is a UUIDv7 of the event time.
- **Codes only (I-06):** `action` matches `[a-z][a-z0-9_.-]{0,127}`, `target_ref` is `<kind>:<uuid>`, `request_id` matches `[A-Za-z0-9._:-]{1,128}`; checked in Rust and by SQL checks, so no writer can put a subject, address or prompt in a row.
- **Append-only:** trigger `towhom_append_only` rejects every `UPDATE` (owner included); `towhom_app` has `SELECT, INSERT` only, so it cannot update, delete or truncate. Retention purge is an owner-role `DELETE` (not yet built).
- **Operator access:** support tooling logs in as a member of NOLOGIN `towhom_operator` (`audit::OPERATOR_ROLE`), which holds **no table privilege** (harness `role_violations` fails any) and may only execute `towhom_operator_account_health(operator, organization, ticket, now)`. That SECURITY DEFINER function (owner NOLOGIN `towhom_operator_access`: column-limited `SELECT` on organizations, users, mailbox_accounts, sync_states, job_dead_letters; `INSERT` on audit_events; `operator_access` policies) returns per account: preset, protocol, connection state, `disabled_at`, latest `last_ok_at`, dead-letter count — never the address, capabilities, cursors, secrets or any message row. Each call writes `operator.account_health` (actor `user` = the operator's ToWhom user, target `organization:<id>`, ticket as `request_id`) into that organization's own trail: `allowed`, or `denied` with no data when the operator is not an active user. Unknown organization or malformed ticket → error, nothing written. `towhom_app` cannot execute it. **Account standing (P15.10):** `towhom_operator` may also execute `towhom_operator_set_account_standing(operator, user, change, ticket, now)` (same owner; `operator_access` policies and `SELECT, INSERT, UPDATE` on account_standing, column `SELECT` on memberships (organization_id, user_id) and organizations.kind): `verify` / `unverify` set or clear `verified_at`, `hold` / `release` set or clear `risk_hold_at` (a repeated verify or hold keeps the first time); returns only (allowed, verified_at, risk_hold_at). Each call writes `operator.account_verify` / `operator.account_unverify` / `operator.risk_hold` / `operator.risk_release` (target `user:<id>`, ticket as `request_id`) into the user's personal organization's trail: `allowed`, or `denied` with nothing changed when the operator is not an active user or targets itself. Unknown, deleted or personal-organization-less user, unknown change or malformed ticket → error, nothing written.

### Field encryption and keyed lookup

[`storage::field`](../../backend/crates/storage/src/field.rs) (P5.05). Content-derived PII (`email_enc`, `sender_name_enc`, `subject_enc`, `address_enc`, `display_name_enc`, `filename_enc`) is XChaCha20-Poly1305 in a self-describing envelope `0x01 | key version (u32 BE) | 24-byte nonce | ciphertext + tag` (≥ 45 bytes, shape-checked in SQL by `towhom_is_field_ciphertext`); the associated data binds organization, `table.column` and row ID, so a value copied to another row, column or tenant does not decrypt. Lookups use a keyed hash: HMAC-SHA-256 over the trimmed, lowercased value with a purpose label (address, provider identity), stored as `*_hash` (32 bytes) next to its key version. Values whose every byte matters (the payload and recipient set an approval binds, P14.16) use `FieldKeyring::digest` over the exact bytes, unnormalized, with the same per-tenant key and version.

Keys are per organization, derived from versioned deployment root secrets held outside the database (KMS / secret store) with the organization ID as input, so equal plaintexts in two tenants share neither ciphertext nor hash. Rotation: new writes use the current version, older versions still decrypt, `needs_rotation` drives the re-encryption sweep, and lookups match `(key_version, hash)` against every held version (`lookup_candidates`); dropping a version revokes it. Key material is zeroized on drop and absent from `Debug`; errors carry no bytes. `*_enc` and `*_hash` columns must be `bytea` (lint).

### Encrypted PII lookup and index plan

Encrypted PII fields that need lookup use a tenant-scoped keyed hash with rotation; encryption keys live in a KMS/secret store separate from the database ([Field encryption and keyed lookup](#field-encryption-and-keyed-lookup)).

Index plan:

- `(mailbox_account_id, received_at DESC, id)` — `messages_account_received_idx`
- `(mailbox_account_id, thread_id, received_at)` — `messages_account_thread_idx`
- `(mailbox_account_id, provider_thread_id)` — `threads_account_provider_idx` (live threads the provider names, P20.07)
- `(folder_id, message_id)` — unique `message_locations_folder_message_key`
- `(user_id, decision, score)` — `priorities_user_decision_score_idx`
- `(mailbox_account_id, seq)` — unique `change_log_account_seq_key`
- partial indexes on jobs (P5.10) — `jobs_claim_idx` (`priority DESC, next_run_at, id` where `status IN ('ready','retry')`), `jobs_lease_expiry_idx` (running), unique `jobs_pending_coalesce_key` (one pending job per key), `jobs_running_coalesce_idx`

No plaintext full-text index on the backend.

<sub>Blueprint §9.4</sub>

## Client SQLite schema

Tables: `accounts`, `folders`, `messages`, `message_locations`, `threads`, `participants`, `body_cache`, `attachment_cache`, `classifications`, `smart_boxes`, `user_overrides`, `sync_cursors`, `pending_actions`, `local_drafts`, `send_holds`, `draft_saves` (P23.18: what a save on its way must know if the app ends, sealed), `settings`, `fts_messages`, `sync_events`, `pending_action_messages`, `message_overlay`, `overlay_locations`, `attachments`, `correspondents`, `message_correspondents`, `user_folders`, `folder_placements`, `pending_folder_ops`.

- Everything is namespaced by backend instance ID and organization: one SQLite file per local profile.
- Columns that can carry mail content (envelope, participant address, body, attachment, folder name and path, smart box definition, name and filter of an own folder, override value, draft, payload of a pending action or folder operation, setting value) are AES-GCM blobs bound to their table and row; IDs, times, flags, sizes and revisions stay plain. `fts_messages` is contentless and indexes keyed token hashes only (ADR-0002). Source of truth: [`apps/client/src/store/migrations.ts`](../../apps/client/src/store/migrations.ts) (P6.01). v2 (P6.04) adds the sync engine state: `sync_cursors.phase/last_seq/snapshot_gen/snapshot_token`, `messages`/`folders.snapshot_gen` and `sync_events` (recent applied event IDs per account; [client sync engine](sync.md#client-sync-engine-p604)). v3 (P6.05) makes `pending_actions` the outbox (local_action state, per-account `seq`, desired value / move target, idempotency key, retry bookkeeping, operation ID) and adds `pending_action_messages`, `message_overlay` and `overlay_locations` (optimistic projection; [client outbox](sync.md#client-outbox-p605)). v4 (P11.01) adds `classifications.reasons` (JSON array of reason codes, never text) and an index on `decision` for the Important view ([client](client.md#client-rules)); a pending or uncalibrated result stores score `-1`. v5 (P11.07) rebuilds `fts_messages` with a `recipients` column (To/Cc/Bcc address hashes, for the "to" filter) and adds `messages.has_attachments` (plain flag, NULL = not known); the `_fts_reindex` setting makes `LocalStore.open` re-index every cached message from its sealed rows once ([search](sync.md#local-full-text-search)). v6 (P11.08) adds the UX-11 explorer tables: `attachments` (per message and position: plain `kind`, `size`, `inline`; part ID, file name and declared type sealed in `meta`; `terms` = keyed hashes of the file-name tokens; no bytes), `correspondents` (one row per address: `addr_key` = keyed hash of the normalized address, name and address sealed in `info`, `terms` = hashed name/address tokens) and `message_correspondents` (correspondent × message × role from/to/cc/bcc). Message rows cascade; correspondents no message refers to are pruned on every removal; `_fts_reindex` re-derives both from the sealed envelopes and participants ([attachments](sync.md#attachments)). v7 (P11.09) adds `offline_scopes` (a mailbox's chosen offline cache scope in days, NULL = all mail; no row = the surface default in the reserved setting `_offline_default`) and `sync_health` (per mailbox: last successful sync, last attempt, problem code); both plain (IDs, times, codes), cascading with the account ([client](client.md#local-storage-and-offline)). v9 (P10.06) adds `screener_senders` (UX-10: the user's Screener `allow` / `deny` per sender as the backend's override answer recorded it, keyed by the correspondent `addr_key`, so no address and no foreign key: a choice outlives the sender's pruned correspondent row; plain choice and time); the switch is the sealed setting `screener` ([UX-10 in code](../product/ux.md)). v10 (P10.10) adds `classifications.screener` (plain `allow` / `deny` / `none`, NULL = not from sync): the user's Screener state for the sender as sync delivered it with the result, applied again when the sender's envelope arrives ([classification in sync](sync.md#classification-in-sync-p1010)). v11 (P11.17) adds a partial index on messages whose `has_attachments` is unknown (NULL), so the search coverage counts them per mailbox and a has-attachment search is not reported complete while any flag is unknown ([search](sync.md#local-full-text-search)). v12 (P10.11) adds `classifications.categories` (plain JSON array of taxonomy labels as sync delivered them, NULL = not decided) for the Smart box group ([box groups](../product/smart-boxes.md#as-built-p1011)). v13 (P20.08) adds `messages.envelope_state` (plain: 0 none, 1 headers only with the preview pending, 2 complete, 3 no preview available, -1 the backend has no envelope (P22.32)) and a partial index on the pending ones; envelopes from before it count as complete ([message envelopes](sync.md#message-envelopes-p1622)). v15 (P21.08, [ADR-0034](../adr/0034-client-caches-sanitized-html.md)) adds to `body_cache` a plain `kind` (`text`/`html`, NULL = stored before it) and the sealed `html` and `parts` (inline part descriptors, no bytes); `bytes` counts text and HTML. v16 (P21.09) adds `sync_cursors.notify_since`, the moment the mailbox was first complete on this device: only mail received after it is announced as new ([notifications](client.md#notifications)). v17 (P21.12) adds the sealed `body_cache.headers` (the bounded header fields of the message, counted in `bytes`; NULL = none sent, or a body from before it). v18 (P22.16) adds `send_holds` (plain: draft ID and the end of its Undo Send hold, gone with the draft or its next write; [drafts](sync.md#drafts)). v19 (P20.26) adds `pending_actions.also_folder_ids` (plain folder IDs: the further folders of a move, [undo](sync.md#client-outbox-p605)). v20 (P22.33) adds `pending_actions.from_folder_id` (plain folder ID: the label a move also takes away, [undo](sync.md#client-outbox-p605)). v21 (P22.34) adds `pending_actions.confirmed_at` (plain time: the provider confirmed the action, the base does not show it yet) and `throttled` (plain flag: the server asked for the pause with 429; [client outbox](sync.md#client-outbox-p605)). v22 (P22.39) replaces `throttled` with `pause_until` (plain time: no send before it, because the server asked, by `Retry-After` or 429). v24 (P24.02) adds the sealed `folders.path` (JSON array, NULL = not known) and marks every mailbox for one new snapshot, because an older app ignored the field; messages, envelopes and bodies stay. v25 (P25.05) adds the user's own folders: `user_folders` (name and filter sealed; icon, color, places, pause, switch and revision plain, as the user sees them; `server_body` = the folder as the server gave it, sealed; `shown` = 0 while a deletion waits), `folder_placements` (one row per message: `folder_id`, NULL = Primary, counts while `placed` = 1; `server_*` beside it; goes with its message) and `pending_folder_ops` ([queue](sync.md#the-queue-of-the-client-p2505); the operation sealed). An older app ignored places in the feed, so every mailbox takes one new snapshot. v26 (P25.06) adds what the filters match: `folder_matches` (folder ID and message, goes with its message), `folder_scans` (the folders with a filter and how far each scan is) and `folder_dirty` (messages whose time or size changed since they were tested, written by a trigger); IDs only ([folders](client.md#folders)). v27 (P26.05) adds `pending_folder_ops.state` (`held`, `queued`, `sending`; what waited before counts as `sending`), and the sealed setting `user_folders.sent` keeps the last operations this device sent ([undo](sync.md#the-queue-of-the-client-p2505)). The sealed setting `reminders.live` holds the live snoozes and follow-ups of the last answer.
- Purge is transactional; secure deletion on SSDs is not guaranteed, so crypto-erase by key rotation is used.

The local store engine, encryption per surface and FTS tokenizer are decided in [ADR-0002](../adr/0002-local-store.md) (gate G-02, [implementation-plan.md](../reference/implementation-plan.md)); client storage behaviour is in [client.md](client.md).

<sub>Blueprint §9.5</sub>
