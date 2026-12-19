// SPDX-License-Identifier: AGPL-3.0-only
//! The self-hosted backend serves its own copy of the web client (P16.01, blueprint §15.2–15.3,
//! docs/self-hosting/deployment.md): with `TOWHOM_WEB_ROOT` set, every `GET`/`HEAD` the REST router does not
//! answer is looked up in the built client bundle (`apps/client/dist`).
//!
//! * API paths (`/v1`, `/mcp`, `/oauth` (MCP OAuth, P16.18), `/.well-known/`, `/health`, `/api`) are never
//!   served from the bundle: an unknown one stays the typed JSON `404`.
//! * Only plain path segments resolve: `..`, `.`, hidden files (`.env`), backslashes, NUL and percent-encoded
//!   bytes are refused, and a file whose canonical path leaves the root (a symlink) is never read.
//! * An existing file is served with its content type and `X-Content-Type-Options: nosniff`; hashed build output
//!   under `/assets/` is cached immutably, everything else revalidates (`no-cache`).
//! * A missing path without a file extension is a client route (`/inbox`, `/auth/callback`): it gets `index.html`.
//!   A missing file with an extension is a plain `404`.

use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::http::{HeaderValue, Method, Response, StatusCode, header};

/// Whether `path` belongs to the API surface (never answered from the bundle).
pub fn is_api_path(path: &str) -> bool {
    let under = |prefix: &str| path == prefix || path.starts_with(&format!("{prefix}/"));
    under("/v1")
        || under("/mcp")
        || under("/oauth")
        || under("/api")
        || path == "/health"
        || path.starts_with("/.well-known/")
}

/// Answers `method path` from the bundle at `root`, or `None` when the request is not a bundle request (another
/// method or an API path): the caller then answers with its own `404`.
pub async fn respond(root: &Path, method: &Method, path: &str) -> Option<Response<Body>> {
    if (method != Method::GET && method != Method::HEAD) || is_api_path(path) {
        return None;
    }
    let head = method == Method::HEAD;
    let Some(segments) = segments(path) else {
        return Some(plain(StatusCode::NOT_FOUND, head));
    };
    let root = root.to_path_buf();
    let found = tokio::task::spawn_blocking(move || lookup(&root, &segments))
        .await
        .ok()
        .flatten();
    Some(match found {
        Some((bytes, name, immutable)) => file(bytes, &name, immutable, head),
        None => plain(StatusCode::NOT_FOUND, head),
    })
}

/// The plain segments of `path`, or `None` for anything that is not a plain relative file path.
fn segments(path: &str) -> Option<Vec<String>> {
    let rest = path.strip_prefix('/')?;
    let mut out = Vec::new();
    for s in rest.split('/') {
        if s.is_empty() {
            continue;
        }
        if s.starts_with('.') || s.contains(['\\', '\0', '%']) {
            return None;
        }
        out.push(s.to_owned());
    }
    Some(out)
}

/// Reads the file for `segments` (or `index.html` for a client route): bytes, file name, immutable caching.
fn lookup(root: &Path, segments: &[String]) -> Option<(Vec<u8>, String, bool)> {
    let canonical_root = root.canonicalize().ok()?;
    let candidate: PathBuf = segments.iter().fold(root.to_path_buf(), |p, s| p.join(s));
    if !segments.is_empty() {
        if let Some(bytes) = read_inside(&canonical_root, &candidate) {
            let name = segments.last().cloned().unwrap_or_default();
            let immutable = segments.len() > 1 && segments[0] == "assets";
            return Some((bytes, name, immutable));
        }
        let last = segments.last().map(String::as_str).unwrap_or("");
        if last.contains('.') {
            return None;
        }
    }
    read_inside(&canonical_root, &root.join("index.html"))
        .map(|bytes| (bytes, "index.html".to_owned(), false))
}

/// The bytes of `file` when it is a regular file whose canonical path lies inside `canonical_root`.
fn read_inside(canonical_root: &Path, file: &Path) -> Option<Vec<u8>> {
    let canonical = file.canonicalize().ok()?;
    if !canonical.starts_with(canonical_root) || !canonical.is_file() {
        return None;
    }
    std::fs::read(canonical).ok()
}

/// Content type by extension (the types a Vite build emits); unknown → `application/octet-stream`.
pub fn content_type(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn file(bytes: Vec<u8>, name: &str, immutable: bool, head: bool) -> Response<Body> {
    let length = bytes.len();
    let mut response = Response::new(if head {
        Body::empty()
    } else {
        Body::from(bytes)
    });
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type(name)),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        }),
    );
    response
}

fn plain(status: StatusCode, head: bool) -> Response<Body> {
    let mut response = Response::new(if head {
        Body::empty()
    } else {
        Body::from("not found")
    });
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}
