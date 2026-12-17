// SPDX-License-Identifier: AGPL-3.0-only
//! BYOK — a member's own model-provider key (P13.04, E13; blueprint §11.1, D-21; ADR-0005, ADR-0010, ADR-0012;
//! docs/architecture/ai-gateway.md#managed-ai-and-byok--decision).
//!
//! The same organization, authorization and quota steps as every other call (I-11). The key belongs to the
//! calling member in the request's organization (one per provider) and is never echoed: no response, error, log
//! line or audit event carries it.
//!
//! **Store** ([`Service::put_byok_key`]): organization and authorization (`MailboxRead`, every role: any member may
//! bring their own key), quota → request checks (`ai_gateway::byok`: provider, key shape, explicit consent bound to
//! the consent-text version, custom URL shape) → organization AI policy (AI on, BYOK allowed, provider allowed;
//! a refusal is audited `denied`) → the optional custom `https` URL through the SSRF egress guard (no private,
//! loopback, link-local, metadata or reserved target unless the self-hosted operator listed it; the normalized URL
//! is what is stored, and it is bound into the sealed key) → sealed into the vault through the vault role
//! ([`ByokStore`]; the application role never reaches `byok_secrets`, I-10) → audit `ai.byok_key.store`.
//!
//! Every call authorizes the organization first and only then answers `Unavailable` when BYOK is not configured, so
//! a non-member learns nothing about the instance's configuration (P12.11, the cross-tenant sweep).
//!
//! **Revoke** ([`Service::revoke_byok_key`]): always allowed, even with AI off; the vault row is deleted at once,
//! audited `ai.byok_key.revoke`. **List** ([`Service::list_byok_keys`]): metadata only.
//!
//! **No credit use**: nothing here touches the credit ledger; BYOK models carry no price, and with BYOK
//! configured [`Service::route_ai`] serves a BYOK model only to a caller holding a key for its provider.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use ai_gateway::byok::{validate_api_key, validate_base_url, validate_provider};
use ai_gateway::{ByokError, ByokProviders, PolicyDenial};
use domain::id::{OrganizationId, UserId};
use egress::{EgressError, EgressGuard, Resolve};
use storage::audit::{self, AuditEvent, AuditOutcome};
use storage::vault::byok::{ByokWriter, NewByokKey};
use storage::vault::{KeyEncryptionKey, SecretBytes, VaultError};
use tenancy::authz::Permission;

pub use ai_gateway::ByokConsent;
pub use storage::vault::byok::ByokKeyInfo;

use crate::accounts::VaultFuture;
use crate::models::organization_ai_policy;
use crate::{Caller, Service, ServiceError, now_ms};

/// The vault operations BYOK needs: seal and store, delete, list metadata. Implemented by [`ByokWriter`] (whose
/// pool's login role is a member of the vault role); it cannot open a key.
pub trait ByokStore: Send + Sync {
    /// Seals and stores the key of `user`, replacing an earlier one for the same provider.
    fn store<'a>(
        &'a self,
        organization: OrganizationId,
        user: UserId,
        key: &'a NewByokKey<'a>,
    ) -> VaultFuture<'a, ByokKeyInfo>;

    /// Deletes the key of `user` for `provider`; `true` when one existed.
    fn delete<'a>(
        &'a self,
        organization: OrganizationId,
        user: UserId,
        provider: &'a str,
    ) -> VaultFuture<'a, bool>;

    /// The keys of `user`, metadata only.
    fn list(&self, organization: OrganizationId, user: UserId)
    -> VaultFuture<'_, Vec<ByokKeyInfo>>;
}

