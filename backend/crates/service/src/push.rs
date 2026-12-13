// SPDX-License-Identifier: AGPL-3.0-only
//! Push registration, preview consent and delivery (P10.08; blueprint §6.6; ADR-0013; I-06, I-09, I-11, I-15).
//!
//! * [`Service::register_push`] / [`Service::unregister_push`]: the caller stores or removes the push subscription
//!   of one of their own devices (permission `devices.own`, quota, tenant transaction). The subscription is
//!   validated, must match the device platform's channel (web → Web Push, iOS → APNs, Android → FCM) and is stored
//!   only field-encrypted (`events::push::Subscription::seal`).
//! * [`Service::set_push_previews`]: the caller's opt-in (or withdrawal) for sender and subject on the lock screen,
//!   an append-only consent record; default off.
//! * [`Service::dispatch_push`]: the system call the classification worker makes after a commit (wired with the
//!   worker, P10.12): an opaque wake-up to every live device of each member whose decision for the message is
//!   `important` (`events::push::dispatch`). It needs no client online: E07.

use domain::id::{MailboxAccountId, MessageId, OrganizationId};
use events::push::{self, DispatchReport, PushError, PushGateways, Subscription};
use tenancy::authz::Permission;

use crate::{Caller, Service, ServiceError};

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

    /// Records the caller's choice for sender and subject in notifications (default: not granted).
    pub async fn set_push_previews(
        &self,
        caller: &Caller,
        granted: bool,
    ) -> Result<(), ServiceError> {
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
        auth.tx.commit().await?;
        Ok(())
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
        push::dispatch(&self.pool, &keys, &config.gateways, account, message)
            .await
            .map_err(push_error)
    }
}
