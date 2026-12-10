// SPDX-License-Identifier: AGPL-3.0-only
//! P8.05 acceptance, authorization leg: mailbox OAuth for XOAUTH2 against a mock identity provider that behaves
//! like the Microsoft identity platform (multi-tenant issuer `https://login…/{tenantid}/v2.0`, `error_codes`,
//! `AADSTS` descriptions). Expected values come from RFC 6749 / RFC 7636 / RFC 9700 / RFC 9207, OIDC Core
//! §3.1.3.7 and Microsoft's documented error codes (`AADSTS90094` admin consent, `AADSTS65004` declined,
//! `AADSTS70008` / `invalid_grant` expired grant), never from the code.
//!
//! * The authorization URL carries PKCE S256, `state`, `nonce`, the exact redirect URI and the IMAP + SMTP
//!   scopes; the mock IdP redeems a code only with the matching verifier and the same redirect URI, once.
//! * CSRF / mix-up / substitution: a foreign `state`, an old authorization, a callback `iss` of another issuer,
//!   an ID token for another client, another nonce, another tenant's issuer or another key → refused.
//! * Errors: admin consent required, declined, reconnect required (`invalid_grant`), client rejected,
//!   transient; a grant without SMTP or without a refresh token is refused.
//! * Refresh: a rotated refresh token replaces the old one; a non-rotating answer keeps it.
//! * Reconnect: `login_hint` = the account's mailbox; another mailbox signing in is refused.
//! * Tokens never appear in `Debug` or in an error.

use std::collections::HashMap;

use auth::mailbox_oauth::{
    self, AuthorizationCallback, AuthorizationPurpose, MailOAuthClient, MailOAuthError,
    REFRESH_MARGIN_S, TokenSet,
};
use auth::oidc::{Jwks, OidcError};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use domain::id::{MailboxAccountId, OrganizationId};
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const ISSUER_TEMPLATE: &str = "https://login.example.test/{tenantid}/v2.0";
const AUTHORIZE: &str = "https://login.example.test/common/oauth2/v2.0/authorize";
const TOKEN: &str = "https://login.example.test/common/oauth2/v2.0/token";
const CLIENT: &str = "towhom-mail-client";
const REDIRECT: &str = "https://api.towhom.test/v1/oauth/mail/callback";
const IMAP: &str = "https://outlook.office.com/IMAP.AccessAsUser.All";
const SMTP: &str = "https://outlook.office.com/SMTP.Send";
const SCOPES: &[&str] = &[IMAP, SMTP, "offline_access"];
const TENANT: &str = "9188040d-6c67-4c5b-b112-36a304b66dad";
const MAILBOX: &str = "alice@outlook.example";
const NOW: i64 = 1_796_000_000;

fn org() -> OrganizationId {
    "01900000-0000-7000-8000-0000000000a0".parse().unwrap()
}
fn acct() -> MailboxAccountId {
    "01900000-0000-7000-8000-0000000000a1".parse().unwrap()
}

fn client() -> MailOAuthClient {
    MailOAuthClient::new(ISSUER_TEMPLATE, CLIENT, AUTHORIZE, TOKEN, REDIRECT, SCOPES)
        .expect("client")
}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn decode_component(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap();
            out.push(u8::from_str_radix(hex, 16).unwrap());
            i += 3;
        } else if b[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap()
}

fn params(query: &str) -> HashMap<String, String> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (decode_component(k), decode_component(v)))
        .collect()
}

struct Grant {
    challenge: String,
    redirect: String,
    nonce: String,
    mailbox: String,
}

/// A mock Microsoft-like identity platform: authorization endpoint, token endpoint, JWKS.
struct MockIdp {
    key: Ed25519KeyPair,
    codes: HashMap<String, Grant>,
    refresh: HashMap<String, String>,
    next: u32,
    /// The `scope` answer (`None` = omitted).
    granted_scope: Option<String>,
    issue_refresh: bool,
    rotate: bool,
    /// Overrides for the ID token's claims.
    claim_overrides: Value,
}

impl MockIdp {
    fn new() -> Self {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        Self {
            key: Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap(),
            codes: HashMap::new(),
            refresh: HashMap::new(),
            next: 0,
            granted_scope: Some(format!("{IMAP} {SMTP}")),
            issue_refresh: true,
            rotate: true,
            claim_overrides: json!({}),
        }
    }

