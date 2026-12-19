// SPDX-License-Identifier: AGPL-3.0-only
//! P16.01 acceptance: the API process serves its own copy of the web client (blueprint §15.3 "the self-hosted
//! backend serves its own copy of the web client at its origin", docs/self-hosting/deployment.md).
//!
//! Expected behaviour (from the deployment doc and the module contract in `src/web.rs`):
//! * `/` and an extension-less client route (`/inbox`, `/auth/callback`) answer `index.html`, revalidated;
//! * a bundle file answers with its content type and `nosniff`; `/assets/*` is cached immutably; `HEAD` has no body;
//! * API paths (`/v1…`, `/mcp…`, `/api…`, `/health`, `/.well-known/…`) and other methods are never bundle requests;
//! * traversal (`..`, encoded or not), hidden files, backslashes and a symlink out of the root are never served;
//! * a missing file with an extension is a plain `404`, not `index.html`.
//!
//! No database: `web::respond` is the whole fallback below the router (`http::router` delegates to it).

use std::path::Path;

use axum::body::Body;
use axum::http::{Method, Response};
use http_body_util::BodyExt;
use server_api::web::{content_type, is_api_path, respond};

fn bundle() -> (tempdir::Dir, std::path::PathBuf) {
    let dir = tempdir::Dir::new();
    let root = dir.path().join("dist");
    std::fs::create_dir_all(root.join("assets")).unwrap();
    std::fs::write(
        root.join("index.html"),
        "<!doctype html><title>ToWhom</title>",
    )
    .unwrap();
    std::fs::write(root.join("assets/index-abc123.js"), "console.log(1)").unwrap();
    std::fs::write(root.join("assets/sqlite3-x.wasm"), [0u8, 97, 115, 109]).unwrap();
    std::fs::write(root.join("favicon.svg"), "<svg/>").unwrap();
    std::fs::write(root.join(".env"), "SECRET=1").unwrap();
    std::fs::write(dir.path().join("outside.txt"), "outside").unwrap();
    (dir, root)
}

/// A throwaway directory under the system temp dir, removed on drop (no extra crate).
mod tempdir {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    pub struct Dir(PathBuf);

