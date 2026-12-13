// SPDX-License-Identifier: AGPL-3.0-only
//! P4.05 acceptance (backend half of `verify:smoke`): the API process serves `GET /health` over real
//! HTTP on a loopback socket with the fake-provider stub, rejects other methods and paths, and refuses to
//! start without a provider.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;
use std::thread;

use api::{Config, ProviderMode};

fn start() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr").to_string();
    thread::spawn(move || api::serve(listener, ProviderMode::Fake));
    addr
}

fn request(addr: &str, raw: &str) -> String {
    let mut s = TcpStream::connect(addr).expect("connect");
    s.write_all(raw.as_bytes()).expect("write");
    let mut out = String::new();
    s.read_to_string(&mut out).expect("read");
    out
}

#[test]
fn health_answers_ok_with_the_fake_provider() {
    let addr = start();
    let res = request(&addr, "GET /health HTTP/1.1\r\nHost: x\r\n\r\n");
    assert!(res.starts_with("HTTP/1.1 200 OK\r\n"), "{res}");
    assert!(res.contains("Content-Type: application/json\r\n"), "{res}");
    assert!(res.contains("Connection: close\r\n"), "{res}");
    assert!(
        res.ends_with(r#"{"status":"ok","provider":"fake"}"#),
        "{res}"
    );
}

#[test]
fn health_ignores_a_query_string() {
    let addr = start();
    let res = request(&addr, "GET /health?t=1 HTTP/1.1\r\n\r\n");
    assert!(res.starts_with("HTTP/1.1 200 OK\r\n"), "{res}");
}

#[test]
fn unknown_path_is_404_with_the_error_shape() {
    let addr = start();
    let res = request(&addr, "GET /v1/messages HTTP/1.1\r\n\r\n");
    assert!(res.starts_with("HTTP/1.1 404 Not Found\r\n"), "{res}");
    assert!(res.contains("X-Request-Id: req_"), "{res}");
    assert!(
        res.contains(r#"{"error":{"code":"not_found","message":"#),
        "{res}"
    );
    assert!(
        res.contains(r#""retryable":false,"request_id":"req_"#),
        "{res}"
    );
}

#[test]
fn other_methods_on_health_are_405() {
    let addr = start();
    let res = request(&addr, "POST /health HTTP/1.1\r\nContent-Length: 0\r\n\r\n");
    assert!(
        res.starts_with("HTTP/1.1 405 Method Not Allowed\r\n"),
        "{res}"
    );
    assert!(res.contains("Allow: GET\r\n"), "{res}");
}

#[test]
fn garbage_request_line_is_400_and_the_server_keeps_serving() {
    let addr = start();
    let res = request(&addr, "\r\n\r\n");
    assert!(res.starts_with("HTTP/1.1 400 Bad Request\r\n"), "{res}");
    let res = request(&addr, "GET /health HTTP/1.1\r\n\r\n");
    assert!(res.starts_with("HTTP/1.1 200 OK\r\n"), "{res}");
}

#[test]
fn config_requires_an_explicit_provider() {
    assert!(Config::from_args(Vec::<String>::new()).is_err());
    assert!(Config::from_args(["--provider", "gmail"]).is_err());
    assert!(Config::from_args(["--bogus"]).is_err());
    let c = Config::from_args(["--fake-provider", "--listen", "127.0.0.1:9"]).expect("valid");
    assert_eq!(c.provider, ProviderMode::Fake);
    assert_eq!(c.listen, "127.0.0.1:9");
    let d = Config::from_args(["--fake-provider"]).expect("valid");
    assert_eq!(d.listen, api::DEFAULT_LISTEN);
}

#[test]
fn binary_without_a_provider_exits_non_zero() {
    let out = Command::new(env!("CARGO_BIN_EXE_towhom-api"))
        .output()
        .expect("run binary");
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("--fake-provider"));
}
