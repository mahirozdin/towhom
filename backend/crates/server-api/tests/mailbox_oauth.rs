// SPDX-License-Identifier: AGPL-3.0-only
//! P8.13 acceptance: mailbox OAuth (connect and reconnect) end to end against a mock mail-provider authorization
//! server over TLS, through the real router, service layer, vault and PostgreSQL.
//!
//! Expected behaviour comes from TODO P8.13, docs/architecture/providers.md "XOAUTH2 flow" and the credential rules
//! (.claude/rules/credentials.md: system browser, PKCE S256, state + nonce, exact redirect URIs, issuer/audience
//! validation, reconnect flow; tokens only in the vault, never echoed), not from the implementation:
//!
//! * `POST /v1/accounts/{id}/oauth/authorize` needs a `manage` grant (ungranted/foreign 404, read-only 403), an
//!   OAuth preset (else 400) and a registered client redirect URI (else 400); it answers the provider's URL with
//!   the backend's PKCE S256, state and nonce. No credential yet → connect (`prompt=select_account`); a
//!   `revoked` credential → reconnect of the same mailbox (`login_hint`); a usable credential → 409;
//! * the provider callback is single use (an unknown or used `state` is the typed 400), redeems the code at the
//!   token endpoint over HTTPS with client authentication and checks the ID token against the JWKS; success seals
//!   the token set into the vault (`oauth2`, `refresh_status = ok`), moves the account to `pending` and answers
//!   302 to the client with `result=authorized`; a refusal answers there with a stable `error` code and stores
//!   nothing; tokens, the code and the address never reach the database in plaintext or the client's URL;
//! * a token for another mailbox is refused (`oauth_mailbox_mismatch`), on connect and on reconnect;
//! * every callback outcome is audited (`mailbox.oauth`).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use auth::mailbox_oauth::MailOAuthClient;
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use http_body_util::BodyExt;
use ring::signature::{Ed25519KeyPair, KeyPair};
use rustls::ServerConfig;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;
use service::mailbox_oauth::{MailboxOAuthConfig, MailboxOAuthProvider, OAuthProvider};
use service::signin::{ClientSecret, HttpsIdentityProvider};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_rustls::TlsAcceptor;
use tower::ServiceExt;

const CLIENT_ID: &str = "towhom-mail-client";
const CLIENT_SECRET: &str = "mail s3cret/with:odd chars";
const BACKEND_CALLBACK: &str = "https://api.towhom.test/v1/accounts/oauth/callback";
const CLIENT_REDIRECT: &str = "https://app.towhom.test/accounts/oauth";
const CLIENT_STATE: &str = "client-state-mailbox-01";
const MAILBOX: &str = "Someone@Outlook.com";
const ACCESS: &str = "provider-access-token-CANARY-1";
const REFRESH: &str = "provider-refresh-token-CANARY-2";
const SCOPES: &[&str] = &[
    "https://outlook.office.com/IMAP.AccessAsUser.All",
    "https://outlook.office.com/SMTP.Send",
    "offline_access",
];

// ── mock mail-provider authorization server ─────────────────────────────────────────────────────────────────

/// A token-endpoint answer for one code: (PKCE challenge the backend sent, status line, JSON body).
type CodeAnswer = (String, &'static str, String);

#[derive(Default)]
struct ProviderState {
    codes: HashMap<String, CodeAnswer>,
    /// (method, path, Authorization header, body) of every request.
    requests: Vec<(String, String, Option<String>, String)>,
}

struct MockProvider {
    issuer: String,
    key: Ed25519KeyPair,
    cert: CertificateDer<'static>,
    state: Arc<Mutex<ProviderState>>,
}

fn form(body: &str) -> HashMap<String, String> {
    body.split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (decode(k), decode(v)))
        .collect()
}

fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                let hex = std::str::from_utf8(&b[i + 1..i + 3]).expect("hex");
                out.push(u8::from_str_radix(hex, 16).expect("hex"));
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).expect("utf-8")
}

fn query(url: &str) -> HashMap<String, String> {
    form(url.split_once('?').map(|(_, q)| q).unwrap_or(""))
}

fn now_s() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