    fn jwks(&self) -> Jwks {
        let doc = json!({"keys": [{"kty": "OKP", "crv": "Ed25519", "kid": "k1", "use": "sig",
                                    "x": b64(self.key.public_key().as_ref())}]});
        Jwks::from_json(&doc.to_string()).unwrap()
    }

    fn fresh(&mut self, prefix: &str) -> String {
        self.next += 1;
        format!("{prefix}-{}", self.next)
    }

    /// The user signs in as `mailbox` and consents: the redirect's query.
    fn authorize(&mut self, url: &str, mailbox: &str) -> HashMap<String, String> {
        let (endpoint, query) = url.split_once('?').expect("query");
        assert_eq!(endpoint, AUTHORIZE);
        let p = params(query);
        assert_eq!(p["response_type"], "code");
        assert_eq!(p["code_challenge_method"], "S256");
        assert_eq!(p["client_id"], CLIENT);
        let code = self.fresh("code");
        self.codes.insert(
            code.clone(),
            Grant {
                challenge: p["code_challenge"].clone(),
                redirect: p["redirect_uri"].clone(),
                nonce: p["nonce"].clone(),
                mailbox: mailbox.to_owned(),
            },
        );
        HashMap::from([
            ("code".to_owned(), code),
            ("state".to_owned(), p["state"].clone()),
        ])
    }

    fn id_token(&self, nonce: &str, mailbox: &str) -> String {
        let mut claims = json!({
            "iss": format!("https://login.example.test/{TENANT}/v2.0"),
            "tid": TENANT,
            "aud": CLIENT,
            "sub": "pairwise-subject-1",
            "iat": NOW,
            "exp": NOW + 3600,
            "nonce": nonce,
            "preferred_username": mailbox,
        });
        for (k, v) in self.claim_overrides.as_object().unwrap() {
            claims[k] = v.clone();
        }
        let h = b64(json!({"alg": "EdDSA", "kid": "k1", "typ": "JWT"})
            .to_string()
            .as_bytes());
        let p = b64(claims.to_string().as_bytes());
        let sig = self.key.sign(format!("{h}.{p}").as_bytes());
        format!("{h}.{p}.{}", b64(sig.as_ref()))
    }

    fn error(error: &str, codes: &[u32], status: u16) -> (u16, String) {
        let desc = codes
            .iter()
            .map(|c| format!("AADSTS{c}: something."))
            .collect::<Vec<_>>()
            .join(" ");
        (
            status,
            json!({"error": error, "error_description": desc, "error_codes": codes}).to_string(),
        )
    }

    fn tokens(&mut self, mailbox: &str, id_token: Option<String>) -> (u16, String) {
        let access = self.fresh("access");
        let mut body = json!({"token_type": "Bearer", "expires_in": 3600, "access_token": access});
        if let Some(scope) = &self.granted_scope {
            body["scope"] = json!(scope);
        }
        if self.issue_refresh {
            let refresh = self.fresh("refresh");
            self.refresh.insert(refresh.clone(), mailbox.to_owned());
            body["refresh_token"] = json!(refresh);
        }
        if let Some(t) = id_token {
            body["id_token"] = json!(t);
        }
        (200, body.to_string())
    }

    /// The token endpoint.
    fn token(&mut self, form: &str) -> (u16, String) {
        let p = params(form);
        assert_eq!(p["client_id"], CLIENT);
        match p["grant_type"].as_str() {
            "authorization_code" => {
                let Some(grant) = self.codes.remove(&p["code"]) else {
                    return Self::error("invalid_grant", &[70008], 400);
                };
                let s256 = b64(&Sha256::digest(p["code_verifier"].as_bytes()));
                if s256 != grant.challenge || p["redirect_uri"] != grant.redirect {
                    return Self::error("invalid_grant", &[50148], 400);
                }
                let id = self.id_token(&grant.nonce, &grant.mailbox);
                self.tokens(&grant.mailbox, Some(id))
            }
            "refresh_token" => {
                let presented = p["refresh_token"].clone();
                let Some(mailbox) = self.refresh.get(&presented).cloned() else {
                    return Self::error("invalid_grant", &[70008], 400);
                };
                assert!(p["scope"].contains(IMAP) && p["scope"].contains(SMTP));
                if self.rotate {
                    self.refresh.remove(&presented);
                    self.tokens(&mailbox, None)
                } else {
                    let rotate = self.issue_refresh;
                    self.issue_refresh = false;
                    let r = self.tokens(&mailbox, None);
                    self.issue_refresh = rotate;
                    r
                }
            }
            other => panic!("unexpected grant {other}"),
        }
    }
}

