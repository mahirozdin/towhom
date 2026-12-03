# ADR-0010: Tenancy, roles, grants, policy engine, audit

- **Status:** Accepted
- **Date:** 2026-12-03
- **Sources:** blueprint §9.3, §9.4, §1.2, §7.4, §13.2, §14.1, §19.3 (ADR-010); owner decisions D-23, D-24
- **Invariants:** I-09, I-11

## Context

- ToWhom's MVP targets individual professionals and founders, but teams and enterprises follow; tenancy,
  authorization, audit and policy must be designed for them from the first migration
  ([vision and scope](../product/vision-and-scope.md), blueprint §1.2). Owner decision D-23: enterprise
  tenancy schema and API in MVP **without UI**.
- The first enterprise target is Google Workspace (D-24). Its post-MVP onboarding path uses an
  organization-owned OAuth client, which must fit the schema without a later migration
  ([providers](../architecture/providers.md), blueprint §7.4).
- Cross-tenant access (IDOR) and agent overreach are top threats in the
  [threat model](../security/threat-model.md) (blueprint §14.1). A second code path for individual users would
  be a second, less-tested authorization path.

## Decision

Detail lives in [data model → tenancy model](../architecture/data-model.md#tenancy-model) and the
[PostgreSQL logical schema](../architecture/data-model.md#postgresql-logical-schema); this ADR fixes the contract.

- **[DECISION] One code path.** An individual user is the sole member of an automatically created *personal
  organization*; personal and team organizations use exactly the same schema, authorization and API.
- **Tenant key.** Every tenant-owned row carries `organization_id`; PostgreSQL row-level security **plus**
  explicit authorization checks; composite foreign keys include the tenant (I-09).
- **Roles.** Organization roles `owner`, `admin`, `member`; team roles `lead`, `member`; an extensible
  role → permission map.
- **Mailbox accounts and grants.** `kind: personal / shared / delegated`; the provider credential belongs to
  the mailbox account, not to a user. Grants are `(mailbox_account, grantee: member or team, scope: read /
  draft / send_as / send_on_behalf / manage)`.
- **Shareable objects.** Smart boxes, templates, AI policies and automation policies carry
  `owner_scope: user / team / organization`.
- **Policy engine.** Organization policies are evaluated deterministically (allowed AI providers/models, BYOK
  allowed or not, agent access, auto-send prohibition, external sharing, retention, notification previews);
  every evaluation result is auditable.
- **Identity.** `idp_config` rows for OIDC/SAML SSO and SCIM exist from the first migration (API reserved;
  implementation post-MVP), as does organization-owned mail OAuth client configuration.
- **Keys and region.** `kms_key_ref` and `data_region` columns per organization; values per
  [ADR-0015](0015-retention-deletion-backup-region.md).
- **Audit.** Immutable `audit_event`: actor (user / agent / automation / system), action, target reference,
  policy version, approval reference, outcome, request ID, timestamp. Never a body or prompt.
- **Collaboration.** `assignment`, `internal_comment` (always attached to a thread) and thread status
  `open / pending / closed` tables exist in MVP; their UI is post-MVP.
- **API only in MVP.** Organizations, teams, memberships, mailbox grants and policies are managed through
  `/v1` ([REST API](../api/rest.md)); responses never reveal the existence of ungranted accounts. The same
  authorization implementation serves UI, REST and MCP (I-11, [ADR-0011](0011-api-contracts-scopes-approvals.md)).

## Alternatives

- **Single-user schema now, tenancy later** — rejected: §9.3 requires the schema from the first migration so
  Workspace onboarding and teams need no schema change.
- **Separate code path for individuals** — rejected: two authorization paths double the IDOR surface.
- **Team UI in MVP** — rejected by D-23; team UI, SSO/SCIM and admin console are post-MVP.

## Consequences

- Schema, migrations and authorization carry organization/team/grant complexity before any team UI exists;
  some tables (assignments, internal comments, `idp_configs`) stay unused in MVP.
- Every endpoint and MCP tool needs cross-tenant negative tests; this is a permanent test cost.
- Audit events must be stored and retained per [ADR-0015](0015-retention-deletion-backup-region.md) without
  ever containing content.

## Enforcement

- Acceptance test **E17** (tenancy: personal path equals team path; grants enforce scopes; audit recorded) and
  cross-tenant negative tests for every endpoint and tool — see
  [acceptance matrix](../quality/acceptance-matrix.md). Database RLS cross-tenant negative tests per
  [testing](../quality/testing.md).
- Wired in `TODO.md` P5 (tenancy + RLS in the Foundation backend core) and extended to every agent-facing
  endpoint and tool in P14; the full E17 run is part of P17.
- Critical path: `backend/crates/tenancy/**`, `backend/migrations/**` → `.claude/rules/tenancy.md`.
