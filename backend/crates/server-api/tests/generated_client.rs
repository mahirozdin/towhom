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

// P4.14: codes are additive (contract `ErrorCode`: "clients treat an unknown code by its status"), so an
// unknown code keeps the envelope instead of collapsing into `Unexpected` (same rule as the TS client).

#[test]
fn unknown_error_code_keeps_the_envelope() {
    let body = br#"{"error":{"code":"quota_exceeded","message":"Monthly quota used","retryable":true,"request_id":"req_q1"}}"#;
    let hdrs = [("Retry-After".to_string(), " 120 ".to_string())];
    let err = api::get_health_decode(&response(429, &hdrs, body)).unwrap_err();
    match &err {
        ClientError::UnknownCode {
            status,
            code,
            message,
            retryable,
            request_id,
            retry_after,
        } => {
            assert_eq!(*status, 429);
            assert_eq!(code, "quota_exceeded");
            assert_eq!(message, "Monthly quota used");
            assert!(*retryable);
            assert_eq!(request_id, "req_q1");
            assert_eq!(*retry_after, Some(120));
        }
        other => panic!("expected UnknownCode, got {other:?}"),
    }
    assert_eq!(err.to_string(), "429 quota_exceeded: Monthly quota used");
}

#[test]
fn unknown_code_with_a_broken_envelope_stays_unexpected() {
    // Missing request_id and a non-string code: not the typed JSON error at all.
    for body in [
        &br#"{"error":{"code":"quota_exceeded","message":"x","retryable":false}}"#[..],
        &br#"{"error":{"code":7,"message":"x","retryable":false,"request_id":"req_1"}}"#[..],
        &br#"{"error":{"code":"","message":"x","retryable":false,"request_id":"req_1"}}"#[..],
    ] {
        match api::get_health_decode(&response(500, &[], body)) {
            Err(ClientError::Unexpected { status, .. }) => assert_eq!(status, 500),
            other => panic!("expected Unexpected, got {other:?}"),
        }
    }
}

// P4.16: the typed JSON error is an object (docs/api/rest.md); serde would read a JSON array positionally
// into the struct fields, so an array in place of the envelope or its `error` body must stay `Unexpected`.

#[test]
fn json_array_is_never_an_error_envelope() {
    for (status, body) in [
        (
            429,
            &br#"{"error":["quota_exceeded","msg",true,"req_q1"]}"#[..],
        ),
        (
            403,
            &br#"{"error":["scope_required","msg",false,"req_1"]}"#[..],
        ),
        (
            403,
            &br#"[{"code":"scope_required","message":"m","retryable":false,"request_id":"req_1"}]"#
                [..],
        ),
        (
            429,
            &br#"[{"code":"quota_exceeded","message":"m","retryable":true,"request_id":"req_q1"}]"#
                [..],
        ),
    ] {
        match api::get_health_decode(&response(status, &[], body)) {
            Err(ClientError::Unexpected { status: s, .. }) => assert_eq!(s, status),
            other => panic!(
                "expected Unexpected for {}, got {other:?}",
                String::from_utf8_lossy(body)
            ),
        }
    }
}

// P4.18: only the `error` object is the contract; an extra top-level field the JSON number model cannot hold
// (`1e400`) must not turn a valid envelope into `Unexpected` and drop `Retry-After`.

#[test]
fn unrepresentable_extra_field_keeps_the_error_envelope() {
    let hdrs = [("Retry-After".to_string(), "120".to_string())];
    let known = br#"{"error":{"code":"rate_limited","message":"Slow down","retryable":true,"request_id":"req_r1"},"diagnostic":1e400}"#;
    match api::get_health_decode(&response(429, &hdrs, known)) {
        Err(ClientError::Api {
            status,
            error,
            retry_after,
        }) => {
            assert_eq!(status, 429);
            assert_eq!(error.code, ErrorCode::RateLimited);
            assert_eq!(error.request_id, "req_r1");
            assert_eq!(retry_after, Some(120));
        }
        other => panic!("expected an API error, got {other:?}"),
    }
    let unknown = br#"{"diagnostic":-1e400,"error":{"code":"quota_exceeded","message":"m","retryable":true,"request_id":"req_q2"},"extra":[1e999]}"#;
    match api::get_health_decode(&response(429, &hdrs, unknown)) {
        Err(ClientError::UnknownCode {
            code, retry_after, ..
        }) => {
            assert_eq!(code, "quota_exceeded");
            assert_eq!(retry_after, Some(120));
        }
        other => panic!("expected UnknownCode, got {other:?}"),
    }
    // The `error` object itself is still decoded strictly: an unrepresentable field inside it, or a
    // missing `error`, is not the typed JSON error.
    for body in [
        &br#"{"error":{"code":"rate_limited","message":"m","retryable":true,"request_id":"req_1","n":1e400}}"#[..],
        &br#"{"diagnostic":1e400}"#[..],
        &br#"{"error":null,"diagnostic":1}"#[..],
    ] {
        match api::get_health_decode(&response(429, &hdrs, body)) {
            Err(ClientError::Unexpected { status, .. }) => assert_eq!(status, 429),
            other => panic!(
                "expected Unexpected for {}, got {other:?}",
                String::from_utf8_lossy(body)
            ),
        }
    }
}

