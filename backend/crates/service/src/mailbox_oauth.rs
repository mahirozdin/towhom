// SPDX-License-Identifier: AGPL-3.0-only
//! Mailbox OAuth endpoints (P8.13; blueprint §7.3, §14.3; ADR-0005, ADR-0009, ADR-0011; I-04, I-09, I-10). The
//! transport of the sans-IO XOAUTH2 flow in `auth::mailbox_oauth`:
//!
//! 1. **authorize** ([`Service::begin_mailbox_oauth`], `POST /v1/accounts/{id}/oauth/authorize`) — the caller
//!    needs `MailboxModify` and a live `manage` grant on the account (read-only `403`, ungranted or foreign `404`,
//!    before anything else); then the client's return address (an exact registered redirect URI) and its own
//!    `state` are checked (`400`; `503` when mailbox OAuth is not configured).
//!    The account's preset must sign in with OAuth (else `400`). The vault decides the purpose: no OAuth
//!    credential yet → **connect** (`next = oauth_authorization` after `POST /v1/accounts`); a credential whose
//!    `refresh_status` is `revoked` → **reconnect** of the same mailbox (`login_hint`, the signed-in address must
//!    be the account's); a usable credential → `409`. `auth::mailbox_oauth::begin` makes PKCE S256, `state` and
//!    `nonce`; the pending authorization is kept in this process (single use, 10 minutes, at most
//!    [`MAX_PENDING_AUTHORIZATIONS`]) keyed by the SHA-256 of its `state`. The answer is the provider's
//!    authorization URL for the system browser.
//! 2. **callback** ([`Service::complete_mailbox_oauth`], `GET /v1/accounts/oauth/callback`) — the pending
//!    authorization is taken out before anything else (a callback completes it at most once; an unknown, used or
//!    expired `state` is `400`: there is nowhere to return to). `state`, age, RFC 9207 `iss` and the provider's
//!    error are checked; the code is redeemed at the provider's token endpoint over HTTPS with client
//!    authentication, and the ID token verified against the provider's JWKS (also HTTPS). The signed-in mailbox
//!    must be the account's address (a token for another mailbox would sync the wrong mailbox). The caller's
//!    `manage` grant is checked again, the token set is sealed into the vault (I-10) and the account moves from
//!    `auth_required` (or `degraded`) to `pending`, so the connection manager signs in. Every outcome is audited
//!    as `mailbox.oauth` (`succeeded` / `failed`). The answer is `302` to the client's redirect URI with
//!    `account_id`, the client's `state` and `result=authorized`, or `error=<stable code>`
//!    (`MailOAuthError::code`, `oauth_transient` when the provider was unreachable, `oauth_mailbox_mismatch`,
//!    `server_error`).
//!
//! Nothing here logs; no answer or error carries a code, token, verifier, nonce, ID token or the mailbox address.
//! The provider's endpoints are operator configuration (not user-supplied hosts), so they are not routed through
//! the SSRF guard; they must be HTTPS and their certificates are always verified.
//!
//! Pending authorizations live in the memory of the API process that started them: with several API replicas the
//! callback must reach the same process (sticky routing) until a shared store exists — the same rule as product
//! sign-in ([`crate::signin`]).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use auth::mailbox_oauth::{
    self, AuthorizationCallback, AuthorizationPurpose, MailOAuthClient, MailOAuthError,
    PENDING_AUTHORIZATION_TTL_S, PendingAuthorization,
};
use auth::oidc::Jwks;
use auth::secret::Secret;
use auth::session::RedirectUris;
use domain::id::{MailboxAccountId, MembershipId, OrganizationId, UserId};
/// The preset table's OAuth providers (re-exported for the composition root and the façades' tests).
pub use provider_presets::OAuthProvider;
use provider_presets::PresetId;
use storage::audit::{self, AuditEvent, AuditOutcome};
use storage::field::{FieldContext, normalize};
use storage::vault::{AuthMethod, RefreshStatus};
use tenancy::authz::Permission;
use zeroize::Zeroizing;

