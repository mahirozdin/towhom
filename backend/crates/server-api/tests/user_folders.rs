// SPDX-License-Identifier: AGPL-3.0-only
//! P25.03 acceptance over HTTP, rows 2, 3 and 9 (docs/development/folders/p25-folders-and-filters.md; E17, I-09,
//! I-11): `/v1/user-folders` belongs to one user. Expected values come from the specification, ADR-0037 and
//! docs/api/rest.md. The rules of names, pins and repeats are in service/tests/user_folders.rs.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use server_api::generated as wire;
use server_api::http::{InstanceConfig, MAX_BODY, router};
use service::harness::*;

const F1: &str = "01900000-0000-7000-8000-0000000f2501";
const F2: &str = "01900000-0000-7000-8000-0000000f2502";
const UNKNOWN: &str = "01900000-0000-7000-8000-0000000f25ff";
const EMPTY: &str = r#"{"version":1,"senders":[],"cards":[],"except":{"senders":[],"rows":[]}}"#;

async fn call(app: &Router, req: wire::Request, token: &str) -> (u16, Value) {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {token}"));
    let body = match req.body {
        Some(json) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        None => Body::empty(),
    };
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(body).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.expect("body").to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// `(status, code, message)` of an error answer.
fn error(r: &(u16, Value)) -> (u16, &str, &str) {
    let e = &r.1["error"];
    (
        r.0,
        e["code"].as_str().unwrap_or_default(),
        e["message"].as_str().unwrap_or_default(),
    )
}

fn create(id: &str, name: &str, key: &str, org: Option<&str>) -> wire::Request {
    wire::create_user_folder_request(
        key,
        None,
        org,
        &wire::UserFolderCreate {
            folder_id: id.to_owned(),
            name: name.to_owned(),
            icon: None,
            color: None,
            definition: None,
            pinned: None,
        },
    )
}

fn rename(id: &str, name: &str, key: &str, org: Option<&str>) -> wire::Request {
    let update = wire::UserFolderUpdate {
        name: Some(name.to_owned()),
        icon: None,
        color: None,
        position: None,
        notify: None,
        pinned: None,
        pin_position: None,
        replaces: None,
    };
    wire::update_user_folder_request(id, key, None, org, &update)
}

fn save(
    id: &str,
    revision: Option<&str>,
    text: &str,
    key: &str,
    org: Option<&str>,
) -> wire::Request {
    let body = wire::UserFolderFilter {
        definition: text.to_owned(),
    };
    wire::save_user_folder_filter_request(id, key, None, org, revision, &body)
}

/// Every endpoint that names a folder.
fn on_folder(id: &str, org: Option<&str>) -> [wire::Request; 3] {
    [
        rename(id, "Benim", "x1", org),
        save(id, Some("\"1\""), EMPTY, "x2", org),
        wire::delete_user_folder_request(id, "x3", None, org),
    ]
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_are_their_owners_alone() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let a = Some(ORG_A);
    let r = call(&app, create(F1, "Faturalar", "c1", a), &owner).await;
    assert_eq!(r.0, 200, "{}", r.1);
    let list = |org| wire::list_user_folders_request(None, org);
    let (status, mine) = call(&app, list(a), &owner).await;
    assert_eq!(status, 200);
    assert_eq!(mine["folders"].as_array().map(Vec::len), Some(1));
    assert_eq!(mine["folders"][0], r.1);
    // Shared rule 3 and the limits of ADR-0037.
    assert_eq!(
        mine["fields"],
        json!([
            "from",
            "to_cc",
            "subject",
            "has_attachment",
            "size",
            "account"
        ])
    );
    assert_eq!(
        (&mine["changes"], &mine["history_days"]),
        (&json!([]), &json!(90))
    );
    assert_eq!(
        mine["limits"],
        json!({"folders":200,"pinned":8,"name_characters":80,"definition_bytes":65536,
               "senders":500,"cards":16,"rows":8,"values":50})
    );

    // Row 2: a member of the same shared mailbox, another tenant, a member without a mailbox, a stranger.
    for (who, org) in [
        (U_READER_A, a),
        (U_TEAM_A, a),
        (U_NOGRANT_A, a),
        (U_OWNER_B, a),
        (U_OWNER_B, Some(ORG_B)),
        (U_PERSONAL, None),
        (U_OUTSIDER, a),
    ] {
        let t = token(who);
        for (foreign, unknown) in on_folder(F1, org).into_iter().zip(on_folder(UNKNOWN, org)) {
            let what = format!("{who} {org:?} {} {}", foreign.method, foreign.path);
            let (mut x, mut y) = (call(&app, foreign, &t).await, call(&app, unknown, &t).await);
            assert_eq!(error(&x).0, 404, "{what}");
            // Nothing tells a foreign folder from an unknown one.
            for r in [&mut x, &mut y] {
                r.1["error"]["request_id"].take();
            }
            assert_eq!(x, y, "{what}");
        }
        let r = call(&app, list(org), &t).await;
        match r.0 {
            200 => assert_eq!(r.1["folders"], json!([]), "{who}"),
            _ => assert_eq!(error(&r).0, 404, "{who}"),
        }
    }
    let nobody = token(U_NOGRANT_A);
    assert_eq!(call(&app, list(a), &nobody).await.0, 404);
    assert_eq!(call(&app, create(F2, "Yok", "n1", a), &nobody).await.0, 404);
    // The database alone keeps another tenant out as well.
    let rows = f
        .app_rows_as(U_OWNER_B, "SELECT id FROM user_folders")
        .await;
    assert_eq!(rows.expect("no tenant in scope"), 0);
    assert_eq!(call(&app, list(a), &owner).await.1, mine, "nothing changed");
}

/// Row 3.
#[tokio::test(flavor = "multi_thread")]
async fn no_agent_reaches_a_folder() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let a = Some(ORG_A);
    assert_eq!(
        call(&app, create(F1, "Faturalar", "c1", a), &owner).await.0,
        200
    );
    let scopes: Vec<String> = [
        tenancy::scopes::AGENT_SCOPES,
        tenancy::scopes::HIGH_RISK_SCOPES,
    ]
    .concat()
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    let grant = |audience, scopes| wire::AgentGrantCreate {
        principal_id: "assistant".to_owned(),
        audience,
        scopes,
        account_ids: vec![ACCT_A.to_owned()],
        expires_at: None,
    };
    let ask =
        |key: &str, g: &wire::AgentGrantCreate| wire::create_agent_grant_request(key, None, a, g);
    let mut tokens = Vec::new();
    for (key, audience) in [
        ("g1", wire::AgentAudience::Rest),
        ("g2", wire::AgentAudience::Mcp),
    ] {
        let r = call(&app, ask(key, &grant(audience, scopes.clone())), &owner).await;
        assert_eq!(r.0, 200, "{}", r.1);
        tokens.push(r.1["token"].as_str().expect("token").to_owned());
    }
    let every = || {
        let mut all = vec![
            wire::list_user_folders_request(None, None),
            create(F2, "Ajan", "a1", None),
        ];
        all.extend(on_folder(F1, None));
        all
    };
    for request in every() {
        let path = request.path.clone();
        let r = call(&app, request, &tokens[0]).await;
        assert_eq!(
            (error(&r).0, error(&r).1),
            (403, "scope_required"),
            "{path}"
        );
    }
    // A token for MCP is no token for REST.
    for request in every() {
        assert_eq!(call(&app, request, &tokens[1]).await.0, 401);
    }
    // No grant can hold a folder scope, and no tool names one.
    for scope in ["folders:read", "folders:write"] {
        assert!(!tenancy::scopes::is_grantable(scope));
        let g = grant(wire::AgentAudience::Rest, vec![scope.to_owned()]);
        assert_eq!(call(&app, ask(scope, &g), &owner).await.0, 400, "{scope}");
    }
    let tools = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../contracts/mcp");
    let mut read = 0;
    for file in std::fs::read_dir(tools).expect("contracts/mcp") {
        let text = std::fs::read_to_string(file.expect("file").path()).expect("tool");
        read += 1;
        for word in ["folders:", "user_folder", "user-folder", "placement"] {
            assert!(!text.contains(word), "a tool contract names {word}");
        }
    }
    assert!(read > 10);
}

