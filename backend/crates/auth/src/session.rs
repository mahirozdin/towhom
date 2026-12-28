// SPDX-License-Identifier: AGPL-3.0-only
//! Product-account sessions (blueprint §14.3; migration `20261209000004_auth_sessions`).
//!
//! The backend is the OAuth 2.1 authorization server of its own clients: after the system-browser OIDC login
//! ([`crate::oidc`]) it issues a one-time code bound to the client's PKCE S256 challenge and exact redirect URI
//! ([`sign_in`]); the client redeems it once for a short-lived access token and a rotating refresh token
//! ([`exchange_code`]). [`authenticate`] resolves an access token; [`refresh`] rotates the pair and revokes the
//! whole session when a rotated refresh token comes back (reuse detection); [`require_recent_auth`] and
//! [`complete_step_up`] gate high-risk actions on a recent identity-provider authentication of the same
//! identity; [`revoke_session`], [`revoke_device`] and [`revoke_all`] end sessions.
//!
//! Only SHA-256 hashes of tokens and codes are stored. Every write that knows its user runs in a transaction
//! bound to that user (`towhom.user_id`, forced RLS); lookups by token hash go through the migration's
//! SECURITY DEFINER functions. Clients must serialize their own refresh calls (single-flight): a second refresh
//! with the same token is reuse and ends the session.

use std::fmt;

use domain::error::{ApiError, ApiErrorCode};
use domain::id::{MembershipId, OrganizationId, UserId, Uuid};
use sqlx::Transaction;
use sqlx::postgres::{PgPool, Postgres};

use crate::oidc::{AUTH_TIME_UNKNOWN, VerifiedIdentity};
use crate::pkce;
use crate::secret::{RandomnessUnavailable, Secret, token_hash};

/// Prefix of access tokens.
pub const ACCESS_PREFIX: &str = "twa_";
/// Prefix of refresh tokens.
pub const REFRESH_PREFIX: &str = "twr_";
/// Prefix of one-time authorization codes.
pub const CODE_PREFIX: &str = "twc_";

/// Lifetimes (seconds). Defaults: access 10 min, refresh 30 days (capped by the session), session 90 days
/// absolute, code 60 s, step-up window 5 min. Technical defaults, configurable by the operator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionPolicy {
    /// Access-token lifetime.
    pub access_ttl_s: i64,
    /// Refresh-token lifetime (never beyond the session's expiry).
    pub refresh_ttl_s: i64,
    /// Absolute session lifetime from sign-in.
    pub session_ttl_s: i64,
    /// One-time code lifetime.
    pub code_ttl_s: i64,
    /// How recent the last identity-provider authentication must be for a high-risk action.
    pub step_up_max_age_s: i64,
}

impl Default for SessionPolicy {
    fn default() -> Self {
        Self {
            access_ttl_s: 600,
            refresh_ttl_s: 30 * 86_400,
            session_ttl_s: 90 * 86_400,
            code_ttl_s: 60,
            step_up_max_age_s: 300,
        }
    }
}

/// Client platforms (same set as the `devices` table).
pub const PLATFORMS: &[&str] = &["web", "windows", "macos", "linux", "ios", "android"];

/// The device a session lives on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    /// Client-generated installation ID (1–128 characters).
    pub device_id: String,
    /// One of [`PLATFORMS`].
    pub platform: String,
}

/// The client's exact registered redirect URIs. A loopback entry `http://127.0.0.1/<path>` (or `[::1]`) also
/// matches the same path on any port (RFC 8252 §7.3, desktop apps); everything else is a byte-exact match.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RedirectUris(pub Vec<String>);

impl RedirectUris {
    /// Whether `uri` is allowed.
    pub fn allows(&self, uri: &str) -> bool {
        self.0.iter().any(|r| r == uri || loopback_match(r, uri))
    }
}

fn loopback_match(registered: &str, uri: &str) -> bool {
    for host in ["http://127.0.0.1", "http://[::1]"] {
        let (Some(reg_path), Some(rest)) = (
            registered.strip_prefix(host).filter(|p| p.starts_with('/')),
            uri.strip_prefix(host).and_then(|r| r.strip_prefix(':')),
        ) else {
            continue;
        };
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        let (port, path) = rest.split_at(digits);
        if port.parse::<u16>().is_ok_and(|p| p > 0) && path == reg_path {
            return true;
        }
    }
    false
}