use crate::accounts::SecretBytes;
use crate::signin::{HttpsIdentityProvider, IdpError, IdpFuture, MAX_JWKS, MAX_TOKEN_RESPONSE};
use crate::{MODIFY_SCOPES, READ_SCOPES, Service, ServiceError, has_grant, now_ms, now_s};

/// Most pending mailbox authorizations one process keeps; beyond it a new authorize answers 503 until older ones
/// expire.
pub const MAX_PENDING_AUTHORIZATIONS: usize = 10_000;
/// Largest client `state` accepted (characters; the contract's limit).
pub const MAX_CLIENT_STATE: usize = 512;
/// The audit action of every callback outcome.
pub const AUDIT_ACTION: &str = "mailbox.oauth";

/// The two calls the backend makes to a mail provider's authorization server.
pub trait MailboxTokenTransport: Send + Sync {
    /// POSTs the token request (`application/x-www-form-urlencoded`, from `auth::mailbox_oauth`, client
    /// authentication added here) and returns the status and body of whatever the token endpoint answered (errors
    /// are classified by `auth::mailbox_oauth`). `Err` = no answer.
    fn post_token(&self, form: Zeroizing<String>) -> IdpFuture<'_, (u16, Zeroizing<String>)>;
    /// Fetches the provider's signing keys.
    fn jwks(&self) -> IdpFuture<'_, Jwks>;
}

impl MailboxTokenTransport for HttpsIdentityProvider {
    fn post_token(&self, form: Zeroizing<String>) -> IdpFuture<'_, (u16, Zeroizing<String>)> {
        Box::pin(async move {
            let (status, body) = self.post_form(form, MAX_TOKEN_RESPONSE).await?;
            let text = String::from_utf8(body.to_vec()).map_err(|_| IdpError::Malformed)?;
            Ok((status, Zeroizing::new(text)))
        })
    }

    fn jwks(&self) -> IdpFuture<'_, Jwks> {
        Box::pin(async move {
            let (status, body) = self.get_jwks(MAX_JWKS).await?;
            if status != 200 {
                return Err(IdpError::Refused);
            }
            let text = std::str::from_utf8(&body).map_err(|_| IdpError::Malformed)?;
            Jwks::from_json(text).map_err(|_| IdpError::Malformed)
        })
    }
}

/// One configured provider: ToWhom's OAuth client there and the HTTPS transport to its endpoints.
#[derive(Clone)]
pub struct MailboxOAuthProvider {
    /// Which provider (the preset table's `oauth`).
    pub provider: OAuthProvider,
    /// The client (issuer, client ID, endpoints, the backend's exact callback URI, mail scopes).
    pub client: MailOAuthClient,
    /// Token endpoint and JWKS over HTTPS.
    pub transport: Arc<dyn MailboxTokenTransport>,
}

impl std::fmt::Debug for MailboxOAuthProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MailboxOAuthProvider")
            .field("provider", &self.provider)
            .finish_non_exhaustive()
    }
}

/// What the instance authorizes mailboxes with.
#[derive(Clone, Debug)]
pub struct MailboxOAuthConfig {
    /// Configured providers (a preset whose provider is missing answers 503).
    pub providers: Vec<MailboxOAuthProvider>,
    /// The redirect URIs of ToWhom's own clients the callback may return to (exact; loopback any port).
    pub client_redirect_uris: RedirectUris,
}

/// What the callback hands to the work after taking the pending authorization out.
struct Finish {
    authorization: PendingAuthorization,
    provider: OAuthProvider,
    membership: MembershipId,
    address: Zeroizing<String>,
}

/// One started authorization plus what the callback needs to finish and answer it.
struct Pending {
    authorization: PendingAuthorization,
    provider: OAuthProvider,
    user: UserId,
    membership: MembershipId,
    /// The account's normalized login address (memory only, never logged).
    address: Zeroizing<String>,
    client_redirect: String,
    client_state: String,
    started_at: i64,
}

pub(crate) struct MailboxOAuthState {
    config: MailboxOAuthConfig,
    pending: Mutex<HashMap<[u8; 32], Pending>>,
}

/// What an authorization does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OAuthPurpose {
    /// First authorization of the account.
    Connect,
    /// The grant died (`refresh_status = revoked`): sign in the same mailbox again.
    Reconnect,
}