/// Row 9 and the header `If-Match`.
#[tokio::test(flavor = "multi_thread")]
async fn a_large_filter_is_saved_and_one_byte_more_is_refused_with_its_code() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let a = Some(ORG_A);
    assert_eq!(
        call(&app, create(F1, "Faturalar", "c1", a), &owner).await.0,
        200
    );
    // Exactly `size` bytes, nearly all of them escaped quotes.
    let full = |size: usize| {
        let with = |text: &str| {
            format!(
                r#"{{"version":1,"senders":[],"cards":[{{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{{"field":"subject","any":["{text}"]}}]}}],"except":{{"senders":[],"rows":[]}}}}"#
            )
        };
        let left = size - with("").len();
        let text = with(&format!(
            "{}{}",
            "a".repeat(left % 2),
            "\\\"".repeat(left / 2)
        ));
        assert_eq!(text.len(), size);
        text
    };
    let max = domain::folder::MAX_DEFINITION_BYTES;
    let big = save(F1, Some("\"1\""), &full(max), "f1", a);
    let sent = big.body.as_ref().map_or(0, |b| b.len());
    assert!(
        sent > 2 * MAX_BODY - 1024,
        "{sent} bytes are over the usual limit"
    );
    let r = call(&app, big, &owner).await;
    assert_eq!((r.0, &r.1["definition"]), (200, &json!(full(max))));
    let over = call(
        &app,
        save(F1, Some("\"2\""), &full(max + 1), "f2", a),
        &owner,
    )
    .await;
    assert_eq!(error(&over), (422, "invalid_policy", "too_large"));
    // The same for a new folder.
    let mut body = json!({"folder_id": F2, "name": "Yeni", "definition": full(max)});
    let mut new = create(F2, "Yeni", "c2", a);
    new.body = Some(body.to_string());
    assert_eq!(call(&app, new, &owner).await.0, 200);
    body["definition"] = json!(full(max + 1));
    let mut new = create(UNKNOWN, "Yeni 2", "c3", a);
    body["folder_id"] = json!(UNKNOWN);
    new.body = Some(body.to_string());
    assert_eq!(
        error(&call(&app, new, &owner).await),
        (422, "invalid_policy", "too_large")
    );

    let missing = call(&app, save(F1, None, EMPTY, "f3", a), &owner).await;
    assert_eq!(
        error(&missing),
        (400, "bad_request", "If-Match is required")
    );
    for bad in ["*", "W/\"2\"", "\"\"", "two"] {
        let r = call(&app, save(F1, Some(bad), EMPTY, "f4", a), &owner).await;
        assert_eq!((error(&r).0, error(&r).1), (400, "bad_request"), "{bad}");
    }
    let stale = call(&app, save(F1, Some("\"1\""), EMPTY, "f5", a), &owner).await;
    assert_eq!(error(&stale), (409, "conflict", "stale_revision"));
    assert_eq!(
        call(&app, save(F1, Some("2"), EMPTY, "f6", a), &owner)
            .await
            .0,
        200
    );
    let used = call(&app, create(F1, "Başka", "c4", a), &owner).await;
    assert_eq!(error(&used), (409, "conflict", "id_in_use"));
    let named = call(&app, rename(F2, " FATURALAR", "u1", a), &owner).await;
    assert_eq!(error(&named), (422, "invalid_policy", "name_in_use"));
    let gone = wire::delete_user_folder_request(F1, "d1", None, a);
    assert_eq!(
        call(&app, gone, &owner).await,
        (200, json!({"folder_id": F1}))
    );
    // The export over HTTP.
    let r = call(
        &app,
        wire::export_account_data_request("e1", None, a),
        &owner,
    )
    .await;
    assert_eq!(r.0, 200, "{}", r.1);
    let folders = &r.1["folders"];
    assert_eq!(folders["folders"].as_array().map(Vec::len), Some(2));
    assert_eq!(folders["operations"].as_array().map(Vec::len), Some(5));
    assert!(folders["folders"][1]["deleted_at"].is_string());
}