/// Why a session operation was refused. Never carries a token or code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionError {
    /// Missing, unknown, expired or revoked token or session. 401.
    Unauthenticated,
    /// The code is unknown, expired, or its redirect URI / PKCE verifier do not match (the code is burned). 400.
    InvalidGrant,
    /// The code was already redeemed: the session it created is revoked. 400.
    CodeReused,
    /// The user ended this session (sign-out, one session, one device or all) and the caller holds its newest
    /// refresh token (P20.02, ADR-0029). 401 `session_revoked`: the client wipes its local store.
    SessionRevoked,
    /// A rotated refresh token was presented again: the session is revoked. 401.
    RefreshReused,
    /// The redirect URI is not registered, the challenge is not S256, or the device is malformed. 400.
    InvalidRequest(&'static str),
    /// The high-risk action needs a recent authentication (step-up). 401.
    StepUpRequired,
    /// The step-up proved another identity than the session's. 401.
    IdentityMismatch,
    /// The identity belongs to a suspended or deleted user. 401.
    UserInactive,
    /// The instance is not claimed yet and the sign-in did not present its one-time bootstrap code (missing or
    /// wrong, P16.10). 401; nothing is created.
    BootstrapRequired,
    /// The identity is unknown and this instance takes no new users ([`NewUsers::Closed`], ADR-0036). 401; nothing is
    /// created.
    RegistrationClosed,
    /// Randomness unavailable. 500.
    Randomness,
    /// Database failure. 500; fails closed.
    Database(String),
}

impl SessionError {
    /// The API mapping (codes from `contracts/openapi.yaml` `ErrorCode`).
    pub fn api_error(&self) -> ApiError {
        let (code, retryable) = match self {
            Self::InvalidGrant | Self::CodeReused | Self::InvalidRequest(_) => {
                (ApiErrorCode::BadRequest, false)
            }
            Self::Unauthenticated
            | Self::RefreshReused
            | Self::StepUpRequired
            | Self::IdentityMismatch
            | Self::UserInactive
            | Self::BootstrapRequired
            | Self::RegistrationClosed => (ApiErrorCode::Unauthorized, false),
            Self::SessionRevoked => (ApiErrorCode::SessionRevoked, false),
            Self::Randomness | Self::Database(_) => (ApiErrorCode::Internal, true),
        };
        ApiError { code, retryable }
    }
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(e) => write!(f, "session store failed: {e}"),
            Self::InvalidRequest(why) => write!(f, "invalid request: {why}"),
            other => write!(f, "{other:?}"),
        }
    }
}

impl std::error::Error for SessionError {}

impl From<sqlx::Error> for SessionError {
    fn from(e: sqlx::Error) -> Self {
        Self::Database(e.to_string())
    }
}

impl From<RandomnessUnavailable> for SessionError {
    fn from(_: RandomnessUnavailable) -> Self {
        Self::Randomness
    }
}

/// What the client sent with its authorization request to the backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientRequest {
    /// Exact redirect URI the code goes to.
    pub redirect_uri: String,
    /// PKCE S256 challenge.
    pub code_challenge: String,
    /// `code_challenge_method`; only `S256` is accepted.
    pub code_challenge_method: String,
    /// The device signing in.
    pub device: Device,
}

/// First-sign-in values for a new user's personal organization (one code path, D-23).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewAccountDefaults {
    /// UI locale.
    pub locale: String,
    /// Personal organization's display name.
    pub organization_name: String,
    /// Data region (ADR-0015).
    pub data_region: String,
}

/// Whether an identity this instance has never seen may create a user (`TOWHOM_SIGNIN_NEW_USERS`, ADR-0036).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum NewUsers {
    /// Every identity the provider signs in gets a user and a personal organization at its first sign-in.
    #[default]
    Open,
    /// Only the sign-in that claims a fresh instance with its bootstrap code creates a user.
    Closed,
}

/// Fresh IDs for a sign-in (from the caller's UUIDv7 generator).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignInIds {
    /// The code row.
    pub code: Uuid,
    /// The user, if the identity is new.
    pub user: UserId,
    /// The personal organization, if the identity is new.
    pub organization: OrganizationId,
    /// The owner membership, if the identity is new.
    pub membership: MembershipId,
}

/// A sign-in after a verified login.
#[derive(Debug, Clone, Copy)]
pub struct SignInRequest<'a> {
    /// The identity the ID token proved.
    pub identity: &'a VerifiedIdentity,
    /// The client's authorization request.
    pub client: &'a ClientRequest,
    /// Values for a first sign-in.
    pub defaults: &'a NewAccountDefaults,
    /// Whether an unknown identity may create a user.
    pub new_users: NewUsers,
    /// Fresh IDs.
    pub ids: SignInIds,
    /// The instance's one-time bootstrap code the client presented (P16.10); only read while the instance is
    /// unclaimed ([`bootstrap_state`]).
    pub bootstrap_code: Option<&'a str>,
    /// Now (Unix seconds).
    pub now: i64,
}

