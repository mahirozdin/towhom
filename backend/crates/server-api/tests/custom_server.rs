// SPDX-License-Identifier: AGPL-3.0-only
//! P16.03 acceptance, backend half of E03 (I-12, ADR-0013, docs/self-hosting/deployment.md "Official apps with a
//! custom server address"). Expected behaviour from those documents, not from the code:
//!
//! * **CORS allowlist** — a web origin on the instance's allowlist may call the REST API cross-origin: the preflight
//!   (`OPTIONS` with `Access-Control-Request-Method`) is answered `204` naming that exact origin (never `*`, never
//!   credentials: the API authenticates with bearer tokens, not cookies) with the methods and the contract headers
//!   (`Authorization`, `Content-Type`, `Idempotency-Key`, `If-Match`, `X-Organization-Id`, `X-Request-Id`); actual
//!   responses carry the origin and expose `X-Request-Id`, `ETag` and `Retry-After`. Any other origin gets no CORS
//!   grant (preflight `403`, responses without `Access-Control-Allow-Origin`), and an empty allowlist (operator turned
//!   it off) grants nobody. Every answer that depends on the origin says `Vary: Origin`.
//! * **Allowlist configuration** — exact origins only: `https://host[:port]` (plain `http` only on loopback, for
//!   development); a path, query, credentials, a wildcard or another scheme is refused; `none` turns it off.
//! * **Compatibility window** — `GET /v1/capabilities` lists the current and the previous API minor version (only the
//!   current one at minor 0), so an official app one minor behind still connects.

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request};
use server_api::generated as wire;
use server_api::http::{InstanceConfig, parse_cors_origins, router, supported_api_minors};
use service::harness::ApiFixture;
use tower::ServiceExt;

const WEB: &str = "https://app.towhom.example";
const OTHER: &str = "https://evil.example.net";

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
) -> (u16, HeaderMap) {
    let mut b = Request::builder().method(method).uri(path);
    for (k, v) in headers {
        b = b.header(*k, *v);
    }
    let res = app
        .clone()
        .oneshot(b.body(Body::empty()).expect("request"))
        .await
        .expect("infallible");
    (res.status().as_u16(), res.headers().clone())
}

fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name).and_then(|v| v.to_str().ok())
}

