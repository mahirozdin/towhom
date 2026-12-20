// SPDX-License-Identifier: AGPL-3.0-only
//! Push registration, preview consent and delivery (P10.08; blueprint §6.6; ADR-0013; I-06, I-09, I-11, I-15).
//!
//! * [`Service::register_push`] / [`Service::unregister_push`]: the caller stores or removes the push subscription
//!   of one of their own devices (permission `devices.own`, quota, tenant transaction). The subscription is
//!   validated, must match the device platform's channel (web → Web Push, iOS → APNs, Android → FCM) and is stored
//!   only field-encrypted (`events::push::Subscription::seal`).
//! * [`Service::set_push_previews`]: the caller's opt-in (or withdrawal) for sender and subject on the lock screen,
//!   an append-only consent record; default off. [`Service::push_previews`] reads it back with whether a
//!   policy that applies to the caller (organization, membership or team scope) keeps every push opaque (P10.13,
//!   `GET`/`PUT /v1/me/notification-previews`).
//! * [`Service::dispatch_push`]: the system call the classification worker makes after a commit (wired with the
//!   worker, P10.12): an opaque wake-up to every live device of each member whose decision for the message is
//!   `important` (`events::push::dispatch`). It needs no client online: E07.

use domain::id::{MailboxAccountId, MessageId, OrganizationId};
use events::push::{self, DispatchReport, PushError, PushGateways, Subscription};
use tenancy::authz::Permission;

use crate::{Caller, Service, ServiceError};

/// The caller's previews choice as the REST façade reports it (P10.13).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PushPreviews {
    /// The member's newest choice (default `false`).
    pub granted: bool,
    /// `false` when an enabled policy that applies to the member (organization-wide, their membership or one of
    /// their teams) refuses previews (every push of theirs stays opaque).
    pub allowed_by_policy: bool,
    /// Version of the consent text the choice refers to.
    pub version: &'static str,
}

async fn read_previews(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    user: domain::id::UserId,
) -> Result<PushPreviews, PushError> {
    Ok(PushPreviews {
        granted: push::previews_granted(conn, organization, user).await?,
        allowed_by_policy: push::previews_allowed_by_policy(conn, organization, user).await?,
        version: push::PREVIEWS_CONSENT_VERSION,
    })
}

/// The push gateways of this process.
#[derive(Clone, Debug, Default)]
pub struct PushConfig {
    /// One gateway per configured channel.
    pub gateways: PushGateways,
}

fn push_error(e: PushError) -> ServiceError {
    match e {
        PushError::InvalidSubscription(why) => ServiceError::BadRequest(why),
        PushError::ChannelMismatch => {
            ServiceError::BadRequest("push channel does not match the device platform")
        }
        PushError::Crypto => ServiceError::Internal("push_crypto"),
        PushError::Randomness => ServiceError::Internal("randomness"),
        PushError::Database => ServiceError::Internal("database"),
    }
}

impl Service {
    /// Configures push delivery.
    pub fn with_push(mut self, config: PushConfig) -> Self {
        self.push = Some(std::sync::Arc::new(config));
        self
    }

    /// Stores the push subscription of the caller's device `device_id` (installation ID) on `platform`.
    pub async fn register_push(
        &self,
        caller: &Caller,
        device_id: &str,
        platform: &str,
        subscription: &Subscription,
    ) -> Result<(), ServiceError> {
        let keys = self.accounts_config()?;
        let mut auth = self.begin(caller, Permission::OwnDevicesManage).await?;
        self.charge(&auth, None)?;
        let keys = keys.keyring(auth.context.organization)?;
        push::register(
            &mut auth.tx,
            &keys,
            auth.context.user,
            device_id,
            platform,
            subscription,
        )
        .await
        .map_err(push_error)?;
        auth.tx.commit().await?;
        Ok(())
    }

    /// Removes the push subscription of the caller's device `device_id`; 404 when it has none.
    pub async fn unregister_push(
        &self,
        caller: &Caller,
        device_id: &str,
    ) -> Result<(), ServiceError> {
        let mut auth = self.begin(caller, Permission::OwnDevicesManage).await?;
        self.charge(&auth, None)?;
        let removed = push::unregister(
            &mut auth.tx,
            auth.context.organization,
            auth.context.user,
            device_id,
        )
        .await
        .map_err(push_error)?;
        if !removed {
            return Err(ServiceError::NotFound);
        }
        auth.tx.commit().await?;
        Ok(())
    }

    /// Records the caller's choice for sender and subject in notifications (default: not granted); returns what
    /// is now recorded.
    pub async fn set_push_previews(
        &self,
        caller: &Caller,
        granted: bool,
    ) -> Result<PushPreviews, ServiceError> {
        let mut auth = self.begin(caller, Permission::OwnDevicesManage).await?;
        self.charge(&auth, None)?;
        push::record_previews_consent(
            &mut auth.tx,
            auth.context.organization,
            auth.context.user,
            granted,
        )
        .await
        .map_err(push_error)?;
        let view = read_previews(&mut auth.tx, auth.context.organization, auth.context.user)
            .await
            .map_err(push_error)?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// The caller's choice for sender and subject in notifications, and whether the organization allows them.
    pub async fn push_previews(&self, caller: &Caller) -> Result<PushPreviews, ServiceError> {
        let mut auth = self.begin(caller, Permission::OwnDevicesManage).await?;
        self.charge(&auth, None)?;
        let view = read_previews(&mut auth.tx, auth.context.organization, auth.context.user)
            .await
            .map_err(push_error)?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// Pushes `message` of `account` in `organization` after its classification commit (system call; no client
    /// needs to be online). `Unavailable` without a push or accounts configuration.
    pub async fn dispatch_push(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
        message: MessageId,
    ) -> Result<DispatchReport, ServiceError> {
        let config = self.push.clone().ok_or(ServiceError::Unavailable)?;
        let keys = self.accounts_config()?.keyring(organization)?;
        let report = push::dispatch(&self.pool, &keys, &config.gateways, account, message)
            .await
            .map_err(push_error)?;
        // P17.15: push acceptance by channel and gateway answer (`towhom.push.deliveries`).
        for a in &report.attempts {
            let outcome = match a.outcome {
                push::AttemptOutcome::Delivered(push::Delivery::Accepted) => "accepted",
                push::AttemptOutcome::Delivered(push::Delivery::Gone) => "gone",
                push::AttemptOutcome::Delivered(push::Delivery::Failed) => "failed",
                push::AttemptOutcome::Unavailable => "unavailable",
                push::AttemptOutcome::Undecryptable => "undecryptable",
                push::AttemptOutcome::Withdrawn => "withdrawn",
            };
            self.observability.recorder().add(
                domain::metrics::Metric::PushDeliveries,
                &[
                    (
                        domain::metrics::Label::Surface,
                        domain::metrics::LabelValue::code(a.channel.as_str()),
                    ),
                    (
                        domain::metrics::Label::Outcome,
                        domain::metrics::LabelValue::code(outcome),
                    ),
                ],
                1,
            );
        }
        Ok(report)
    }
}