/// The instance's admin bootstrap state (P16.10, owner decision KR42; migration `20261217180000_instance_bootstrap`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BootstrapState {
    /// No bootstrap row: a database `towhom-migrate` never prepared (development, tests); sign-in is not gated.
    Open,
    /// A fresh instance: every sign-in is refused unless it presents the one-time bootstrap code; the first that
    /// does becomes the instance admin.
    Unclaimed,
    /// Claimed (or adopted with existing users): the bootstrap code no longer gates sign-in; whether an unknown
    /// identity gets in is [`NewUsers`].
    Claimed,
}

/// Prefix of a bootstrap code (`towhom-migrate` generates it, [`Secret::generate`]).
pub const BOOTSTRAP_PREFIX: &str = "twb_";

/// Reads the instance's bootstrap state.
pub async fn bootstrap_state(pool: &PgPool) -> Result<BootstrapState, SessionError> {
    let state: String = sqlx::query_scalar("SELECT towhom_instance_bootstrap_state()")
        .fetch_one(pool)
        .await?;
    Ok(match state.as_str() {
        "open" => BootstrapState::Open,
        "unclaimed" => BootstrapState::Unclaimed,
        _ => BootstrapState::Claimed,
    })
}

/// What [`install_bootstrap`] did.
#[derive(Debug)]
pub enum BootstrapInstall {
    /// A fresh instance (no user yet): a new unclaimed row; the code is shown once to the operator, never stored.
    Created(Secret),
    /// Still unclaimed and a new code was asked for: the old code no longer works.
    Reissued(Secret),
    /// The instance already had users: adopted as claimed without an admin (sign-in stays open).
    Adopted,
    /// Already installed and waiting for its code; nothing changed (the code is not shown again).
    Unclaimed,
    /// Already claimed; nothing changed.
    Claimed,
}

/// Installs the instance's bootstrap row (`towhom-migrate`, as the database owner, after the migrations). Only the
/// SHA-256 of a generated code is written; `reissue` replaces the code of a still unclaimed instance.
pub async fn install_bootstrap(
    pool: &PgPool,
    reissue: bool,
    now: i64,
) -> Result<BootstrapInstall, SessionError> {
    let code = Secret::generate(BOOTSTRAP_PREFIX)?;
    let outcome: String = sqlx::query_scalar(
        "SELECT towhom_instance_bootstrap_install(gen_random_uuid(), $1, $2, to_timestamp($3))",
    )
    .bind(code.hash().to_vec())
    .bind(reissue)
    .bind(now as f64)
    .fetch_one(pool)
    .await?;
    Ok(match outcome.as_str() {
        "created" => BootstrapInstall::Created(code),
        "reissued" => BootstrapInstall::Reissued(code),
        "adopted" => BootstrapInstall::Adopted,
        "unclaimed" => BootstrapInstall::Unclaimed,
        _ => BootstrapInstall::Claimed,
    })
}

/// Claims the unclaimed instance for `user` with the presented code inside `tx` (which also creates or finds the
/// user): a wrong code or a lost race is [`SessionError::BootstrapRequired`] and the caller's transaction rolls back.
async fn claim_bootstrap(
    tx: &mut Transaction<'static, Postgres>,
    code_hash: &[u8; 32],
    user: UserId,
    now: i64,
) -> Result<(), SessionError> {
    let claimed: bool = sqlx::query_scalar(
        "SELECT towhom_instance_bootstrap_claim($1, $2::uuid, to_timestamp($3))",
    )
    .bind(code_hash.to_vec())
    .bind(user.to_string())
    .bind(now as f64)
    .fetch_one(&mut **tx)
    .await?;
    if claimed {
        Ok(())
    } else {
        Err(SessionError::BootstrapRequired)
    }
}

/// How long after the first answer a token request retried with the same `Idempotency-Key` is still a retry
/// (seconds; migration `20261209000014_token_retry`). Later it is reuse, unless the user ended the session: that
/// answer has no time limit (P20.17).
pub const RETRY_WINDOW_S: i64 = 300;

