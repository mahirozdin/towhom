// SPDX-License-Identifier: AGPL-3.0-only
//! Connecting and disconnecting mailbox accounts (P8.04; blueprint §7.2, §9.2, §13.2, §14.3; ADR-0005, ADR-0009,
//! ADR-0010, ADR-0011; I-04, I-06, I-09, I-10).
//!
//! `POST /v1/accounts` ([`Service::connect_account`]):
//!
//! * **Preset rules** — the preset key must be one of the §7.2 table (`provider_presets`), the protocol one the
//!   preset offers, and the auth method one its MVP policy allows: `password` / `app_password` carry the
//!   credential in the request, `oauth2` only for a preset that signs in with OAuth and never with a credential.
//!   A JMAP preset that signs in with an API token (Fastmail) is refused for JMAP until API tokens are accepted;
//!   its IMAP path takes an app password.
//! * **Credential → vault** — the account row, the caller's `manage` grant, the idempotency record and the audit
//!   event commit in one tenant transaction; then the credential is sealed into the vault through the vault role
//!   ([`CredentialVault`]; the application role never reaches the vault table, I-10). If the vault refuses, the
//!   account is removed again and the call fails: no account is left behind with a lost credential. The secret is
//!   held in a zeroizing buffer, never logged, echoed or returned.
//! * **Servers the user names (P8.25)** — only a per-server preset (`Preset::takes_servers`: Stalwart, Thundermail,
//!   Other) takes `servers`, and `Other` needs them; they must pass `ManualSettings::validate_for` (TLS only, no
//!   relay port, an `https` session URL, IMAP + submission for IMAP, JMAP only for JMAP). They are stored
//!   field-encrypted with the account (`servers_enc`) for the worker's connector and are part of the compared
//!   payload. A Stalwart / Thundermail account without servers uses the address domain's JMAP well-known URL.
//!   Until then the account is `auth_required`, which no worker claims; with the credential it becomes `pending`.
//! * **OAuth start** — an `oauth2` account starts `auth_required` with no credential and `next =
//!   oauth_authorization`; the authorization flow itself is P8.05.
//! * **Identity** — the login address is stored only field-encrypted (`email_enc`) with a tenant-scoped keyed hash
//!   (`external_identity_hash`, every key version checked), so the same address and protocol cannot be connected
//!   twice in one organization (`409`).
//! * **Idempotency** — the key (per membership) and the SHA-256 digest of the payload without the secret are kept
//!   in `operation_dedupe` of the new account: the same key + payload replays the first result without storing the
//!   credential again; another payload is `409`.
//!
//! `PUT /v1/accounts/{id}/credential` ([`Service::renew_credential`], P20.13, ADR-0033) replaces a refused password in the
//! same account. The gate is that of the disconnect. Only an `auth_required` account that does not sign in with OAuth
//! qualifies (`409`), with a method its preset offers (`400`). The vault row is replaced first; only then do the state
//! (`auth_required` → `pending`, announced by [`set_connection_state`]), the idempotency record (without the secret) and the
//! audit event commit together, so a failing vault changes nothing. Every other outcome behind the gate, also a failure
//! after the vault write, is audited as `failed` in a transaction of its own; a replay and a `404` are not (P20.19).
//!
//! `DELETE /v1/accounts/{id}` ([`Service::disconnect_account`]) is high-risk: a live `manage` grant (a read-only
//! grantee `403`, anyone else `404`), then a **recent authentication** (step-up, `401 step_up_required`), then the
//! blueprint §9.2 cascade. The `403` and the `401` are audited as `denied`, the `404` is not:
//!
//! 1. the vault credential is deleted at once (vault role);
//! 2. in one tenant transaction: agent grants lose the account (revoked when it was their only account), webhook
//!    endpoints filtered to it lose it (disabled when it was their only account), and the account row is deleted —
//!    `ON DELETE CASCADE` removes its grants, folders, threads, messages, classifications, change feed, jobs,
//!    dead letters, scheduled sends, approvals, automation, leases and idempotency records;
//! 3. an audit event `mailbox.disconnect` records the outcome.
//!
//! Provider folders, labels and flags are never touched (I-07). Responses carry IDs, codes and counts only.

use std::future::Future;
use std::pin::Pin;

use domain::id::{MailboxAccountId, MembershipId, OrganizationId, UserId, Uuid};
use provider_presets::{AuthPolicy, PresetId, Protocol};
/// Server settings of a connect request (re-exported for the façades, P8.25).
pub use provider_presets::{ImapServer, JmapServer, ManualSettings, Security, SmtpServer};
use sha2::{Digest, Sha256};
use storage::audit::{self, AuditEvent, AuditOutcome};
use storage::changes::{self, NewChange, SafePayload};
use storage::field::{FieldContext, FieldKeyring, HashPurpose, normalize};
/// Credential bytes held in a zeroizing buffer, never printed (re-exported for the façades, which have no storage
/// dependency of their own).
pub use storage::vault::SecretBytes;
use storage::vault::{AuthMethod, KeyEncryptionKey, RefreshStatus, VaultError, VaultWriter};
use tenancy::authz::{Authorized, Permission};
use zeroize::Zeroizing;

