# ADR-0026: Membership invitations by product user ID

- **Status:** Accepted
- **Date:** 2026-12-17
- **Sources:** blueprint §9.3, §13.2; owner decision KR40 (2026-12-13); `TODO.md` P14.01; ADR-0010
- **Invariants:** I-09, I-11, I-16

## Context

- Blueprint §13.2 lists `GET/POST /v1/memberships` (tenancy management, API only in MVP) but does not say how a
  person is added to an organization. ToWhom has no product-side email delivery and an email address is never an
  identity (it is not a key, and the backend does not store a user's address in the clear).
- The schema already has `memberships.status = invited`, and `tenancy::authz::authorize` admits only `active`
  memberships, but nothing creates or accepts an invitation, and memberships are tenant-isolated by RLS, so an
  invitee cannot see a membership of an organization they are not a member of yet.
- The owner decided (KR40): invite by product user ID (the person copies it from `GET /v1/me`); the membership starts
  `invited`; the invitee accepts with `POST /v1/memberships/{id}/accept`; admins change role or remove; every step
  is audited.

## Decision

- **[DECISION] Invite by product user ID.** `POST /v1/memberships {user_id, role}` (owner or admin,
  `members.manage`) creates an `invited` membership with `invited_by_membership_id`. It grants nothing: no request
  is authorized on it until it is `active`. Roles given through the API are `admin` or `member`; the owner role is
  never assigned, changed or removed here (ownership transfer is outside the MVP API). Idempotent by state: the same
  person with the same role answers the open invitation; another role or an existing member is `409`; a removed
  member can be invited again (the same row, never a revived tombstone). An unknown user is `404`. A personal
  organization keeps exactly one member — enforced by the schema trigger, so the service has no personal-kind branch
  (one code path, D-23).
- **[DECISION] The invitee's view crosses tenants only through their own rows.** `GET /v1/me/invitations` reads
  `towhom_user_invitations()`, a SECURITY DEFINER function owned by the NOLOGIN role `towhom_directory` that returns
  only the calling user's (`towhom.user_id`) open invitations, like `towhom_user_organizations()` (P5.13).
  `POST /v1/memberships/{id}/accept` runs `tenancy::authz::authorize_invitee`: the organization comes from that
  function, never from the request, and the membership is re-read and locked in a transaction scoped to that
  organization (RLS active) before it becomes `active`. A repeat accept answers the active membership again.
- **[DECISION] Removal is a status.** `DELETE /v1/memberships/{id}` sets `removed` (withdrawing an open invitation is
  the same call); `authorize` refuses the membership from the next request on.
- **Audited:** `membership.invite`, `membership.accept` (actor = the invitee), `membership.role_change`,
  `membership.remove`, target `membership:<id>`; replays that change nothing record nothing.
- First-party only: `org:read`, `org:manage`, `profile:write` on these operations are never grantable to an agent.

## Alternatives

- **Invite by email address** — rejected: needs product email delivery and an address lookup across tenants, and
  an address is not an identity.
- **Invitation codes or links** — rejected by the owner for MVP; a code would be a bearer secret to store, expire
  and audit.
- **Accept inside the inviting organization's `authorize`** — rejected: `authorize` must keep refusing every
  non-active membership; a separate invitee check keeps that rule unconditional.

## Consequences

- Migration `20261217000001_membership_invitations` adds `memberships.invited_by_membership_id` (tenant-inclusive
  foreign key) and `towhom_user_invitations()`; fresh + upgrade seed in `backend/crates/storage/tests/seeds/`.
- Contract operations `listMemberships`, `inviteMember`, `changeMembershipRole`, `removeMembership`,
  `acceptMembership`, `listMyInvitations` (and `listAuditEvents` of the same task); detail in
  [REST — memberships](../api/rest.md#memberships-and-invitations).
- Creating company organizations, teams and mailbox-grant management stay open (TODO P14.18).

## Enforcement

- `backend/crates/server-api/tests/memberships.rs` (invite, accept, role, removal, cross-tenant and agent negatives,
  audit trail), `backend/crates/server-api/tests/authorization.rs` (route coverage and cross-tenant harness),
  `backend/crates/server-api/tests/tenancy.rs` (no personal-kind branch), `backend/crates/storage/tests/migrations.rs`
  (fresh + upgrade + down); OpenAPI drift check `contracts:check`.