/// A code redemption at the token endpoint.
#[derive(Debug, Clone, Copy)]
pub struct CodeRedemption<'a> {
    /// The presented code.
    pub code: &'a str,
    /// The presented redirect URI (must equal the authorization request's).
    pub redirect_uri: &'a str,
    /// The PKCE verifier.
    pub code_verifier: &'a str,
    /// ID of the session to create.
    pub session_id: Uuid,
    /// ID of the first token pair.
    pub token_id: Uuid,
    /// The request's `Idempotency-Key`: the same key on the same redemption within [`RETRY_WINDOW_S`], while no
    /// pair of the session was refreshed yet, is a retry (a sibling pair is issued in the same session; the pair an
    /// earlier answer carried stays valid until one of them is used); after a refresh it is refused, session kept.
    pub idempotency_key: Option<&'a str>,
    /// Now (Unix seconds).
    pub now: i64,
}

/// A completed sign-in: the user and the one-time code to redirect to the client.
#[derive(Debug)]
pub struct SignIn {
    /// The signed-in user.
    pub user: UserId,
    /// Whether the user (and personal organization) was created now.
    pub created: bool,
    /// The one-time code (send only in the redirect to `redirect_uri`).
    pub code: Secret,
}

/// An issued token pair.
#[derive(Debug)]
pub struct TokenPair {
    /// The session.
    pub session: Uuid,
    /// The user.
    pub user: UserId,
    /// Bearer access token.
    pub access_token: Secret,
    /// Access-token expiry (Unix seconds).
    pub access_expires_at: i64,
    /// Refresh token.
    pub refresh_token: Secret,
    /// Refresh-token expiry (Unix seconds).
    pub refresh_expires_at: i64,
}

/// An authenticated request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionContext {
    /// The session.
    pub session: Uuid,
    /// The user.
    pub user: UserId,
    /// The device ID.
    pub device_id: String,
    /// Last identity-provider authentication (Unix seconds); [`AUTH_TIME_UNKNOWN`] when the provider named no time.
    pub authenticated_at: i64,
}

/// A live session as listed to its user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionInfo {
    /// The session.
    pub session: Uuid,
    /// Device ID.
    pub device_id: String,
    /// Platform.
    pub platform: String,
    /// Last identity-provider authentication (Unix seconds); the session's creation when the provider named no time.
    pub authenticated_at: i64,
    /// Last refresh (Unix seconds).
    pub last_used_at: Option<i64>,
    /// Absolute expiry (Unix seconds).
    pub expires_at: i64,
}

fn parse_uuid(s: &str) -> Result<Uuid, SessionError> {
    s.parse()
        .map_err(|_| SessionError::Database("unreadable stored id".into()))
}

/// A transaction bound to `user` (RLS of the auth tables and `users`).
async fn user_scoped(
    pool: &PgPool,
    user: UserId,
) -> Result<Transaction<'static, Postgres>, SessionError> {
    let mut tx = pool.begin().await?;
    bind_user(&mut tx, user).await?;
    Ok(tx)
}

async fn bind_user(
    tx: &mut Transaction<'static, Postgres>,
    user: UserId,
) -> Result<(), SessionError> {
    sqlx::query("SELECT set_config($1, $2, true)")
        .bind(tenancy::USER_SETTING)
        .bind(user.to_string())
        .execute(&mut **tx)
        .await?;
    Ok(())
}

fn check_device(device: &Device) -> Result<(), SessionError> {
    if device.device_id.is_empty() || device.device_id.len() > 128 {
        return Err(SessionError::InvalidRequest(
            "device ID must be 1-128 characters",
        ));
    }
    if !PLATFORMS.contains(&device.platform.as_str()) {
        return Err(SessionError::InvalidRequest("unknown platform"));
    }
    Ok(())
}

/// Checks a client's authorization request before any login starts (P6.11: the authorize endpoint refuses it
/// here, so a bad request never reaches the identity provider): registered redirect URI, PKCE S256 challenge,
/// device. [`sign_in`] runs the same check again.
pub fn check_client_request(
    redirect_uris: &RedirectUris,
    client: &ClientRequest,
) -> Result<(), SessionError> {
    if !redirect_uris.allows(&client.redirect_uri) {
        return Err(SessionError::InvalidRequest(
            "redirect URI is not registered",
        ));
    }
    if client.code_challenge_method != pkce::METHOD
        || !pkce::is_valid_challenge(&client.code_challenge)
    {
        return Err(SessionError::InvalidRequest("PKCE S256 challenge required"));
    }
    check_device(&client.device)
}