impl MockProvider {
    async fn start() -> Self {
        let ck = rcgen::generate_simple_self_signed(vec!["127.0.0.1".to_owned()]).expect("rcgen");
        let cert = ck.cert.der().clone();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(
                vec![cert.clone()],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der())),
            )
            .expect("server config");
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("key");
        let key = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("key");
        let jwks = format!(
            r#"{{"keys":[{{"kty":"OKP","crv":"Ed25519","kid":"k1","use":"sig","alg":"EdDSA","x":"{}"}}]}}"#,
            URL_SAFE_NO_PAD.encode(key.public_key().as_ref())
        );
        let state = Arc::new(Mutex::new(ProviderState::default()));
        let shared = state.clone();
        tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else {
                    return;
                };
                let (acceptor, state, jwks) = (acceptor.clone(), shared.clone(), jwks.clone());
                tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(tcp).await else {
                        return;
                    };
                    let mut r = BufReader::new(tls);
                    let mut line = String::new();
                    if r.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let mut parts = line.split_whitespace();
                    let (method, path) = (
                        parts.next().unwrap_or("").to_owned(),
                        parts.next().unwrap_or("").to_owned(),
                    );
                    let (mut length, mut authorization) = (0usize, None);
                    loop {
                        let mut h = String::new();
                        r.read_line(&mut h).await.expect("header");
                        if h == "\r\n" || h.is_empty() {
                            break;
                        }
                        let (name, value) = h.split_once(':').expect("header line");
                        match name.to_ascii_lowercase().as_str() {
                            "content-length" => length = value.trim().parse().expect("length"),
                            "authorization" => authorization = Some(value.trim().to_owned()),
                            _ => {}
                        }
                    }
                    let mut body = vec![0u8; length];
                    r.read_exact(&mut body).await.expect("body");
                    let body = String::from_utf8(body).expect("utf-8");
                    let (status, reply) = {
                        let mut s = state.lock().expect("lock");
                        s.requests.push((
                            method.clone(),
                            path.clone(),
                            authorization,
                            body.clone(),
                        ));
                        match (method.as_str(), path.as_str()) {
                            ("GET", "/jwks") => ("200 OK", jwks),
                            ("POST", "/token") => {
                                let f = form(&body);
                                let code = f.get("code").cloned().unwrap_or_default();
                                match s.codes.remove(&code) {
                                    Some((challenge, status, reply))
                                        if auth::pkce::verify_s256(
                                            f.get("code_verifier").map_or("", String::as_str),
                                            &challenge,
                                        ) =>
                                    {
                                        (status, reply)
                                    }
                                    _ => (
                                        "400 Bad Request",
                                        r#"{"error":"invalid_grant"}"#.to_owned(),
                                    ),
                                }
                            }
                            _ => ("404 Not Found", "{}".to_owned()),
                        }
                    };
                    let mut tls = r.into_inner();
                    let _ = tls
                        .write_all(
                            format!(
                                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                                reply.len()
                            )
                            .as_bytes(),
                        )
                        .await;
                    let _ = tls.shutdown().await;
                });
            }
        });
        MockProvider {
            issuer: format!("https://127.0.0.1:{port}"),
            key,
            cert,
            state,
        }
    }

    fn config(&self) -> MailboxOAuthConfig {
        let transport = HttpsIdentityProvider::new(
            &format!("{}/token", self.issuer),
            &format!("{}/jwks", self.issuer),
            CLIENT_ID,
            Some(ClientSecret::new(CLIENT_SECRET.to_owned())),
        )
        .expect("https")
        .with_only_roots(vec![self.cert.clone()]);
        MailboxOAuthConfig {
            providers: vec![MailboxOAuthProvider {
                provider: OAuthProvider::Microsoft,
                client: MailOAuthClient::new(
                    &self.issuer,
                    CLIENT_ID,
                    &format!("{}/authorize", self.issuer),
                    &format!("{}/token", self.issuer),
                    BACKEND_CALLBACK,
                    SCOPES,
                )
                .expect("client"),
                transport: Arc::new(transport),
            }],
            client_redirect_uris: auth::session::RedirectUris(vec![CLIENT_REDIRECT.to_owned()]),
        }
    }

    fn id_token(&self, nonce: &str, email: &str) -> String {
        let now = now_s();
        let claims = serde_json::json!({
            "iss": self.issuer, "sub": "pairwise-subject-1", "aud": CLIENT_ID, "exp": now + 300, "iat": now,
            "nonce": nonce, "email": email,
        });
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","kid":"k1","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signing_input = format!("{header}.{payload}");
        let sig = URL_SAFE_NO_PAD.encode(self.key.sign(signing_input.as_bytes()).as_ref());
        format!("{signing_input}.{sig}")
    }

    /// The user signs in at the provider as `email`: `code` is redeemable once with the backend's verifier.
    fn approve(&self, provider_url: &str, code: &str, email: &str) {
        let q = query(provider_url);
        let reply = format!(
            r#"{{"access_token":"{ACCESS}","refresh_token":"{REFRESH}","token_type":"Bearer","expires_in":3600,"scope":"{}","id_token":"{}"}}"#,
            SCOPES[..2].join(" "),
            self.id_token(&q["nonce"], email)
        );
        self.answer(provider_url, code, "200 OK", reply);
    }

    fn answer(&self, provider_url: &str, code: &str, status: &'static str, reply: String) {
        let q = query(provider_url);
        self.state.lock().expect("lock").codes.insert(
            code.to_owned(),
            (q["code_challenge"].clone(), status, reply),
        );
    }

    fn requests(&self) -> Vec<(String, String, Option<String>, String)> {
        self.state.lock().expect("lock").requests.clone()
    }
}

