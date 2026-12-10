// SPDX-License-Identifier: AGPL-3.0-only
//! Mailbox OAuth 2.0 for SASL XOAUTH2 (P8.05; blueprint §7.3, §14.3; ADR-0005, ADR-0009; I-04, I-10).
//!
//! The backend is the OAuth client of a mail provider's authorization server (Microsoft identity platform for the
//! Outlook.com and Microsoft 365 presets; an organization-owned client later, D-24). Sans-IO, like [`crate::oidc`]:
//! this module builds the authorization URL and the token-request forms and judges what comes back; the HTTPS
//! calls (with client authentication) belong to the transport.
//!
//! * **Authorization** ([`begin`] → [`PendingAuthorization::complete`] → [`AuthorizationCodeExchange`]):
//!   system browser, PKCE S256, `state` (CSRF) and `nonce` (ID-token substitution), one exact redirect URI,
//!   RFC 9207 `iss`, bound to one organization and mailbox account; single use (consumed by value), 10 minutes.
//!   The ID token proves the signed-in identity (signature, issuer — Microsoft's multi-tenant
//!   `{tenantid}` issuer is matched against the token's `tid` — audience, expiry, nonce). A **reconnect**
//!   ([`AuthorizationPurpose::Reconnect`]) must sign in the same mailbox again.
//! * **Token set** ([`TokenSet`]): short-lived access token, refresh token, expiry; serialized only into the vault
//!   (I-10), zeroized in memory, never printed. The grant must include every requested mail scope
//!   (IMAP and SMTP), or the account could connect but never sync or send.
//! * **Refresh** ([`refresh_request_form`], [`accept_refresh_response`]): a rotated refresh token replaces the
//!   old one; a provider that does not rotate keeps the old one. Single-flight is the connection manager's job
//!   (`connection_manager::oauth`).
//! * **Errors** ([`classify_token_error`]): admin consent required (`AADSTS90094`/`AADSTS90095`), consent
//!   declined, `invalid_grant` and friends → reconnect, client misconfiguration, transient. Errors carry stable
//!   codes only — never a token, a code or the provider's description text.

use std::fmt;

use serde_json::Value;
use zeroize::Zeroizing;

use crate::oidc::{self, Jwks, OidcError};
use crate::pkce;
use crate::secret::{RandomnessUnavailable, Secret, ct_eq};

/// How long a started authorization may take before its callback is refused (seconds).
pub const PENDING_AUTHORIZATION_TTL_S: i64 = 600;
/// An access token is refreshed this long before it expires (seconds), so a connection never starts with a token
/// about to die.
pub const REFRESH_MARGIN_S: i64 = 300;
/// Largest token-endpoint answer accepted (bytes).
pub const MAX_TOKEN_RESPONSE: usize = 64 * 1024;
/// Largest single token accepted (bytes); the serialized set must fit the vault's bound.
pub const MAX_TOKEN_LEN: usize = 6 * 1024;
/// Microsoft identity platform, multi-tenant (`common`) endpoints and issuer template (ADR-0009, M05).
pub const MICROSOFT_AUTHORIZATION_ENDPOINT: &str =
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
/// See [`MICROSOFT_AUTHORIZATION_ENDPOINT`].
pub const MICROSOFT_TOKEN_ENDPOINT: &str =
    "https://login.microsoftonline.com/common/oauth2/v2.0/token";
/// See [`MICROSOFT_AUTHORIZATION_ENDPOINT`]; `{tenantid}` is the token's `tid`.
pub const MICROSOFT_ISSUER_TEMPLATE: &str = "https://login.microsoftonline.com/{tenantid}/v2.0";

const TENANT_PLACEHOLDER: &str = "{tenantid}";
/// Microsoft: the grant needs an administrator's consent (`AADSTS90094`) or goes through the admin-consent
/// workflow (`AADSTS90095`).
const ADMIN_CONSENT_CODES: &[u32] = &[90094, 90095];
/// Microsoft: the user declined consent.
const DECLINED_CODES: &[u32] = &[65004];