impl OAuthPurpose {
    /// The wire code.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connect => "connect",
            Self::Reconnect => "reconnect",
        }
    }
}

/// `POST /v1/accounts/{account_id}/oauth/authorize` result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MailboxAuthorization {
    /// The provider's authorization URL (open in the system browser).
    pub authorization_url: String,
    /// Connect or reconnect.
    pub purpose: OAuthPurpose,
    /// Seconds the authorization stays usable.
    pub expires_in: i64,
}

/// `GET /v1/accounts/oauth/callback` as the provider sent it.
#[derive(Clone, Copy, Debug, Default)]
pub struct MailboxCallback<'a> {
    /// The authorization's `state`.
    pub state: &'a str,
    /// Authorization code.
    pub code: Option<&'a str>,
    /// RFC 9207 `iss`.
    pub iss: Option<&'a str>,
    /// The provider's error code.
    pub error: Option<&'a str>,
    /// The provider's error description (only its `AADSTS` codes are read).
    pub error_description: Option<&'a str>,
}

/// Why a started authorization failed, as the client's redirect `error` (stable codes only).
fn failure_code(e: &MailOAuthError) -> &'static str {
    e.code()
}

fn query_escape(out: &mut String, value: &str) {
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
}

fn with_query(uri: &str, params: &[(&str, &str)]) -> String {
    let mut out = uri.to_owned();
    out.push(if uri.contains('?') { '&' } else { '?' });
    for (i, (k, v)) in params.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        query_escape(&mut out, k);
        out.push('=');
        query_escape(&mut out, v);
    }
    out
}

impl Service {
    /// Enables the mailbox OAuth endpoints (needs [`Service::with_accounts`] for the vault and field keys).
    pub fn with_mailbox_oauth(mut self, config: MailboxOAuthConfig) -> Self {
        self.mailbox_oauth = Some(Arc::new(MailboxOAuthState {
            config,
            pending: Mutex::new(HashMap::new()),
        }));
        self
    }

    fn mailbox_oauth_state(&self) -> Result<Arc<MailboxOAuthState>, ServiceError> {
        self.mailbox_oauth.clone().ok_or(ServiceError::Unavailable)
    }

