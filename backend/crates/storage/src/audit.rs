// SPDX-License-Identifier: AGPL-3.0-only
//! The audit writer and audited operator access (P5.15; blueprint §9.3, §14.3; ADR-0010; I-06, I-09).
//!
//! * **Writer** ([`record`]): an `INSERT` into `audit_events` on the caller's connection, inside the caller's tenant
//!   transaction (`tenancy::scoped`), so the audit event commits or rolls back together with the action it
//!   records and row-level security keeps it in the caller's organization. An event holds the §9.3 fields only —
//!   actor (user / agent / automation / system), action code, target reference, outcome, policy version, approval
//!   reference, request ID, timestamp — and every one is a code, an ID or a token: there is no field a subject,
//!   address, body or prompt could go into (I-06). The same shapes are enforced by SQL checks (migration
//!   `20261209000008_audit_operator`).
//! * **Append-only**: `audit_events` rejects every `UPDATE` (trigger `towhom_append_only`) and the application role
//!   holds only `SELECT, INSERT` (no `DELETE`); retention purge belongs to the owner role.
//! * **Operator access** ([`operator_account_health`]): support tooling runs as a member of [`OPERATOR_ROLE`], which
//!   holds no table privilege and may only call `towhom_operator_account_health`. That function returns account
//!   health metadata (preset, protocol, connection state, last successful sync, dead-letter count) — never an
//!   address, credential, cursor or message — and writes an `operator.account_health` audit event into the
//!   organization's own trail in the same transaction, `allowed` or `denied`, with the support ticket as the
//!   request ID. No human view of raw mail exists on this path.
//! * **Account standing** ([`operator_set_account_standing`], P15.10): the only writer of `account_standing`, the
//!   verification and risk-hold signals the free-tier abuse controls read (`service::abuse`). Support tooling, as
//!   [`OPERATOR_ROLE`], verifies or unverifies a user and puts on or lifts a risk hold through the SECURITY DEFINER
//!   function `towhom_operator_set_account_standing`; each call is audited (`allowed` / `denied`) in the target
//!   user's personal organization. The application role cannot call it, and an operator cannot change its own
//!   standing.

use std::fmt;

use domain::id::{OrganizationId, UserId, Uuid};
use sqlx::Row;
use sqlx::postgres::PgConnection;

/// Database role of support tooling: may only call the audited operator functions (P5.15).
pub const OPERATOR_ROLE: &str = "towhom_operator";
/// NOLOGIN role owning the operator functions (column-limited reads, audit insert); no process is a member.
pub const OPERATOR_ACCESS_ROLE: &str = "towhom_operator_access";
/// Audit action of an operator's account-health lookup.
pub const OPERATOR_ACCOUNT_HEALTH: &str = "operator.account_health";
/// Audit action of an operator verifying a user's account (P15.10).
pub const OPERATOR_ACCOUNT_VERIFY: &str = "operator.account_verify";
/// Audit action of an operator removing a user's verification (P15.10).
pub const OPERATOR_ACCOUNT_UNVERIFY: &str = "operator.account_unverify";
/// Audit action of an operator putting a user on a risk hold (P15.10).
pub const OPERATOR_RISK_HOLD: &str = "operator.risk_hold";
/// Audit action of an operator lifting a user's risk hold (P15.10).
pub const OPERATOR_RISK_RELEASE: &str = "operator.risk_release";

/// Why an audit event or operator call is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuditError {
    /// A malformed action code, target kind, request ID or policy version.
    Invalid,
    /// No privilege for this role, or a row-level-security refusal (another organization).
    PermissionDenied,
    /// The operator is not an active ToWhom user (the refusal itself is audited).
    OperatorDenied,
    /// The organization does not exist.
    UnknownOrganization,
    /// The user does not exist, is deleted or has no personal organization to audit into.
    UnknownUser,
    /// The operating system's random source failed.
    Randomness,
    /// Any other database failure, with its SQLSTATE when there is one.
    Database(Option<String>),
}

impl AuditError {
    /// Stable machine code for logs.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid => "audit_invalid",
            Self::PermissionDenied => "permission_denied",
            Self::OperatorDenied => "operator_denied",
            Self::UnknownOrganization => "unknown_organization",
            Self::UnknownUser => "unknown_user",
            Self::Randomness => "randomness",
            Self::Database(_) => "database",
        }
    }
}

impl fmt::Display for AuditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(Some(state)) => write!(f, "database error {state}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for AuditError {}

impl From<sqlx::Error> for AuditError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => match db.code().as_deref() {
                Some("42501") => Self::PermissionDenied,
                Some("P0002") => Self::UnknownOrganization,
                Some("22023") | Some("23514") | Some("23502") | Some("22004") => Self::Invalid,
                code => Self::Database(code.map(str::to_owned)),
            },
            _ => Self::Database(None),
        }
    }
}

/// Who acted (`actor_type`, `actor_id`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditActor {
    /// A signed-in human (also an operator, by their ToWhom user).
    User(UserId),
    /// An external agent, by its principal (agent grant) ID.
    Agent(Uuid),
    /// A saved automation, by its policy ID.
    Automation(Uuid),
    /// ToWhom itself (reconcile, retention); has no actor ID.
    System,
}