/// Why a mailbox OAuth step was refused. Never carries a token, code, secret or provider text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailOAuthError {
    /// The client configuration is unusable (not HTTPS, empty client ID, no scopes, …).
    Config(&'static str),
    /// Randomness was unavailable.
    Randomness,
    /// `state` missing or not the one this authorization issued (CSRF).
    StateMismatch,
    /// The authorization was started too long ago.
    AuthorizationExpired,
    /// RFC 9207 `iss` naming another issuer (mix-up).
    CallbackIssuerMismatch,
    /// No authorization code in the callback.
    MissingCode,
    /// The organization's administrator must consent to the app first (work/school tenant).
    AdminConsentRequired,
    /// The user declined or cancelled.
    AccessDenied,
    /// The refresh token is no longer usable (revoked, expired, password changed, new MFA/consent needed): the
    /// user must reconnect the mailbox.
    ReconnectRequired,
    /// The provider refused this client (wrong secret, unknown or unauthorized client, invalid scope).
    ClientRejected,
    /// The provider is temporarily unavailable; retry with backoff.
    Transient,
    /// Another refusal (sanitized OAuth error code).
    ProviderDenied(String),
    /// The token response is not the expected JSON.
    MalformedTokenResponse,
    /// The token type is not `Bearer`.
    NotBearer,
    /// No refresh token was issued (offline access missing).
    MissingRefreshToken,
    /// A requested mail scope was not granted.
    ScopeNotGranted,
    /// The ID token failed validation.
    IdToken(OidcError),
    /// A reconnect signed in another mailbox than the account's.
    MailboxMismatch,
}

impl MailOAuthError {
    /// Stable code for logs and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Config(_) => "oauth_config",
            Self::Randomness => "oauth_randomness",
            Self::StateMismatch => "oauth_state_mismatch",
            Self::AuthorizationExpired => "oauth_authorization_expired",
            Self::CallbackIssuerMismatch => "oauth_issuer_mismatch",
            Self::MissingCode => "oauth_missing_code",
            Self::AdminConsentRequired => "oauth_admin_consent_required",
            Self::AccessDenied => "oauth_access_denied",
            Self::ReconnectRequired => "oauth_reconnect_required",
            Self::ClientRejected => "oauth_client_rejected",
            Self::Transient => "oauth_transient",
            Self::ProviderDenied(_) => "oauth_provider_denied",
            Self::MalformedTokenResponse => "oauth_malformed_token_response",
            Self::NotBearer => "oauth_not_bearer",
            Self::MissingRefreshToken => "oauth_missing_refresh_token",
            Self::ScopeNotGranted => "oauth_scope_not_granted",
            Self::IdToken(_) => "oauth_id_token",
            Self::MailboxMismatch => "oauth_mailbox_mismatch",
        }
    }
}