use crate::sync::AccountSummary;
use crate::{
    Caller, MODIFY_SCOPES, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms,
    require_read,
};

/// Longest login address (RFC 5321 path limit).
pub const MAX_EMAIL_LEN: usize = 254;
/// Longest credential accepted in a request (bytes).
pub const MAX_SECRET_LEN: usize = 4096;
/// Default step-up window: the last identity-provider authentication must be at most this old (seconds).
pub const DEFAULT_STEP_UP_MAX_AGE_S: i64 = 300;
/// Prefix of the idempotency record of a connect (kept apart from action keys on the same account).
const DEDUPE_PREFIX: &str = "account.connect";
/// Prefix of the idempotency record of a credential renewal (P20.13).
const RENEW_PREFIX: &str = "account.credential";

/// Change kind of a changed account (its connection state); the payload is the code alone.
pub const ACCOUNT_UPDATED: &str = "account.updated";

/// The largest message, in octets, a mailbox of `preset` sends (P21.06): the provider's documented limit or what its server
/// announced, whichever is smaller. It counts the encoded message, not the files in it.
pub fn message_limit(preset: &str, announced: Option<i64>) -> Option<i64> {
    let documented = PresetId::from_key(preset)
        .and_then(|p| p.preset().limits.message_bytes)
        .and_then(|l| i64::try_from(l.value).ok());
    [documented, announced.filter(|n| *n > 0)]
        .into_iter()
        .flatten()
        .min()
}

/// Records the message limit the account's server announced (P21.06, `capabilities.message_bytes`), in the caller's tenant
/// transaction. Clients see it with the next account list; an unchanged value writes nothing.
pub async fn set_announced_message_limit(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    account: MailboxAccountId,
    bytes: Option<i64>,
) -> Result<(), ServiceError> {
    sqlx::query(
        "UPDATE mailbox_accounts
            SET capabilities = CASE WHEN $3::int8 IS NULL THEN capabilities - 'message_bytes'
                ELSE capabilities || jsonb_build_object('message_bytes', $3::int8) END
          WHERE id = $1::uuid AND organization_id = $2::uuid AND disabled_at IS NULL
            AND (capabilities->>'message_bytes')::int8 IS DISTINCT FROM $3::int8",
    )
    .bind(account.to_string())
    .bind(organization.to_string())
    .bind(bytes)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Moves `account` from one of the states `from` to `to` in the caller's tenant transaction and announces it (P20.13,
/// ADR-0033): one `account.updated` change and one `account.sync_state_changed` webhook event, both with the code only.
/// `false`, and nothing written, when the account is in another state, already in `to`, disabled or gone. Every change of
/// `connection_state` after the connect goes through here.
pub async fn set_connection_state(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    account: MailboxAccountId,
    from: &[&str],
    to: &'static str,
) -> Result<bool, ServiceError> {
    let from: Vec<String> = from.iter().map(|s| (*s).to_owned()).collect();
    let moved: Option<(i64, String)> = sqlx::query_as(
        "UPDATE mailbox_accounts SET connection_state = $3
          WHERE id = $1::uuid AND organization_id = $2::uuid AND connection_state = ANY ($4)
            AND connection_state <> $3 AND disabled_at IS NULL
      RETURNING revision, uuidv7()::text",
    )
    .bind(account.to_string())
    .bind(organization.to_string())
    .bind(to)
    .bind(&from)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((revision, event)) = moved else {
        return Ok(false);
    };
    changes::append(
        conn,
        &NewChange {
            organization,
            account,
            event_id: event
                .parse()
                .map_err(|_| ServiceError::Internal("unreadable_id"))?,
            kind: ACCOUNT_UPDATED,
            entity_id: account.uuid(),
            entity_revision: revision,
            payload: SafePayload::new().with("connection_state", to),
        },
    )
    .await
    .map_err(|_| ServiceError::Internal("change_feed"))?;
    crate::webhooks::emit_data(
        conn,
        organization,
        Some(account),
        None,
        "account.sync_state_changed",
        &storage::webhook_outbox::WebhookData::new().code("state", to),
    )
    .await?;
    Ok(true)
}

/// A future of the vault adapter.
pub type VaultFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, VaultError>> + Send + 'a>>;

/// The vault operations the service needs: seal and store, delete. Implemented by [`VaultWriter`] (whose pool's
/// login role is a member of the vault role); it cannot open a credential.
pub trait CredentialVault: Send + Sync {
    /// Seals and stores `secret` as the credential of `account`.
    fn store<'a>(
        &'a self,
        organization: OrganizationId,
        account: MailboxAccountId,
        method: AuthMethod,
        secret: &'a SecretBytes,
    ) -> VaultFuture<'a, ()>;

    /// Deletes the credential of `account`; `true` when one existed.
    fn delete(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> VaultFuture<'_, bool>;

    /// The refresh state of the account's OAuth credential; `None` when it has none (P8.13). A vault that cannot
    /// read it refuses, so no authorization is started on a guess.
    fn oauth_status(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> VaultFuture<'_, Option<RefreshStatus>> {
        let _ = (organization, account);
        Box::pin(async { Err(VaultError::PermissionDenied) })
    }
}

impl<K: KeyEncryptionKey + 'static> CredentialVault for VaultWriter<K> {
    fn store<'a>(
        &'a self,
        organization: OrganizationId,
        account: MailboxAccountId,
        method: AuthMethod,
        secret: &'a SecretBytes,
    ) -> VaultFuture<'a, ()> {
        Box::pin(async move {
            VaultWriter::store(self, organization, account, method, secret)
                .await
                .map(|_| ())
        })
    }

    fn delete(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> VaultFuture<'_, bool> {
        Box::pin(VaultWriter::delete(self, organization, account))
    }

    fn oauth_status(
        &self,
        organization: OrganizationId,
        account: MailboxAccountId,
    ) -> VaultFuture<'_, Option<RefreshStatus>> {
        Box::pin(VaultWriter::oauth_status(self, organization, account))
    }
}