impl AuditActor {
    fn columns(&self) -> (&'static str, Option<Uuid>) {
        match self {
            Self::User(u) => ("user", Some(u.uuid())),
            Self::Agent(id) => ("agent", Some(*id)),
            Self::Automation(id) => ("automation", Some(*id)),
            Self::System => ("system", None),
        }
    }
}

/// The result recorded for the action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditOutcome {
    /// Authorization or policy allowed the action.
    Allowed,
    /// Authorization or policy refused the action.
    Denied,
    /// The action completed.
    Succeeded,
    /// The action was attempted and failed.
    Failed,
}

impl AuditOutcome {
    /// The `audit_events.outcome` value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::Denied => "denied",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }
}

/// `true` for an action code: `[a-z][a-z0-9_.-]{0,127}`.
pub fn is_action(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=128).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'.' | b'-')
        })
}

/// `true` for a target kind: `[a-z][a-z0-9_]{0,63}`.
pub fn is_target_kind(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=64).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// `true` for a request ID (or support ticket): `[A-Za-z0-9._:-]{1,128}`.
pub fn is_request_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
}

/// One audit event (blueprint §9.3). Every field is a code, an ID or a token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditEvent<'a> {
    /// The organization whose trail receives the event (must be the transaction's organization).
    pub organization: OrganizationId,
    /// Who acted.
    pub actor: AuditActor,
    /// What was done, e.g. `mailbox.connect`, `action.archive`, `approval.decide`.
    pub action: &'a str,
    /// The object acted on, as `(kind, id)`, e.g. `("mailbox_account", id)`.
    pub target: Option<(&'a str, Uuid)>,
    /// The result.
    pub outcome: AuditOutcome,
    /// The organization policy version the decision was evaluated under.
    pub policy_version: Option<u64>,
    /// The approval the action was bound to.
    pub approval: Option<Uuid>,
    /// The request (or tool call) that caused it.
    pub request_id: Option<&'a str>,
    /// When, in Unix milliseconds.
    pub at_ms: i64,
}

impl<'a> AuditEvent<'a> {
    /// An event with the required fields; the optional ones are `None`.
    pub fn new(
        organization: OrganizationId,
        actor: AuditActor,
        action: &'a str,
        outcome: AuditOutcome,
        at_ms: i64,
    ) -> Self {
        Self {
            organization,
            actor,
            action,
            target: None,
            outcome,
            policy_version: None,
            approval: None,
            request_id: None,
            at_ms,
        }
    }

    fn validate(&self) -> Result<(), AuditError> {
        let ok = is_action(self.action)
            && self.target.is_none_or(|(kind, _)| is_target_kind(kind))
            && self.request_id.is_none_or(is_request_id)
            && self
                .policy_version
                .is_none_or(|v| (1..=i64::MAX as u64).contains(&v));
        if ok { Ok(()) } else { Err(AuditError::Invalid) }
    }
}

fn new_id(at_ms: i64) -> Result<Uuid, AuditError> {
    let mut rand = [0u8; 16];
    getrandom::fill(&mut rand).map_err(|_| AuditError::Randomness)?;
    Ok(Uuid::v7(at_ms.max(0) as u64, u128::from_be_bytes(rand)))
}

/// Appends `event` on `conn`, which must be inside the caller's tenant transaction; returns the event ID.
pub async fn record(conn: &mut PgConnection, event: &AuditEvent<'_>) -> Result<Uuid, AuditError> {
    event.validate()?;
    let id = new_id(event.at_ms)?;
    let (actor_type, actor_id) = event.actor.columns();
    sqlx::query(
        "INSERT INTO audit_events (id, organization_id, actor_type, actor_id, action, target_ref, outcome,
                                   policy_version, approval_ref, request_id, at)
         VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8, $9::uuid, $10,
                 to_timestamp($11::float8 / 1000))",
    )
    .bind(id.to_string())
    .bind(event.organization.to_string())
    .bind(actor_type)
    .bind(actor_id.map(|a| a.to_string()))
    .bind(event.action)
    .bind(event.target.map(|(kind, id)| format!("{kind}:{id}")))
    .bind(event.outcome.as_str())
    .bind(event.policy_version.map(|v| v as i64))
    .bind(event.approval.map(|a| a.to_string()))
    .bind(event.request_id)
    .bind(event.at_ms)
    .execute(&mut *conn)
    .await?;
    Ok(id)
}

/// Health metadata of one mailbox account as support tooling sees it (no address, credential or content).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountHealth {
    /// The account.
    pub account: Uuid,
    /// Provider preset code.
    pub provider_preset: String,
    /// `imap` or `jmap`.
    pub protocol: String,
    /// `pending / connected / degraded / auth_required / disabled`.
    pub connection_state: String,
    /// When the account was disabled, in Unix milliseconds.
    pub disabled_at_ms: Option<i64>,
    /// The latest successful sync of any folder scope, in Unix milliseconds.
    pub last_ok_at_ms: Option<i64>,
    /// Dead-lettered jobs of the account.
    pub dead_letters: i64,
}