    /// `POST /v1/accounts/{account_id}/oauth/authorize`: starts a connect or reconnect of `account` and returns the
    /// provider's authorization URL. The callback returns to `redirect_uri` with `state`. `key` is the request's
    /// `Idempotency-Key` (validated; nothing is stored before the callback, so a retry starts a fresh authorization).
    pub async fn begin_mailbox_oauth(
        &self,
        caller: &crate::Caller,
        key: &str,
        account: MailboxAccountId,
        redirect_uri: &str,
        client_state: &str,
    ) -> Result<MailboxAuthorization, ServiceError> {
        crate::actions::validate_key(key)?;
        // Authorization first: an ungranted or foreign account is 404 whatever the instance configures.
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let membership = auth.context.membership;
        if !has_grant(&mut auth.tx, account, membership, MODIFY_SCOPES).await? {
            return Err(
                if has_grant(&mut auth.tx, account, membership, READ_SCOPES).await? {
                    ServiceError::ScopeRequired
                } else {
                    ServiceError::NotFound
                },
            );
        }
        let oauth = self.mailbox_oauth_state()?;
        if !oauth.config.client_redirect_uris.allows(redirect_uri) {
            return Err(ServiceError::BadRequest(
                "redirect_uri is not a registered client redirect URI",
            ));
        }
        if client_state.is_empty()
            || client_state.len() > MAX_CLIENT_STATE
            || !client_state.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(ServiceError::BadRequest(
                "state must be 1-512 printable ASCII characters",
            ));
        }
        self.charge(&auth, Some(account))?;
        // P15.08: a (re)connect attempt passes the free-tier abuse controls.
        self.abuse_check(&mut auth, crate::abuse::AbuseAction::ConnectMailbox)
            .await?;
        let organization = auth.context.organization;
        let (preset, email_enc): (String, Vec<u8>) = sqlx::query_as(
            "SELECT provider_preset, email_enc FROM mailbox_accounts WHERE id = $1::uuid",
        )
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        auth.tx.rollback().await?;
        let provider = PresetId::from_key(&preset)
            .and_then(|p| p.preset().oauth)
            .ok_or(ServiceError::BadRequest(
                "the account's preset does not sign in with OAuth",
            ))?;
        let configured = oauth
            .config
            .providers
            .iter()
            .find(|p| p.provider == provider)
            .ok_or(ServiceError::Unavailable)?;
        let accounts = self.accounts_config()?;
        let address = accounts
            .keyring(organization)?
            .decrypt(
                &FieldContext::new("mailbox_accounts.email_enc", account.uuid()),
                &email_enc,
            )
            .map_err(|_| ServiceError::Internal("field_decrypt"))?;
        let address = Zeroizing::new(normalize(
            std::str::from_utf8(&address).map_err(|_| ServiceError::Internal("field_decrypt"))?,
        ));
        let status = accounts
            .vault
            .oauth_status(organization, account)
            .await
            .map_err(|_| ServiceError::Internal("vault"))?;
        let (purpose, flow) = match status {
            None => (OAuthPurpose::Connect, AuthorizationPurpose::Connect),
            Some(RefreshStatus::Revoked) => (
                OAuthPurpose::Reconnect,
                AuthorizationPurpose::Reconnect {
                    mailbox: address.to_string(),
                },
            ),
            // A usable (or refreshing) grant: nothing to authorize.
            Some(_) => return Err(ServiceError::Conflict),
        };
        let now = now_s();
        let (url, authorization) =
            mailbox_oauth::begin(&configured.client, organization, account, flow, now)
                .map_err(|_| ServiceError::Internal("randomness"))?;
        let key = authorization.state().hash();
        let mut pending = oauth
            .pending
            .lock()
            .map_err(|_| ServiceError::Internal("pending_authorizations"))?;
        pending.retain(|_, p| now - p.started_at <= PENDING_AUTHORIZATION_TTL_S);
        if pending.len() >= MAX_PENDING_AUTHORIZATIONS {
            return Err(ServiceError::Unavailable);
        }
        pending.insert(
            key,
            Pending {
                authorization,
                provider,
                user: caller.user,
                membership,
                address,
                client_redirect: redirect_uri.to_owned(),
                client_state: client_state.to_owned(),
                started_at: now,
            },
        );
        Ok(MailboxAuthorization {
            authorization_url: url,
            purpose,
            expires_in: PENDING_AUTHORIZATION_TTL_S,
        })
    }

    /// `GET /v1/accounts/oauth/callback`: completes the authorization and returns the client's redirect URI with
    /// the result (answer `302`). An unknown, used or expired `state` is `400`.
    pub async fn complete_mailbox_oauth(
        &self,
        callback: &MailboxCallback<'_>,
        request_id: Option<&str>,
    ) -> Result<String, ServiceError> {
        let oauth = self.mailbox_oauth_state()?;
        let key = Secret::from_presented(callback.state).hash();
        let taken = oauth
            .pending
            .lock()
            .map_err(|_| ServiceError::Internal("pending_authorizations"))?
            .remove(&key);
        let Some(pending) = taken else {
            return Err(ServiceError::BadRequest(
                "unknown or expired mailbox authorization",
            ));
        };
        let Pending {
            authorization,
            provider,
            user,
            membership,
            address,
            client_redirect,
            client_state,
            started_at: _,
        } = pending;
        let organization = authorization.organization();
        let account = authorization.account();
        let account_id = account.to_string();
        let back = |params: &[(&str, &str)]| {
            let mut all = vec![
                ("account_id", account_id.as_str()),
                ("state", client_state.as_str()),
            ];
            all.extend_from_slice(params);
            with_query(&client_redirect, &all)
        };
        let outcome = self
            .finish(
                &oauth,
                Finish {
                    authorization,
                    provider,
                    membership,
                    address,
                },
                callback,
            )
            .await;
        let audited = self
            .audit_oauth(
                organization,
                user,
                account,
                match outcome {
                    Ok(()) => AuditOutcome::Succeeded,
                    Err(_) => AuditOutcome::Failed,
                },
                request_id,
            )
            .await;
        match (outcome, audited) {
            (Ok(()), Ok(())) => Ok(back(&[("result", "authorized")])),
            (Ok(()), Err(_)) => Ok(back(&[("error", "server_error")])),
            (Err(code), _) => Ok(back(&[("error", code)])),
        }
    }

    /// The callback's work after the pending authorization was taken out; `Err` is the client's `error` code.
    async fn finish(
        &self,
        oauth: &MailboxOAuthState,
        work: Finish,
        callback: &MailboxCallback<'_>,
    ) -> Result<(), &'static str> {
        const SERVER: &str = "server_error";
        let organization = work.authorization.organization();
        let account = work.authorization.account();
        let exchange = work
            .authorization
            .complete(
                AuthorizationCallback {
                    state: Some(callback.state),
                    code: callback.code,
                    iss: callback.iss,
                    error: callback.error,
                    error_description: callback.error_description,
                },
                now_s(),
            )
            .map_err(|e| failure_code(&e))?;
        let transport = oauth
            .config
            .providers
            .iter()
            .find(|p| p.provider == work.provider)
            .map(|p| p.transport.clone())
            .ok_or(SERVER)?;
        let (status, body) = transport
            .post_token(exchange.token_request_form())
            .await
            .map_err(|_| MailOAuthError::Transient.code())?;
        if status != 200 {
            return Err(failure_code(&mailbox_oauth::classify_token_error(
                status, &body,
            )));
        }
        let jwks = transport
            .jwks()
            .await
            .map_err(|_| MailOAuthError::Transient.code())?;
        let authorized = exchange
            .accept_token_response(status, &body, &jwks, now_s())
            .map_err(|e| failure_code(&e))?;
        drop(body);
        // The token must belong to the account's mailbox (a reconnect is already checked by the engine).
        match &authorized.mailbox {
            Some(m) if normalize(m) == *work.address => {}
            _ => return Err(MailOAuthError::MailboxMismatch.code()),
        }
        // The grant may have been revoked while the user was at the provider.
        let mut tx = tenancy::scoped(&self.pool, organization, None)
            .await
            .map_err(|_| SERVER)?;
        let granted = has_grant(&mut tx, account, work.membership, MODIFY_SCOPES)
            .await
            .map_err(|_| SERVER)?;
        tx.rollback().await.map_err(|_| SERVER)?;
        if !granted {
            return Err(MailOAuthError::AccessDenied.code());
        }
        let accounts = self.accounts_config().map_err(|_| SERVER)?;
        let sealed = SecretBytes::new(authorized.tokens.to_vault_bytes().to_vec());
        accounts
            .vault
            .store(organization, account, AuthMethod::OAuth2, &sealed)
            .await
            .map_err(|_| SERVER)?;
        drop(sealed);
        let mut tx = tenancy::scoped(&self.pool, organization, None)
            .await
            .map_err(|_| SERVER)?;
        let moved = sqlx::query(
            "UPDATE mailbox_accounts SET connection_state = 'pending'
              WHERE id = $1::uuid AND connection_state IN ('auth_required', 'degraded')",
        )
        .bind(account.to_string())
        .execute(&mut *tx)
        .await
        .map_err(|_| SERVER)?;
        if moved.rows_affected() == 1 {
            // P14.13: the account's sync state changed (reconnected, sync resumes).
            crate::webhooks::emit_data(
                &mut tx,
                organization,
                Some(account),
                None,
                "account.sync_state_changed",
                &storage::webhook_outbox::WebhookData::new().code("state", "pending"),
            )
            .await
            .map_err(|_| SERVER)?;
        }
        tx.commit().await.map_err(|_| SERVER)?;
        Ok(())
    }

    async fn audit_oauth(
        &self,
        organization: OrganizationId,
        user: UserId,
        account: MailboxAccountId,
        outcome: AuditOutcome,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, Some(user)).await?;
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(user),
            AUDIT_ACTION,
            outcome,
            now_ms(),
        );
        event.target = Some(("mailbox_account", account.uuid()));
        event.request_id = request_id;
        audit::record(&mut tx, &event)
            .await
            .map_err(|_| ServiceError::Internal("audit"))?;
        tx.commit().await?;
        Ok(())
    }
}