// ── HTTP helpers ───────────────────────────────────────────────────────────────────────────────────────────

struct Reply {
    status: u16,
    location: Option<String>,
    body: Vec<u8>,
}

impl Reply {
    fn error_code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("json body")
    }
}

async fn send(app: &Router, req: wire::Request, token: Option<&str>) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    let body = match req.body {
        Some(json) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        None => Body::empty(),
    };
    let res = app
        .clone()
        .oneshot(b.body(body).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let location = res
        .headers()
        .get("location")
        .map(|v| v.to_str().expect("ascii").to_owned());
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply {
        status,
        location,
        body,
    }
}

fn authorize_req(account: &str, redirect: &str, org: Option<&str>) -> wire::Request {
    wire::authorize_account_o_auth_request(
        account,
        "authz-key-1",
        None,
        org,
        &wire::AccountOAuthAuthorizeRequest {
            redirect_uri: redirect.to_owned(),
            state: CLIENT_STATE.to_owned(),
        },
    )
}

/// Starts an authorization as the personal user; returns the provider URL and the purpose.
async fn start(app: &Router, account: &str) -> (String, String) {
    let r = send(
        app,
        authorize_req(account, CLIENT_REDIRECT, None),
        Some(&token(U_PERSONAL)),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let v = r.json();
    assert_eq!(v["expires_in"], 600);
    (
        v["authorization_url"].as_str().expect("url").to_owned(),
        v["purpose"].as_str().expect("purpose").to_owned(),
    )
}

async fn callback(
    app: &Router,
    provider_url: &str,
    code: Option<&str>,
    error: Option<&str>,
    error_description: Option<&str>,
) -> Reply {
    let q = query(provider_url);
    send(
        app,
        wire::account_o_auth_callback_request(
            &q["state"],
            code,
            None,
            error,
            error_description,
            None,
        ),
        None,
    )
    .await
}

/// The client's redirect URI parameters of a 302 to it.
fn returned(r: &Reply) -> HashMap<String, String> {
    assert_eq!(r.status, 302, "{}", String::from_utf8_lossy(&r.body));
    let location = r.location.as_deref().expect("Location");
    assert!(
        location.starts_with(&format!("{CLIENT_REDIRECT}?")),
        "{location}"
    );
    for leak in [ACCESS, REFRESH, "code-", "outlook.com", "Outlook.com"] {
        assert!(!location.contains(leak), "{leak} in {location}");
    }
    query(location)
}

async fn connect_oauth_account(app: &Router, key: &str, email: &str) -> String {
    let r = send(
        app,
        wire::connect_account_request(
            key,
            None,
            None,
            &wire::ConnectAccountRequest {
                provider_preset: "outlook_com".to_owned(),
                protocol: wire::MailProtocol::Imap,
                kind: None,
                email: email.to_owned(),
                auth_method: wire::CredentialMethod::Oauth2,
                secret: None,
                servers: None,
            },
        ),
        Some(&token(U_PERSONAL)),
    )
    .await;
    assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
    let v = r.json();
    assert_eq!(v["next"], "oauth_authorization");
    assert_eq!(v["account"]["connection_state"], "auth_required");
    v["account"]["account_id"].as_str().expect("id").to_owned()
}

/// The account's vault row as `auth_method/refresh_status`, or `none` (read as the owner).
async fn vault_row(f: &ApiFixture, account: &str) -> String {
    for (method, status) in [
        ("oauth2", "ok"),
        ("oauth2", "revoked"),
        ("oauth2", "refreshing"),
        ("oauth2", "failed"),
    ] {
        if f.count(&format!(
            "SELECT count(*) FROM provider_secrets WHERE mailbox_account_id = '{account}'
                AND auth_method = '{method}' AND refresh_status = '{status}'"
        ))
        .await
            == 1
        {
            return format!("{method}/{status}");
        }
    }
    let any = f
        .count(&format!(
            "SELECT count(*) FROM provider_secrets WHERE mailbox_account_id = '{account}'"
        ))
        .await;
    if any == 0 {
        "none".to_owned()
    } else {
        format!("other({any})")
    }
}

async fn state_is(f: &ApiFixture, account: &str, state: &str) -> bool {
    f.count(&format!(
        "SELECT count(*) FROM mailbox_accounts WHERE id = '{account}' AND connection_state = '{state}'"
    ))
    .await
        == 1
}

/// The account's `account.sync_state_changed` webhook events (P14.13 outbox), as `data` JSON text.
async fn state_events(f: &ApiFixture, account: &str) -> Vec<String> {
    f.texts(&format!(
        "SELECT data::text FROM webhook_events
          WHERE event_type = 'account.sync_state_changed' AND mailbox_account_id = '{account}' ORDER BY sequence"
    ))
    .await
}

async fn audits(f: &ApiFixture, outcome: &str, account: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM audit_events
          WHERE action = 'mailbox.oauth' AND outcome = '{outcome}' AND target_ref = 'mailbox_account:{account}'"
    ))
    .await
}