impl fmt::Display for MailOAuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(why) => write!(f, "mailbox OAuth configuration: {why}"),
            Self::ProviderDenied(code) => write!(f, "mailbox OAuth refused: {code}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for MailOAuthError {}

impl From<RandomnessUnavailable> for MailOAuthError {
    fn from(_: RandomnessUnavailable) -> Self {
        Self::Randomness
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum IssuerRule {
    Exact(String),
    /// `prefix{tenantid}suffix`.
    Tenant {
        prefix: String,
        suffix: String,
    },
}

impl IssuerRule {
    fn parse(issuer: &str) -> Result<Self, MailOAuthError> {
        if !oidc::is_https_or_loopback(issuer) || issuer.contains('?') || issuer.contains('#') {
            return Err(MailOAuthError::Config(
                "issuer must be an HTTPS URL without query or fragment",
            ));
        }
        match issuer.split_once(TENANT_PLACEHOLDER) {
            None => Ok(Self::Exact(issuer.to_owned())),
            Some((prefix, suffix)) if !suffix.contains(TENANT_PLACEHOLDER) => Ok(Self::Tenant {
                prefix: prefix.to_owned(),
                suffix: suffix.to_owned(),
            }),
            Some(_) => Err(MailOAuthError::Config(
                "issuer has more than one placeholder",
            )),
        }
    }

    /// The issuer this token must carry: exact, or the template with the token's own tenant ID.
    fn accepts(&self, iss: &str, tid: Option<&str>) -> bool {
        match self {
            Self::Exact(e) => ct_eq(e.as_bytes(), iss.as_bytes()),
            Self::Tenant { prefix, suffix } => match tid {
                Some(t) if is_tenant_id(t) => iss == format!("{prefix}{t}{suffix}"),
                _ => false,
            },
        }
    }

    /// RFC 9207 `iss` in the callback (the tenant is unknown before the token: any well-formed tenant).
    fn accepts_callback(&self, iss: &str) -> bool {
        match self {
            Self::Exact(e) => e == iss,
            Self::Tenant { prefix, suffix } => iss
                .strip_prefix(prefix.as_str())
                .and_then(|r| r.strip_suffix(suffix.as_str()))
                .is_some_and(is_tenant_id),
        }
    }
}

/// A tenant ID: a GUID or a verified domain name (letters, digits, `-`, `.`), 1–100 characters.
fn is_tenant_id(t: &str) -> bool {
    !t.is_empty()
        && t.len() <= 100
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
}

/// A mail provider's OAuth authorization server, as configured for ToWhom's client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailOAuthClient {
    issuer: IssuerRule,
    client_id: String,
    authorization_endpoint: String,
    token_endpoint: String,
    redirect_uri: String,
    scopes: Vec<String>,
}

impl MailOAuthClient {
    /// A client. `issuer` may contain one `{tenantid}` placeholder (Microsoft multi-tenant). `redirect_uri` is
    /// the backend's exact registered callback. `scopes` are the mail scopes (e.g.
    /// `provider_presets::OAuthProvider::scopes`); `openid` and `email` are added for the ID token.
    pub fn new(
        issuer: &str,
        client_id: &str,
        authorization_endpoint: &str,
        token_endpoint: &str,
        redirect_uri: &str,
        scopes: &[&str],
    ) -> Result<Self, MailOAuthError> {
        let issuer = IssuerRule::parse(issuer)?;
        if client_id.is_empty() || client_id.len() > 255 {
            return Err(MailOAuthError::Config("client ID must be 1-255 characters"));
        }
        for endpoint in [authorization_endpoint, token_endpoint] {
            if !oidc::is_https_or_loopback(endpoint) || endpoint.contains('#') {
                return Err(MailOAuthError::Config("endpoints must be HTTPS URLs"));
            }
        }
        if !oidc::is_https_or_loopback(redirect_uri) || redirect_uri.contains('#') {
            return Err(MailOAuthError::Config(
                "redirect URI must be an exact HTTPS URL without fragment",
            ));
        }
        if scopes.is_empty()
            || scopes
                .iter()
                .any(|s| s.is_empty() || s.bytes().any(|b| b <= b' ' || b == b'"' || b == b'\\'))
        {
            return Err(MailOAuthError::Config(
                "scopes must be non-empty scope tokens",
            ));
        }
        Ok(Self {
            issuer,
            client_id: client_id.to_owned(),
            authorization_endpoint: authorization_endpoint.to_owned(),
            token_endpoint: token_endpoint.to_owned(),
            redirect_uri: redirect_uri.to_owned(),
            scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
        })
    }

    /// The Microsoft identity platform (multi-tenant) with ToWhom's app registration (M05).
    pub fn microsoft(
        client_id: &str,
        redirect_uri: &str,
        scopes: &[&str],
    ) -> Result<Self, MailOAuthError> {
        Self::new(
            MICROSOFT_ISSUER_TEMPLATE,
            client_id,
            MICROSOFT_AUTHORIZATION_ENDPOINT,
            MICROSOFT_TOKEN_ENDPOINT,
            redirect_uri,
            scopes,
        )
    }

    /// The token endpoint (the transport posts the forms there).
    pub fn token_endpoint(&self) -> &str {
        &self.token_endpoint
    }

    /// The client ID.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    fn scope_param(&self) -> String {
        let mut s = String::from("openid email");
        for scope in &self.scopes {
            s.push(' ');
            s.push_str(scope);
        }
        s
    }

    /// Whether a `scope` answer grants every requested mail scope (`offline_access` shows as the refresh token,
    /// so it is not required in the answer).
    fn grants_all(&self, granted: &str) -> bool {
        let granted: Vec<String> = granted
            .split_ascii_whitespace()
            .map(str::to_ascii_lowercase)
            .collect();
        self.scopes
            .iter()
            .filter(|s| !s.eq_ignore_ascii_case("offline_access"))
            .all(|s| {
                let want = s.to_ascii_lowercase();
                granted.contains(&want)
            })
    }
}

/// What an authorization is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthorizationPurpose {
    /// First connection of the account (the user picks the account at the provider).
    Connect,
    /// Reconnect after the refresh token died: the provider is asked for this mailbox (`login_hint`) and the
    /// result must be it.
    Reconnect {
        /// The account's mailbox address.
        mailbox: String,
    },
}