    impl Dir {
        pub fn new() -> Dir {
            static N: AtomicU64 = AtomicU64::new(0);
            let p = std::env::temp_dir().join(format!(
                "towhom-web-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&p).unwrap();
            Dir(p)
        }
        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

async fn get(root: &Path, path: &str) -> (u16, String, String, String, String) {
    let r = respond(root, &Method::GET, path)
        .await
        .unwrap_or_else(|| panic!("{path} is a bundle request"));
    parts(r).await
}

async fn parts(r: Response<Body>) -> (u16, String, String, String, String) {
    let h = |n: &str| {
        r.headers()
            .get(n)
            .map(|v| v.to_str().unwrap().to_owned())
            .unwrap_or_default()
    };
    let (status, ct, cc, nosniff) = (
        r.status().as_u16(),
        h("content-type"),
        h("cache-control"),
        h("x-content-type-options"),
    );
    let body = r.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        ct,
        cc,
        nosniff,
        String::from_utf8_lossy(&body).into_owned(),
    )
}

#[tokio::test]
async fn root_and_client_routes_answer_index_html() {
    let (_dir, root) = bundle();
    for path in ["/", "/inbox", "/auth/callback", "/settings/accounts/"] {
        let (status, ct, cc, nosniff, body) = get(&root, path).await;
        assert_eq!(status, 200, "{path}");
        assert_eq!(ct, "text/html; charset=utf-8", "{path}");
        assert_eq!(cc, "no-cache", "{path}");
        assert_eq!(nosniff, "nosniff", "{path}");
        assert!(body.contains("<title>ToWhom</title>"), "{path}");
    }
}

#[tokio::test]
async fn bundle_files_have_their_type_and_caching() {
    let (_dir, root) = bundle();
    let (status, ct, cc, nosniff, body) = get(&root, "/assets/index-abc123.js").await;
    assert_eq!(
        (
            status,
            ct.as_str(),
            cc.as_str(),
            nosniff.as_str(),
            body.as_str()
        ),
        (
            200,
            "text/javascript; charset=utf-8",
            "public, max-age=31536000, immutable",
            "nosniff",
            "console.log(1)"
        )
    );
    let (status, ct, ..) = get(&root, "/assets/sqlite3-x.wasm").await;
    assert_eq!((status, ct.as_str()), (200, "application/wasm"));
    let (status, ct, cc, ..) = get(&root, "/favicon.svg").await;
    assert_eq!(
        (status, ct.as_str(), cc.as_str()),
        (200, "image/svg+xml", "no-cache")
    );

    let head = respond(&root, &Method::HEAD, "/assets/index-abc123.js")
        .await
        .unwrap();
    assert_eq!(head.headers()["content-length"], "14");
    let (status, _, _, _, body) = parts(head).await;
    assert_eq!((status, body.as_str()), (200, ""));
}

#[tokio::test]
async fn api_paths_and_other_methods_are_not_bundle_requests() {
    let (_dir, root) = bundle();
    for path in [
        "/v1",
        "/v1/unknown",
        "/mcp",
        "/mcp/read-only",
        "/api/v1/capabilities",
        "/health",
        "/.well-known/oauth-protected-resource",
        "/oauth",
        "/oauth/authorize",
        "/oauth/unknown",
    ] {
        assert!(is_api_path(path), "{path}");
        assert!(respond(&root, &Method::GET, path).await.is_none(), "{path}");
    }
    // Look-alike client routes are not API paths.
    for path in ["/v1x", "/mcpanel", "/apiary", "/healthy", "/oauthx"] {
        assert!(!is_api_path(path), "{path}");
    }
    for method in [Method::POST, Method::PUT, Method::DELETE, Method::PATCH] {
        assert!(respond(&root, &method, "/").await.is_none(), "{method}");
    }
}

#[tokio::test]
async fn traversal_hidden_files_and_symlinks_are_never_served() {
    let (dir, root) = bundle();
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.path().join("outside.txt"), root.join("link.txt")).unwrap();
    for path in [
        "/../outside.txt",
        "/assets/../../outside.txt",
        "/%2e%2e/outside.txt",
        "/..%2foutside.txt",
        "/.env",
        "/assets/.hidden",
        "/assets\\..\\..\\outside.txt",
        "/link.txt",
    ] {
        let (status, ct, _, nosniff, body) = get(&root, path).await;
        assert_eq!(status, 404, "{path}");
        assert_eq!(ct, "text/plain; charset=utf-8", "{path}");
        assert_eq!(nosniff, "nosniff", "{path}");
        assert!(
            !body.contains("outside") && !body.contains("SECRET"),
            "{path}"
        );
    }
}

#[tokio::test]
async fn a_missing_file_with_an_extension_is_404_not_index() {
    let (_dir, root) = bundle();
    for path in ["/assets/missing.js", "/robots.txt", "/x/y.png"] {
        let (status, _, _, _, body) = get(&root, path).await;
        assert_eq!((status, body.as_str()), (404, "not found"), "{path}");
    }
}

#[tokio::test]
async fn a_missing_root_answers_404() {
    let dir = tempdir::Dir::new();
    let (status, ..) = get(&dir.path().join("absent"), "/").await;
    assert_eq!(status, 404);
}

#[test]
fn content_types() {
    assert_eq!(content_type("a.CSS"), "text/css; charset=utf-8");
    assert_eq!(
        content_type("site.webmanifest"),
        "application/manifest+json"
    );
    assert_eq!(content_type("noext"), "application/octet-stream");
    assert_eq!(content_type("x.exe"), "application/octet-stream");
}