// P4.19: JSON with a repeated key is not the typed error. `serde_json::Value` keeps the last key, so a
// decode through it would accept `{"error":[],"error":{...}}`; the direct parse rejected it, and so must the
// client, at the top level and inside the `error` object.

#[test]
fn duplicate_key_is_never_an_error_envelope() {
    for body in [
        &br#"{"error":[],"error":{"code":"scope_required","message":"m","retryable":false,"request_id":"req_d1"}}"#[..],
        &br#"{"error":{"code":"scope_required","message":"m","retryable":false,"request_id":"req_d1"},"error":{"code":"scope_required","message":"m","retryable":false,"request_id":"req_d1"}}"#[..],
        &br#"{"error":{"code":"internal","code":"scope_required","message":"m","retryable":false,"request_id":"req_d2"}}"#[..],
        &br#"{"error":{"code":"scope_required","message":"m","retryable":false,"retryable":true,"request_id":"req_d3"}}"#[..],
        &br#"{"error":{"code":"brand_new_code","message":"m","message":"n","retryable":false,"request_id":"req_d4"}}"#[..],
    ] {
        match api::get_health_decode(&response(403, &[], body)) {
            Err(ClientError::Unexpected { status, .. }) => assert_eq!(status, 403),
            other => panic!(
                "expected Unexpected for {}, got {other:?}",
                String::from_utf8_lossy(body)
            ),
        }
    }
    // The same envelope without the repeated key is the typed error.
    let ok = br#"{"error":{"code":"scope_required","message":"m","retryable":false,"request_id":"req_d1"}}"#;
    match api::get_health_decode(&response(403, &[], ok)) {
        Err(ClientError::Api { status, error, .. }) => {
            assert_eq!(status, 403);
            assert_eq!(error.code, ErrorCode::ScopeRequired);
        }
        other => panic!("expected an API error, got {other:?}"),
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

// P5.13: path, query and body support of the generator (expected values from docs/api/rest.md).

#[test]
fn changes_request_encodes_path_and_query() {
    let req = api::get_account_changes_request(
        "0190a/b",
        "c+u r/s=",
        Some(50),
        Some("req_1"),
        Some("0190-org"),
    );
    assert_eq!(req.method, "GET");
    assert_eq!(
        req.path,
        "/v1/accounts/0190a%2Fb/changes?cursor=c%2Bu%20r%2Fs%3D&limit=50"
    );
    assert!(req.authenticated);
    assert_eq!(req.body, None);
    assert_eq!(
        req.headers,
        vec![
            ("X-Request-Id", "req_1".to_string()),
            ("X-Organization-Id", "0190-org".to_string())
        ]
    );
    let first = api::get_account_snapshot_request("a", None, None, None, None);
    assert_eq!(first.path, "/v1/accounts/a/snapshot");
}

#[test]
fn action_request_carries_idempotency_key_and_json_body() {
    let body = api::MailActionRequest {
        account_id: "acc".to_string(),
        action: api::MailActionKind::SetRead,
        message_ids: vec!["m1".to_string()],
        value: Some(true),
        target_folder_id: None,
        also_folder_ids: None,
        from_folder_id: None,
    };
    let req = api::create_action_request("key-1", None, None, &body);
    assert_eq!((req.method, req.path.as_str()), ("POST", "/v1/actions"));
    assert_eq!(req.headers, vec![("Idempotency-Key", "key-1".to_string())]);
    assert_eq!(
        req.body.as_deref(),
        Some(r#"{"account_id":"acc","action":"set_read","message_ids":["m1"],"value":true}"#)
    );
}

#[test]
fn decodes_an_operation() {
    let body = br#"{"operation_id":"0190","status":"accepted","provider_confirmed":false,"revision":1,"request_id":"r"}"#;
    let op = api::get_operation_decode(&response(200, &[], body)).unwrap();
    assert_eq!(op.status, api::OperationStatus::Accepted);
    assert!(!op.provider_confirmed);
}