fn callback(q: &HashMap<String, String>) -> AuthorizationCallback<'_> {
    AuthorizationCallback {
        state: q.get("state").map(String::as_str),
        code: q.get("code").map(String::as_str),
        ..Default::default()
    }
}

/// Runs a full connect against `idp` signing in as `mailbox`.
fn connect(
    idp: &mut MockIdp,
    purpose: AuthorizationPurpose,
    mailbox: &str,
) -> Result<mailbox_oauth::AuthorizedMailbox, MailOAuthError> {
    let (url, pending) = mailbox_oauth::begin(&client(), org(), acct(), purpose, NOW).unwrap();
    let q = idp.authorize(&url, mailbox);
    let exchange = pending.complete(callback(&q), NOW + 30)?;
    let (status, body) = idp.token(&exchange.token_request_form());
    let jwks = idp.jwks();
    exchange.accept_token_response(status, &body, &jwks, NOW + 31)
}

#[test]
fn authorization_url_has_pkce_state_nonce_exact_redirect_and_mail_scopes() {
    let (url, pending) =
        mailbox_oauth::begin(&client(), org(), acct(), AuthorizationPurpose::Connect, NOW).unwrap();
    let p = params(url.split_once('?').unwrap().1);
    assert_eq!(p["redirect_uri"], REDIRECT);
    assert_eq!(p["code_challenge_method"], "S256");
    assert_eq!(p["code_challenge"].len(), 43);
    assert_eq!(p["state"].len(), 43);
    assert_eq!(p["nonce"].len(), 43);
    assert_ne!(p["state"], p["nonce"]);
    assert_eq!(p["prompt"], "select_account");
    assert!(!p.contains_key("login_hint"));
    let scopes: Vec<&str> = p["scope"].split(' ').collect();
    for s in ["openid", IMAP, SMTP, "offline_access"] {
        assert!(scopes.contains(&s), "{scopes:?}");
    }
    assert!(pending.state().matches(&p["state"]));
    assert_eq!((pending.organization(), pending.account()), (org(), acct()));
    let debug = format!("{pending:?}");
    assert!(
        !debug.contains(&p["state"]) && !debug.contains(&p["nonce"]),
        "{debug}"
    );

    // Two authorizations never share state, nonce or verifier.
    let (url2, _) =
        mailbox_oauth::begin(&client(), org(), acct(), AuthorizationPurpose::Connect, NOW).unwrap();
    let p2 = params(url2.split_once('?').unwrap().1);
    assert_ne!(p["state"], p2["state"]);
    assert_ne!(p["code_challenge"], p2["code_challenge"]);
}

#[test]
fn connect_against_the_mock_idp_yields_a_vault_ready_token_set() {
    let mut idp = MockIdp::new();
    let done = connect(&mut idp, AuthorizationPurpose::Connect, MAILBOX).expect("connect");
    assert_eq!((done.organization, done.account), (org(), acct()));
    assert_eq!(done.subject, "pairwise-subject-1");
    assert_eq!(done.mailbox.as_deref(), Some(MAILBOX));
    assert_eq!(done.tokens.access_token(), "access-2");
    assert_eq!(done.tokens.expires_at(), NOW + 31 + 3600);
    // The code was single use.
    assert!(idp.codes.is_empty());

    let bytes = done.tokens.to_vault_bytes();
    let back = TokenSet::from_vault_bytes(&bytes).expect("roundtrip");
    assert_eq!(back, done.tokens);
    let debug = format!("{:?} {:?}", done, back);
    assert!(
        !debug.contains("access-2") && !debug.contains("refresh-3"),
        "{debug}"
    );
}