/// What connecting and disconnecting accounts needs beyond the application pool.
pub struct AccountsConfig {
    /// The credential vault (vault-role pool).
    pub vault: Box<dyn CredentialVault>,
    /// Deployment root secrets of the field keys `(version, secret)` (KMS / secret store; ≥ 32 bytes each).
    pub field_roots: Vec<(u32, Zeroizing<Vec<u8>>)>,
    /// The field key version new writes use.
    pub field_current: u32,
    /// Step-up window for disconnect (seconds).
    pub step_up_max_age_s: i64,
}

impl std::fmt::Debug for AccountsConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AccountsConfig")
            .field("field_current", &self.field_current)
            .field("step_up_max_age_s", &self.step_up_max_age_s)
            .finish_non_exhaustive()
    }
}

impl AccountsConfig {
    pub(crate) fn keyring(
        &self,
        organization: OrganizationId,
    ) -> Result<FieldKeyring, ServiceError> {
        let roots: Vec<(u32, &[u8])> = self
            .field_roots
            .iter()
            .map(|(v, r)| (*v, r.as_slice()))
            .collect();
        FieldKeyring::derive(organization, &roots, self.field_current)
            .map_err(|_| ServiceError::Internal("field_keys"))
    }
}

/// How the mailbox signs in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialMethod {
    /// Mailbox password (sent with the request).
    Password,
    /// Provider app password (sent with the request).
    AppPassword,
    /// OAuth 2.0 (authorization flow instead of a credential).
    OAuth2,
}

impl CredentialMethod {
    /// The wire code.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::AppPassword => "app_password",
            Self::OAuth2 => "oauth2",
        }
    }

    /// How the vault files a credential sent with a request; `None` for OAuth, whose tokens come from the callback.
    fn vault(self) -> Option<AuthMethod> {
        match self {
            Self::Password => Some(AuthMethod::Password),
            Self::AppPassword => Some(AuthMethod::AppPassword),
            Self::OAuth2 => None,
        }
    }
}

/// The field-encryption context of the stored servers (`mailbox_accounts.servers_enc`; the worker decrypts with
/// the same context).
pub const SERVERS_FIELD: &str = "mailbox_accounts.servers_enc";

/// `POST /v1/accounts` body. `Debug` never prints the secret.
pub struct ConnectRequest {
    /// Preset key (§7.2).
    pub provider_preset: String,
    /// `imap` or `jmap`.
    pub protocol: String,
    /// `personal` (default), `shared` or `delegated`.
    pub kind: Option<String>,
    /// Login address.
    pub email: String,
    /// How the mailbox signs in.
    pub method: CredentialMethod,
    /// Password or app password (zeroized on drop).
    pub secret: Option<SecretBytes>,
    /// Servers the user names (per-server presets only; required for `other`).
    pub servers: Option<ManualSettings>,
}

impl std::fmt::Debug for ConnectRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectRequest")
            .field("provider_preset", &self.provider_preset)
            .field("protocol", &self.protocol)
            .field("kind", &self.kind)
            .field("method", &self.method)
            .field("servers", &self.servers.is_some())
            .finish_non_exhaustive()
    }
}

/// What the client does after a connect.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectNext {
    /// Nothing: follow the connection state.
    None,
    /// Run the provider's OAuth authorization (P8.05).
    OAuthAuthorization,
}

/// `POST /v1/accounts` result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Connected {
    /// The account.
    pub account: AccountSummary,
    /// Next step.
    pub next: ConnectNext,
}

/// `DELETE /v1/accounts/{id}` result (counts only).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Disconnected {
    /// The account.
    pub account: MailboxAccountId,
    /// A vault credential existed and was deleted.
    pub credential_deleted: bool,
    /// Ready, running or retrying jobs and scheduled sends that were cancelled.
    pub jobs_cancelled: i64,
    /// Agent grants that lost the account.
    pub agent_grants_changed: i64,
    /// Webhook endpoints that lost the account.
    pub webhook_endpoints_changed: i64,
}

/// A validated connect.
struct Plan {
    preset: PresetId,
    protocol: &'static str,
    kind: &'static str,
    email: String,
    method: CredentialMethod,
    /// `ManualSettings::to_stored` text of the servers the user named.
    servers: Option<String>,
}