/// Signs in a verified identity: finds its user (creating user + personal organization on first sign-in, unless
/// `new_users` is closed) and issues a one-time code bound to the client's PKCE challenge and redirect URI.
pub async fn sign_in(
    pool: &PgPool,
    policy: &SessionPolicy,
    redirect_uris: &RedirectUris,
    request: &SignInRequest<'_>,
) -> Result<SignIn, SessionError> {
    let SignInRequest {
        identity,
        client,
        defaults,
        new_users,
        ids,
        bootstrap_code,
        now,
    } = *request;
    check_client_request(redirect_uris, client)?;
    // P16.10: on an unclaimed instance only the sign-in presenting the bootstrap code gets through; it claims the
    // instance in the same transaction that creates (or finds) its user.
    let claim = match bootstrap_state(pool).await? {
        BootstrapState::Unclaimed => {
            match bootstrap_code.map(str::trim).filter(|c| !c.is_empty()) {
                Some(code) => Some(Secret::from_presented(code).hash()),
                None => return Err(SessionError::BootstrapRequired),
            }
        }
        BootstrapState::Open | BootstrapState::Claimed => None,
    };
    let found: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT user_id::text, status, deleted FROM towhom_auth_user_by_identity($1, $2)",
    )
    .bind(&identity.issuer)
    .bind(&identity.subject)
    .fetch_optional(pool)
    .await?;
    let (user, created) = match found {
        Some((_, status, deleted)) if status != "active" || deleted => {
            return Err(SessionError::UserInactive);
        }
        Some((id, _, _)) => (UserId::from_uuid(parse_uuid(&id)?), false),
        // Only a claim opens a closed instance; a wrong code or a lost race rolls the new user back below.
        None if new_users == NewUsers::Closed && claim.is_none() => {
            return Err(SessionError::RegistrationClosed);
        }
        None => {
            let mut tx = tenancy::scoped(pool, ids.organization, Some(ids.user)).await?;
            tenancy::authz::create_personal_organization_in(
                &mut tx,
                &tenancy::authz::NewPersonalAccount {
                    user: ids.user,
                    organization: ids.organization,
                    membership: ids.membership,
                    identity_issuer: &identity.issuer,
                    identity_subject: &identity.subject,
                    locale: &defaults.locale,
                    organization_name: &defaults.organization_name,
                    data_region: &defaults.data_region,
                },
            )
            .await?;
            if let Some(hash) = &claim {
                claim_bootstrap(&mut tx, hash, ids.user, now).await?;
            }
            tx.commit().await?;
            (ids.user, true)
        }
    };
    let code = Secret::generate(CODE_PREFIX)?;
    let mut tx = user_scoped(pool, user).await?;
    if !created && let Some(hash) = &claim {
        claim_bootstrap(&mut tx, hash, user, now).await?;
    }
    sqlx::query(
        "INSERT INTO auth_codes (id, code_hash, user_id, device_id, platform, redirect_uri, code_challenge,
                                 authenticated_at, expires_at, created_at)
         VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7, to_timestamp($8), to_timestamp($9), to_timestamp($10))",
    )
    .bind(ids.code.to_string())
    .bind(code.hash().to_vec())
    .bind(user.to_string())
    .bind(&client.device.device_id)
    .bind(&client.device.platform)
    .bind(&client.redirect_uri)
    .bind(&client.code_challenge)
    .bind(identity.authenticated_at as f64)
    .bind((now + policy.code_ttl_s) as f64)
    .bind(now as f64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(SignIn {
        user,
        created,
        code,
    })
}

async fn insert_pair(
    tx: &mut Transaction<'static, Postgres>,
    policy: &SessionPolicy,
    session: Uuid,
    user: UserId,
    token_id: Uuid,
    session_expires_at: i64,
    now: i64,
) -> Result<TokenPair, SessionError> {
    let access_token = Secret::generate(ACCESS_PREFIX)?;
    let refresh_token = Secret::generate(REFRESH_PREFIX)?;
    let access_expires_at = (now + policy.access_ttl_s).min(session_expires_at);
    let refresh_expires_at = (now + policy.refresh_ttl_s).min(session_expires_at);
    sqlx::query(
        "INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                                  refresh_expires_at, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, to_timestamp($5), $6, to_timestamp($7), to_timestamp($8))",
    )
    .bind(token_id.to_string())
    .bind(session.to_string())
    .bind(user.to_string())
    .bind(access_token.hash().to_vec())
    .bind(access_expires_at as f64)
    .bind(refresh_token.hash().to_vec())
    .bind(refresh_expires_at as f64)
    .bind(now as f64)
    .execute(&mut **tx)
    .await?;
    Ok(TokenPair {
        session,
        user,
        access_token,
        access_expires_at,
        refresh_token,
        refresh_expires_at,
    })
}