/// An operator's account-health lookup for `organization` under support ticket `ticket`, on a connection acting
/// as [`OPERATOR_ROLE`]. Audited in the organization's trail in the same statement (`allowed` or `denied`).
pub async fn operator_account_health(
    conn: &mut PgConnection,
    operator: UserId,
    organization: OrganizationId,
    ticket: &str,
    now_ms: i64,
) -> Result<Vec<AccountHealth>, AuditError> {
    if !is_request_id(ticket) {
        return Err(AuditError::Invalid);
    }
    let rows = sqlx::query(
        "SELECT allowed, mailbox_account_id::text, provider_preset, protocol, connection_state,
                (extract(epoch FROM disabled_at) * 1000)::bigint, (extract(epoch FROM last_ok_at) * 1000)::bigint,
                dead_letters
           FROM towhom_operator_account_health($1::uuid, $2::uuid, $3, to_timestamp($4::float8 / 1000))",
    )
    .bind(operator.to_string())
    .bind(organization.to_string())
    .bind(ticket)
    .bind(now_ms)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        if !row.try_get::<bool, _>(0)? {
            return Err(AuditError::OperatorDenied);
        }
        out.push(AccountHealth {
            account: row
                .try_get::<&str, _>(1)?
                .parse()
                .map_err(|_| AuditError::Database(None))?,
            provider_preset: row.try_get(2)?,
            protocol: row.try_get(3)?,
            connection_state: row.try_get(4)?,
            disabled_at_ms: row.try_get(5)?,
            last_ok_at_ms: row.try_get(6)?,
            dead_letters: row.try_get(7)?,
        });
    }
    Ok(out)
}

/// A change to a user's account standing (P15.10).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StandingChange {
    /// Mark the account verified (keeps the first verification time).
    Verify,
    /// Remove the verification.
    Unverify,
    /// Put the account on a risk hold (keeps the first hold time).
    Hold,
    /// Lift the risk hold.
    Release,
}

impl StandingChange {
    /// The change code the SQL writer takes.
    pub fn code(self) -> &'static str {
        match self {
            Self::Verify => "verify",
            Self::Unverify => "unverify",
            Self::Hold => "hold",
            Self::Release => "release",
        }
    }

    /// The audit action the change is recorded under.
    pub fn action(self) -> &'static str {
        match self {
            Self::Verify => OPERATOR_ACCOUNT_VERIFY,
            Self::Unverify => OPERATOR_ACCOUNT_UNVERIFY,
            Self::Hold => OPERATOR_RISK_HOLD,
            Self::Release => OPERATOR_RISK_RELEASE,
        }
    }
}

impl std::str::FromStr for StandingChange {
    type Err = AuditError;

    fn from_str(s: &str) -> Result<Self, AuditError> {
        match s {
            "verify" => Ok(Self::Verify),
            "unverify" => Ok(Self::Unverify),
            "hold" => Ok(Self::Hold),
            "release" => Ok(Self::Release),
            _ => Err(AuditError::Invalid),
        }
    }
}

/// A user's account standing after an operator change (Unix milliseconds; `None` = not verified / no hold).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AccountStanding {
    /// When the account was verified.
    pub verified_at_ms: Option<i64>,
    /// When the risk hold was put on.
    pub risk_hold_at_ms: Option<i64>,
}

/// An operator's change to `user`'s account standing under support ticket `ticket`, on a connection acting as
/// [`OPERATOR_ROLE`]. Audited in the user's personal organization in the same statement (`allowed` or `denied`);
/// an inactive operator or an operator targeting itself gets [`AuditError::OperatorDenied`] and nothing changes.
pub async fn operator_set_account_standing(
    conn: &mut PgConnection,
    operator: UserId,
    user: UserId,
    change: StandingChange,
    ticket: &str,
    now_ms: i64,
) -> Result<AccountStanding, AuditError> {
    if !is_request_id(ticket) {
        return Err(AuditError::Invalid);
    }
    let row = sqlx::query(
        "SELECT allowed, (extract(epoch FROM verified_at) * 1000)::bigint,
                (extract(epoch FROM risk_hold_at) * 1000)::bigint
           FROM towhom_operator_set_account_standing($1::uuid, $2::uuid, $3, $4, to_timestamp($5::float8 / 1000))",
    )
    .bind(operator.to_string())
    .bind(user.to_string())
    .bind(change.code())
    .bind(ticket)
    .bind(now_ms)
    .fetch_one(&mut *conn)
    .await
    .map_err(|e| match AuditError::from(e) {
        AuditError::UnknownOrganization => AuditError::UnknownUser,
        other => other,
    })?;
    if !row.try_get::<bool, _>(0)? {
        return Err(AuditError::OperatorDenied);
    }
    Ok(AccountStanding {
        verified_at_ms: row.try_get(1)?,
        risk_hold_at_ms: row.try_get(2)?,
    })
}
