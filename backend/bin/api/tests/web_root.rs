// SPDX-License-Identifier: AGPL-3.0-only
//! P16.01 acceptance: `towhom-api` serves the built web client (`TOWHOM_WEB_ROOT`) next to the API on one origin
//! (blueprint §15.2 "also serves the web client bundle at /", docs/self-hosting/deployment.md).
//!
//! * configuration: unset → API only; set → a directory holding `index.html`, anything else is a configuration error
//!   naming the variable;
//! * the composed router answers `/` and client routes with `index.html`, bundle files with their type, keeps the
//!   typed JSON `404` for unknown API paths and still answers `/health` from the API;
//! * without a web root, `/` is the typed JSON `404` (API only).
//!
//! The router runs on a lazy pool that is never connected: none of these paths touches the database.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::time::Duration;

use api::root::parse_web_root;
use server_api::http::{InstanceConfig, router};
use service::harness::keyring;
use service::{QuotaConfig, Service, ServiceConfig};

fn temp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("towhom-p1601-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).expect("temp dir");
    p
}

fn bundle(tag: &str) -> PathBuf {
    let root = temp_dir(tag);
    std::fs::create_dir_all(root.join("assets")).expect("assets");
    std::fs::write(
        root.join("index.html"),
        "<!doctype html><title>ToWhom web</title>",
    )
    .expect("index");
    std::fs::write(root.join("assets/app-1.js"), "export {}").expect("js");
    root
}

#[test]
fn the_web_root_is_configured_from_the_environment() {
    let env =
        |v: Option<String>| move |k: &str| (k == "TOWHOM_WEB_ROOT").then(|| v.clone()).flatten();
    assert_eq!(parse_web_root(env(None)).expect("unset"), None);

    let root = bundle("cfg");
    assert_eq!(
        parse_web_root(env(Some(root.display().to_string()))).expect("set"),
        Some(root.clone())
    );
    let empty = temp_dir("cfg-empty");
    for bad in [
        empty.display().to_string(),
        root.join("missing").display().to_string(),
        root.join("index.html").display().to_string(),
    ] {
        let err = parse_web_root(env(Some(bad.clone()))).unwrap_err();
        assert!(err.contains("TOWHOM_WEB_ROOT"), "{bad}: {err}");
    }
    let _ = std::fs::remove_dir_all(root);
    let _ = std::fs::remove_dir_all(empty);
}

struct Reply {
    status: u16,
    head: String,
    body: String,
}

fn http(addr: &str, method: &str, path: &str) -> Reply {
    let mut s = TcpStream::connect(addr).expect("connect");
    s.set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
    )
    .expect("write");
    let mut out = String::new();
    s.read_to_string(&mut out).expect("read");
    let (head, body) = out.split_once("\r\n\r\n").expect("http reply");
    Reply {
        status: head
            .split(' ')
            .nth(1)
            .expect("status")
            .parse()
            .expect("code"),
        head: head.to_ascii_lowercase(),
        body: body.to_owned(),
    }
}

async fn serve(web_root: Option<PathBuf>) -> String {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://nobody@127.0.0.1:1/none")
        .expect("lazy pool");
    let service = Service::new(
        pool,
        keyring(),
        ServiceConfig {
            quota: QuotaConfig::default(),
        },
    );
    let app = router(
        service,
        InstanceConfig {
            web_root,
            ..InstanceConfig::default()
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr").to_string();
    tokio::spawn(server_api::http::serve(listener, app));
    addr
}

#[tokio::test(flavor = "multi_thread")]
async fn the_router_serves_the_bundle_beside_the_api() {
    let root = bundle("router");
    let addr = serve(Some(root.clone())).await;
    let a = addr.clone();
    tokio::task::spawn_blocking(move || {
        for path in ["/", "/inbox", "/auth/callback"] {
            let r = http(&a, "GET", path);
            assert_eq!(r.status, 200, "{path}");
            assert!(
                r.head.contains("content-type: text/html"),
                "{path}: {}",
                r.head
            );
            assert!(r.body.contains("ToWhom web"), "{path}");
        }
        let js = http(&a, "GET", "/assets/app-1.js");
        assert_eq!(js.status, 200);
        assert!(
            js.head.contains("content-type: text/javascript"),
            "{}",
            js.head
        );
        assert!(js.head.contains("immutable"), "{}", js.head);

        // The API keeps its own paths: the typed JSON 404 with a request ID, and the health route.
        let unknown = http(&a, "GET", "/v1/no-such-route");
        assert_eq!(unknown.status, 404);
        let v: serde_json::Value = serde_json::from_str(&unknown.body).expect("json 404");
        assert_eq!(v["error"]["code"], "not_found", "{v}");
        assert!(unknown.head.contains("x-request-id"), "{}", unknown.head);
        let health = http(&a, "GET", "/health");
        assert_eq!(health.status, 200);
        assert!(health.body.contains("\"status\""), "{}", health.body);
        // A write to a client route is not a bundle request.
        assert_eq!(http(&a, "POST", "/inbox").status, 404);
        // Traversal out of the bundle never reads a file.
        let t = http(&a, "GET", "/assets/../../etc/passwd");
        assert!(!t.body.contains("root:"), "{}", t.body);
    })
    .await
    .expect("client");
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_web_root_the_api_answers_alone() {
    let addr = serve(None).await;
    tokio::task::spawn_blocking(move || {
        let r = http(&addr, "GET", "/");
        assert_eq!(r.status, 404);
        let v: serde_json::Value = serde_json::from_str(&r.body).expect("json 404");
        assert_eq!(v["error"]["code"], "not_found", "{v}");
    })
    .await
    .expect("client");
}
