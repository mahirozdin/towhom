// SPDX-License-Identifier: AGPL-3.0-only
//! The backend as an OpenID Connect relying party (blueprint §14.3, threat model "OAuth CSRF / token
//! substitution"): authorization-code flow in the system browser with PKCE S256, `state` (CSRF) and `nonce`
//! (ID-token substitution), one exact redirect URI, RFC 9207 `iss` checking against mix-up, and ID-token
//! validation — signature (RS256, ES256, EdDSA only; never `none` or a shared-secret HMAC), issuer, audience,
//! authorized party, expiry, nonce and, for a step-up, a fresh `auth_time` from the same identity.
//!
//! Sans-IO: this module builds the authorization URL and the token-request form and validates what comes back;
//! the HTTPS call to the token endpoint and JWKS fetching belong to the API transport. A [`PendingLogin`] is
//! consumed by value, so a callback can complete it at most once.

use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::signature::{self, RsaPublicKeyComponents, UnparsedPublicKey};
use serde_json::Value;

use crate::pkce;
use crate::secret::{RandomnessUnavailable, Secret, ct_eq};

/// How long a started login may take before its callback is refused (seconds).
pub const PENDING_LOGIN_TTL_S: i64 = 600;
/// Clock-skew allowance for `exp`, `iat`, `nbf` and `auth_time` (seconds).
pub const CLOCK_LEEWAY_S: i64 = 60;
/// [`VerifiedIdentity::authenticated_at`] of an ID token that names no `auth_time`: older than every recent-authentication
/// window, so such a session never passes a step-up (P20.15).
pub const AUTH_TIME_UNKNOWN: i64 = 0;
/// Accepted ID-token signature algorithms.
pub const ALGORITHMS: &[&str] = &["RS256", "ES256", "EdDSA"];

/// Why a login step was refused. Never carries a token, code or secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OidcError {
    /// The provider configuration is unusable (not HTTPS, empty client ID, …).
    Config(&'static str),
    /// Randomness was unavailable.
    Randomness,
    /// The provider answered the authorization request with an error (sanitized error code).
    ProviderDenied(String),
    /// `state` missing or not the one this login issued (CSRF).
    StateMismatch,
    /// No authorization code in the callback.
    MissingCode,
    /// RFC 9207 `iss` missing (provider supports it) or naming another issuer (mix-up).
    CallbackIssuerMismatch,
    /// The login was started too long ago.
    LoginExpired,
    /// The ID token is not a compact JWS with JSON header and claims.
    Malformed,
    /// The ID token uses an algorithm outside [`ALGORITHMS`].
    UnsupportedAlgorithm,
    /// No usable key in the JWKS for the token's `kid` and algorithm.
    UnknownKey,
    /// The signature does not verify.
    BadSignature,
    /// `iss` is not the provider's issuer.
    Issuer,
    /// `aud` does not contain the client ID.
    Audience,
    /// `azp` missing for a multi-audience token, or not the client ID.
    AuthorizedParty,
    /// `exp` missing or past.
    Expired,
    /// `nbf` in the future, or `iat` missing or in the future.
    NotYetValid,
    /// `nonce` missing or not the one this login issued (token substitution / replay).
    Nonce,
    /// `sub` missing or out of bounds.
    Subject,
    /// `auth_time` missing although a fresh authentication was requested, or too old.
    AuthenticationNotFresh,
    /// A step-up authenticated a different identity than the session's.
    IdentityMismatch,
}

impl fmt::Display for OidcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(why) => write!(f, "identity provider configuration: {why}"),
            Self::ProviderDenied(code) => write!(f, "identity provider refused the login: {code}"),
            other => write!(f, "login refused: {other:?}"),
        }
    }
}

impl std::error::Error for OidcError {}

impl From<RandomnessUnavailable> for OidcError {
    fn from(_: RandomnessUnavailable) -> Self {
        Self::Randomness
    }
}

/// An identity provider the backend signs users in with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OidcProvider {
    issuer: String,
    client_id: String,
    authorization_endpoint: String,
    redirect_uri: String,
    iss_parameter_supported: bool,
}

pub(crate) fn is_https_or_loopback(url: &str) -> bool {
    url.starts_with("https://")
        || url.starts_with("http://127.0.0.1:")
        || url.starts_with("http://127.0.0.1/")
        || url.starts_with("http://[::1]:")
        || url.starts_with("http://localhost:")
}