/// Redeems a one-time code (exact redirect URI + PKCE verifier) for a new session and token pair. A wrong
/// redirect URI or verifier burns the code; a second redemption revokes the session the first one created, unless it
/// is a retry of the first with the same `Idempotency-Key` ([`CodeRedemption::idempotency_key`]).
pub async fn exchange_code(
    pool: &PgPool,
    policy: &SessionPolicy,
    request: &CodeRedemption<'_>,
) -> Result<TokenPair, SessionError> {
    let CodeRedemption {
        code,
        redirect_uri,
        code_verifier,
        session_id,
        token_id,
        idempotency_key,
        now,
    } = *request;
    let presented = Secret::from_presented(code);
    let challenge = if pkce::is_valid_verifier(code_verifier) {
        pkce::challenge_s256(code_verifier)
    } else {
        String::new()
    };
    let key_hash = idempotency_key.map(|k| token_hash(k).to_vec());
    let mut tx = pool.begin().await?;
    type Row = (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<f64>,
        Option<String>,
    );
    let row: Row = sqlx::query_as(
        "SELECT outcome, user_id::text, device_id, platform, extract(epoch FROM authenticated_at)::float8,
                session_id::text
           FROM towhom_auth_redeem_code($1, $2, $3, $4::uuid, to_timestamp($5), $6)",
    )
    .bind(presented.hash().to_vec())
    .bind(redirect_uri)
    .bind(&challenge)
    .bind(session_id.to_string())
    .bind(now as f64)
    .bind(key_hash)
    .fetch_one(&mut *tx)
    .await?;
    let (outcome, user, device_id, platform, authenticated_at, session) = match row {
        (o, Some(u), Some(d), Some(p), Some(a), Some(s)) if o == "ok" || o == "retry" => {
            (o, u, d, p, a as i64, s)
        }
        (o, ..) => {
            // Persist the burn / the revocation, then refuse.
            tx.commit().await?;
            return Err(match o.as_str() {
                "reused" => SessionError::CodeReused,
                _ => SessionError::InvalidGrant,
            });
        }
    };
    let user = UserId::from_uuid(parse_uuid(&user)?);
    bind_user(&mut tx, user).await?;
    if outcome == "retry" {
        // A sibling of the first pair in the same session; the earlier answer's pair stays valid until one is used.
        let session = parse_uuid(&session)?;
        let (expires_at,): (f64,) = sqlx::query_as(
            "SELECT extract(epoch FROM expires_at)::float8 FROM auth_sessions WHERE id = $1::uuid",
        )
        .bind(session.to_string())
        .fetch_one(&mut *tx)
        .await?;
        let pair = insert_pair(
            &mut tx,
            policy,
            session,
            user,
            token_id,
            expires_at as i64,
            now,
        )
        .await?;
        tx.commit().await?;
        return Ok(pair);
    }
    let expires_at = now + policy.session_ttl_s;
    sqlx::query(
        "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at, created_at,
                                    updated_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, to_timestamp($5), to_timestamp($6), to_timestamp($7),
                 to_timestamp($7))",
    )
    .bind(session_id.to_string())
    .bind(user.to_string())
    .bind(&device_id)
    .bind(&platform)
    .bind(authenticated_at as f64)
    .bind(expires_at as f64)
    .bind(now as f64)
    .execute(&mut *tx)
    .await?;
    let pair = insert_pair(&mut tx, policy, session_id, user, token_id, expires_at, now).await?;
    tx.commit().await?;
    Ok(pair)
}

/// Resolves a bearer access token: current (not rotated), unexpired, live session, active user.
pub async fn authenticate(
    pool: &PgPool,
    access_token: &str,
    now: i64,
) -> Result<SessionContext, SessionError> {
    if !access_token.starts_with(ACCESS_PREFIX) {
        return Err(SessionError::Unauthenticated);
    }
    let presented = Secret::from_presented(access_token);
    let row: Option<(String, String, String, f64)> = sqlx::query_as(
        "SELECT session_id::text, user_id::text, device_id, extract(epoch FROM authenticated_at)::float8
           FROM towhom_auth_resolve_access($1, to_timestamp($2))",
    )
    .bind(presented.hash().to_vec())
    .bind(now as f64)
    .fetch_optional(pool)
    .await?;
    let Some((session, user, device_id, authenticated_at)) = row else {
        return Err(SessionError::Unauthenticated);
    };
    Ok(SessionContext {
        session: parse_uuid(&session)?,
        user: UserId::from_uuid(parse_uuid(&user)?),
        device_id,
        authenticated_at: authenticated_at as i64,
    })
}