/// A started authorization, kept server-side until its callback. Single use.
#[derive(Debug)]
pub struct PendingAuthorization {
    client: MailOAuthClient,
    organization: domain::id::OrganizationId,
    account: domain::id::MailboxAccountId,
    state: Secret,
    nonce: Secret,
    verifier: Secret,
    started_at: i64,
    purpose: AuthorizationPurpose,
}

/// Starts an authorization for `account` of `organization`: the URL to open in the system browser and the
/// pending state to keep (keyed by its `state`).
pub fn begin(
    client: &MailOAuthClient,
    organization: domain::id::OrganizationId,
    account: domain::id::MailboxAccountId,
    purpose: AuthorizationPurpose,
    now: i64,
) -> Result<(String, PendingAuthorization), MailOAuthError> {
    let state = Secret::generate("")?;
    let nonce = Secret::generate("")?;
    let verifier = pkce::generate_verifier()?;
    let challenge = pkce::challenge_s256(verifier.expose());
    let scope = client.scope_param();
    let mut url = client.authorization_endpoint.clone();
    url.push(if url.contains('?') { '&' } else { '?' });
    let mut params = vec![
        ("response_type", "code"),
        ("response_mode", "query"),
        ("client_id", client.client_id.as_str()),
        ("redirect_uri", client.redirect_uri.as_str()),
        ("scope", scope.as_str()),
        ("state", state.expose()),
        ("nonce", nonce.expose()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", pkce::METHOD),
    ];
    match &purpose {
        AuthorizationPurpose::Connect => params.push(("prompt", "select_account")),
        AuthorizationPurpose::Reconnect { mailbox } => params.push(("login_hint", mailbox)),
    }
    oidc::push_params(&mut url, &params);
    Ok((
        url,
        PendingAuthorization {
            client: client.clone(),
            organization,
            account,
            state,
            nonce,
            verifier,
            started_at: now,
            purpose,
        },
    ))
}

/// The query parameters of the redirect back to the backend's callback.
#[derive(Debug, Clone, Copy, Default)]
pub struct AuthorizationCallback<'a> {
    /// `state`.
    pub state: Option<&'a str>,
    /// `code`.
    pub code: Option<&'a str>,
    /// RFC 9207 `iss`.
    pub iss: Option<&'a str>,
    /// `error`.
    pub error: Option<&'a str>,
    /// `error_description` (only its `AADSTS` codes are read).
    pub error_description: Option<&'a str>,
}

impl PendingAuthorization {
    /// The `state` value, to key the server-side store of pending authorizations.
    pub fn state(&self) -> &Secret {
        &self.state
    }

    /// The organization the authorization belongs to.
    pub fn organization(&self) -> domain::id::OrganizationId {
        self.organization
    }

    /// The mailbox account the authorization belongs to.
    pub fn account(&self) -> domain::id::MailboxAccountId {
        self.account
    }

    /// Checks the callback (state first, then age, issuer, error) and returns the code exchange.
    pub fn complete(
        self,
        callback: AuthorizationCallback<'_>,
        now: i64,
    ) -> Result<AuthorizationCodeExchange, MailOAuthError> {
        match callback.state {
            Some(s) if self.state.matches(s) => {}
            _ => return Err(MailOAuthError::StateMismatch),
        }
        if now - self.started_at > PENDING_AUTHORIZATION_TTL_S
            || now < self.started_at - oidc::CLOCK_LEEWAY_S
        {
            return Err(MailOAuthError::AuthorizationExpired);
        }
        if let Some(iss) = callback.iss
            && !self.client.issuer.accepts_callback(iss)
        {
            return Err(MailOAuthError::CallbackIssuerMismatch);
        }
        if let Some(error) = callback.error {
            let codes = aadsts_codes(callback.error_description.unwrap_or(""));
            return Err(classify(error, &codes, 400));
        }
        let code = match callback.code {
            Some(c) if !c.is_empty() && c.len() <= 4096 => Secret::from_presented(c),
            _ => return Err(MailOAuthError::MissingCode),
        };
        Ok(AuthorizationCodeExchange {
            pending: self,
            code,
        })
    }
}

