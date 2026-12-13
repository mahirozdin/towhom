// SPDX-License-Identifier: AGPL-3.0-only
//! `tenancy`: Organizations, teams, memberships, roles, grants and policy evaluation (I-09).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md).
//!
//! P5.03: the tenancy schema lives in `backend/migrations/20261209000001_tenancy.up.sql` (organizations, users,
//! memberships, teams, team members, identity configs incl. the mail OAuth client, policies, devices). Every
//! tenant-owned table has forced PostgreSQL row-level security keyed on the request's organization, which
//! [`scoped`] sets for one transaction. RLS is the second line of defence; the explicit authorization check in
//! the service layer is still required on every request (P5.04).
//!
//! P5.04: [`authz`] holds that explicit check ([`authz::authorize`]), the role → permission map, personal
//! organization provisioning and the route coverage rule; [`harness`] (feature `harness`, test-only) runs the
//! cross-tenant negatives over every declared route and tool.
//!
//! P5.05: the mailbox and message metadata tables ([`MAILBOX_TABLES`]) follow the same tenant rules; the mailbox
//! grant `(mailbox_account, member or team, scope)` is stored in `mailbox_grants`.
//!
//! P5.06: the remaining tenant-owned §9.4 tables ([`SCHEMA_TABLES`]) — classification to consent/deletion — with
//! the same forced RLS; per-user rows are tied to a membership. `model_registry` is global, not tenant-owned.
//!
//! P14.02: [`scopes`] holds the agent scope rule (grantable, high-risk, first-party only) and token audiences.

pub mod authz;
#[cfg(feature = "harness")]
pub mod harness;
pub mod scopes;

use domain::id::{OrganizationId, UserId};
use sqlx::Transaction;
use sqlx::postgres::{PgPool, Postgres};

/// Transaction-local setting the RLS policies read the current organization from.
pub const ORGANIZATION_SETTING: &str = "towhom.organization_id";
/// Transaction-local setting the RLS policies read the current user from.
pub const USER_SETTING: &str = "towhom.user_id";

/// Tenant-owned tables created by the tenancy migration (each carries `organization_id` and forced RLS).
pub const TENANT_TABLES: &[&str] = &[
    "memberships",
    "teams",
    "team_members",
    "idp_configs",
    "policies",
    "devices",
];

/// Tenant-owned mailbox and message metadata tables (P5.05, `20261209000002_mailbox_metadata`); each carries
/// `organization_id` and forced RLS. `provider_secrets` is among them but reachable only by the vault role.
pub const MAILBOX_TABLES: &[&str] = &[
    "mailbox_accounts",
    "mailbox_grants",
    "provider_secrets",
    "folders",
    "threads",
    "messages",
    "message_locations",
    "participants",
    "attachment_meta",
];

/// Remaining tenant-owned §9.4 tables (P5.06, `20261209000003_remaining_schema`); each carries `organization_id`
/// and forced RLS. The global `model_registry` is not among them.
pub const SCHEMA_TABLES: &[&str] = &[
    "classifications",
    "priorities",
    "user_overrides",
    "sender_context",
    "smart_boxes",
    "semantic_box_matches",
    "sync_states",
    "change_log",
    "jobs",
    "operation_dedupe",
    "scheduled_actions",
    "snoozes",
    "followups",
    "assignments",
    "internal_comments",
    "automation_policies",
    "automation_runs",
    "approvals",
    "agent_grants",
    "webhook_endpoints",
    "webhook_deliveries",
    "audit_events",
    "subscriptions",
    "entitlements",
    "credit_ledger",
    "consent_records",
    "deletion_jobs",
];

/// Begins a transaction bound to `organization` (and, when known, `user`). The settings are transaction-local,
/// so they end with the transaction and never leak to the next user of a pooled connection. Without this scope
/// every tenant-owned row is invisible and unwritable (fail closed).
pub async fn scoped(
    pool: &PgPool,
    organization: OrganizationId,
    user: Option<UserId>,
) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config($1, $2, true), set_config($3, $4, true)")
        .bind(ORGANIZATION_SETTING)
        .bind(organization.to_string())
        .bind(USER_SETTING)
        .bind(user.map(|u| u.to_string()).unwrap_or_default())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}