impl<K: KeyEncryptionKey + 'static> ByokStore for ByokWriter<K> {
    fn store<'a>(
        &'a self,
        organization: OrganizationId,
        user: UserId,
        key: &'a NewByokKey<'a>,
    ) -> VaultFuture<'a, ByokKeyInfo> {
        Box::pin(ByokWriter::store(self, organization, user, key))
    }

    fn delete<'a>(
        &'a self,
        organization: OrganizationId,
        user: UserId,
        provider: &'a str,
    ) -> VaultFuture<'a, bool> {
        Box::pin(ByokWriter::delete(self, organization, user, provider))
    }

    fn list(
        &self,
        organization: OrganizationId,
        user: UserId,
    ) -> VaultFuture<'_, Vec<ByokKeyInfo>> {
        Box::pin(ByokWriter::list(self, organization, user))
    }
}

/// A future of the URL check.
pub type UrlFuture<'a> = Pin<Box<dyn Future<Output = Result<String, EgressError>> + Send + 'a>>;

/// The SSRF check of a custom model URL: resolves and checks the target now and answers the normalized URL.
/// Production: [`EgressGuard`] (`https` only).
pub trait ByokUrlGuard: Send + Sync {
    /// Checks `url`; the answer is the normalized URL to store.
    fn check<'a>(&'a self, url: &'a str) -> UrlFuture<'a>;
}

impl<R: Resolve + 'static> ByokUrlGuard for EgressGuard<R> {
    fn check<'a>(&'a self, url: &'a str) -> UrlFuture<'a> {
        Box::pin(async move {
            let guarded = self.resolve_url(url, &["https"]).await?;
            Ok(guarded.url().as_str().to_owned())
        })
    }
}

/// BYOK wiring: the vault store and the SSRF guard.
pub struct ByokConfig {
    /// The vault (vault-role pool).
    pub store: Box<dyn ByokStore>,
    /// The SSRF egress guard for custom URLs.
    pub url_guard: Box<dyn ByokUrlGuard>,
}

impl std::fmt::Debug for ByokConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ByokConfig")
    }
}

/// `PUT` of one BYOK key.
#[derive(Debug)]
pub struct ByokKeyRequest {
    /// Provider ID (the registry's provider of the BYOK models it serves).
    pub provider: String,
    /// The API key (redacted in `Debug`, zeroized on drop).
    pub key: SecretBytes,
    /// Optional custom `https` endpoint.
    pub base_url: Option<String>,
    /// The member's explicit data-transfer consent.
    pub consent: ByokConsent,
}

/// Why a BYOK call failed. Content-free: no key, URL or provider text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ByokFailure {
    /// The request itself failed (authentication, organization, authorization, quota, database, not configured).
    Service(ServiceError),
    /// The input is malformed or consent is missing.
    Invalid(ByokError),
    /// The organization's AI policy refuses BYOK or this provider.
    Policy(PolicyDenial),
    /// The custom URL's target is refused by the SSRF egress guard (or did not resolve).
    Url(EgressError),
}

impl From<ServiceError> for ByokFailure {
    fn from(e: ServiceError) -> Self {
        ByokFailure::Service(e)
    }
}