/// Rotates a refresh token: the presented pair dies (its access token too) and a new pair is issued. A rotated
/// refresh token presented again revokes the session ([`SessionError::RefreshReused`]). Same as
/// [`refresh_with_key`] without an `Idempotency-Key` (no retry is recognized).
pub async fn refresh(
    pool: &PgPool,
    policy: &SessionPolicy,
    refresh_token: &str,
    token_id: Uuid,
    now: i64,
) -> Result<TokenPair, SessionError> {
    refresh_with_key(pool, policy, refresh_token, None, token_id, now).await
}

/// [`refresh`] for a request carrying `idempotency_key`: the rotated token presented again with the key that
/// rotated it, within [`RETRY_WINDOW_S`], is a retry of a possibly lost answer — a sibling pair is issued and the
/// pairs earlier answers carried stay valid until the client uses one (its first refresh kills the others); if
/// one was already refreshed the duplicate is refused ([`SessionError::Unauthenticated`]) without revoking the
/// session. A pair that a sibling's first use superseded is refused the same way once (and on a same-key retry of
/// that request within the window); presented again it is reuse. Anything else is reuse. A session the user ended
/// answers [`SessionError::SessionRevoked`] to its newest refresh token and to a same-key retry of that token's
/// rotation, however late (P20.17) and also after expiry; reuse detection never does.
pub async fn refresh_with_key(
    pool: &PgPool,
    policy: &SessionPolicy,
    refresh_token: &str,
    idempotency_key: Option<&str>,
    token_id: Uuid,
    now: i64,
) -> Result<TokenPair, SessionError> {
    if !refresh_token.starts_with(REFRESH_PREFIX) {
        return Err(SessionError::Unauthenticated);
    }
    let presented = Secret::from_presented(refresh_token);
    let access_token = Secret::generate(ACCESS_PREFIX)?;
    let new_refresh = Secret::generate(REFRESH_PREFIX)?;
    let mut tx = pool.begin().await?;
    let (outcome, session, user): (String, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT outcome, session_id::text, user_id::text
           FROM towhom_auth_rotate_refresh($1, $2::uuid, $3, to_timestamp($4), $5, to_timestamp($6),
                                           to_timestamp($7), $8)",
    )
    .bind(presented.hash().to_vec())
    .bind(token_id.to_string())
    .bind(access_token.hash().to_vec())
    .bind((now + policy.access_ttl_s) as f64)
    .bind(new_refresh.hash().to_vec())
    .bind((now + policy.refresh_ttl_s) as f64)
    .bind(now as f64)
    .bind(idempotency_key.map(|k| token_hash(k).to_vec()))
    .fetch_one(&mut *tx)
    .await?;
    match (outcome.as_str(), session, user) {
        ("rotated", Some(session), Some(user)) => {
            let user = UserId::from_uuid(parse_uuid(&user)?);
            bind_user(&mut tx, user).await?;
            let (access_expires_at, refresh_expires_at): (f64, f64) = sqlx::query_as(
                "SELECT extract(epoch FROM access_expires_at)::float8,
                        extract(epoch FROM refresh_expires_at)::float8
                   FROM auth_tokens WHERE id = $1::uuid",
            )
            .bind(token_id.to_string())
            .fetch_one(&mut *tx)
            .await?;
            tx.commit().await?;
            Ok(TokenPair {
                session: parse_uuid(&session)?,
                user,
                access_token,
                access_expires_at: access_expires_at as i64,
                refresh_token: new_refresh,
                refresh_expires_at: refresh_expires_at as i64,
            })
        }
        ("reused", ..) => {
            tx.commit().await?;
            Err(SessionError::RefreshReused)
        }
        ("revoked", ..) => Err(SessionError::SessionRevoked),
        // A superseded sibling's tolerated use is recorded, so the next one is reuse (P6.15).
        ("stale", ..) => {
            tx.commit().await?;
            Err(SessionError::Unauthenticated)
        }
        _ => Err(SessionError::Unauthenticated),
    }
}

/// Gate for a high-risk action (disconnect, export, account deletion, agent scopes …): the session's last
/// identity-provider authentication must be at most `policy.step_up_max_age_s` old.
pub fn require_recent_auth(
    context: &SessionContext,
    policy: &SessionPolicy,
    now: i64,
) -> Result<(), SessionError> {
    if now - context.authenticated_at <= policy.step_up_max_age_s {
        Ok(())
    } else {
        Err(SessionError::StepUpRequired)
    }
}