impl OidcProvider {
    /// A provider from its discovery values. `redirect_uri` is the backend's exact registered callback.
    /// `iss_parameter_supported` = discovery's `authorization_response_iss_parameter_supported` (RFC 9207).
    pub fn new(
        issuer: &str,
        client_id: &str,
        authorization_endpoint: &str,
        redirect_uri: &str,
        iss_parameter_supported: bool,
    ) -> Result<Self, OidcError> {
        if !is_https_or_loopback(issuer) || issuer.contains('?') || issuer.contains('#') {
            return Err(OidcError::Config(
                "issuer must be an HTTPS URL without query or fragment",
            ));
        }
        if client_id.is_empty() || client_id.len() > 255 {
            return Err(OidcError::Config("client ID must be 1-255 characters"));
        }
        if !is_https_or_loopback(authorization_endpoint) || authorization_endpoint.contains('#') {
            return Err(OidcError::Config(
                "authorization endpoint must be an HTTPS URL",
            ));
        }
        if !is_https_or_loopback(redirect_uri) || redirect_uri.contains('#') {
            return Err(OidcError::Config(
                "redirect URI must be an exact HTTPS URL without fragment",
            ));
        }
        Ok(Self {
            issuer: issuer.to_owned(),
            client_id: client_id.to_owned(),
            authorization_endpoint: authorization_endpoint.to_owned(),
            redirect_uri: redirect_uri.to_owned(),
            iss_parameter_supported,
        })
    }

    /// The issuer identifier.
    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// The backend's client ID at this provider.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }
}

/// What a login is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoginPurpose {
    /// A sign-in (any identity of this provider).
    SignIn,
    /// A sign-in the user started again for a high-risk action: the provider is asked to authenticate now
    /// (`prompt=login`, `max_age=0`) and an `auth_time` from before it, or none, is refused. Any identity; what it
    /// may do is decided by the new session's user.
    FreshSignIn,
    /// A recent-authentication step-up for an existing session: the provider is asked to authenticate again
    /// (`prompt=login`, `max_age=0`) and the result must be this exact identity.
    StepUp {
        /// The session user's identity subject (issuer is the provider's).
        subject: String,
    },
}

/// A started login, kept server-side until its callback. Single use: [`PendingLogin::complete`] consumes it.
#[derive(Debug)]
pub struct PendingLogin {
    provider: OidcProvider,
    state: Secret,
    nonce: Secret,
    verifier: Secret,
    started_at: i64,
    purpose: LoginPurpose,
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

pub(crate) fn push_params(out: &mut String, params: &[(&str, &str)]) {
    for (i, (k, v)) in params.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        query_escape(out, k);
        out.push('=');
        query_escape(out, v);
    }
}