/// A callback that passed; next: the token request, then [`AuthorizationCodeExchange::accept_token_response`].
#[derive(Debug)]
pub struct AuthorizationCodeExchange {
    pending: PendingAuthorization,
    code: Secret,
}

/// A connected mailbox: the identity the provider proved and the tokens to seal into the vault.
#[derive(Debug)]
pub struct AuthorizedMailbox {
    /// The organization.
    pub organization: domain::id::OrganizationId,
    /// The mailbox account.
    pub account: domain::id::MailboxAccountId,
    /// The ID token's `sub` (pairwise per app at Microsoft).
    pub subject: String,
    /// The signed-in mailbox address (`email`, else `preferred_username`), when the provider gave one.
    pub mailbox: Option<String>,
    /// The tokens (vault only).
    pub tokens: TokenSet,
}

impl AuthorizationCodeExchange {
    /// The `application/x-www-form-urlencoded` body of the token request (the same exact redirect URI, the PKCE
    /// verifier). Client authentication is added by the transport. Zeroized on drop.
    pub fn token_request_form(&self) -> Zeroizing<String> {
        let mut out = Zeroizing::new(String::new());
        oidc::push_params(
            &mut out,
            &[
                ("grant_type", "authorization_code"),
                ("code", self.code.expose()),
                ("redirect_uri", self.pending.client.redirect_uri.as_str()),
                ("client_id", self.pending.client.client_id.as_str()),
                ("code_verifier", self.pending.verifier.expose()),
            ],
        );
        out
    }

    /// Judges the token endpoint's answer (`status`, JSON `body`): an error is classified; a success must be a
    /// Bearer token set with a refresh token, every mail scope and a valid ID token for this authorization.
    pub fn accept_token_response(
        self,
        status: u16,
        body: &str,
        jwks: &Jwks,
        now: i64,
    ) -> Result<AuthorizedMailbox, MailOAuthError> {
        if status != 200 {
            return Err(classify_token_error(status, body));
        }
        let pending = self.pending;
        let doc = parse_body(body)?;
        let tokens = TokenSet::from_response(&pending.client, &doc, None, now)?;
        let id_token = doc
            .get("id_token")
            .and_then(Value::as_str)
            .ok_or(MailOAuthError::IdToken(OidcError::Malformed))?;
        let claims = oidc::verify_jws(id_token, jwks).map_err(MailOAuthError::IdToken)?;
        let str_claim = |name: &str| claims.get(name).and_then(Value::as_str);
        let num_claim = |name: &str| claims.get(name).and_then(oidc::as_seconds);
        let leeway = oidc::CLOCK_LEEWAY_S;

        if !pending
            .client
            .issuer
            .accepts(str_claim("iss").unwrap_or(""), str_claim("tid"))
        {
            return Err(MailOAuthError::IdToken(OidcError::Issuer));
        }
        let client = pending.client.client_id.as_str();
        let audiences: Vec<&str> = match claims.get("aud") {
            Some(Value::String(a)) => vec![a.as_str()],
            Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        if !audiences.contains(&client) {
            return Err(MailOAuthError::IdToken(OidcError::Audience));
        }
        match claims.get("azp") {
            Some(Value::String(azp)) if azp == client => {}
            Some(_) => return Err(MailOAuthError::IdToken(OidcError::AuthorizedParty)),
            None if audiences.len() > 1 => {
                return Err(MailOAuthError::IdToken(OidcError::AuthorizedParty));
            }
            None => {}
        }
        match num_claim("exp") {
            Some(exp) if now < exp + leeway => {}
            _ => return Err(MailOAuthError::IdToken(OidcError::Expired)),
        }
        match num_claim("iat") {
            Some(iat) if iat <= now + leeway => {}
            _ => return Err(MailOAuthError::IdToken(OidcError::NotYetValid)),
        }
        if let Some(nbf) = claims.get("nbf") {
            match oidc::as_seconds(nbf) {
                Some(nbf) if nbf <= now + leeway => {}
                _ => return Err(MailOAuthError::IdToken(OidcError::NotYetValid)),
            }
        }
        match str_claim("nonce") {
            Some(n) if pending.nonce.matches(n) => {}
            _ => return Err(MailOAuthError::IdToken(OidcError::Nonce)),
        }
        let subject = match str_claim("sub") {
            Some(s) if !s.is_empty() && s.len() <= 255 => s.to_owned(),
            _ => return Err(MailOAuthError::IdToken(OidcError::Subject)),
        };
        let mailbox = str_claim("email")
            .or_else(|| str_claim("preferred_username"))
            .filter(|m| m.contains('@') && m.len() <= 320)
            .map(str::to_owned);
        if let AuthorizationPurpose::Reconnect { mailbox: expected } = &pending.purpose {
            match &mailbox {
                Some(m) if m.eq_ignore_ascii_case(expected) => {}
                _ => return Err(MailOAuthError::MailboxMismatch),
            }
        }
        Ok(AuthorizedMailbox {
            organization: pending.organization,
            account: pending.account,
            subject,
            mailbox,
            tokens,
        })
    }
}

/// A mailbox's OAuth tokens. Zeroized on drop; `Debug` prints only the expiry.
#[derive(Clone, PartialEq, Eq)]
pub struct TokenSet {
    access_token: Secret,
    refresh_token: Secret,
    expires_at: i64,
}

impl fmt::Debug for TokenSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenSet")
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

fn token_value(v: Option<&Value>) -> Option<Secret> {
    match v.and_then(Value::as_str) {
        Some(t)
            if !t.is_empty()
                && t.len() <= MAX_TOKEN_LEN
                && t.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Some(Secret::from_presented(t))
        }
        _ => None,
    }
}