/// Records a completed step-up (an [`crate::oidc::LoginPurpose::StepUp`] login) on the session, after checking
/// the proven identity is the session user's own (issuer and subject).
pub async fn complete_step_up(
    pool: &PgPool,
    context: &SessionContext,
    identity: &VerifiedIdentity,
) -> Result<(), SessionError> {
    let mut tx = user_scoped(pool, context.user).await?;
    let own: Option<(String, String)> = sqlx::query_as(
        "SELECT identity_issuer, identity_subject FROM users
          WHERE id = $1::uuid AND status = 'active' AND deleted_at IS NULL",
    )
    .bind(context.user.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    match own {
        Some((iss, sub)) if iss == identity.issuer && sub == identity.subject => {}
        Some(_) => return Err(SessionError::IdentityMismatch),
        None => return Err(SessionError::UserInactive),
    }
    let updated = sqlx::query(
        "UPDATE auth_sessions SET authenticated_at = greatest(authenticated_at, to_timestamp($2))
          WHERE id = $1::uuid AND revoked_at IS NULL",
    )
    .bind(context.session.to_string())
    .bind(identity.authenticated_at as f64)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if updated != 1 {
        return Err(SessionError::Unauthenticated);
    }
    tx.commit().await?;
    Ok(())
}

/// The user's live sessions (not revoked, not expired), newest first.
pub async fn list_sessions(
    pool: &PgPool,
    user: UserId,
    now: i64,
) -> Result<Vec<SessionInfo>, SessionError> {
    let mut tx = user_scoped(pool, user).await?;
    let rows: Vec<(String, String, String, f64, Option<f64>, f64)> = sqlx::query_as(
        "SELECT id::text, device_id, platform,
                extract(epoch FROM CASE WHEN authenticated_at = to_timestamp($3) THEN created_at
                                        ELSE authenticated_at END)::float8,
                extract(epoch FROM last_used_at)::float8, extract(epoch FROM expires_at)::float8
           FROM auth_sessions
          WHERE user_id = $1::uuid AND revoked_at IS NULL AND expires_at > to_timestamp($2)
          ORDER BY created_at DESC, id DESC",
    )
    .bind(user.to_string())
    .bind(now as f64)
    .bind(AUTH_TIME_UNKNOWN as f64)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    rows.into_iter()
        .map(|(id, device_id, platform, a, l, e)| {
            Ok(SessionInfo {
                session: parse_uuid(&id)?,
                device_id,
                platform,
                authenticated_at: a as i64,
                last_used_at: l.map(|l| l as i64),
                expires_at: e as i64,
            })
        })
        .collect()
}

/// Revokes one of the user's sessions (`sign_out` for the current one, else `session`). `false` when the
/// session is not the user's live session (answer 404; another user's session is never visible).
pub async fn revoke_session(
    pool: &PgPool,
    user: UserId,
    session: Uuid,
    sign_out: bool,
    now: i64,
) -> Result<bool, SessionError> {
    let mut tx = user_scoped(pool, user).await?;
    let n = sqlx::query(
        "UPDATE auth_sessions SET revoked_at = to_timestamp($3), revoke_reason = $4
          WHERE id = $1::uuid AND user_id = $2::uuid AND revoked_at IS NULL",
    )
    .bind(session.to_string())
    .bind(user.to_string())
    .bind(now as f64)
    .bind(if sign_out { "sign_out" } else { "session" })
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(n == 1)
}

/// Revokes every live session of the user on one device; returns how many.
pub async fn revoke_device(
    pool: &PgPool,
    user: UserId,
    device_id: &str,
    now: i64,
) -> Result<u64, SessionError> {
    let mut tx = user_scoped(pool, user).await?;
    let n = sqlx::query(
        "UPDATE auth_sessions SET revoked_at = to_timestamp($3), revoke_reason = 'device'
          WHERE user_id = $1::uuid AND device_id = $2 AND revoked_at IS NULL",
    )
    .bind(user.to_string())
    .bind(device_id)
    .bind(now as f64)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(n)
}

/// Revokes every live session of the user, except `keep` (the current one) when given; returns how many.
pub async fn revoke_all(
    pool: &PgPool,
    user: UserId,
    keep: Option<Uuid>,
    now: i64,
) -> Result<u64, SessionError> {
    let mut tx = user_scoped(pool, user).await?;
    let n = sqlx::query(
        "UPDATE auth_sessions SET revoked_at = to_timestamp($3), revoke_reason = 'all_sessions'
          WHERE user_id = $1::uuid AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)",
    )
    .bind(user.to_string())
    .bind(keep.map(|k| k.to_string()))
    .bind(now as f64)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(n)
}
