// SPDX-License-Identifier: AGPL-3.0-only
//! P6.11 acceptance: product sign-in end to end against a mock identity provider, over the real router, service
//! layer and PostgreSQL.
//!
//! Expected behaviour comes from docs/security/threat-model.md "Product login implementation",
//! .claude/rules/credentials.md (system browser, PKCE S256, state + nonce, exact redirect URIs, issuer/audience
//! validation, short-lived access tokens, rotating refresh) and docs/api/rest.md "Product sign-in":
//!
//! * `GET /v1/auth/authorize` refuses a bad client request with the typed 400 (no redirect), otherwise answers 302
//!   to the identity provider with the backend's own PKCE S256, state and nonce;
//! * the callback redeems the code at the provider's token endpoint and reads its JWKS, both over HTTPS with a
//!   verified certificate, verifies the ID token and answers 302 to the client's redirect URI with a one-time
//!   code and the client's own state; a refused or invalid login answers there with `error` and creates nothing;
//!   a callback is accepted once;
//! * `POST /v1/auth/token` redeems the code once (PKCE verifier, exact redirect URI) for a working session and
//!   rotates refresh tokens; a rotated refresh token presented again ends the session.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use http_body_util::BodyExt;
use ring::signature::{Ed25519KeyPair, KeyPair};
use rustls::ServerConfig;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::{ACCT_A, ApiFixture, ORG_A, U_OWNER_A};
use service::signin::{ClientSecret, HttpsIdentityProvider, SignInConfig};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_rustls::TlsAcceptor;
use tower::ServiceExt;

const CLIENT_ID: &str = "towhom-backend";
const CLIENT_SECRET: &str = "s3cret:with/odd chars";
const BACKEND_CALLBACK: &str = "https://api.towhom.test/v1/auth/callback";
const CLIENT_REDIRECT: &str = "https://app.towhom.test/auth/callback";
const CLIENT_STATE: &str = "client-state-0123456789";
const VERIFIER: &str = "client-verifier-0123456789-0123456789-0123456789";

// ── mock identity provider ─────────────────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct IdpState {
    /// code → (PKCE challenge the backend sent, ID token to return).
    codes: HashMap<String, (String, String)>,
    /// (method, path, Authorization header, body) of every request.
    requests: Vec<(String, String, Option<String>, String)>,
}

struct MockIdp {
    issuer: String,
    key: Ed25519KeyPair,
    cert: CertificateDer<'static>,
    state: Arc<Mutex<IdpState>>,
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

impl MockIdp {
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
        let state = Arc::new(Mutex::new(IdpState::default()));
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
                                    Some((challenge, id_token))
                                        if auth::pkce::verify_s256(
                                            f.get("code_verifier").map_or("", String::as_str),
                                            &challenge,
                                        ) =>
                                    {
                                        (
                                            "200 OK",
                                            format!(
                                                r#"{{"access_token":"idp-at","token_type":"Bearer","id_token":"{id_token}"}}"#
                                            ),
                                        )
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
        MockIdp {
            issuer: format!("https://127.0.0.1:{port}"),
            key,
            cert,
            state,
        }
    }

    fn transport(&self) -> HttpsIdentityProvider {
        HttpsIdentityProvider::new(
            &format!("{}/token", self.issuer),
            &format!("{}/jwks", self.issuer),
            CLIENT_ID,
            Some(ClientSecret::new(CLIENT_SECRET.to_owned())),
        )
        .expect("https")
        .with_only_roots(vec![self.cert.clone()])
    }

    fn config(&self, iss_supported: bool) -> SignInConfig {
        SignInConfig {
            provider: auth::oidc::OidcProvider::new(
                &self.issuer,
                CLIENT_ID,
                &format!("{}/authorize", self.issuer),
                BACKEND_CALLBACK,
                iss_supported,
            )
            .expect("provider"),
            client_redirect_uris: auth::session::RedirectUris(vec![CLIENT_REDIRECT.to_owned()]),
            policy: auth::session::SessionPolicy::default(),
            defaults: auth::session::NewAccountDefaults {
                locale: "en".to_owned(),
                organization_name: "Personal".to_owned(),
                data_region: "eu".to_owned(),
            },
            new_users: auth::session::NewUsers::Open,
        }
    }

    /// An ID token for `subject` with `claims` merged over the valid defaults; `null` leaves a claim out.
    fn id_token(&self, nonce: &str, subject: &str, extra: &[(&str, serde_json::Value)]) -> String {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_secs() as i64;
        let mut claims = serde_json::json!({
            "iss": self.issuer, "sub": subject, "aud": CLIENT_ID, "exp": now + 300, "iat": now,
            "auth_time": now, "nonce": nonce,
        });
        for (k, v) in extra {
            if v.is_null() {
                claims.as_object_mut().expect("claims").remove(*k);
            } else {
                claims[*k] = v.clone();
            }
        }
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","kid":"k1","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signing_input = format!("{header}.{payload}");
        let sig = URL_SAFE_NO_PAD.encode(self.key.sign(signing_input.as_bytes()).as_ref());
        format!("{signing_input}.{sig}")
    }