/// Starts a login: the authorization URL to open in the system browser, and the pending state to keep.
pub fn begin(
    provider: &OidcProvider,
    purpose: LoginPurpose,
    now: i64,
) -> Result<(String, PendingLogin), OidcError> {
    let state = Secret::generate("")?;
    let nonce = Secret::generate("")?;
    let verifier = pkce::generate_verifier()?;
    let challenge = pkce::challenge_s256(verifier.expose());
    let mut url = provider.authorization_endpoint.clone();
    url.push(if url.contains('?') { '&' } else { '?' });
    let mut params = vec![
        ("response_type", "code"),
        ("client_id", provider.client_id.as_str()),
        ("redirect_uri", provider.redirect_uri.as_str()),
        ("scope", "openid"),
        ("state", state.expose()),
        ("nonce", nonce.expose()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", pkce::METHOD),
    ];
    if purpose != LoginPurpose::SignIn {
        params.push(("prompt", "login"));
        params.push(("max_age", "0"));
    }
    push_params(&mut url, &params);
    Ok((
        url,
        PendingLogin {
            provider: provider.clone(),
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
pub struct Callback<'a> {
    /// `state`.
    pub state: Option<&'a str>,
    /// `code`.
    pub code: Option<&'a str>,
    /// RFC 9207 `iss`.
    pub iss: Option<&'a str>,
    /// `error`, when the provider refused.
    pub error: Option<&'a str>,
}

impl PendingLogin {
    /// The `state` value, to key the server-side store of pending logins.
    pub fn state(&self) -> &Secret {
        &self.state
    }

    /// Checks the callback against this login (state, issuer, age) and returns the code exchange.
    pub fn complete(self, callback: Callback<'_>, now: i64) -> Result<CodeExchange, OidcError> {
        // CSRF first: an unsolicited or forged callback learns nothing else.
        match callback.state {
            Some(s) if self.state.matches(s) => {}
            _ => return Err(OidcError::StateMismatch),
        }
        if now - self.started_at > PENDING_LOGIN_TTL_S || now < self.started_at - CLOCK_LEEWAY_S {
            return Err(OidcError::LoginExpired);
        }
        match callback.iss {
            Some(iss) if iss != self.provider.issuer => {
                return Err(OidcError::CallbackIssuerMismatch);
            }
            None if self.provider.iss_parameter_supported => {
                return Err(OidcError::CallbackIssuerMismatch);
            }
            _ => {}
        }
        if let Some(e) = callback.error {
            let code: String = e
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .take(64)
                .collect();
            return Err(OidcError::ProviderDenied(code));
        }
        let code = match callback.code {
            Some(c) if !c.is_empty() && c.len() <= 2048 => Secret::from_presented(c),
            _ => return Err(OidcError::MissingCode),
        };
        Ok(CodeExchange {
            provider: self.provider,
            code,
            verifier: self.verifier,
            nonce: self.nonce,
            started_at: self.started_at,
            purpose: self.purpose,
        })
    }
}

/// A callback that passed; next: the token request, then [`CodeExchange::verify_id_token`].
#[derive(Debug)]
pub struct CodeExchange {
    provider: OidcProvider,
    code: Secret,
    verifier: Secret,
    nonce: Secret,
    started_at: i64,
    purpose: LoginPurpose,
}

/// The identity an ID token proved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedIdentity {
    /// `iss`.
    pub issuer: String,
    /// `sub`.
    pub subject: String,
    /// When the user authenticated at the provider (`auth_time`), Unix seconds; [`AUTH_TIME_UNKNOWN`] when the
    /// token does not say. The token's issue time proves no authentication: the provider may answer from an open session.
    pub authenticated_at: i64,
}

impl CodeExchange {
    /// The `application/x-www-form-urlencoded` body of the token request (same exact redirect URI, the PKCE
    /// verifier). Client authentication (secret or private-key JWT) is added by the transport.
    pub fn token_request_form(&self) -> String {
        let mut out = String::new();
        push_params(
            &mut out,
            &[
                ("grant_type", "authorization_code"),
                ("code", self.code.expose()),
                ("redirect_uri", self.provider.redirect_uri.as_str()),
                ("client_id", self.provider.client_id.as_str()),
                ("code_verifier", self.verifier.expose()),
            ],
        );
        out
    }

    /// Validates the token response's ID token and returns the identity it proves.
    pub fn verify_id_token(
        self,
        id_token: &str,
        jwks: &Jwks,
        now: i64,
    ) -> Result<VerifiedIdentity, OidcError> {
        let claims = verify_jws(id_token, jwks)?;
        let str_claim = |name: &str| claims.get(name).and_then(Value::as_str);
        let num_claim = |name: &str| claims.get(name).and_then(as_seconds);

        if str_claim("iss") != Some(self.provider.issuer.as_str()) {
            return Err(OidcError::Issuer);
        }
        let client = self.provider.client_id.as_str();
        let audiences: Vec<&str> = match claims.get("aud") {
            Some(Value::String(a)) => vec![a.as_str()],
            Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        if !audiences.contains(&client) {
            return Err(OidcError::Audience);
        }
        match claims.get("azp") {
            Some(Value::String(azp)) if azp == client => {}
            Some(_) => return Err(OidcError::AuthorizedParty),
            None if audiences.len() > 1 => return Err(OidcError::AuthorizedParty),
            None => {}
        }
        match num_claim("exp") {
            Some(exp) if now < exp + CLOCK_LEEWAY_S => {}
            _ => return Err(OidcError::Expired),
        }
        match num_claim("iat") {
            Some(iat) if iat <= now + CLOCK_LEEWAY_S => {}
            _ => return Err(OidcError::NotYetValid),
        }
        if let Some(nbf) = claims.get("nbf") {
            match as_seconds(nbf) {
                Some(nbf) if nbf <= now + CLOCK_LEEWAY_S => {}
                _ => return Err(OidcError::NotYetValid),
            }
        }
        match str_claim("nonce") {
            Some(n) if self.nonce.matches(n) => {}
            _ => return Err(OidcError::Nonce),
        }
        let subject = match str_claim("sub") {
            Some(s) if !s.is_empty() && s.len() <= 255 => s.to_owned(),
            _ => return Err(OidcError::Subject),
        };
        let auth_time = num_claim("auth_time");
        // Whether the token says that the authentication happened after this login started (max_age=0).
        let fresh = auth_time
            .is_some_and(|t| t >= self.started_at - CLOCK_LEEWAY_S && t <= now + CLOCK_LEEWAY_S);
        if self.purpose != LoginPurpose::SignIn && !fresh {
            return Err(OidcError::AuthenticationNotFresh);
        }
        if let LoginPurpose::StepUp { subject: expected } = &self.purpose {
            // By the same identity.
            if !ct_eq(expected.as_bytes(), subject.as_bytes()) {
                return Err(OidcError::IdentityMismatch);
            }
        }
        Ok(VerifiedIdentity {
            issuer: self.provider.issuer,
            subject,
            authenticated_at: auth_time.unwrap_or(AUTH_TIME_UNKNOWN).min(now),
        })
    }
}

pub(crate) fn as_seconds(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        v.as_f64()
            .filter(|f| f.is_finite() && f.abs() < 1e15)
            .map(|f| f.floor() as i64)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum KeyMaterial {
    Rsa { n: Vec<u8>, e: Vec<u8> },
    P256 { point: Vec<u8> },
    Ed25519 { x: Vec<u8> },
}

impl KeyMaterial {
    fn algorithm(&self) -> &'static str {
        match self {
            Self::Rsa { .. } => "RS256",
            Self::P256 { .. } => "ES256",
            Self::Ed25519 { .. } => "EdDSA",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Jwk {
    kid: Option<String>,
    alg: Option<String>,
    material: KeyMaterial,
}

/// The provider's signing keys (JWKS). Keys of other types or uses are ignored.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Jwks {
    keys: Vec<Jwk>,
}

fn b64(v: Option<&Value>) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(v?.as_str()?).ok()
}

impl Jwks {
    /// Parses a JWKS document (`{"keys": [...]}`).
    pub fn from_json(json: &str) -> Result<Self, OidcError> {
        let doc: Value =
            serde_json::from_str(json).map_err(|_| OidcError::Config("JWKS is not JSON"))?;
        let list = doc
            .get("keys")
            .and_then(Value::as_array)
            .ok_or(OidcError::Config("JWKS has no keys array"))?;
        let mut keys = Vec::new();
        for k in list {
            if k.get("use").is_some_and(|u| u != "sig") {
                continue;
            }
            let material = match (
                k.get("kty").and_then(Value::as_str),
                k.get("crv").and_then(Value::as_str),
            ) {
                (Some("RSA"), _) => match (b64(k.get("n")), b64(k.get("e"))) {
                    (Some(n), Some(e)) => KeyMaterial::Rsa { n, e },
                    _ => continue,
                },
                (Some("EC"), Some("P-256")) => match (b64(k.get("x")), b64(k.get("y"))) {
                    (Some(x), Some(y)) if x.len() == 32 && y.len() == 32 => {
                        let mut point = vec![4u8];
                        point.extend_from_slice(&x);
                        point.extend_from_slice(&y);
                        KeyMaterial::P256 { point }
                    }
                    _ => continue,
                },
                (Some("OKP"), Some("Ed25519")) => match b64(k.get("x")) {
                    Some(x) if x.len() == 32 => KeyMaterial::Ed25519 { x },
                    _ => continue,
                },
                _ => continue,
            };
            keys.push(Jwk {
                kid: k.get("kid").and_then(Value::as_str).map(str::to_owned),
                alg: k.get("alg").and_then(Value::as_str).map(str::to_owned),
                material,
            });
        }
        Ok(Self { keys })
    }
}

fn decode_json(part: &str) -> Result<serde_json::Map<String, Value>, OidcError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(part)
        .map_err(|_| OidcError::Malformed)?;
    match serde_json::from_slice(&bytes) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(OidcError::Malformed),
    }
}

/// Verifies a compact JWS against `jwks` and returns its claims.
pub(crate) fn verify_jws(
    token: &str,
    jwks: &Jwks,
) -> Result<serde_json::Map<String, Value>, OidcError> {
    let mut parts = token.split('.');
    let (Some(h), Some(p), Some(s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(OidcError::Malformed);
    };
    let header = decode_json(h)?;
    let alg = header
        .get("alg")
        .and_then(Value::as_str)
        .ok_or(OidcError::Malformed)?;
    if !ALGORITHMS.contains(&alg) {
        return Err(OidcError::UnsupportedAlgorithm);
    }
    if header.contains_key("crit") {
        return Err(OidcError::UnsupportedAlgorithm);
    }
    let kid = header.get("kid").and_then(Value::as_str);
    let candidates: Vec<&Jwk> = jwks
        .keys
        .iter()
        .filter(|k| k.material.algorithm() == alg)
        .filter(|k| k.alg.as_deref().is_none_or(|a| a == alg))
        .filter(|k| kid.is_none_or(|kid| k.kid.as_deref() == Some(kid)))
        .collect();
    let key = match candidates.as_slice() {
        [one] => *one,
        _ => return Err(OidcError::UnknownKey),
    };
    let signature = URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|_| OidcError::Malformed)?;
    let message = &token.as_bytes()[..h.len() + 1 + p.len()];
    let ok = match &key.material {
        KeyMaterial::Rsa { n, e } => RsaPublicKeyComponents { n, e }
            .verify(&signature::RSA_PKCS1_2048_8192_SHA256, message, &signature)
            .is_ok(),
        KeyMaterial::P256 { point } => {
            UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, point)
                .verify(message, &signature)
                .is_ok()
        }
        KeyMaterial::Ed25519 { x } => UnparsedPublicKey::new(&signature::ED25519, x)
            .verify(message, &signature)
            .is_ok(),
    };
    if !ok {
        return Err(OidcError::BadSignature);
    }
    decode_json(p)
}