impl TokenSet {
    fn from_response(
        client: &MailOAuthClient,
        doc: &serde_json::Map<String, Value>,
        previous_refresh: Option<&Secret>,
        now: i64,
    ) -> Result<Self, MailOAuthError> {
        match doc.get("token_type").and_then(Value::as_str) {
            Some(t) if t.eq_ignore_ascii_case("bearer") => {}
            Some(_) => return Err(MailOAuthError::NotBearer),
            None => return Err(MailOAuthError::MalformedTokenResponse),
        }
        let access_token =
            token_value(doc.get("access_token")).ok_or(MailOAuthError::MalformedTokenResponse)?;
        let refresh_token = match (doc.get("refresh_token"), previous_refresh) {
            (Some(v), _) => token_value(Some(v)).ok_or(MailOAuthError::MalformedTokenResponse)?,
            (None, Some(prev)) => prev.clone(),
            (None, None) => return Err(MailOAuthError::MissingRefreshToken),
        };
        let expires_in = match doc.get("expires_in") {
            Some(Value::Number(n)) => n.as_i64(),
            // Some servers send it as a string.
            Some(Value::String(s)) => s.parse().ok(),
            _ => None,
        }
        .filter(|s| (1..=86_400 * 30).contains(s))
        .ok_or(MailOAuthError::MalformedTokenResponse)?;
        if let Some(scope) = doc.get("scope") {
            let granted = scope
                .as_str()
                .ok_or(MailOAuthError::MalformedTokenResponse)?;
            if !client.grants_all(granted) {
                return Err(MailOAuthError::ScopeNotGranted);
            }
        }
        Ok(Self {
            access_token,
            refresh_token,
            expires_at: now + expires_in,
        })
    }

    /// The access token, for the SASL XOAUTH2 message only.
    pub fn access_token(&self) -> &str {
        self.access_token.expose()
    }

    /// When the access token expires (Unix seconds).
    pub fn expires_at(&self) -> i64 {
        self.expires_at
    }

    /// Whether the access token must be refreshed before use (expired or within [`REFRESH_MARGIN_S`]).
    pub fn needs_refresh(&self, now: i64) -> bool {
        now + REFRESH_MARGIN_S >= self.expires_at
    }

    /// The vault serialization (`{"v":1,…}` JSON), zeroized on drop.
    pub fn to_vault_bytes(&self) -> Zeroizing<Vec<u8>> {
        let doc = serde_json::json!({
            "v": 1,
            "access_token": self.access_token.expose(),
            "refresh_token": self.refresh_token.expose(),
            "expires_at": self.expires_at,
        });
        Zeroizing::new(doc.to_string().into_bytes())
    }