fn list(h: &HeaderMap, name: &str) -> Vec<String> {
    header(h, name)
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

async fn app_with(origins: &[&str]) -> (ApiFixture, Router) {
    let fx = ApiFixture::start().await.expect("PostgreSQL for API tests");
    let instance = InstanceConfig {
        cors_origins: origins.iter().map(|o| (*o).to_owned()).collect(),
        ..InstanceConfig::default()
    };
    let app = router(fx.service.clone(), instance);
    (fx, app)
}

#[tokio::test]
async fn allowlisted_web_origin_gets_a_cors_grant_and_others_do_not() {
    let (_fx, app) = app_with(&[WEB]).await;

    // Preflight of an authenticated mutation from the official web origin.
    let (status, h) = call(
        &app,
        "OPTIONS",
        "/v1/drafts",
        &[
            ("origin", WEB),
            ("access-control-request-method", "POST"),
            (
                "access-control-request-headers",
                "authorization, content-type, idempotency-key, x-organization-id",
            ),
        ],
    )
    .await;
    assert_eq!(status, 204);
    assert_eq!(header(&h, "access-control-allow-origin"), Some(WEB));
    assert_eq!(header(&h, "access-control-allow-credentials"), None);
    let methods = list(&h, "access-control-allow-methods");
    for m in ["get", "post", "put", "patch", "delete"] {
        assert!(
            methods.contains(&m.to_owned()),
            "{m} missing in {methods:?}"
        );
    }
    // Every request header the contract names, so that a new one cannot be forgotten here (P23.09: a file never left the
    // desktop app, because x-attachment-name was missing).
    let contract = include_str!("../../../../contracts/openapi.yaml");
    let lines: Vec<&str> = contract.lines().map(str::trim).collect();
    let mut wanted: Vec<String> = lines
        .windows(2)
        .filter_map(|w| match w {
            [name, "in: header"] | ["in: header", name] => name.strip_prefix("name: "),
            _ => None,
        })
        .map(str::to_ascii_lowercase)
        .collect();
    assert!(
        wanted.contains(&"x-attachment-name".to_owned()),
        "{wanted:?}"
    );
    wanted.extend(["authorization".to_owned(), "content-type".to_owned()]);
    let allowed = list(&h, "access-control-allow-headers");
    for name in &wanted {
        assert!(allowed.contains(name), "{name} missing in {allowed:?}");
    }
    assert!(list(&h, "vary").contains(&"origin".to_owned()));

    // The actual request: the grant names the origin and exposes the contract's response headers.
    let (status, h) = call(&app, "GET", "/v1/capabilities", &[("origin", WEB)]).await;
    assert_eq!(status, 200);
    assert_eq!(header(&h, "access-control-allow-origin"), Some(WEB));
    let exposed = list(&h, "access-control-expose-headers");
    for name in ["x-request-id", "etag", "retry-after"] {
        assert!(
            exposed.contains(&name.to_owned()),
            "{name} not exposed: {exposed:?}"
        );
    }
    assert!(list(&h, "vary").contains(&"origin".to_owned()));
    // Errors carry the grant too, so the web client can read the typed error.
    let (status, h) = call(&app, "GET", "/v1/me", &[("origin", WEB)]).await;
    assert_eq!(status, 401);
    assert_eq!(header(&h, "access-control-allow-origin"), Some(WEB));

    // Another origin: no grant on the preflight or on the response.
    let (status, h) = call(
        &app,
        "OPTIONS",
        "/v1/drafts",
        &[("origin", OTHER), ("access-control-request-method", "POST")],
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(header(&h, "access-control-allow-origin"), None);
    let (status, h) = call(&app, "GET", "/v1/capabilities", &[("origin", OTHER)]).await;
    assert_eq!(status, 200);
    assert_eq!(header(&h, "access-control-allow-origin"), None);
    assert!(list(&h, "vary").contains(&"origin".to_owned()));
    // A look-alike of the allowed origin is another origin.
    for near in [
        "https://app.towhom.example.evil.net",
        "http://app.towhom.example",
        "https://app.towhom.example:8443",
        "null",
    ] {
        let (_, h) = call(&app, "GET", "/v1/capabilities", &[("origin", near)]).await;
        assert_eq!(header(&h, "access-control-allow-origin"), None, "{near}");
    }
    // Same-origin and non-browser callers send no Origin: unaffected, no CORS headers.
    let (status, h) = call(&app, "GET", "/v1/capabilities", &[]).await;
    assert_eq!(status, 200);
    assert_eq!(header(&h, "access-control-allow-origin"), None);
}

#[tokio::test]
async fn an_empty_allowlist_grants_nobody() {
    let (_fx, app) = app_with(&[]).await;
    let (status, h) = call(
        &app,
        "OPTIONS",
        "/v1/capabilities",
        &[("origin", WEB), ("access-control-request-method", "GET")],
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(header(&h, "access-control-allow-origin"), None);
    let (_, h) = call(&app, "GET", "/v1/capabilities", &[("origin", WEB)]).await;
    assert_eq!(header(&h, "access-control-allow-origin"), None);
}

#[tokio::test]
async fn capabilities_advertise_the_compatibility_window() {
    let (_fx, app) = app_with(&[]).await;
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/capabilities")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("infallible");
    let body = http_body_util::BodyExt::collect(res.into_body())
        .await
        .expect("body")
        .to_bytes();
    let caps: serde_json::Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(caps["api"]["current"], wire::API_VERSION);
    let expected: Vec<String> = supported_api_minors(wire::API_VERSION);
    assert_eq!(caps["api"]["supported"], serde_json::json!(expected));
}

#[test]
fn compatibility_window_is_current_and_previous_minor() {
    assert_eq!(supported_api_minors("1.0.0"), vec!["1.0"]);
    assert_eq!(supported_api_minors("1.3.2"), vec!["1.3", "1.2"]);
    assert_eq!(supported_api_minors("2.1.0"), vec!["2.1", "2.0"]);
    assert_eq!(supported_api_minors("1.10.0"), vec!["1.10", "1.9"]);
    // A new major has no previous minor of its own: the previous major is not served.
    assert_eq!(supported_api_minors("2.0.0"), vec!["2.0"]);
}

#[test]
fn allowlist_accepts_exact_origins_only() {
    assert_eq!(
        parse_cors_origins("https://app.towhom.example").unwrap(),
        vec![WEB]
    );
    assert_eq!(
        parse_cors_origins(" https://A.Example.org , https://b.example.org:8443 ,").unwrap(),
        vec!["https://a.example.org", "https://b.example.org:8443"]
    );
    // Duplicates collapse.
    assert_eq!(
        parse_cors_origins("https://a.example.org,https://a.example.org").unwrap(),
        vec!["https://a.example.org"]
    );
    // Loopback development origins over plain HTTP.
    assert_eq!(
        parse_cors_origins("http://localhost:5173,http://127.0.0.1:4173,http://[::1]:8080")
            .unwrap(),
        vec![
            "http://localhost:5173",
            "http://127.0.0.1:4173",
            "http://[::1]:8080"
        ]
    );
    // Off.
    assert!(parse_cors_origins("none").unwrap().is_empty());
    assert!(parse_cors_origins(" NONE ").unwrap().is_empty());

    for bad in [
        "*",
        "https://*.example.org",
        "http://app.example.org",
        "https://app.example.org/",
        "https://app.example.org/web",
        "https://app.example.org?x=1",
        "https://user:pw@app.example.org",
        "ftp://app.example.org",
        "app.example.org",
        "https://",
        "https://app.example.org:0",
        "https://app.example.org:70000",
        "https://app.example.org:x",
        "https://app_example.org",
        "https://exämple.org",
        "null",
        "none,https://a.example.org",
    ] {
        let err = parse_cors_origins(bad).expect_err(bad);
        assert!(err.contains("TOWHOM_CORS_ORIGINS"), "{bad}: {err}");
        // The message never echoes the configured value.
        assert!(!err.contains("example.org"), "{bad}: {err}");
    }
}

/// P16.04: the official desktop app's renderer runs on `app://towhom` (apps/shell-electron/src/policy.cjs), so it calls a
/// self-hosted backend cross-origin with `Origin: app://towhom`. An operator lists that exact origin like a web origin;
/// no other `app://` host, no port, path or look-alike is accepted, and listing it grants nothing to anyone else.
#[tokio::test]
async fn desktop_shell_origin_is_an_exact_allowlist_entry() {
    const SHELL: &str = "app://towhom";
    assert_eq!(
        parse_cors_origins("app://towhom, https://app.towhom.example").unwrap(),
        vec![SHELL, WEB]
    );
    assert_eq!(parse_cors_origins(" APP://TOWHOM ").unwrap(), vec![SHELL]);
    for bad in [
        "app://towhom/",
        "app://towhom:443",
        "app://other",
        "app://towhom.evil.net",
        "app://user@towhom",
        "app://",
        "towhom://towhom",
    ] {
        let err = parse_cors_origins(bad).expect_err(bad);
        assert!(err.contains("TOWHOM_CORS_ORIGINS"), "{bad}: {err}");
    }

    let (_fx, app) = app_with(&[SHELL]).await;
    let (status, h) = call(
        &app,
        "OPTIONS",
        "/v1/accounts",
        &[
            ("origin", SHELL),
            ("access-control-request-method", "POST"),
            (
                "access-control-request-headers",
                "authorization, content-type",
            ),
        ],
    )
    .await;
    assert_eq!(status, 204);
    assert_eq!(header(&h, "access-control-allow-origin"), Some(SHELL));
    let (_, h) = call(&app, "GET", "/v1/capabilities", &[("origin", SHELL)]).await;
    assert_eq!(header(&h, "access-control-allow-origin"), Some(SHELL));
    for near in ["app://towhom2", "app://other", WEB] {
        let (_, h) = call(&app, "GET", "/v1/capabilities", &[("origin", near)]).await;
        assert_eq!(header(&h, "access-control-allow-origin"), None, "{near}");
    }
}

/// P16.30 (P16 review R3-3): the official iOS app's WebView runs on `capacitor://localhost`
/// (apps/shell-capacitor/capacitor.config.json `iosScheme` + `hostname`), so it calls a self-hosted backend
/// cross-origin with `Origin: capacitor://localhost`. An operator lists that exact origin like the desktop app's; no
/// other `capacitor://` host, no port, path or look-alike is accepted, and listing it grants nothing to anyone else.
/// (The Android app's origin `https://localhost` is an ordinary HTTPS origin.)
#[tokio::test]
async fn ios_shell_origin_is_an_exact_allowlist_entry() {
    const IOS: &str = "capacitor://localhost";
    assert_eq!(
        parse_cors_origins("capacitor://localhost, app://towhom, https://localhost").unwrap(),
        vec![IOS, "app://towhom", "https://localhost"]
    );
    assert_eq!(
        parse_cors_origins(" CAPACITOR://LocalHost ").unwrap(),
        vec![IOS]
    );
    for bad in [
        "capacitor://localhost/",
        "capacitor://localhost:443",
        "capacitor://other",
        "capacitor://localhost.evil.net",
        "capacitor://user@localhost",
        "capacitor://",
        "capacitor://127.0.0.1",
        "ionic://localhost",
    ] {
        let err = parse_cors_origins(bad).expect_err(bad);
        assert!(err.contains("TOWHOM_CORS_ORIGINS"), "{bad}: {err}");
        assert!(err.contains("capacitor://localhost"), "{bad}: {err}");
    }

    let (_fx, app) = app_with(&[IOS]).await;
    let (status, h) = call(
        &app,
        "OPTIONS",
        "/v1/accounts",
        &[
            ("origin", IOS),
            ("access-control-request-method", "POST"),
            (
                "access-control-request-headers",
                "authorization, content-type",
            ),
        ],
    )
    .await;
    assert_eq!(status, 204);
    assert_eq!(header(&h, "access-control-allow-origin"), Some(IOS));
    let (_, h) = call(&app, "GET", "/v1/capabilities", &[("origin", IOS)]).await;
    assert_eq!(header(&h, "access-control-allow-origin"), Some(IOS));
    for near in [
        "capacitor://localhost2",
        "capacitor://other",
        "https://localhost",
        "app://towhom",
    ] {
        let (_, h) = call(&app, "GET", "/v1/capabilities", &[("origin", near)]).await;
        assert_eq!(header(&h, "access-control-allow-origin"), None, "{near}");
    }
}
