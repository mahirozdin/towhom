// SPDX-License-Identifier: AGPL-3.0-only
//! P4.06 acceptance: the Rust client generated from `contracts/openapi.yaml` (I-16) builds requests with the
//! §13.2 headers, decodes success bodies, turns the typed JSON error into `ClientError::Api`, reads
//! `Retry-After` on 429 and carries the blueprint §13.2 status map. Expected values come from
//! docs/api/rest.md, not from the generator.

use server_api::generated::{
    self as api, Capabilities, ClientError, ErrorCode, MobilePushMode, Response, headers,
};

fn response<'a>(status: u16, hdrs: &'a [(String, String)], body: &'a [u8]) -> Response<'a> {
    Response {
        status,
        headers: hdrs,
        body,
    }
}

#[test]
fn status_map_matches_blueprint() {
    assert_eq!(ErrorCode::RateLimited.status(), 429);
    assert_eq!(ErrorCode::Conflict.status(), 409);
    assert_eq!(ErrorCode::CursorExpired.status(), 410);
    assert_eq!(ErrorCode::InvalidPolicy.status(), 422);
    assert_eq!(ErrorCode::ScopeRequired.status(), 403);
    assert_eq!(ErrorCode::ProviderUnavailable.status(), 503);
    assert_eq!(ErrorCode::CursorExpired.as_str(), "cursor_expired");
}

#[test]
fn header_names_and_version() {
    assert_eq!(headers::REQUEST_ID, "X-Request-Id");
    assert_eq!(headers::IDEMPOTENCY_KEY, "Idempotency-Key");
    assert_eq!(headers::IF_MATCH, "If-Match");
    assert_eq!(headers::ETAG, "ETag");
    assert_eq!(headers::RETRY_AFTER, "Retry-After");
    assert_eq!(api::API_VERSION, "1.0.0");
}

#[test]
fn capabilities_request_is_public_get_with_request_id() {
    let req = api::get_capabilities_request(Some("req_abc"));
    assert_eq!(req.method, "GET");
    assert_eq!(req.path, "/v1/capabilities");
    assert!(!req.authenticated, "capabilities is a public handshake");
    assert_eq!(req.headers, vec![("X-Request-Id", "req_abc".to_string())]);
    assert_eq!(
        req.url("https://mail.example.org/"),
        "https://mail.example.org/v1/capabilities"
    );
    assert!(api::get_health_request(None).headers.is_empty());
}

#[test]
fn decodes_capabilities() {
    let body = br#"{"instance":{"name":"Example","official":false},"api":{"current":"1.0.0","supported":["1.0"]},
        "features":["smart_boxes"],"push":{"web_push":true,"mobile":"official_relay"},"future_field":1}"#;
    let caps: Capabilities = api::get_capabilities_decode(&response(200, &[], body)).unwrap();
    assert_eq!(caps.instance.name, "Example");
    assert!(!caps.instance.official);
    assert_eq!(caps.api.supported, vec!["1.0".to_string()]);
    assert_eq!(caps.features, vec!["smart_boxes".to_string()]);
    assert!(caps.push.web_push);
    assert_eq!(caps.push.mobile, MobilePushMode::OfficialRelay);
}

#[test]
fn typed_error_with_retry_after() {
    let body = br#"{"error":{"code":"rate_limited","message":"Try again later","retryable":true,"request_id":"req_123"}}"#;
    let hdrs = [("retry-after".to_string(), "30".to_string())];
    match api::get_health_decode(&response(429, &hdrs, body)) {
        Err(ClientError::Api {
            status,
            error,
            retry_after,
        }) => {
            assert_eq!(status, 429);
            assert_eq!(error.code, ErrorCode::RateLimited);
            assert_eq!(error.message, "Try again later");
            assert!(error.retryable);
            assert_eq!(error.request_id, "req_123");
            assert_eq!(retry_after, Some(30));
        }
        other => panic!("expected an API error, got {other:?}"),
    }
}

#[test]
fn non_envelope_error_is_unexpected_never_success() {
    match api::get_health_decode(&response(502, &[], b"<html>bad gateway</html>")) {
        Err(ClientError::Unexpected { status, .. }) => assert_eq!(status, 502),
        other => panic!("expected Unexpected, got {other:?}"),
    }
    match api::get_health_decode(&response(200, &[], b"{not json")) {
        Err(ClientError::Unexpected { status, .. }) => assert_eq!(status, 200),
        other => panic!("expected Unexpected, got {other:?}"),
    }
}

#[test]
fn error_envelope_serializes_to_the_contract_shape() {
    let envelope = api::Error {
        error: api::ErrorBody {
            code: ErrorCode::ScopeRequired,
            message: "Missing scope".to_string(),
            retryable: false,
            request_id: "req_1".to_string(),
        },
    };
    assert_eq!(
        serde_json::to_string(&envelope).unwrap(),
        r#"{"error":{"code":"scope_required","message":"Missing scope","retryable":false,"request_id":"req_1"}}"#
    );
}