fn vault_failure(e: VaultError) -> ByokFailure {
    match e {
        VaultError::InvalidSecret => ByokFailure::Invalid(ByokError::InvalidKey),
        // The caller's membership vanished between the authorization and the write.
        VaultError::UnknownAccount => ByokFailure::Service(ServiceError::NotFound),
        _ => ByokFailure::Service(ServiceError::Internal("vault")),
    }
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

impl Service {
    /// Enables the BYOK calls (vault store and SSRF guard). Without it they answer `Unavailable`, and
    /// [`Service::route_ai`] keeps its key-agnostic behaviour.
    pub fn with_byok(mut self, config: ByokConfig) -> Self {
        self.byok = Some(Arc::new(config));
        self
    }

    fn byok_config(&self) -> Result<&ByokConfig, ServiceError> {
        self.byok.as_deref().ok_or(ServiceError::Unavailable)
    }

    /// Stores the caller's own key for `request.provider` in the caller's organization (module docs).
    pub async fn put_byok_key(
        &self,
        caller: &Caller,
        request: &ByokKeyRequest,
        request_id: Option<&str>,
    ) -> Result<ByokKeyInfo, ByokFailure> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let config = self.byok_config()?;
        validate_provider(&request.provider).map_err(ByokFailure::Invalid)?;
        validate_api_key(request.key.expose()).map_err(ByokFailure::Invalid)?;
        request.consent.validate().map_err(ByokFailure::Invalid)?;
        if let Some(url) = &request.base_url {
            validate_base_url(url).map_err(ByokFailure::Invalid)?;
        }
        let organization = auth.context.organization;
        let policy = organization_ai_policy(&mut auth.tx, organization).await?;
        if let Err(denial) = policy.check_byok_provider(&request.provider) {
            let mut event = AuditEvent::new(
                organization,
                crate::agents::audit_actor(caller.user),
                "ai.byok_key.store",
                AuditOutcome::Denied,
                now_ms(),
            );
            event.request_id = request_id;
            audit::record(&mut auth.tx, &event)
                .await
                .map_err(audit_err)?;
            auth.tx.commit().await.map_err(ServiceError::from)?;
            return Err(ByokFailure::Policy(denial));
        }
        let base_url = match &request.base_url {
            Some(url) => {
                let normalized = config
                    .url_guard
                    .check(url)
                    .await
                    .map_err(ByokFailure::Url)?;
                validate_base_url(&normalized).map_err(ByokFailure::Invalid)?;
                Some(normalized)
            }
            None => None,
        };
        let new_key = NewByokKey {
            provider: &request.provider,
            base_url: base_url.as_deref(),
            consent_version: &request.consent.version,
            key: &request.key,
        };
        let info = config
            .store
            .store(organization, caller.user, &new_key)
            .await
            .map_err(vault_failure)?;
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            "ai.byok_key.store",
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("byok_secret", info.id));
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        auth.tx.commit().await.map_err(ServiceError::from)?;
        Ok(info)
    }

    /// The caller's stored keys in the caller's organization: provider, custom URL, consent version and time —
    /// never the key.
    pub async fn list_byok_keys(&self, caller: &Caller) -> Result<Vec<ByokKeyInfo>, ByokFailure> {
        let auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let config = self.byok_config()?;
        let organization = auth.context.organization;
        drop(auth);
        config
            .store
            .list(organization, caller.user)
            .await
            .map_err(vault_failure)
    }

    /// Revokes the caller's key for `provider` at once (also: consent withdrawn). `false` when none was stored.
    /// Allowed whatever the AI policy says.
    pub async fn revoke_byok_key(
        &self,
        caller: &Caller,
        provider: &str,
        request_id: Option<&str>,
    ) -> Result<bool, ByokFailure> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let config = self.byok_config()?;
        validate_provider(provider).map_err(ByokFailure::Invalid)?;
        let organization = auth.context.organization;
        let deleted = config
            .store
            .delete(organization, caller.user, provider)
            .await
            .map_err(vault_failure)?;
        if deleted {
            let mut event = AuditEvent::new(
                organization,
                crate::agents::audit_actor(caller.user),
                "ai.byok_key.revoke",
                AuditOutcome::Succeeded,
                now_ms(),
            );
            event.request_id = request_id;
            audit::record(&mut auth.tx, &event)
                .await
                .map_err(audit_err)?;
        }
        auth.tx.commit().await.map_err(ServiceError::from)?;
        Ok(deleted)
    }

    /// The providers the caller holds a key for in `organization` (routing; already authorized by the caller).
    pub(crate) async fn byok_providers(
        &self,
        organization: OrganizationId,
        user: UserId,
    ) -> Result<Option<ByokProviders>, ServiceError> {
        let Some(config) = self.byok.as_deref() else {
            return Ok(None);
        };
        let keys = config
            .store
            .list(organization, user)
            .await
            .map_err(|_| ServiceError::Internal("vault"))?;
        Ok(Some(keys.into_iter().map(|k| k.provider).collect()))
    }
}