    /// The user "logs in" at the provider: `code` will be redeemable once with the backend's verifier.
    fn approve(&self, idp_url: &str, code: &str, id_token: String) {
        let q = query(idp_url);
        self.state
            .lock()
            .expect("lock")
            .codes
            .insert(code.to_owned(), (q["code_challenge"].clone(), id_token));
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

fn challenge() -> String {
    auth::pkce::challenge_s256(VERIFIER)
}

fn authorize(redirect: &str, challenge: &str, method: &str) -> wire::Request {
    wire::authorize_sign_in_request(
        "code",
        redirect,
        challenge,
        method,
        CLIENT_STATE,
        "device-1",
        "web",
        None,
        None,
        None,
    )
}

async fn start_login(app: &Router) -> String {
    let r = send(app, authorize(CLIENT_REDIRECT, &challenge(), "S256"), None).await;
    assert_eq!(r.status, 302, "{}", String::from_utf8_lossy(&r.body));
    r.location.expect("Location")
}

async fn callback(
    app: &Router,
    idp_url: &str,
    code: Option<&str>,
    iss: Option<&str>,
    error: Option<&str>,
) -> Reply {
    let q = query(idp_url);
    send(
        app,
        wire::sign_in_callback_request(&q["state"], code, iss, error, None),
        None,
    )
    .await
}

/// A fresh `Idempotency-Key` per call, as the client sends (`tokenEndpoint.ts`).
fn fresh_key() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    format!(
        "tok-{}",
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

fn code_grant(code: &str, verifier: &str, redirect: &str) -> wire::Request {
    code_grant_with_key(&fresh_key(), code, verifier, redirect)
}

fn code_grant_with_key(key: &str, code: &str, verifier: &str, redirect: &str) -> wire::Request {
    wire::request_token_request(
        key,
        None,
        &wire::TokenRequest {
            grant_type: wire::TokenGrantType::AuthorizationCode,
            code: Some(code.to_owned()),
            code_verifier: Some(verifier.to_owned()),
            redirect_uri: Some(redirect.to_owned()),
            refresh_token: None,
        },
    )
}

fn refresh_grant(refresh: &str) -> wire::Request {
    refresh_grant_with_key(&fresh_key(), refresh)
}

fn refresh_grant_with_key(key: &str, refresh: &str) -> wire::Request {
    wire::request_token_request(
        key,
        None,
        &wire::TokenRequest {
            grant_type: wire::TokenGrantType::RefreshToken,
            code: None,
            code_verifier: None,
            redirect_uri: None,
            refresh_token: Some(refresh.to_owned()),
        },
    )
}

fn tokens(r: &Reply) -> wire::TokenResponse {
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    wire::request_token_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("token response")
}

/// Builds an ID token for a login's nonce.
type MakeToken = dyn Fn(&MockIdp, &str) -> String;

// ── tests ──────────────────────────────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn sign_in_end_to_end_with_a_mock_identity_provider() {
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    let service = f
        .service
        .clone()
        .with_sign_in(idp.config(true), Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    let users_before = f.count("SELECT count(*) FROM users").await;

    // 1. authorize → 302 to the identity provider with the backend's own PKCE S256, state and nonce.
    let idp_url = start_login(&app).await;
    assert!(
        idp_url.starts_with(&format!("{}/authorize?", idp.issuer)),
        "{idp_url}"
    );
    let q = query(&idp_url);
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["client_id"], CLIENT_ID);
    assert_eq!(q["redirect_uri"], BACKEND_CALLBACK);
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["scope"], "openid");
    assert_ne!(
        q["code_challenge"],
        challenge(),
        "the backend's PKCE is its own"
    );
    assert_ne!(q["state"], CLIENT_STATE, "the backend's state is its own");
    assert!(q["nonce"].len() >= 43 && q["state"].len() >= 43);

    // 2. the user logs in; the callback → 302 to the client's exact redirect URI with code + the client's state.
    idp.approve(
        &idp_url,
        "idp-code-1",
        idp.id_token(&q["nonce"], "alice", &[]),
    );
    let cb = callback(&app, &idp_url, Some("idp-code-1"), Some(&idp.issuer), None).await;
    assert_eq!(cb.status, 302, "{}", String::from_utf8_lossy(&cb.body));
    let back = cb.location.expect("Location");
    assert!(back.starts_with(&format!("{CLIENT_REDIRECT}?")), "{back}");
    let bq = query(&back);
    assert_eq!(bq["state"], CLIENT_STATE);
    assert!(bq["code"].starts_with("twc_"));
    assert!(!bq.contains_key("error"));
    assert_eq!(
        f.count("SELECT count(*) FROM users").await,
        users_before + 1
    );

    // The backend redeemed the provider's code over HTTPS with its verifier and client authentication, and read
    // the JWKS.
    let reqs = idp.requests();
    let token_req = reqs
        .iter()
        .find(|r| r.0 == "POST" && r.1 == "/token")
        .expect("token request");
    let tf = form(&token_req.3);
    assert_eq!(tf["grant_type"], "authorization_code");
    assert_eq!(tf["redirect_uri"], BACKEND_CALLBACK);
    assert_eq!(tf["code"], "idp-code-1");
    let basic = token_req.2.clone().expect("client authentication");
    let pair = String::from_utf8(
        STANDARD
            .decode(basic.trim_start_matches("Basic "))
            .expect("b64"),
    )
    .expect("utf-8");
    let (id, secret) = pair.split_once(':').expect("id:secret");
    assert_eq!(
        (decode(id), decode(secret)),
        (CLIENT_ID.to_owned(), CLIENT_SECRET.to_owned())
    );
    assert!(reqs.iter().any(|r| r.0 == "GET" && r.1 == "/jwks"));

    // The callback is single use.
    let again = callback(&app, &idp_url, Some("idp-code-1"), Some(&idp.issuer), None).await;
    assert_eq!(
        (again.status, again.error_code().as_str()),
        (400, "bad_request")
    );
    assert!(again.location.is_none());

    // 3. token: the code with the client's verifier and exact redirect URI opens a working session.
    let first = tokens(
        &send(
            &app,
            code_grant(&bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    assert_eq!(first.token_type, wire::TokenType::Bearer);
    assert!(first.access_token.starts_with("twa_") && first.refresh_token.starts_with("twr_"));
    assert!(
        (1..=600).contains(&first.expires_in),
        "{}",
        first.expires_in
    );
    assert!(first.refresh_expires_in > first.expires_in);
    let me = send(
        &app,
        wire::get_me_request(None, None),
        Some(&first.access_token),
    )
    .await;
    assert_eq!(me.status, 200, "{}", String::from_utf8_lossy(&me.body));

    // A second redemption of the code is refused (and revokes the session it created).
    let reuse = send(
        &app,
        code_grant(&bq["code"], VERIFIER, CLIENT_REDIRECT),
        None,
    )
    .await;
    assert_eq!(
        (reuse.status, reuse.error_code().as_str()),
        (400, "bad_request")
    );
    let revoked = send(
        &app,
        wire::get_me_request(None, None),
        Some(&first.access_token),
    )
    .await;
    assert_eq!(revoked.status, 401, "code reuse revokes the session");

    // 4. A second login by the same identity reuses the user; refresh rotates; reuse ends the session.
    let idp_url = start_login(&app).await;
    let q = query(&idp_url);
    idp.approve(
        &idp_url,
        "idp-code-2",
        idp.id_token(&q["nonce"], "alice", &[]),
    );
    let cb = callback(&app, &idp_url, Some("idp-code-2"), Some(&idp.issuer), None).await;
    let bq = query(&cb.location.expect("Location"));
    assert_eq!(
        f.count("SELECT count(*) FROM users").await,
        users_before + 1
    );
    let a = tokens(
        &send(
            &app,
            code_grant(&bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    let b = tokens(&send(&app, refresh_grant(&a.refresh_token), None).await);
    assert_ne!(a.refresh_token, b.refresh_token);
    let old = send(
        &app,
        wire::get_me_request(None, None),
        Some(&a.access_token),
    )
    .await;
    assert_eq!(old.status, 401, "the rotated pair's access token dies");
    let new = send(
        &app,
        wire::get_me_request(None, None),
        Some(&b.access_token),
    )
    .await;
    assert_eq!(new.status, 200);
    let replay = send(&app, refresh_grant(&a.refresh_token), None).await;
    assert_eq!(
        (replay.status, replay.error_code().as_str()),
        (401, "unauthorized")
    );
    let after = send(
        &app,
        wire::get_me_request(None, None),
        Some(&b.access_token),
    )
    .await;
    assert_eq!(after.status, 401, "refresh reuse revokes the whole session");
    let dead = send(&app, refresh_grant(&b.refresh_token), None).await;
    assert_eq!(dead.status, 401);
}

/// P6 review r1: a token request retried with the same `Idempotency-Key` after the client lost a committed answer
/// is a retry (a fresh pair in the same session), not reuse that revokes the session. The same token under another
/// key — what a thief or a second, unserialized refresh sends — is still reuse.
/// P6 review r2: the retry may be a duplicate of a request whose first answer arrived, so the first answer's pair
/// stays valid until the client uses one of the pairs (that refresh kills the others); a duplicate that arrives
/// after the client moved on is refused without revoking the session.
#[tokio::test(flavor = "multi_thread")]
async fn a_token_request_retried_with_the_same_key_is_not_reuse() {
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    let service = f
        .service
        .clone()
        .with_sign_in(idp.config(true), Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    let me = |token: String| {
        let app = app.clone();
        async move {
            send(&app, wire::get_me_request(None, None), Some(&token))
                .await
                .status
        }
    };

    let idp_url = start_login(&app).await;
    let q = query(&idp_url);
    idp.approve(
        &idp_url,
        "idp-code-r",
        idp.id_token(&q["nonce"], "rita", &[]),
    );
    let cb = callback(&app, &idp_url, Some("idp-code-r"), Some(&idp.issuer), None).await;
    let bq = query(&cb.location.expect("Location"));

    // Code redemption: the first answer is lost; the retry with the same key and payload gets a working pair.
    let lost = tokens(
        &send(
            &app,
            code_grant_with_key("redeem-1", &bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    let got = tokens(
        &send(
            &app,
            code_grant_with_key("redeem-1", &bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    assert_ne!(got.refresh_token, lost.refresh_token);
    assert_eq!(
        me(got.access_token.clone()).await,
        200,
        "the retry's pair works"
    );
    assert_eq!(
        me(lost.access_token.clone()).await,
        200,
        "the first answer's pair stays valid (it may have arrived)"
    );
    // A retry must still carry the verifier: the same key with a wrong one is reuse.
    let forged = send(
        &app,
        code_grant_with_key(
            "redeem-1",
            &bq["code"],
            "wrong-verifier-0123456789-0123456789-01234",
            CLIENT_REDIRECT,
        ),
        None,
    )
    .await;
    assert_eq!(forged.status, 400);
    assert_eq!(
        me(got.access_token.clone()).await,
        401,
        "code reuse revokes the session"
    );

    // A fresh session for the refresh leg.
    let idp_url = start_login(&app).await;
    let q = query(&idp_url);
    idp.approve(
        &idp_url,
        "idp-code-s",
        idp.id_token(&q["nonce"], "rita", &[]),
    );
    let cb = callback(&app, &idp_url, Some("idp-code-s"), Some(&idp.issuer), None).await;
    let bq = query(&cb.location.expect("Location"));
    let a = tokens(
        &send(
            &app,
            code_grant(&bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );

    // Refresh: the rotation commits but the answer is lost; the retry with the same key and token gets a pair.
    let lost = tokens(
        &send(
            &app,
            refresh_grant_with_key("refresh-1", &a.refresh_token),
            None,
        )
        .await,
    );
    let retried = send(
        &app,
        refresh_grant_with_key("refresh-1", &a.refresh_token),
        None,
    )
    .await;
    let b = tokens(&retried);
    assert_ne!(b.refresh_token, lost.refresh_token);
    assert_eq!(
        me(b.access_token.clone()).await,
        200,
        "the session survives the retry"
    );
    assert_eq!(
        me(lost.access_token.clone()).await,
        200,
        "the first answer's pair stays valid (it may have arrived)"
    );
    let c = tokens(&send(&app, refresh_grant(&b.refresh_token), None).await);
    assert_eq!(me(c.access_token.clone()).await, 200);
    assert_eq!(
        me(lost.access_token.clone()).await,
        401,
        "using one pair ends its unused sibling"
    );

    // Once a pair was used, the same key is a late duplicate: refused, the session lives on.
    let late = send(
        &app,
        refresh_grant_with_key("refresh-1", &a.refresh_token),
        None,
    )
    .await;
    assert_eq!(
        (late.status, late.error_code().as_str()),
        (401, "unauthorized")
    );
    assert_eq!(
        me(c.access_token.clone()).await,
        200,
        "a late duplicate within the window does not revoke the session"
    );

    // The same rotated token under another key is reuse at once.
    let idp_url = start_login(&app).await;
    let q = query(&idp_url);
    idp.approve(
        &idp_url,
        "idp-code-t",
        idp.id_token(&q["nonce"], "rita", &[]),
    );
    let cb = callback(&app, &idp_url, Some("idp-code-t"), Some(&idp.issuer), None).await;
    let bq = query(&cb.location.expect("Location"));
    let a = tokens(
        &send(
            &app,
            code_grant(&bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    let b = tokens(
        &send(
            &app,
            refresh_grant_with_key("refresh-2", &a.refresh_token),
            None,
        )
        .await,
    );
    let thief = send(
        &app,
        refresh_grant_with_key("other-key", &a.refresh_token),
        None,
    )
    .await;
    assert_eq!(thief.status, 401);
    assert_eq!(me(b.access_token.clone()).await, 401);

    // P20.02: a session the user ended answers its own refresh token `session_revoked` (401), not `unauthorized`.
    let idp_url = start_login(&app).await;
    let q = query(&idp_url);
    idp.approve(
        &idp_url,
        "idp-code-u",
        idp.id_token(&q["nonce"], "rita", &[]),
    );
    let cb = callback(&app, &idp_url, Some("idp-code-u"), Some(&idp.issuer), None).await;
    let bq = query(&cb.location.expect("Location"));
    let a = tokens(
        &send(
            &app,
            code_grant(&bq["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    let ended = send(
        &app,
        wire::revoke_session_request("current", &fresh_key(), None, None),
        Some(&a.access_token),
    )
    .await;
    assert_eq!(ended.status, 200);
    let refused = send(&app, refresh_grant(&a.refresh_token), None).await;
    assert_eq!(
        (refused.status, refused.error_code().as_str()),
        (401, "session_revoked")
    );
    let resource = send(
        &app,
        wire::get_me_request(None, None),
        Some(&a.access_token),
    )
    .await;
    assert_eq!(
        (resource.status, resource.error_code().as_str()),
        (401, "unauthorized"),
        "only the token endpoint tells"
    );

    // No key text is stored, only its hash.
    let stored = f
        .count(
            "SELECT count(*) FROM auth_tokens WHERE rotation_key_hash = sha256('refresh-1'::bytea)",
        )
        .await;
    assert_eq!(stored, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_requests_and_refused_logins_create_nothing() {
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    let service = f
        .service
        .clone()
        .with_sign_in(idp.config(true), Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    let users_before = f.count("SELECT count(*) FROM users").await;

    // authorize: refused before the identity provider, typed 400, never a redirect.
    for (req, why) in [
        (
            authorize("https://evil.example/cb", &challenge(), "S256"),
            "unregistered redirect",
        ),
        (
            authorize(&format!("{CLIENT_REDIRECT}/x"), &challenge(), "S256"),
            "not exact",
        ),
        (authorize(CLIENT_REDIRECT, VERIFIER, "plain"), "plain PKCE"),
        (
            authorize(CLIENT_REDIRECT, "short", "S256"),
            "malformed challenge",
        ),
        (
            wire::authorize_sign_in_request(
                "token",
                CLIENT_REDIRECT,
                &challenge(),
                "S256",
                CLIENT_STATE,
                "d",
                "web",
                None,
                None,
                None,
            ),
            "implicit flow",
        ),
        (
            wire::authorize_sign_in_request(
                "code",
                CLIENT_REDIRECT,
                &challenge(),
                "S256",
                CLIENT_STATE,
                "d",
                "amiga",
                None,
                None,
                None,
            ),
            "unknown platform",
        ),
    ] {
        let r = send(&app, req, None).await;
        assert_eq!(
            (r.status, r.error_code().as_str()),
            (400, "bad_request"),
            "{why}"
        );
        assert!(r.location.is_none(), "{why}");
    }
    // An unknown state at the callback.
    let r = send(
        &app,
        wire::sign_in_callback_request("forged", Some("c"), Some(&idp.issuer), None, None),
        None,
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));

    let refused = |r: Reply| {
        assert_eq!(r.status, 302, "{}", String::from_utf8_lossy(&r.body));
        let q = query(&r.location.expect("Location"));
        assert_eq!(q["state"], CLIENT_STATE);
        assert!(!q.contains_key("code"));
        q["error"].clone()
    };

    // The provider refused the login.
    let url = start_login(&app).await;
    let r = callback(&app, &url, None, Some(&idp.issuer), Some("access_denied")).await;
    assert_eq!(refused(r), "access_denied");

    // Mix-up: another issuer in the RFC 9207 `iss` (and a missing one, which the provider advertises).
    for iss in [Some("https://other.example"), None] {
        let url = start_login(&app).await;
        let q = query(&url);
        idp.approve(&url, "c-iss", idp.id_token(&q["nonce"], "mallory", &[]));
        let r = callback(&app, &url, Some("c-iss"), iss, None).await;
        assert_eq!(refused(r), "server_error", "{iss:?}");
    }

    // ID tokens that must not sign anybody in.
    let cases: Vec<(&str, Box<MakeToken>)> = vec![
        (
            "other nonce",
            Box::new(|i, _| i.id_token("not-the-nonce", "mallory", &[])),
        ),
        (
            "other audience",
            Box::new(|i, n| {
                i.id_token(n, "mallory", &[("aud", serde_json::json!("someone-else"))])
            }),
        ),
        (
            "other issuer",
            Box::new(|i, n| {
                i.id_token(
                    n,
                    "mallory",
                    &[("iss", serde_json::json!("https://x.example"))],
                )
            }),
        ),
        (
            "expired",
            Box::new(|i, n| i.id_token(n, "mallory", &[("exp", serde_json::json!(1_000_000))])),
        ),
        (
            "bad signature",
            Box::new(|i, n| {
                let t = i.id_token(n, "mallory", &[]);
                let (head, _) = t.rsplit_once('.').expect("jws");
                format!("{head}.{}", URL_SAFE_NO_PAD.encode([7u8; 64]))
            }),
        ),
    ];
    for (why, token) in cases {
        let url = start_login(&app).await;
        let q = query(&url);
        idp.approve(&url, "c-bad", token(&idp, &q["nonce"]));
        let r = callback(&app, &url, Some("c-bad"), Some(&idp.issuer), None).await;
        assert_eq!(refused(r), "server_error", "{why}");
    }

    // The provider's token endpoint refuses (unknown code).
    let url = start_login(&app).await;
    let r = callback(&app, &url, Some("never-issued"), Some(&idp.issuer), None).await;
    assert_eq!(refused(r), "server_error");
    assert_eq!(f.count("SELECT count(*) FROM users").await, users_before);

    // token: missing parameters, a wrong verifier (burns the code) and a wrong redirect URI.
    let url = start_login(&app).await;
    let q = query(&url);
    idp.approve(&url, "c-ok", idp.id_token(&q["nonce"], "bob", &[]));
    let cb = callback(&app, &url, Some("c-ok"), Some(&idp.issuer), None).await;
    let code = query(&cb.location.expect("Location"))["code"].clone();
    let other_verifier = "x".repeat(43);
    let wrong = send(
        &app,
        code_grant(&code, &other_verifier, CLIENT_REDIRECT),
        None,
    )
    .await;
    assert_eq!(
        (wrong.status, wrong.error_code().as_str()),
        (400, "bad_request")
    );
    let burnt = send(&app, code_grant(&code, VERIFIER, CLIENT_REDIRECT), None).await;
    assert_eq!(burnt.status, 400, "a wrong verifier burns the code");
    let missing = send(
        &app,
        wire::request_token_request(
            "k",
            None,
            &wire::TokenRequest {
                grant_type: wire::TokenGrantType::AuthorizationCode,
                code: Some(code),
                code_verifier: None,
                redirect_uri: None,
                refresh_token: None,
            },
        ),
        None,
    )
    .await;
    assert_eq!(
        (missing.status, missing.error_code().as_str()),
        (400, "bad_request")
    );
    let unknown = send(&app, refresh_grant("twr_unknown"), None).await;
    assert_eq!(
        (unknown.status, unknown.error_code().as_str()),
        (401, "unauthorized")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_identity_provider_is_reached_only_over_verified_https() {
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    for url in [
        "http://127.0.0.1:1/token",
        "https://user:pw@idp.example/token",
        "not a url",
    ] {
        assert!(
            HttpsIdentityProvider::new(url, "https://idp.example/jwks", CLIENT_ID, None).is_err(),
            "{url}"
        );
    }
    assert!(
        HttpsIdentityProvider::new(
            "https://idp.example/t",
            "http://idp.example/jwks",
            CLIENT_ID,
            None
        )
        .is_err()
    );
    // The mock's certificate is not in the public roots: the TLS handshake fails, nobody is signed in.
    let untrusted = HttpsIdentityProvider::new(
        &format!("{}/token", idp.issuer),
        &format!("{}/jwks", idp.issuer),
        CLIENT_ID,
        None,
    )
    .expect("https");
    let app = router(
        f.service
            .clone()
            .with_sign_in(idp.config(true), Arc::new(untrusted)),
        InstanceConfig::default(),
    );
    let users_before = f.count("SELECT count(*) FROM users").await;
    let url = start_login(&app).await;
    let q = query(&url);
    idp.approve(&url, "c-tls", idp.id_token(&q["nonce"], "carol", &[]));
    let r = callback(&app, &url, Some("c-tls"), Some(&idp.issuer), None).await;
    assert_eq!(r.status, 302);
    assert_eq!(
        query(&r.location.expect("Location"))["error"],
        "server_error"
    );
    assert!(
        idp.requests().is_empty(),
        "no request completed over an untrusted connection"
    );
    assert_eq!(f.count("SELECT count(*) FROM users").await, users_before);
}

/// P16.10 (owner decision KR42): on a fresh, unclaimed instance `GET /v1/auth/authorize` forwards the one-time admin
/// bootstrap code; a login without it or with a wrong one returns to the client with `error=access_denied` and
/// creates nothing; the first login with it signs in and claims the instance; afterwards logins need no code.
#[tokio::test(flavor = "multi_thread")]
async fn an_unclaimed_instance_admits_only_the_bootstrap_code() {
    const CODE: &str = "twb_bootstrap-code-for-the-http-test-0123456789";
    let f = ApiFixture::start().await.expect("fixture");
    // The fixture database has seed users; install an unclaimed row directly (as a fresh instance would hold).
    f.texts(&format!(
        "INSERT INTO instance_bootstrap (id, code_hash, issued_at)
         VALUES (gen_random_uuid(), sha256(convert_to('{CODE}', 'UTF8')), now()) RETURNING id::text"
    ))
    .await;
    let idp = MockIdp::start().await;
    let service = f
        .service
        .clone()
        .with_sign_in(idp.config(true), Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    let users_before = f.count("SELECT count(*) FROM users").await;

    let login = |code: Option<&'static str>| {
        let app = app.clone();
        async move {
            let req = wire::authorize_sign_in_request(
                "code",
                CLIENT_REDIRECT,
                &challenge(),
                "S256",
                CLIENT_STATE,
                "device-1",
                "web",
                code,
                None,
                None,
            );
            let r = send(&app, req, None).await;
            assert_eq!(r.status, 302, "{}", String::from_utf8_lossy(&r.body));
            r.location.expect("Location")
        }
    };
    let finish = |idp_url: String, idp_code: &'static str, subject: &'static str| {
        let app = app.clone();
        let idp = &idp;
        async move {
            let q = query(&idp_url);
            idp.approve(&idp_url, idp_code, idp.id_token(&q["nonce"], subject, &[]));
            let cb = callback(&app, &idp_url, Some(idp_code), Some(&idp.issuer), None).await;
            assert_eq!(cb.status, 302, "{}", String::from_utf8_lossy(&cb.body));
            query(&cb.location.expect("Location"))
        }
    };

    for (i, code) in [None, Some("twb_wrong")].into_iter().enumerate() {
        let idp_code = ["idp-b-1", "idp-b-2"][i];
        let back = finish(login(code).await, idp_code, "intruder").await;
        assert_eq!(
            back.get("error").map(String::as_str),
            Some("access_denied"),
            "{code:?}"
        );
        assert_eq!(back["state"], CLIENT_STATE);
        assert!(!back.contains_key("code"));
    }
    assert_eq!(
        f.count("SELECT count(*) FROM users").await,
        users_before,
        "nothing created"
    );

    // A malformed code is the typed 400 at authorize (no redirect).
    let long = Box::leak("x".repeat(129).into_boxed_str());
    let r = send(
        &app,
        wire::authorize_sign_in_request(
            "code",
            CLIENT_REDIRECT,
            &challenge(),
            "S256",
            CLIENT_STATE,
            "device-1",
            "web",
            Some(long),
            None,
            None,
        ),
        None,
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    assert!(r.location.is_none());

    let back = finish(login(Some(CODE)).await, "idp-b-3", "operator").await;
    assert!(back["code"].starts_with("twc_"), "{back:?}");
    assert_eq!(
        f.count("SELECT count(*) FROM users").await,
        users_before + 1
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM instance_bootstrap b JOIN users u ON u.id = b.admin_user_id
              WHERE u.identity_subject = 'operator' AND b.code_hash IS NULL AND b.claimed_at IS NOT NULL"
        )
        .await,
        1,
        "the operator is the instance admin"
    );

    // Claimed: the provider's users sign in without a code.
    let back = finish(login(None).await, "idp-b-4", "colleague").await;
    assert!(back["code"].starts_with("twc_"), "{back:?}");
    assert_eq!(
        f.count("SELECT count(*) FROM users").await,
        users_before + 2
    );
}

/// P23.04 (ADR-0036): `TOWHOM_SIGNIN_NEW_USERS=closed`. An identity this server has never seen ends with
/// `access_denied` and leaves no user, organization or code row; a known identity signs in as before; the first
/// sign-in of a fresh server still needs, and gets through with, the bootstrap code.
#[tokio::test(flavor = "multi_thread")]
async fn closed_registration_admits_only_known_identities_and_the_first_claim() {
    const CODE: &str = "twb_closed-registration-bootstrap-code-0123456789";
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    let mut config = idp.config(true);
    config.new_users = auth::session::NewUsers::Closed;
    let service = f
        .service
        .clone()
        .with_sign_in(config, Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    let rows = async || {
        [
            f.count("SELECT count(*) FROM users").await,
            f.count("SELECT count(*) FROM organizations").await,
            f.count("SELECT count(*) FROM memberships").await,
            f.count("SELECT count(*) FROM auth_codes").await,
        ]
    };
    let sign_in = async |code: Option<&str>, idp_code: &str, subject: &str| {
        let req = wire::authorize_sign_in_request(
            "code",
            CLIENT_REDIRECT,
            &challenge(),
            "S256",
            CLIENT_STATE,
            "device-1",
            "web",
            code,
            None,
            None,
        );
        let url = send(&app, req, None).await.location.expect("Location");
        idp.approve(
            &url,
            idp_code,
            idp.id_token(&query(&url)["nonce"], subject, &[]),
        );
        let cb = callback(&app, &url, Some(idp_code), Some(&idp.issuer), None).await;
        assert_eq!(cb.status, 302, "{}", String::from_utf8_lossy(&cb.body));
        query(&cb.location.expect("Location"))
    };
    let refused = |back: &HashMap<String, String>, why: &str| {
        assert_eq!(
            back.get("error").map(String::as_str),
            Some("access_denied"),
            "{why}"
        );
        assert_eq!(back["state"], CLIENT_STATE);
        assert!(!back.contains_key("code"), "{why}");
    };

    // A database `towhom-migrate` never prepared has no claim to make: closed stays closed.
    let before = rows().await;
    refused(
        &sign_in(None, "idp-c-1", "stranger").await,
        "no bootstrap row",
    );
    assert_eq!(rows().await, before);

    // Fresh server: the setup code decides, as with open registration.
    f.texts(&format!(
        "INSERT INTO instance_bootstrap (id, code_hash, issued_at)
         VALUES (gen_random_uuid(), sha256(convert_to('{CODE}', 'UTF8')), now()) RETURNING id::text"
    ))
    .await;
    refused(&sign_in(None, "idp-c-2", "owner").await, "no setup code");
    refused(
        &sign_in(Some("twb_wrong"), "idp-c-3", "owner").await,
        "wrong code",
    );
    assert_eq!(rows().await, before);
    let back = sign_in(Some(CODE), "idp-c-4", "owner").await;
    assert!(back["code"].starts_with("twc_"), "{back:?}");
    let claimed = rows().await;
    assert_eq!(
        claimed,
        before.map(|n| n + 1),
        "user, organization, membership, code"
    );

    // Claimed: a stranger is refused, with the used setup code too, and nothing is written.
    refused(
        &sign_in(None, "idp-c-5", "stranger").await,
        "unknown identity",
    );
    refused(
        &sign_in(Some(CODE), "idp-c-6", "stranger").await,
        "used setup code",
    );
    assert_eq!(rows().await, claimed);

    // The owner signs in again: one more code, nobody new.
    let back = sign_in(None, "idp-c-7", "owner").await;
    assert!(back["code"].starts_with("twc_"), "{back:?}");
    let [users, organizations, memberships, codes] = claimed;
    assert_eq!(rows().await, [users, organizations, memberships, codes + 1]);
}

/// P20 review r1: "Sign in again" for a step-up (`prompt=login`) asks the identity provider to authenticate the user now
/// and refuses an old authentication, which would leave the new session as unfit for the action as the old one. An
/// ordinary sign-in still accepts the provider's open session.
#[tokio::test(flavor = "multi_thread")]
async fn signing_in_again_asks_for_a_fresh_authentication() {
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    let service = f
        .service
        .clone()
        .with_sign_in(idp.config(true), Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    let begin = |prompt: Option<&'static str>| {
        let app = app.clone();
        async move {
            let req = wire::authorize_sign_in_request(
                "code",
                CLIENT_REDIRECT,
                &challenge(),
                "S256",
                CLIENT_STATE,
                "device-1",
                "web",
                None,
                prompt,
                None,
            );
            send(&app, req, None).await
        }
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;
    let old = ("auth_time", serde_json::json!(now - 3_600));

    for (n, prompt, claims, signed_in) in [
        (1, None, vec![old.clone()], true),
        (2, Some("login"), vec![old], false),
        (3, Some("login"), vec![], true),
        // P20.15: no authentication time is not a fresh one.
        (
            4,
            Some("login"),
            vec![("auth_time", serde_json::Value::Null)],
            false,
        ),
        (5, None, vec![("auth_time", serde_json::Value::Null)], true),
    ] {
        let users = f.count("SELECT count(*) FROM users").await;
        let r = begin(prompt).await;
        assert_eq!(r.status, 302, "{}", String::from_utf8_lossy(&r.body));
        let idp_url = r.location.expect("Location");
        let q = query(&idp_url);
        let asked = (
            q.get("prompt").map(String::as_str),
            q.get("max_age").map(String::as_str),
        );
        assert_eq!(asked, (prompt, prompt.map(|_| "0")), "case {n}");
        let code = format!("idp-code-{n}");
        let who = format!("user-{n}");
        idp.approve(&idp_url, &code, idp.id_token(&q["nonce"], &who, &claims));
        let cb = callback(&app, &idp_url, Some(&code), Some(&idp.issuer), None).await;
        let back = query(&cb.location.expect("Location"));
        assert_eq!(back.contains_key("code"), signed_in, "case {n}: {back:?}");
        assert_eq!(back["state"], CLIENT_STATE);
        if !signed_in {
            assert_eq!(back["error"], "access_denied");
        }
        assert_eq!(
            f.count("SELECT count(*) FROM users").await,
            users + i64::from(signed_in),
            "case {n}"
        );
    }

    let bad = begin(Some("none")).await;
    assert_eq!(
        (bad.status, bad.error_code().as_str()),
        (400, "bad_request")
    );
}

/// P20.15: an identity provider that names no `auth_time` signs users in, but never confirms a recent authentication:
/// replacing a mailbox password, disconnecting a mailbox and requesting account deletion stay refused, "Sign in again"
/// is refused too, and neither ends the session. The device list shows when the session started, not 1970.
#[tokio::test(flavor = "multi_thread")]
async fn a_provider_without_an_authentication_time_never_confirms_a_recent_sign_in() {
    let f = ApiFixture::start().await.expect("fixture");
    let idp = MockIdp::start().await;
    let service = f
        .service
        .clone()
        .with_sign_in(idp.config(true), Arc::new(idp.transport()));
    let app = router(service, InstanceConfig::default());
    // The owner of ACCT_A signs in with this provider; the mailbox waits for a new password.
    f.exec(&format!(
        "UPDATE users SET identity_issuer = '{}', identity_subject = 'owner' WHERE id = '{U_OWNER_A}';
         UPDATE mailbox_accounts SET provider_preset = 'icloud', protocol = 'imap',
                connection_state = 'auth_required' WHERE id = '{ACCT_A}'",
        idp.issuer
    ))
    .await;
    let login =
        |n: u32, prompt: Option<&'static str>, claims: Vec<(&'static str, serde_json::Value)>| {
            let (app, idp) = (&app, &idp);
            async move {
                let req = wire::authorize_sign_in_request(
                    "code",
                    CLIENT_REDIRECT,
                    &challenge(),
                    "S256",
                    CLIENT_STATE,
                    "device-1",
                    "web",
                    None,
                    prompt,
                    None,
                );
                let idp_url = send(app, req, None).await.location.expect("Location");
                let code = format!("idp-code-{n}");
                let id_token = idp.id_token(&query(&idp_url)["nonce"], "owner", &claims);
                idp.approve(&idp_url, &code, id_token);
                let cb = callback(app, &idp_url, Some(&code), Some(&idp.issuer), None).await;
                query(&cb.location.expect("Location"))
            }
        };
    let high_risk = |n: u32| {
        let body = wire::RenewAccountCredentialRequest {
            auth_method: wire::CredentialMethod::AppPassword,
            secret: "abcdefghijklmnop".to_owned(),
        };
        let (renew, disconnect, delete) = (
            format!("renew-{n}"),
            format!("disconnect-{n}"),
            format!("delete-{n}"),
        );
        [
            wire::renew_account_credential_request(ACCT_A, &renew, None, Some(ORG_A), &body),
            wire::disconnect_account_request(ACCT_A, &disconnect, None, Some(ORG_A)),
            wire::request_account_deletion_request(&delete, None, Some(ORG_A)),
        ]
    };
    let unnamed = || vec![("auth_time", serde_json::Value::Null)];

    let back = login(1, None, unnamed()).await;
    let session = tokens(
        &send(
            &app,
            code_grant(&back["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    let bearer = Some(session.access_token.as_str());
    for req in high_risk(1) {
        let what = req.path.clone();
        let r = send(&app, req, bearer).await;
        assert_eq!(
            (r.status, r.error_code().as_str()),
            (401, "step_up_required"),
            "{what}"
        );
    }

    let back = login(2, Some("login"), unnamed()).await;
    assert_eq!(back["error"], "access_denied");
    assert!(!back.contains_key("code"), "{back:?}");
    let list = send(&app, wire::list_sessions_request(None, Some(ORG_A)), bearer).await;
    assert_eq!(list.status, 200, "the old session is still valid");
    let list: serde_json::Value = serde_json::from_slice(&list.body).expect("json");
    let current = list["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|s| s["current"] == true)
        .expect("this session");
    let shown = current["authenticated_at"].as_str().expect("time");
    assert!(!shown.starts_with("1970"), "{shown}");

    // The same provider naming the time: "Sign in again" opens a session that may do it.
    let back = login(3, Some("login"), vec![]).await;
    let session = tokens(
        &send(
            &app,
            code_grant(&back["code"], VERIFIER, CLIENT_REDIRECT),
            None,
        )
        .await,
    );
    let [renew, disconnect, _] = high_risk(2);
    for req in [renew, disconnect] {
        let what = req.path.clone();
        let r = send(&app, req, Some(&session.access_token)).await;
        assert_eq!(r.status, 200, "{what} {}", String::from_utf8_lossy(&r.body));
    }
}