impl Plan {
    fn validate(r: &ConnectRequest) -> Result<Self, ServiceError> {
        let bad = ServiceError::BadRequest;
        let preset = PresetId::from_key(&r.provider_preset)
            .ok_or(bad("provider_preset is not a known preset"))?;
        let (protocol, proto) = match r.protocol.as_str() {
            "imap" => ("imap", Protocol::Imap),
            "jmap" => ("jmap", Protocol::Jmap),
            _ => return Err(bad("protocol must be imap or jmap")),
        };
        let row = preset.preset();
        if !row.protocols().contains(&proto) {
            return Err(bad("protocol is not offered by the preset"));
        }
        let kind = match r.kind.as_deref() {
            None | Some("personal") => "personal",
            Some("shared") => "shared",
            Some("delegated") => "delegated",
            Some(_) => return Err(bad("kind must be personal, shared or delegated")),
        };
        check_method(preset, proto, r.method)?;
        match (r.method, &r.secret) {
            (CredentialMethod::OAuth2, Some(_)) => {
                return Err(bad("oauth2 takes no secret"));
            }
            (CredentialMethod::OAuth2, None) => {}
            (_, None) => return Err(bad("secret is required for this auth_method")),
            (_, Some(s)) => check_secret(s)?,
        }
        let servers = match &r.servers {
            None if row.requires_servers() => {
                return Err(bad("servers are required for this preset"));
            }
            None => None,
            Some(_) if !row.takes_servers() => {
                return Err(bad(
                    "this preset's servers are fixed; servers are not accepted",
                ));
            }
            Some(s) => {
                s.validate_for(proto)
                    .map_err(|_| bad("servers are invalid or do not fit the protocol"))?;
                Some(s.to_stored())
            }
        };
        let email = normalize(&r.email);
        if !valid_email(&email) {
            return Err(bad("email must be a login address"));
        }
        Ok(Plan {
            preset,
            protocol,
            kind,
            email,
            method: r.method,
            servers,
        })
    }

    /// SHA-256 of the canonical payload without the secret.
    fn digest(&self) -> [u8; 32] {
        let mut h = Sha256::new();
        for part in [
            self.preset.key(),
            self.protocol,
            self.kind,
            self.method.as_str(),
            self.email.as_str(),
        ] {
            h.update((part.len() as u32).to_be_bytes());
            h.update(part.as_bytes());
        }
        // Only with servers, so the digest of a connect without them is unchanged (stored replays stay valid).
        if let Some(servers) = &self.servers {
            h.update(b"servers");
            h.update((servers.len() as u32).to_be_bytes());
            h.update(servers.as_bytes());
        }
        h.finalize().into()
    }

    fn next(&self) -> ConnectNext {
        match self.method {
            CredentialMethod::OAuth2 => ConnectNext::OAuthAuthorization,
            _ => ConnectNext::None,
        }
    }

    fn vault_method(&self) -> Option<AuthMethod> {
        self.method.vault()
    }
}

const METHOD: &str = "auth_method is not offered by the preset";

/// Whether `preset` signs in with `method` over `protocol`; `400` when it does not.
fn check_method(
    preset: PresetId,
    protocol: Protocol,
    method: CredentialMethod,
) -> Result<(), ServiceError> {
    let row = preset.preset();
    let allowed = match row.auth {
        AuthPolicy::Fixed(m) => {
            if protocol == Protocol::Jmap && m.api_token {
                return Err(ServiceError::BadRequest(
                    "this preset signs in to JMAP with an API token; connect it over IMAP",
                ));
            }
            match method {
                CredentialMethod::Password => m.password,
                CredentialMethod::AppPassword => m.app_password,
                CredentialMethod::OAuth2 => m.oauth2 && row.oauth.is_some(),
            }
        }
        AuthPolicy::PerServer => !matches!(method, CredentialMethod::OAuth2),
    };
    if allowed {
        Ok(())
    } else {
        Err(ServiceError::BadRequest(METHOD))
    }
}

fn check_secret(secret: &SecretBytes) -> Result<(), ServiceError> {
    if secret.expose().is_empty() || secret.expose().len() > MAX_SECRET_LEN {
        return Err(ServiceError::BadRequest("secret must be 1-4096 bytes"));
    }
    Ok(())
}

/// A plain login address: one `@`, non-empty local part and a dotted domain, no whitespace or control characters.
fn valid_email(email: &str) -> bool {
    if email.len() < 3 || email.len() > MAX_EMAIL_LEN {
        return false;
    }
    if email
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | '"' | ','))
    {
        return false;
    }
    match email.split_once('@') {
        Some((local, domain)) => {
            !local.is_empty()
                && !domain.contains('@')
                && domain.contains('.')
                && !domain.starts_with('.')
                && !domain.ends_with('.')
                && !domain.contains("..")
        }
        None => false,
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn dedupe_key(prefix: &str, membership: MembershipId, key: &str) -> String {
    format!(
        "{prefix}:{membership}:{}",
        hex(&Sha256::digest(key.as_bytes()))
    )
}

/// Records that `key` (its record and payload digest) was applied to `account`.
async fn insert_dedupe(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    account: MailboxAccountId,
    (key, digest): (&str, &[u8; 32]),
    result: &'static str,
) -> Result<(), ServiceError> {
    sqlx::query(
        "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest,
                                       state, result_code)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'applied', $6)",
    )
    .bind(new_id()?.to_string())
    .bind(organization.to_string())
    .bind(account.to_string())
    .bind(key)
    .bind(digest.to_vec())
    .bind(result)
    .execute(conn)
    .await?;
    Ok(())
}

