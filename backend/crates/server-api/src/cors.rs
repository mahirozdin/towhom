// SPDX-License-Identifier: AGPL-3.0-only
//! Official apps with a custom server address (P16.03; blueprint §15.3, ADR-0013, I-12).
//!
//! * **CORS allowlist** — the official web app may call a self-hosted backend cross-origin when that backend's
//!   allowlist holds the official web origin (default on, operator-configurable: `TOWHOM_CORS_ORIGINS`). Only exact
//!   origins are granted, by name, never `*` and never with credentials: the API authenticates with bearer tokens, so
//!   no cookie or other ambient authority crosses origins. A preflight from any other origin is `403`; other responses
//!   simply carry no grant, so the browser withholds them from the page. The MCP endpoint keeps its own `Origin` check.
//! * **Compatibility window** — official apps support the current and the previous API minor version: the backend
//!   advertises both in `GET /v1/capabilities` ([`supported_api_minors`]).

use axum::extract::Request;
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD, ORIGIN,
    VARY,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

/// The official web app's origin(s), the default allowlist. **[TBD]**: empty until the official domain is chosen
/// (`TODO.md` manual M03, D-03); a value is never invented here. Operators set `TOWHOM_CORS_ORIGINS` meanwhile.
pub const OFFICIAL_WEB_ORIGINS: &[&str] = &[];

const ALLOW_METHODS: &str = "GET, POST, PUT, PATCH, DELETE";
/// Request headers a browser may send cross-origin: every one the contract names (tests/custom_server.rs compares them).
const ALLOW_HEADERS: &str = "authorization, content-type, idempotency-key, if-match, x-attachment-name, x-attachment-type, x-organization-id, x-request-id";
/// Response headers of the contract the web client reads.
const EXPOSE_HEADERS: &str = "x-request-id, etag, retry-after";
const MAX_AGE_S: &str = "600";

/// API minor versions the backend serves for `version` (`major.minor[.patch]`): the current one and, above minor 0,
/// the previous one. A new major never serves the previous major.
pub fn supported_api_minors(version: &str) -> Vec<String> {
    let mut parts = version.trim().split('.');
    let (Some(major), Some(minor)) = (parts.next(), parts.next()) else {
        return vec![version.to_owned()];
    };
    let Ok(n) = minor.parse::<u32>() else {
        return vec![format!("{major}.{minor}")];
    };
    let mut out = vec![format!("{major}.{n}")];
    if n > 0 {
        out.push(format!("{major}.{}", n - 1));
    }
    out
}

/// The official desktop app's renderer origin (apps/shell-electron/src/policy.cjs `APP_SCHEME` + host): an operator
/// lists it so the desktop app reaches a self-hosted backend (P16.04). Accepted only exactly; no other `app://` host.
pub const DESKTOP_SHELL_ORIGIN: &str = "app://towhom";

/// The official iOS app's WebView origin (apps/shell-capacitor/capacitor.config.json `iosScheme` + `hostname`): an
/// operator lists it so the iOS app reaches a self-hosted backend (P16.30). Accepted only exactly; no other
/// `capacitor://` host. The Android app's origin, `https://localhost`, is an ordinary HTTPS origin.
pub const IOS_SHELL_ORIGIN: &str = "capacitor://localhost";

const CONFIG_ERR: &str = "TOWHOM_CORS_ORIGINS must be `none` or a comma-separated list of exact origins \
     (https://host[:port]; plain http only on localhost, 127.0.0.1 or [::1]; the desktop app's app://towhom; the iOS app's capacitor://localhost)";

fn valid_host(host: &str) -> bool {
    if host == "[::1]" {
        return true;
    }
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn parse_origin(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    if lower == DESKTOP_SHELL_ORIGIN || lower == IOS_SHELL_ORIGIN {
        return Some(lower);
    }
    let (scheme, rest) = lower.split_once("://")?;
    if scheme != "https" && scheme != "http" {
        return None;
    }
    // Only an authority: no path (not even `/`), query, fragment or credentials.
    if rest.is_empty() || rest.contains(['/', '?', '#', '@', '*']) {
        return None;
    }
    let (host, port) = if let Some(after) = rest.strip_prefix('[') {
        let (inside, tail) = after.split_once(']')?;
        let host = format!("[{inside}]");
        match tail {
            "" => (host, None),
            t => (host, Some(t.strip_prefix(':')?.to_owned())),
        }
    } else {
        match rest.split_once(':') {
            Some((h, p)) => (h.to_owned(), Some(p.to_owned())),
            None => (rest.to_owned(), None),
        }
    };
    if !valid_host(&host) {
        return None;
    }
    if let Some(p) = &port {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let n: u32 = p.parse().ok()?;
        if !(1..=65535).contains(&n) {
            return None;
        }
    }
    let loopback = matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    if scheme == "http" && !loopback {
        return None;
    }
    Some(match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    })
}

/// Parses `TOWHOM_CORS_ORIGINS`: `none` (allowlist off) or comma-separated exact origins (normalized to lower case,
/// duplicates and empty entries dropped). The error never echoes the configured value.
pub fn parse_cors_origins(value: &str) -> Result<Vec<String>, String> {
    if value.trim().eq_ignore_ascii_case("none") {
        return Ok(Vec::new());
    }
    let mut out: Vec<String> = Vec::new();
    for raw in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let origin = parse_origin(raw).ok_or_else(|| CONFIG_ERR.to_owned())?;
        if !out.contains(&origin) {
            out.push(origin);
        }
    }
    if out.is_empty() {
        return Err(CONFIG_ERR.to_owned());
    }
    Ok(out)
}

fn add_vary_origin(headers: &mut HeaderMap) {
    headers.append(VARY, HeaderValue::from_static("origin"));
}

/// The CORS layer of the REST router over `allowed` (exact, normalized origins).
pub(crate) async fn cors(allowed: std::sync::Arc<[String]>, req: Request, next: Next) -> Response {
    let Some(origin) = req
        .headers()
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
    else {
        return next.run(req).await;
    };
    let granted = allowed.contains(&origin);
    let origin_value = HeaderValue::from_str(&origin).ok().filter(|_| granted);
    let preflight = req.method() == Method::OPTIONS
        && req.headers().contains_key(ACCESS_CONTROL_REQUEST_METHOD);
    if preflight {
        let mut res = match &origin_value {
            Some(v) => {
                let mut res = StatusCode::NO_CONTENT.into_response();
                let h = res.headers_mut();
                h.insert(ACCESS_CONTROL_ALLOW_ORIGIN, v.clone());
                h.insert(
                    ACCESS_CONTROL_ALLOW_METHODS,
                    HeaderValue::from_static(ALLOW_METHODS),
                );
                h.insert(
                    ACCESS_CONTROL_ALLOW_HEADERS,
                    HeaderValue::from_static(ALLOW_HEADERS),
                );
                h.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static(MAX_AGE_S));
                res
            }
            None => StatusCode::FORBIDDEN.into_response(),
        };
        add_vary_origin(res.headers_mut());
        return res;
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    if let Some(v) = origin_value {
        h.insert(ACCESS_CONTROL_ALLOW_ORIGIN, v);
        h.insert(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(EXPOSE_HEADERS),
        );
    }
    add_vary_origin(h);
    res
}
