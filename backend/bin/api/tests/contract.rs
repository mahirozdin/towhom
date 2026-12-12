// SPDX-License-Identifier: AGPL-3.0-only
//! P4.15 acceptance: the `towhom-api` process speaks the P4.06 contract (`contracts/openapi.yaml`). Bodies are
//! decoded with the wire types generated from that file (`server_api::generated`, drift-checked by
//! `contracts:check`), so a stub body that leaves the contract fails here: every error is the typed envelope
//! `{"error": {code, message, retryable, request_id}}` with the status of its code, and every response, `GET
//! /health` included, carries `X-Request-Id` (a valid one echoed, otherwise generated) and `Cache-Control: no-store`.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;

use api::ProviderMode;
use server_api::generated::{self as wire, ErrorCode};

fn start() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr").to_string();
    thread::spawn(move || api::serve(listener, ProviderMode::Fake));
    addr
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        let mut found = self
            .headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case(name));
        let first = found.next().map(|(_, v)| v.as_str());
        assert!(found.next().is_none(), "{name} sent twice");
        first
    }

    fn request_id(&self) -> &str {
        self.header(wire::headers::REQUEST_ID)
            .expect("X-Request-Id on every response")
    }
}

fn send(addr: &str, raw: &str) -> Reply {
    send_bytes(addr, raw.as_bytes())
}

fn send_bytes(addr: &str, raw: &[u8]) -> Reply {
    let mut s = TcpStream::connect(addr).expect("connect");
    s.write_all(raw).expect("write");
    let mut out = String::new();
    s.read_to_string(&mut out).expect("read");
    let (head, body) = out.split_once("\r\n\r\n").expect("header end");
    let mut lines = head.split("\r\n");
    let status_line = lines.next().expect("status line");
    let status = status_line
        .split(' ')
        .nth(1)
        .and_then(|c| c.parse().ok())
        .expect("status code");
    let headers = lines
        .map(|l| {
            let (n, v) = l.split_once(':').expect("header line");
            (n.to_string(), v.trim().to_string())
        })
        .collect();
    Reply {
        status,
        headers,
        body: body.to_string(),
    }
}

/// The contract's `RequestId` schema: `^[A-Za-z0-9._-]+$`, 1..=128 characters.
fn is_contract_request_id(v: &str) -> bool {
    (1..=128).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn error_of(r: &Reply) -> wire::ErrorBody {
    assert_eq!(r.header("Content-Type"), Some("application/json"));
    assert_eq!(r.header("Cache-Control"), Some("no-store"));
    let e: wire::Error = serde_json::from_str(&r.body)
        .unwrap_or_else(|e| panic!("not the contract error envelope ({e}): {}", r.body));
    assert_eq!(
        e.error.request_id,
        r.request_id(),
        "body request_id equals the header"
    );
    assert!(!e.error.message.is_empty());
    assert!(
        !e.error.retryable,
        "a malformed or unknown request is not retryable"
    );
    e.error
}

#[test]
fn health_is_the_contract_health_and_carries_a_generated_request_id() {
    let addr = start();
    let r = send(&addr, "GET /health HTTP/1.1\r\nHost: x\r\n\r\n");
    assert_eq!(r.status, 200);
    let h: wire::Health = serde_json::from_str(&r.body).expect("Health schema");
    assert_eq!(h.provider, "fake");
    assert!(is_contract_request_id(r.request_id()), "{}", r.request_id());
    assert_eq!(r.header("Cache-Control"), Some("no-store"));
    let again = send(&addr, "GET /health HTTP/1.1\r\n\r\n");
    assert_ne!(
        again.request_id(),
        r.request_id(),
        "generated IDs are unique per request"
    );
}

#[test]
fn a_valid_request_id_is_echoed_on_success_and_on_errors() {
    let addr = start();
    let r = send(
        &addr,
        "GET /health HTTP/1.1\r\nX-Request-Id: req_123\r\n\r\n",
    );
    assert_eq!(r.status, 200);
    assert_eq!(r.request_id(), "req_123");
    // Header names are case-insensitive.
    let r = send(
        &addr,
        "GET /v1/nope HTTP/1.1\r\nx-request-id: Trace.A-9_z\r\n\r\n",
    );
    assert_eq!(r.status, 404);
    assert_eq!(r.request_id(), "Trace.A-9_z");
    assert_eq!(error_of(&r).request_id, "Trace.A-9_z");
}

#[test]
fn a_valid_request_id_is_echoed_past_a_non_utf8_header() {
    let addr = start();
    // A header value with a raw Latin-1 byte (0xE9) before or after X-Request-Id must not stop header reading.
    for raw in [
        &b"GET /health HTTP/1.1\r\nX-Note: caf\xe9\r\nX-Request-Id: req_123\r\n\r\n"[..],
        &b"GET /health HTTP/1.1\r\nX-Request-Id: req_123\r\nX-Note: caf\xe9\r\n\r\n"[..],
    ] {
        let r = send_bytes(&addr, raw);
        assert_eq!(r.status, 200);
        assert_eq!(r.request_id(), "req_123", "{raw:?}");
    }
    // A non-UTF-8 X-Request-Id value itself is invalid and replaced with a generated ID.
    let r = send_bytes(
        &addr,
        b"GET /health HTTP/1.1\r\nX-Request-Id: req_\xe9\r\n\r\n",
    );
    assert_eq!(r.status, 200);
    assert!(is_contract_request_id(r.request_id()), "{}", r.request_id());
    assert!(r.request_id() != "req_", "{}", r.request_id());
}

#[test]
fn an_invalid_request_id_is_replaced_with_a_generated_one() {
    let addr = start();
    let too_long = "a".repeat(129);
    for bad in ["", "has space", "ünicode", "a/b", too_long.as_str()] {
        let r = send(
            &addr,
            &format!("GET /health HTTP/1.1\r\nX-Request-Id: {bad}\r\n\r\n"),
        );
        assert_eq!(r.status, 200);
        let rid = r.request_id();
        assert!(
            rid != bad.trim() && is_contract_request_id(rid),
            "{bad:?} -> {rid}"
        );
    }
}

#[test]
fn unknown_path_is_the_typed_not_found_error() {
    let addr = start();
    let r = send(&addr, "GET /v1/messages HTTP/1.1\r\n\r\n");
    let e = error_of(&r);
    assert_eq!(e.code, ErrorCode::NotFound);
    assert_eq!(r.status, e.code.status());
}

#[test]
fn malformed_request_line_is_the_typed_bad_request_error() {
    let addr = start();
    for raw in ["\r\n\r\n", "GET\r\n\r\n", "GET /health FTP/1.0\r\n\r\n"] {
        let r = send(&addr, raw);
        let e = error_of(&r);
        assert_eq!(e.code, ErrorCode::BadRequest, "{raw:?}");
        assert_eq!(r.status, e.code.status(), "{raw:?}");
        assert!(is_contract_request_id(r.request_id()));
    }
}

#[test]
fn wrong_method_on_health_is_405_with_the_envelope_and_allow() {
    let addr = start();
    let r = send(
        &addr,
        "DELETE /health HTTP/1.1\r\nX-Request-Id: req_m\r\n\r\n",
    );
    assert_eq!(r.status, 405);
    assert_eq!(r.header("Allow"), Some("GET"));
    // The contract has no method code: the closest typed code, a malformed request, with the HTTP 405 status.
    let e = error_of(&r);
    assert_eq!(e.code, ErrorCode::BadRequest);
    assert_eq!(e.request_id, "req_m");
}