/// What a renewal behind the gate did.
enum Renewal {
    /// The new credential is in the vault; the state change waits for the commit.
    Stored,
    /// The key was applied before: nothing was written.
    Replayed,
}

/// Audits `recorded` (action, outcome) of `user` on `account`.
async fn record(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    user: UserId,
    recorded: (&'static str, AuditOutcome),
    account: MailboxAccountId,
    request_id: Option<&str>,
) -> Result<(), ServiceError> {
    let mut event = AuditEvent::new(
        organization,
        crate::agents::audit_actor(user),
        recorded.0,
        recorded.1,
        now_ms(),
    );
    event.target = Some(("mailbox_account", account.uuid()));
    event.request_id = request_id;
    audit::record(conn, &event).await.map_err(audit_err)?;
    Ok(())
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

impl Service {
    /// Enables connect and disconnect with the vault, the field keys and the step-up window.
    pub fn with_accounts(mut self, config: AccountsConfig) -> Self {
        self.accounts = Some(std::sync::Arc::new(config));
        self
    }

    pub(crate) fn accounts_config(&self) -> Result<std::sync::Arc<AccountsConfig>, ServiceError> {
        self.accounts.clone().ok_or(ServiceError::Unavailable)
    }

    /// `GET /v1/accounts` (P8 review r1): the request organization's mailbox accounts on which the caller holds a
    /// live grant of any scope (directly or through a team; an agent only its grant's accounts), ordered by ID.
    /// An ungranted account is never listed (its existence is not revealed). Read-only.
    pub async fn list_accounts(
        &self,
        caller: &Caller,
    ) -> Result<Vec<AccountSummary>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let scopes: Vec<String> = READ_SCOPES.iter().map(|s| (*s).to_owned()).collect();
        use sqlx::Row as _;
        let rows = sqlx::query(concat!(
            "SELECT a.id::text, a.kind, a.protocol, a.provider_preset, a.connection_state, a.revision,
                    (a.capabilities->>'message_bytes')::int8
               FROM mailbox_accounts a
              WHERE a.organization_id = $1::uuid
                AND EXISTS (
                    SELECT 1 FROM mailbox_grants g
                     WHERE g.mailbox_account_id = a.id AND g.revoked_at IS NULL
                       AND (g.expires_at IS NULL OR g.expires_at > now())
                       AND g.scope = ANY($3)
                       AND ((g.grantee_type = 'member' AND g.grantee_membership_id = $2::uuid)
                         OR (g.grantee_type = 'team' AND EXISTS (
                                 SELECT 1 FROM team_members tm
                                  WHERE tm.team_id = g.grantee_team_id AND tm.membership_id = $2::uuid)))",
            crate::agents::agent_account_filter!(),
            ")
              ORDER BY a.id"
        ))
        .bind(auth.context.organization.to_string())
        .bind(auth.context.membership.to_string())
        .bind(scopes)
        .fetch_all(&mut *auth.tx)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let preset: String = r.get(3);
            out.push(AccountSummary {
                account: r
                    .get::<&str, _>(0)
                    .parse()
                    .map_err(|_| ServiceError::Internal("unreadable_id"))?,
                kind: r.get(1),
                protocol: r.get(2),
                connection_state: r.get(4),
                revision: r.get(5),
                message_limit_bytes: message_limit(&preset, r.get(6)),
                provider_preset: preset,
            });
        }
        Ok(out)
    }

    /// `POST /v1/accounts` with `Idempotency-Key: key`.
    pub async fn connect_account(
        &self,
        caller: &Caller,
        key: &str,
        request: &ConnectRequest,
        request_id: Option<&str>,
    ) -> Result<Connected, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        self.charge(&auth, None)?;
        let plan = Plan::validate(request)?;
        let config = self.accounts_config()?;
        let organization = auth.context.organization;
        let membership = auth.context.membership;
        let keys = config.keyring(organization)?;
        let dedupe = dedupe_key(DEDUPE_PREFIX, membership, key);
        let digest = plan.digest();

        // One connect per (membership, key) at a time: a concurrent duplicate waits and then replays.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("towhom-connect:{organization}:{dedupe}"))
            .execute(&mut *auth.tx)
            .await?;
        if let Some(account) = replayed(&mut auth, &dedupe, &digest).await? {
            require_read(&mut auth, account).await?;
            let summary = summary(&mut auth, account).await?;
            return Ok(Connected {
                account: summary,
                next: plan.next(),
            });
        }
        // P15.08: a new connection attempt (not a replay) passes the free-tier abuse controls.
        self.abuse_check(&mut auth, crate::abuse::AbuseAction::ConnectMailbox)
            .await?;

        let candidates: Vec<Vec<u8>> = keys
            .lookup_candidates(HashPurpose::ProviderIdentity, &plan.email)
            .into_iter()
            .map(|h| h.digest.to_vec())
            .collect();
        let taken: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM mailbox_accounts
                             WHERE protocol = $1 AND external_identity_hash = ANY($2))",
        )
        .bind(plan.protocol)
        .bind(&candidates)
        .fetch_one(&mut *auth.tx)
        .await?;
        if taken {
            return Err(ServiceError::AlreadyConnected);
        }

        let id = new_id()?;
        let account = MailboxAccountId::from_uuid(id);
        let identity = keys.lookup_hash(HashPurpose::ProviderIdentity, &plan.email);
        let email_enc = keys
            .encrypt(
                &FieldContext::new("mailbox_accounts.email_enc", id),
                plan.email.as_bytes(),
            )
            .map_err(|_| ServiceError::Internal("field_encrypt"))?;
        let servers_enc = plan
            .servers
            .as_ref()
            .map(|text| keys.encrypt(&FieldContext::new(SERVERS_FIELD, id), text.as_bytes()))
            .transpose()
            .map_err(|_| ServiceError::Internal("field_encrypt"))?;
        // P20.13: nothing may sign in before the vault holds the credential. A worker that claimed the account in between
        // would find none and stop it; the account becomes `pending` below.
        let mut state = "auth_required";
        let mut revision = 1;
        sqlx::query(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                                           external_identity_hash, identity_key_version, email_enc,
                                           connection_state, servers_enc)
             VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(plan.kind)
        .bind(plan.preset.key())
        .bind(plan.protocol)
        .bind(identity.digest.to_vec())
        .bind(identity.key_version as i32)
        .bind(email_enc)
        .bind(state)
        .bind(servers_enc)
        .execute(&mut *auth.tx)
        .await
        .map_err(|e| match e.as_database_error().and_then(|d| d.code()) {
            Some(code) if code == "23505" => ServiceError::AlreadyConnected,
            _ => ServiceError::Internal("database"),
        })?;
        sqlx::query(
            "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type,
                                         grantee_membership_id, scope, granted_by_membership_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'member', $4::uuid, 'manage', $4::uuid)",
        )
        .bind(new_id()?.to_string())
        .bind(organization.to_string())
        .bind(id.to_string())
        .bind(membership.to_string())
        .execute(&mut *auth.tx)
        .await?;
        insert_dedupe(
            &mut auth.tx,
            organization,
            account,
            (&dedupe, &digest),
            "account_connected",
        )
        .await?;
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            "mailbox.connect",
            // With a credential the connect succeeds only once the vault holds it (recorded below).
            match plan.vault_method() {
                Some(_) => AuditOutcome::Allowed,
                None => AuditOutcome::Succeeded,
            },
            now_ms(),
        );
        event.target = Some(("mailbox_account", id));
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        auth.tx.commit().await?;

        if let (Some(method), Some(secret)) = (plan.vault_method(), request.secret.as_ref()) {
            if config
                .vault
                .store(organization, account, method, secret)
                .await
                .is_err()
            {
                // Never leave an account whose credential was lost: undo the connect.
                self.remove_account(
                    organization,
                    caller.user,
                    account,
                    ("mailbox.connect", AuditOutcome::Failed),
                    request_id,
                )
                .await?;
                return Err(ServiceError::Internal("vault"));
            }
            let mut tx = tenancy::scoped(&self.pool, organization, Some(caller.user)).await?;
            event.outcome = AuditOutcome::Succeeded;
            event.at_ms = now_ms();
            state = "pending";
            revision = sqlx::query_scalar(
                "UPDATE mailbox_accounts SET connection_state = $2 WHERE id = $1::uuid RETURNING revision",
            )
            .bind(id.to_string())
            .bind(state)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(ServiceError::NotFound)?;
            audit::record(&mut tx, &event).await.map_err(audit_err)?;
            tx.commit().await?;
        }
        Ok(Connected {
            account: AccountSummary {
                account,
                kind: plan.kind.to_owned(),
                protocol: plan.protocol.to_owned(),
                provider_preset: plan.preset.key().to_owned(),
                connection_state: state.to_owned(),
                revision,
                message_limit_bytes: message_limit(plan.preset.key(), None),
            },
            next: plan.next(),
        })
    }

    /// `PUT /v1/accounts/{account_id}/credential` (P20.13, ADR-0033): replaces the refused password of an `auth_required`
    /// account and hands the account back to the connection manager (`pending`). See the module docs.
    pub async fn renew_credential(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        method: CredentialMethod,
        secret: &SecretBytes,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        const ACTION: &str = "mailbox.credential";
        crate::actions::validate_key(key)?;
        let mut auth = self
            .begin_high_risk(caller, account, ACTION, request_id)
            .await?;
        let organization = auth.context.organization;
        let error = match self
            .replace_credential(
                &mut auth, caller, key, account, method, secret, ACTION, request_id,
            )
            .await
        {
            Ok(Renewal::Replayed) => return Ok(()),
            Ok(Renewal::Stored) => match auth.tx.commit().await {
                Ok(()) => return Ok(()),
                Err(e) => e.into(),
            },
            Err(e) => {
                // Free the account's row before the event is written; a dead connection rolls back by itself.
                let _ = auth.tx.rollback().await;
                e
            }
        };
        // An account that disappeared meanwhile is a `404` like any other: no row.
        if error != ServiceError::NotFound {
            let failed = (ACTION, AuditOutcome::Failed);
            // The caller learns why the renewal failed, not that its event could not be written.
            let _ = self
                .record_alone(organization, caller.user, failed, account, request_id)
                .await;
        }
        Err(error)
    }

    /// [`record`] in a transaction of its own.
    async fn record_alone(
        &self,
        organization: OrganizationId,
        user: UserId,
        recorded: (&'static str, AuditOutcome),
        account: MailboxAccountId,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, Some(user)).await?;
        record(&mut tx, organization, user, recorded, account, request_id).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The renewal behind the gate, in `auth`'s transaction, which the caller commits or rolls back.
    #[allow(clippy::too_many_arguments)]
    async fn replace_credential(
        &self,
        auth: &mut Authorized,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        method: CredentialMethod,
        secret: &SecretBytes,
        action: &'static str,
        request_id: Option<&str>,
    ) -> Result<Renewal, ServiceError> {
        check_secret(secret)?;
        let config = self.accounts_config()?;
        let organization = auth.context.organization;
        let dedupe = dedupe_key(RENEW_PREFIX, auth.context.membership, key);
        // Without the secret: a repeat of the key replays, whatever password it carries.
        let digest: [u8; 32] = Sha256::new()
            .chain_update(account.uuid().as_bytes())
            .chain_update(method.as_str())
            .finalize()
            .into();

        // One renewal of the account at a time, up to the commit. Not `FOR UPDATE`: the vault row's foreign key takes a
        // key-share lock on this row from the vault's own connection.
        let (preset, protocol, state): (String, String, String) = sqlx::query_as(
            "SELECT provider_preset, protocol, connection_state FROM mailbox_accounts
              WHERE id = $1::uuid FOR NO KEY UPDATE",
        )
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        if replayed(auth, &dedupe, &digest).await?.is_some() {
            return Ok(Renewal::Replayed);
        }
        let preset = PresetId::from_key(&preset).ok_or(ServiceError::Internal("unknown_preset"))?;
        if preset.preset().oauth.is_some() {
            return Err(ServiceError::SignsInWithOAuth);
        }
        if state != "auth_required" {
            return Err(ServiceError::CredentialNotRefused);
        }
        let protocol = match protocol.as_str() {
            "jmap" => Protocol::Jmap,
            _ => Protocol::Imap,
        };
        check_method(preset, protocol, method)?;
        let vault_method = method.vault().ok_or(ServiceError::BadRequest(METHOD))?;

        config
            .vault
            .store(organization, account, vault_method, secret)
            .await
            .map_err(|_| ServiceError::Internal("vault"))?;
        set_connection_state(
            &mut auth.tx,
            organization,
            account,
            &["auth_required"],
            "pending",
        )
        .await?;
        insert_dedupe(
            &mut auth.tx,
            organization,
            account,
            (&dedupe, &digest),
            "credential_stored",
        )
        .await?;
        record(
            &mut auth.tx,
            organization,
            caller.user,
            (action, AuditOutcome::Succeeded),
            account,
            request_id,
        )
        .await?;
        Ok(Renewal::Stored)
    }

    /// The gate of a high-risk change of `account`: a live grant (else `404`, never recorded: a row would confirm that the
    /// account exists), the quota, a `manage` grant (a read-only grantee `403`), then a recent authentication
    /// (`401 step_up_required`). Both refusals are audited as a denied `action`; the quota runs first, so it bounds the rows.
    async fn begin_high_risk(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        action: &'static str,
        request_id: Option<&str>,
    ) -> Result<Authorized, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let membership = auth.context.membership;
        require_read(&mut auth, account).await?;
        let config = self.accounts_config()?;
        self.charge(&auth, Some(account))?;
        let fresh = caller
            .authenticated_at_s
            .is_some_and(|at| now_ms() / 1000 - at <= config.step_up_max_age_s);
        let refusal = if !has_grant(&mut auth.tx, account, membership, MODIFY_SCOPES).await? {
            ServiceError::ScopeRequired
        } else if !fresh {
            ServiceError::StepUpRequired
        } else {
            return Ok(auth);
        };
        let organization = auth.context.organization;
        record(
            &mut auth.tx,
            organization,
            caller.user,
            (action, AuditOutcome::Denied),
            account,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Err(refusal)
    }

    /// `DELETE /v1/accounts/{account_id}`: step-up, then the §9.2 disconnect cascade.
    pub async fn disconnect_account(
        &self,
        caller: &Caller,
        key: &str,
        account: MailboxAccountId,
        request_id: Option<&str>,
    ) -> Result<Disconnected, ServiceError> {
        crate::actions::validate_key(key)?;
        let auth = self
            .begin_high_risk(caller, account, "mailbox.disconnect", request_id)
            .await?;
        let config = self.accounts_config()?;
        let organization = auth.context.organization;
        // Close the authorization transaction before the cascade: the vault runs on its own connection.
        auth.tx.rollback().await?;

        let credential_deleted = config
            .vault
            .delete(organization, account)
            .await
            .map_err(|_| ServiceError::Internal("vault"))?;
        let mut removed = self
            .remove_account(
                organization,
                caller.user,
                account,
                ("mailbox.disconnect", AuditOutcome::Succeeded),
                request_id,
            )
            .await?
            .ok_or(ServiceError::NotFound)?;
        removed.credential_deleted = credential_deleted;
        Ok(removed)
    }

    /// The cascade in one tenant transaction (the credential is already gone), audited as `recorded`. `None` when the
    /// account no longer exists (a concurrent disconnect).
    pub(crate) async fn remove_account(
        &self,
        organization: OrganizationId,
        user: UserId,
        account: MailboxAccountId,
        recorded: (&'static str, AuditOutcome),
        request_id: Option<&str>,
    ) -> Result<Option<Disconnected>, ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, Some(user)).await?;
        let a = account.to_string();
        let locked: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM mailbox_accounts WHERE id = $1::uuid FOR UPDATE",
        )
        .bind(&a)
        .fetch_optional(&mut *tx)
        .await?;
        if locked.is_none() {
            return Ok(None);
        }
        let jobs_cancelled: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM jobs
                      WHERE mailbox_account_id = $1::uuid AND status IN ('ready', 'running', 'retry'))
                  + (SELECT count(*) FROM scheduled_actions
                      WHERE mailbox_account_id = $1::uuid AND state IN ('scheduled', 'executing'))
                  + (SELECT count(*) FROM operation_dedupe
                      WHERE mailbox_account_id = $1::uuid AND action = 'send'
                        AND scheduled_for IS NOT NULL AND send_state = 'scheduled')",
        )
        .bind(&a)
        .fetch_one(&mut *tx)
        .await?;
        let agent_grants_changed: i64 = sqlx::query_scalar(
            "WITH changed AS (
                 UPDATE agent_grants
                    SET allowed_accounts = array_remove(allowed_accounts, $1::uuid),
                        revoked_at = CASE WHEN cardinality(array_remove(allowed_accounts, $1::uuid)) = 0
                                          THEN coalesce(revoked_at, now()) ELSE revoked_at END
                  WHERE $1::uuid = ANY (allowed_accounts)
              RETURNING 1)
             SELECT count(*) FROM changed",
        )
        .bind(&a)
        .fetch_one(&mut *tx)
        .await?;
        let webhook_endpoints_changed: i64 = sqlx::query_scalar(
            "WITH changed AS (
                 UPDATE webhook_endpoints w
                    SET filters = jsonb_set(w.filters, '{account_ids}', rest.ids),
                        enabled = w.enabled AND jsonb_array_length(rest.ids) > 0
                   FROM (SELECT e.id,
                                coalesce((SELECT jsonb_agg(x) FROM jsonb_array_elements(e.filters -> 'account_ids') x
                                           WHERE x <> to_jsonb($1::text)), '[]'::jsonb) AS ids
                           FROM webhook_endpoints e
                          WHERE jsonb_typeof(e.filters -> 'account_ids') = 'array'
                            AND (e.filters -> 'account_ids') @> jsonb_build_array($1::text)) rest
                  WHERE w.id = rest.id
              RETURNING 1)
             SELECT count(*) FROM changed",
        )
        .bind(&a)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM mailbox_accounts WHERE id = $1::uuid")
            .bind(&a)
            .execute(&mut *tx)
            .await?;
        record(&mut tx, organization, user, recorded, account, request_id).await?;
        tx.commit().await?;
        Ok(Some(Disconnected {
            account,
            credential_deleted: false,
            jobs_cancelled,
            agent_grants_changed,
            webhook_endpoints_changed,
        }))
    }
}