    /// Parses [`TokenSet::to_vault_bytes`].
    pub fn from_vault_bytes(bytes: &[u8]) -> Result<Self, MailOAuthError> {
        let doc: Value =
            serde_json::from_slice(bytes).map_err(|_| MailOAuthError::MalformedTokenResponse)?;
        if doc.get("v").and_then(Value::as_i64) != Some(1) {
            return Err(MailOAuthError::MalformedTokenResponse);
        }
        Ok(Self {
            access_token: token_value(doc.get("access_token"))
                .ok_or(MailOAuthError::MalformedTokenResponse)?,
            refresh_token: token_value(doc.get("refresh_token"))
                .ok_or(MailOAuthError::MalformedTokenResponse)?,
            expires_at: doc
                .get("expires_at")
                .and_then(Value::as_i64)
                .ok_or(MailOAuthError::MalformedTokenResponse)?,
        })
    }
}

/// The refresh-token request body for `tokens` (client authentication is added by the transport). Zeroized on
/// drop.
pub fn refresh_request_form(client: &MailOAuthClient, tokens: &TokenSet) -> Zeroizing<String> {
    let scope = client.scope_param();
    let mut out = Zeroizing::new(String::new());
    oidc::push_params(
        &mut out,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", tokens.refresh_token.expose()),
            ("client_id", client.client_id.as_str()),
            ("scope", scope.as_str()),
        ],
    );
    out
}

/// Judges a refresh answer: an error is classified; a success replaces the access token and, when the provider
/// rotated it, the refresh token (otherwise the previous one stays).
pub fn accept_refresh_response(
    client: &MailOAuthClient,
    previous: &TokenSet,
    status: u16,
    body: &str,
    now: i64,
) -> Result<TokenSet, MailOAuthError> {
    if status != 200 {
        return Err(classify_token_error(status, body));
    }
    let doc = parse_body(body)?;
    TokenSet::from_response(client, &doc, Some(&previous.refresh_token), now)
}

fn parse_body(body: &str) -> Result<serde_json::Map<String, Value>, MailOAuthError> {
    if body.len() > MAX_TOKEN_RESPONSE {
        return Err(MailOAuthError::MalformedTokenResponse);
    }
    match serde_json::from_str(body) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(MailOAuthError::MalformedTokenResponse),
    }
}

/// The `AADSTS<n>` codes named in a Microsoft error description.
fn aadsts_codes(text: &str) -> Vec<u32> {
    let mut codes = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find("AADSTS") {
        rest = &rest[i + 6..];
        let digits: String = rest
            .chars()
            .take_while(char::is_ascii_digit)
            .take(9)
            .collect();
        if let Ok(n) = digits.parse() {
            codes.push(n);
        }
    }
    codes
}

/// Classifies a token-endpoint error answer (`status`, JSON body with `error`, `error_description`, and
/// Microsoft's `error_codes`).
pub fn classify_token_error(status: u16, body: &str) -> MailOAuthError {
    let doc = parse_body(body).unwrap_or_default();
    let error = doc.get("error").and_then(Value::as_str).unwrap_or("");
    let mut codes: Vec<u32> = doc
        .get("error_codes")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_u64)
                .filter_map(|n| u32::try_from(n).ok())
                .collect()
        })
        .unwrap_or_default();
    codes.extend(aadsts_codes(
        doc.get("error_description")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ));
    classify(error, &codes, status)
}

fn classify(error: &str, codes: &[u32], status: u16) -> MailOAuthError {
    if codes.iter().any(|c| ADMIN_CONSENT_CODES.contains(c)) {
        return MailOAuthError::AdminConsentRequired;
    }
    if codes.iter().any(|c| DECLINED_CODES.contains(c)) {
        return MailOAuthError::AccessDenied;
    }
    match error {
        "access_denied" => MailOAuthError::AccessDenied,
        "invalid_grant" | "interaction_required" | "consent_required" | "login_required" => {
            MailOAuthError::ReconnectRequired
        }
        "invalid_client" | "unauthorized_client" | "invalid_scope" | "unsupported_grant_type" => {
            MailOAuthError::ClientRejected
        }
        "temporarily_unavailable" | "server_error" => MailOAuthError::Transient,
        _ if status >= 500 || status == 429 => MailOAuthError::Transient,
        other => MailOAuthError::ProviderDenied(
            other
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .take(64)
                .collect(),
        ),
    }
}