#[test]
fn the_code_needs_the_matching_verifier_and_redirect_and_is_single_use() {
    let mut idp = MockIdp::new();
    let (url, pending) =
        mailbox_oauth::begin(&client(), org(), acct(), AuthorizationPurpose::Connect, NOW).unwrap();
    let q = idp.authorize(&url, MAILBOX);
    let exchange = pending.complete(callback(&q), NOW).unwrap();
    let form = exchange.token_request_form();
    let p = params(&form);
    assert_eq!(p["redirect_uri"], REDIRECT);
    assert_eq!(p["grant_type"], "authorization_code");

    // A stolen code presented with another verifier is refused by the IdP (and burnt) → no tokens.
    let forged = form.replace(
        &format!("code_verifier={}", p["code_verifier"]),
        &format!("code_verifier={}", "x".repeat(43)),
    );
    let (status, body) = idp.token(&forged);
    assert_eq!(status, 400, "{body}");
    // The genuine exchange afterwards, or any replay, is `invalid_grant`: reconnect.
    let (status, body) = idp.token(&form);
    assert_eq!(
        exchange
            .accept_token_response(status, &body, &idp.jwks(), NOW)
            .unwrap_err(),
        MailOAuthError::ReconnectRequired
    );
}

#[test]
fn csrf_age_and_mix_up_are_refused_before_the_code_is_used() {
    let mut idp = MockIdp::new();
    let start = || {
        mailbox_oauth::begin(&client(), org(), acct(), AuthorizationPurpose::Connect, NOW).unwrap()
    };

    let (url, pending) = start();
    let q = idp.authorize(&url, MAILBOX);
    let foreign = AuthorizationCallback {
        state: Some("forged-state"),
        ..callback(&q)
    };
    assert_eq!(
        pending.complete(foreign, NOW).unwrap_err(),
        MailOAuthError::StateMismatch
    );

    let (url, pending) = start();
    let q = idp.authorize(&url, MAILBOX);
    let missing = AuthorizationCallback {
        state: None,
        ..callback(&q)
    };
    assert_eq!(
        pending.complete(missing, NOW).unwrap_err(),
        MailOAuthError::StateMismatch
    );

    let (url, pending) = start();
    let q = idp.authorize(&url, MAILBOX);
    assert_eq!(
        pending.complete(callback(&q), NOW + 601).unwrap_err(),
        MailOAuthError::AuthorizationExpired
    );

    let (url, pending) = start();
    let q = idp.authorize(&url, MAILBOX);
    let mixup = AuthorizationCallback {
        iss: Some("https://evil.example.test/v2.0"),
        ..callback(&q)
    };
    assert_eq!(
        pending.complete(mixup, NOW).unwrap_err(),
        MailOAuthError::CallbackIssuerMismatch
    );

    let (url, pending) = start();
    let q = idp.authorize(&url, MAILBOX);
    let own_tenant = format!("https://login.example.test/{TENANT}/v2.0");
    let ok = AuthorizationCallback {
        iss: Some(&own_tenant),
        ..callback(&q)
    };
    assert!(pending.complete(ok, NOW).is_ok());

    let (_, pending) = start();
    let state = pending.state().expose().to_owned();
    let no_code = AuthorizationCallback {
        state: Some(&state),
        ..Default::default()
    };
    assert_eq!(
        pending.complete(no_code, NOW).unwrap_err(),
        MailOAuthError::MissingCode
    );
}

#[test]
fn callback_errors_name_admin_consent_and_declined_consent() {
    let run = |error: &str, description: &str| {
        let (_, pending) =
            mailbox_oauth::begin(&client(), org(), acct(), AuthorizationPurpose::Connect, NOW)
                .unwrap();
        let state = pending.state().expose().to_owned();
        pending
            .complete(
                AuthorizationCallback {
                    state: Some(&state),
                    error: Some(error),
                    error_description: Some(description),
                    ..Default::default()
                },
                NOW,
            )
            .unwrap_err()
    };
    let admin = run(
        "access_denied",
        "AADSTS90094: The grant requires admin permission.\r\nTrace ID: 1",
    );
    assert_eq!(admin, MailOAuthError::AdminConsentRequired);
    assert_eq!(admin.code(), "oauth_admin_consent_required");
    assert_eq!(
        run(
            "access_denied",
            "AADSTS65004: User declined to consent to access the app."
        ),
        MailOAuthError::AccessDenied
    );
    assert_eq!(run("access_denied", ""), MailOAuthError::AccessDenied);
    let other = run("weird<script>", "secret text");
    assert_eq!(other, MailOAuthError::ProviderDenied("weirdscript".into()));
    assert!(!other.to_string().contains("secret text"));
}