/// The account a previous connect with this key created, when the payload matches; `409` when it does not.
async fn replayed(
    auth: &mut Authorized,
    dedupe: &str,
    digest: &[u8; 32],
) -> Result<Option<MailboxAccountId>, ServiceError> {
    let row: Option<(String, Vec<u8>)> = sqlx::query_as(
        "SELECT mailbox_account_id::text, payload_digest FROM operation_dedupe WHERE dedupe_key = $1",
    )
    .bind(dedupe)
    .fetch_optional(&mut *auth.tx)
    .await?;
    match row {
        None => Ok(None),
        Some((_, stored)) if stored.as_slice() != digest.as_slice() => Err(ServiceError::Conflict),
        Some((account, _)) => Ok(Some(
            account
                .parse::<Uuid>()
                .map(MailboxAccountId::from_uuid)
                .map_err(|_| ServiceError::Internal("unreadable_account"))?,
        )),
    }
}

async fn summary(
    auth: &mut Authorized,
    account: MailboxAccountId,
) -> Result<AccountSummary, ServiceError> {
    let (kind, protocol, provider_preset, connection_state, revision, announced): (
        String,
        String,
        String,
        String,
        i64,
        Option<i64>,
    ) = sqlx::query_as(
        "SELECT kind, protocol, provider_preset, connection_state, revision,
                (capabilities->>'message_bytes')::int8
           FROM mailbox_accounts WHERE id = $1::uuid",
    )
    .bind(account.to_string())
    .fetch_optional(&mut *auth.tx)
    .await?
    .ok_or(ServiceError::NotFound)?;
    Ok(AccountSummary {
        account,
        kind,
        protocol,
        message_limit_bytes: message_limit(&provider_preset, announced),
        provider_preset,
        connection_state,
        revision,
    })
}