// ── the flow ───────────────────────────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn mailbox_oauth_connect_and_reconnect_end_to_end() {
    let f = ApiFixture::start().await.expect("fixture");
    let provider = MockProvider::start().await;
    let app = router(
        f.service.clone().with_mailbox_oauth(provider.config()),
        InstanceConfig::default(),
    );
    let account = connect_oauth_account(&app, "oauth-connect-1", MAILBOX).await;
    // An agent replays the organization's events (`events:read`): without a reader no webhook event is written
    // (P14.22).
    f.exec(&format!(
        "INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes)
         SELECT uuidv7(), m.organization_id, 'user', m.id, 'replay-agent', '{{events:read}}'
           FROM mailbox_accounts a JOIN memberships m ON m.organization_id = a.organization_id
          WHERE a.id = '{account}' ORDER BY m.created_at LIMIT 1"
    ))
    .await;

    // ── authorize: refusals change nothing and never return a URL ──
    let me = token(U_PERSONAL);
    let r = send(
        &app,
        authorize_req(&account, "https://evil.test/cb", None),
        Some(&me),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    let r = send(&app, authorize_req(&account, CLIENT_REDIRECT, None), None).await;
    assert_eq!((r.status, r.error_code().as_str()), (401, "unauthorized"));
    // Another tenant's member: the account does not exist for them.
    let r = send(
        &app,
        authorize_req(&account, CLIENT_REDIRECT, Some(ORG_B)),
        Some(&token(U_OWNER_B)),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
    // A read-only grantee: 403; the manager of a preset without OAuth: 400.
    let r = send(
        &app,
        authorize_req(ACCT_A, CLIENT_REDIRECT, Some(ORG_A)),
        Some(&token(U_READER_A)),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (403, "scope_required"));
    let r = send(
        &app,
        authorize_req(ACCT_A, CLIENT_REDIRECT, Some(ORG_A)),
        Some(&token(U_OWNER_A)),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    let r = send(
        &app,
        authorize_req(ACCT_UNKNOWN, CLIENT_REDIRECT, None),
        Some(&me),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));

    // ── connect: the URL carries the backend's own PKCE S256, state, nonce and exact callback ──
    let (url, purpose) = start(&app, &account).await;
    assert_eq!(purpose, "connect");
    assert!(
        url.starts_with(&format!("{}/authorize?", provider.issuer)),
        "{url}"
    );
    let q = query(&url);
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["client_id"], CLIENT_ID);
    assert_eq!(q["redirect_uri"], BACKEND_CALLBACK);
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["prompt"], "select_account");
    assert!(q["scope"].contains("IMAP.AccessAsUser.All") && q["scope"].contains("offline_access"));
    assert!(q["state"].len() >= 32 && q["nonce"].len() >= 32 && q["state"] != CLIENT_STATE);
    assert!(!q.contains_key("login_hint"));
    assert!(state_is(&f, &account, "auth_required").await);
    assert_eq!(vault_row(&f, &account).await, "none");

    // An unknown state has no client to return to: typed 400.
    let r = send(
        &app,
        wire::account_o_auth_callback_request("forged-state", Some("c"), None, None, None, None),
        None,
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));

    // The user declines: back to the client with the stable code; the authorization is used up.
    let r = callback(&app, &url, None, Some("access_denied"), None).await;
    let back = returned(&r);
    assert_eq!(back["error"], "oauth_access_denied");
    assert_eq!(back["state"], CLIENT_STATE);
    assert_eq!(back["account_id"], account);
    assert!(!back.contains_key("result"));
    let r = callback(&app, &url, Some("code-late"), None, None).await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    assert_eq!(vault_row(&f, &account).await, "none");
    assert_eq!(audits(&f, "failed", &account).await, 1);

    // Admin consent required (token endpoint, Microsoft AADSTS90094): a stable code, nothing stored.
    let (url, _) = start(&app, &account).await;
    provider.answer(
        &url,
        "code-consent",
        "400 Bad Request",
        r#"{"error":"invalid_grant","error_description":"AADSTS90094: admin","error_codes":[90094]}"#
            .to_owned(),
    );
    let back = returned(&callback(&app, &url, Some("code-consent"), None, None).await);
    assert_eq!(back["error"], "oauth_admin_consent_required");
    assert_eq!(vault_row(&f, &account).await, "none");

    // The user signs in another mailbox: refused, nothing stored.
    let (url, _) = start(&app, &account).await;
    provider.approve(&url, "code-other", "other@outlook.com");
    let back = returned(&callback(&app, &url, Some("code-other"), None, None).await);
    assert_eq!(back["error"], "oauth_mailbox_mismatch");
    assert_eq!(vault_row(&f, &account).await, "none");
    assert!(state_is(&f, &account, "auth_required").await);
    // P14.13: no state change, no webhook event.
    assert_eq!(state_events(&f, &account).await, Vec::<String>::new());

    // The right mailbox (any case): token set sealed into the vault, account pending.
    let (url, _) = start(&app, &account).await;
    provider.approve(&url, "code-good", "someone@OUTLOOK.com");
    let before = provider.requests().len();
    let back = returned(&callback(&app, &url, Some("code-good"), None, None).await);
    assert_eq!(back["result"], "authorized");
    assert_eq!(back["state"], CLIENT_STATE);
    assert_eq!(back["account_id"], account);
    assert!(!back.contains_key("error"));
    assert_eq!(vault_row(&f, &account).await, "oauth2/ok");
    assert!(state_is(&f, &account, "pending").await);
    assert_eq!(audits(&f, "succeeded", &account).await, 1);
    // P14.13: the move to pending is the account's `account.sync_state_changed` event (metadata only).
    assert_eq!(
        state_events(&f, &account).await,
        vec![r#"{"state": "pending"}"#]
    );
    // The code was redeemed with client authentication, the exact callback and the PKCE verifier; JWKS fetched.
    let seen = provider.requests();
    let token_call = seen[before..]
        .iter()
        .find(|(m, p, _, _)| m == "POST" && p == "/token")
        .expect("token request");
    let basic = token_call.2.as_deref().expect("client authentication");
    assert!(basic.starts_with("Basic "), "{basic}");
    let tf = form(&token_call.3);
    assert_eq!(tf["grant_type"], "authorization_code");
    assert_eq!(tf["code"], "code-good");
    assert_eq!(tf["redirect_uri"], BACKEND_CALLBACK);
    assert!(!tf["code_verifier"].is_empty());
    assert!(
        seen[before..]
            .iter()
            .any(|(m, p, _, _)| m == "GET" && p == "/jwks")
    );
    // A replayed callback is refused; tokens, code and address are nowhere in plaintext.
    let r = callback(&app, &url, Some("code-good"), None, None).await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    let hits = f
        .canary_hits(&[ACCESS, REFRESH, "code-good", MAILBOX, "someone@outlook.com"])
        .await;
    assert!(hits.is_empty(), "plaintext found: {hits:?}");

    // A usable grant: nothing to authorize.
    let r = send(
        &app,
        authorize_req(&account, CLIENT_REDIRECT, None),
        Some(&me),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (409, "conflict"));

    // P20.13d (ADR-0033): the mail server refuses the usable grant, so the account needs a new sign-in: a reconnect.
    f.exec(&format!(
        "UPDATE mailbox_accounts SET connection_state = 'auth_required' WHERE id = '{account}'"
    ))
    .await;
    let (_, purpose) = start(&app, &account).await;
    assert_eq!(purpose, "reconnect");
    for state in ["connected", "degraded"] {
        f.exec(&format!(
            "UPDATE mailbox_accounts SET connection_state = '{state}' WHERE id = '{account}'"
        ))
        .await;
        let r = send(
            &app,
            authorize_req(&account, CLIENT_REDIRECT, None),
            Some(&me),
        )
        .await;
        assert_eq!((r.status, r.error_code().as_str()), (409, "conflict"));
    }

    // ── reconnect after the grant died (refresh_status = revoked) ──
    f.exec(&format!(
        "UPDATE provider_secrets SET refresh_status = 'revoked' WHERE mailbox_account_id = '{account}';
         UPDATE mailbox_accounts SET connection_state = 'auth_required' WHERE id = '{account}';"
    ))
    .await;
    let (url, purpose) = start(&app, &account).await;
    assert_eq!(purpose, "reconnect");
    let q = query(&url);
    assert_eq!(q["login_hint"], "someone@outlook.com");
    assert!(!q.contains_key("prompt"));
    // Another mailbox on reconnect: refused, the dead credential stays as it was.
    provider.approve(&url, "code-re-other", "intruder@outlook.com");
    let back = returned(&callback(&app, &url, Some("code-re-other"), None, None).await);
    assert_eq!(back["error"], "oauth_mailbox_mismatch");
    assert_eq!(vault_row(&f, &account).await, "oauth2/revoked");
    // The same mailbox: replaced, usable again.
    let (url, _) = start(&app, &account).await;
    provider.approve(&url, "code-re-good", MAILBOX);
    let back = returned(&callback(&app, &url, Some("code-re-good"), None, None).await);
    assert_eq!(back["result"], "authorized");
    assert_eq!(vault_row(&f, &account).await, "oauth2/ok");
    assert!(state_is(&f, &account, "pending").await);
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM provider_secrets WHERE mailbox_account_id = '{account}'"
        ))
        .await,
        1
    );
    assert_eq!(audits(&f, "succeeded", &account).await, 2);
    assert_eq!(state_events(&f, &account).await.len(), 2);
    // P20.13: the user's clients hear of both moves to pending too.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM change_log WHERE kind = 'account.updated' AND entity_id = '{account}'
                AND safe_payload = '{{\"connection_state\": \"pending\"}}'"
        ))
        .await,
        2
    );

    // ── an instance without mailbox OAuth configured: 503, nothing started ──
    let bare = router(f.service.clone(), InstanceConfig::default());
    let other = connect_oauth_account(&bare, "oauth-connect-2", "second@outlook.com").await;
    let r = send(
        &bare,
        authorize_req(&other, CLIENT_REDIRECT, None),
        Some(&me),
    )
    .await;
    assert_eq!(
        (r.status, r.error_code().as_str()),
        (503, "provider_unavailable")
    );
}