#[test]
fn id_token_substitution_is_refused() {
    let cases: Vec<(Value, MailOAuthError)> = vec![
        (
            json!({"aud": "another-client"}),
            MailOAuthError::IdToken(OidcError::Audience),
        ),
        (
            json!({"nonce": "another-login"}),
            MailOAuthError::IdToken(OidcError::Nonce),
        ),
        (
            json!({"iss": "https://login.example.test/another-tenant/v2.0"}),
            MailOAuthError::IdToken(OidcError::Issuer),
        ),
        (
            json!({"tid": "another-tenant"}),
            MailOAuthError::IdToken(OidcError::Issuer),
        ),
        (
            json!({"exp": NOW - 3600}),
            MailOAuthError::IdToken(OidcError::Expired),
        ),
        (
            json!({"sub": ""}),
            MailOAuthError::IdToken(OidcError::Subject),
        ),
    ];
    for (overrides, expected) in cases {
        let mut idp = MockIdp::new();
        idp.claim_overrides = overrides.clone();
        let err = connect(&mut idp, AuthorizationPurpose::Connect, MAILBOX).unwrap_err();
        assert_eq!(err, expected, "{overrides}");
    }

    // Signed by a key that is not in the IdP's JWKS.
    let mut idp = MockIdp::new();
    let (url, pending) =
        mailbox_oauth::begin(&client(), org(), acct(), AuthorizationPurpose::Connect, NOW).unwrap();
    let q = idp.authorize(&url, MAILBOX);
    let exchange = pending.complete(callback(&q), NOW).unwrap();
    let (status, body) = idp.token(&exchange.token_request_form());
    let other = MockIdp::new().jwks();
    assert_eq!(
        exchange
            .accept_token_response(status, &body, &other, NOW)
            .unwrap_err(),
        MailOAuthError::IdToken(OidcError::BadSignature)
    );
}

#[test]
fn a_grant_without_smtp_or_without_offline_access_is_refused() {
    let mut idp = MockIdp::new();
    idp.granted_scope = Some(format!("{IMAP} openid email"));
    assert_eq!(
        connect(&mut idp, AuthorizationPurpose::Connect, MAILBOX).unwrap_err(),
        MailOAuthError::ScopeNotGranted
    );

    let mut idp = MockIdp::new();
    idp.issue_refresh = false;
    assert_eq!(
        connect(&mut idp, AuthorizationPurpose::Connect, MAILBOX).unwrap_err(),
        MailOAuthError::MissingRefreshToken
    );

    // Scope matching ignores case (Microsoft echoes scopes in its own casing).
    let mut idp = MockIdp::new();
    idp.granted_scope = Some(format!("{} {}", IMAP.to_lowercase(), SMTP.to_uppercase()));
    assert!(connect(&mut idp, AuthorizationPurpose::Connect, MAILBOX).is_ok());
}

#[test]
fn refresh_rotates_or_keeps_the_refresh_token() {
    let mut idp = MockIdp::new();
    let first = connect(&mut idp, AuthorizationPurpose::Connect, MAILBOX)
        .unwrap()
        .tokens;
    assert!(!first.needs_refresh(NOW));
    assert!(first.needs_refresh(first.expires_at() - REFRESH_MARGIN_S));
    assert!(!first.needs_refresh(first.expires_at() - REFRESH_MARGIN_S - 1));

    let c = client();
    let later = NOW + 3500;
    let (status, body) = idp.token(&mailbox_oauth::refresh_request_form(&c, &first));
    let second = mailbox_oauth::accept_refresh_response(&c, &first, status, &body, later).unwrap();
    assert_ne!(second.access_token(), first.access_token());
    assert_eq!(second.expires_at(), later + 3600);
    // The rotated-out refresh token is dead at the IdP …
    let (status, body) = idp.token(&mailbox_oauth::refresh_request_form(&c, &first));
    assert_eq!(
        mailbox_oauth::accept_refresh_response(&c, &first, status, &body, later).unwrap_err(),
        MailOAuthError::ReconnectRequired
    );
    // … and the new one works.
    idp.rotate = false;
    let (status, body) = idp.token(&mailbox_oauth::refresh_request_form(&c, &second));
    let third = mailbox_oauth::accept_refresh_response(&c, &second, status, &body, later).unwrap();
    // Not rotated: the same refresh token keeps working.
    let (status, body) = idp.token(&mailbox_oauth::refresh_request_form(&c, &third));
    assert_eq!(status, 200, "{body}");
}

