---
paths:
  - "backend/crates/tenancy/**"
  - "backend/migrations/**"
---
# Tenancy & schema — critical path

- **K1 extra gate:** `npm run verify:task -- <path>` plus the RLS cross-tenant negative tests (E17) and the
  fresh + upgrade migration tests (database suite, wired in TODO P5). A new endpoint or MCP tool without a
  cross-tenant negative test is not done.
- **Invariants:** I-09 (organization_id + RLS + explicit checks), I-06 (no bodies persisted, ever).
- **Must:**
  - Every tenant-owned table carries `organization_id`; composite foreign keys include the tenant; PostgreSQL
    row-level security **and** an explicit authorization check — both, never one.
  - An individual user is the sole member of an auto-created personal organization: one code path for
    personal and team.
  - IDs are UUID/ULID; timestamps UTC `timestamptz`; soft delete/tombstones with configurable retention;
    optimistic `revision BIGINT`.
  - The provider credential belongs to the mailbox account, not to a user; `provider_secrets` uses a separate
    database role.
  - Grants are `(mailbox_account, grantee: member or team, scope: read / draft / send_as / send_on_behalf / manage)`;
    check scope + account + resource on every request and tool call.
  - `audit_event` is immutable: actor (user / agent / automation / system), action, target ref, policy version,
    approval ref, outcome, request ID, timestamp. Policy evaluation is deterministic and auditable.
  - Organization-scoped columns exist from the first migration (`idp_config` incl. `mail_oauth_client`,
    `kms_key_ref`, `data_region`) so later team/SSO work needs no schema change.
- **Never:**
  - Add a body, raw MIME, attachment-bytes, prompt or embedding column — `messages`, `attachment_meta`, `jobs`,
    `sender_context` and `audit_events` are explicitly **no body**.
  - Reveal the existence of ungranted accounts in any response.
  - Accept arbitrary SQL, user-supplied regex or code in a box/policy filter; the filter AST is allowlisted,
    typed and limited in nesting and predicate count.
  - Share personal statistics (`sender_context`, overrides) across tenants.
  - Ship a migration without fresh + upgrade tests; make migrations reversible where possible.
- **Traps:**
  - An email address is never a primary key; provider identity is unique per organization; RFC Message-ID is
    not unique.
  - Encrypted PII that needs lookup uses a tenant-scoped keyed hash with rotation; keys live in a KMS/secret
    store separate from the database. BCC participants are scope-restricted.
  - `assignments` / `internal_comments` exist in MVP without UI and are still tenant-owned rows.
  - Disconnecting a mailbox deletes its metadata and classification, not just its secret.
- **Detail:**
  - [Tenancy model](../../docs/architecture/data-model.md#tenancy-model) ·
    [PostgreSQL logical schema](../../docs/architecture/data-model.md#postgresql-logical-schema) ·
    [Retention defaults](../../docs/architecture/data-model.md#retention-defaults)
  - [Threat model](../../docs/security/threat-model.md#threat-model) ·
    [Database tests](../../docs/quality/testing.md#database-tests)
  - [ADR-0010](../../docs/adr/0010-tenancy-roles-policy-audit.md) ·
    [ADR-0015](../../docs/adr/0015-retention-deletion-backup-region.md)
