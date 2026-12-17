// SPDX-License-Identifier: AGPL-3.0-only
//! The free-tier abuse controls in front of mailbox connect and send (P15.08; blueprint §14.1, ADR-0012).
//!
//! [`Service::abuse_check`] runs inside a call's RLS-scoped transaction, after the organization, authorization,
//! account grant and quota steps (so nobody spends another tenant's abuse budget): it resolves the organization's
//! plan ([`crate::entitlements::organization_entitlements`]) and, only when the instance's
//! [`billing::abuse::AbuseGuard`] binds that plan, reads the caller's verification and risk-hold signals from
//! `account_standing` (the caller's own row; the application role never writes it) and asks the guard.
//!
//! * `connect_account` and `begin_mailbox_oauth` count one [`AbuseAction::ConnectMailbox`] (a replayed connect with
//!   the same idempotency key is not a new attempt); `send_draft` counts one [`AbuseAction::Send`] (agent sends
//!   included) for a new send only: a key already in `operation_dedupe` for the account is a replay (P15.09).
//! * Mapping: an unverified account or a risk hold is `403 scope_required` (waiting does not help); a window is
//!   `429 rate_limited` with `Retry-After`.
//! * The default guard is off (amounts [TBD]); a self-hosted instance accepts only that, so it never reads the
//!   signals and never limits anybody. The operator configures the guard with `TOWHOM_ABUSE_CONFIG_FILE` on the
//!   official cloud.

use std::sync::Arc;

use domain::id::UserId;
use tenancy::authz::Authorized;

use crate::{Service, ServiceError};

pub use billing::abuse::{
    AbuseAction, AbuseConfig, AbuseConfigError, AbuseGuard, Actor, MAX_TRACKED, Refusal,
};
pub use billing::deployment::Deployment;

/// The caller's verification and risk-hold signals (no row = unverified, no hold).
async fn standing(conn: &mut sqlx::PgConnection, user: UserId) -> Result<Actor, ServiceError> {
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT verified_at IS NOT NULL, risk_hold_at IS NOT NULL
           FROM account_standing WHERE user_id = $1::uuid",
    )
    .bind(user.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let (verified, risk_hold) = row.unwrap_or((false, false));
    Ok(Actor {
        user,
        verified,
        risk_hold,
    })
}

/// The service error for a refusal.
pub fn refusal_error(refusal: Refusal) -> ServiceError {
    match refusal {
        Refusal::UnverifiedAccount => ServiceError::AccountRestricted(
            "The account must be verified before it can connect a mailbox or send",
        ),
        Refusal::RiskHold => {
            ServiceError::AccountRestricted("The account is on hold; contact support")
        }
        Refusal::ConnectionQuota { .. } | Refusal::SendLimit { .. } | Refusal::SendBurst { .. } => {
            ServiceError::RateLimited {
                retry_after_s: refusal.retry_after_s().unwrap_or(1),
            }
        }
    }
}

impl Service {
    /// Puts `guard` in front of mailbox connect and send (default: off).
    pub fn with_abuse_guard(mut self, guard: AbuseGuard) -> Self {
        self.abuse = Arc::new(guard);
        self
    }

    /// Checks and counts one `action` of the caller of `auth` against the abuse guard, or refuses it (nothing
    /// counted). Runs after the quota step, in the call's transaction.
    pub(crate) async fn abuse_check(
        &self,
        auth: &mut Authorized,
        action: AbuseAction,
    ) -> Result<(), ServiceError> {
        if self.abuse.is_off() {
            return Ok(());
        }
        let organization = auth.context.organization;
        let entitlements = crate::entitlements::organization_entitlements(
            &mut auth.tx,
            &self.entitlements,
            organization,
        )
        .await?;
        if !self.abuse.applies_to(&entitlements.plan) {
            return Ok(());
        }
        let actor = standing(&mut auth.tx, auth.context.user).await?;
        self.abuse
            .check(&entitlements, &actor, action, crate::now_ms() as u64)
            .map_err(refusal_error)
    }
}