#[test]
fn token_endpoint_errors_are_classified() {
    let cases: Vec<((u16, String), MailOAuthError)> = vec![
        (
            MockIdp::error("invalid_grant", &[70008], 400),
            MailOAuthError::ReconnectRequired,
        ),
        (
            MockIdp::error("invalid_grant", &[50173], 400),
            MailOAuthError::ReconnectRequired,
        ),
        (
            MockIdp::error("interaction_required", &[50076], 400),
            MailOAuthError::ReconnectRequired,
        ),
        (
            MockIdp::error("invalid_grant", &[90094], 400),
            MailOAuthError::AdminConsentRequired,
        ),
        (
            MockIdp::error("invalid_client", &[7000215], 401),
            MailOAuthError::ClientRejected,
        ),
        (
            MockIdp::error("temporarily_unavailable", &[], 503),
            MailOAuthError::Transient,
        ),
        (
            (502, "<html>bad gateway</html>".into()),
            MailOAuthError::Transient,
        ),
        ((429, String::new()), MailOAuthError::Transient),
    ];
    for ((status, body), expected) in cases {
        assert_eq!(
            mailbox_oauth::classify_token_error(status, &body),
            expected,
            "{body}"
        );
    }
    let c = client();
    let ok = TokenSet::from_vault_bytes(
        br#"{"v":1,"access_token":"a1","refresh_token":"r1","expires_at":1796000000}"#,
    )
    .unwrap();
    for body in [
        r#"{"token_type":"mac","access_token":"a","expires_in":3600}"#,
        r#"{"token_type":"Bearer","expires_in":3600}"#,
        r#"{"token_type":"Bearer","access_token":"a"}"#,
        r#"not json"#,
    ] {
        assert!(
            mailbox_oauth::accept_refresh_response(&c, &ok, 200, body, NOW).is_err(),
            "{body}"
        );
    }
    assert!(TokenSet::from_vault_bytes(br#"{"v":2}"#).is_err());
}

#[test]
fn reconnect_must_sign_in_the_same_mailbox() {
    let reconnect = AuthorizationPurpose::Reconnect {
        mailbox: MAILBOX.into(),
    };
    let (url, _) = mailbox_oauth::begin(&client(), org(), acct(), reconnect.clone(), NOW).unwrap();
    let p = params(url.split_once('?').unwrap().1);
    assert_eq!(p["login_hint"], MAILBOX);
    assert!(!p.contains_key("prompt"));

    let mut idp = MockIdp::new();
    assert_eq!(
        connect(&mut idp, reconnect.clone(), "mallory@outlook.example").unwrap_err(),
        MailOAuthError::MailboxMismatch
    );
    let mut idp = MockIdp::new();
    let done =
        connect(&mut idp, reconnect, "Alice@Outlook.Example").expect("same mailbox, other case");
    assert_eq!(done.account, acct());
}

#[test]
fn client_configuration_is_strict() {
    let bad = |issuer: &str, authorize: &str, redirect: &str, scopes: &[&str]| {
        MailOAuthClient::new(issuer, CLIENT, authorize, TOKEN, redirect, scopes).unwrap_err()
    };
    assert!(matches!(
        bad(
            "http://login.example.test/{tenantid}/v2.0",
            AUTHORIZE,
            REDIRECT,
            SCOPES
        ),
        MailOAuthError::Config(_)
    ));
    assert!(matches!(
        bad(
            ISSUER_TEMPLATE,
            "http://login.example.test/authorize",
            REDIRECT,
            SCOPES
        ),
        MailOAuthError::Config(_)
    ));
    assert!(matches!(
        bad(
            ISSUER_TEMPLATE,
            AUTHORIZE,
            "https://api.towhom.test/cb#frag",
            SCOPES
        ),
        MailOAuthError::Config(_)
    ));
    assert!(matches!(
        bad(ISSUER_TEMPLATE, AUTHORIZE, REDIRECT, &[]),
        MailOAuthError::Config(_)
    ));
    assert!(matches!(
        bad(ISSUER_TEMPLATE, AUTHORIZE, REDIRECT, &["a b"]),
        MailOAuthError::Config(_)
    ));
    let ms = MailOAuthClient::microsoft(CLIENT, REDIRECT, SCOPES).expect("microsoft");
    assert_eq!(
        ms.token_endpoint(),
        "https://login.microsoftonline.com/common/oauth2/v2.0/token"
    );
}
