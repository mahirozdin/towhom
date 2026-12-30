// SPDX-License-Identifier: AGPL-3.0-only
//! P25.03 acceptance over HTTP, rows 2, 3 and 9 (docs/development/folders/p25-folders-and-filters.md; E17, I-09,
//! I-11): `/v1/user-folders` belongs to one user. Expected values come from the specification, ADR-0037 and
//! docs/api/rest.md. The rules of names, pins and repeats are in service/tests/user_folders.rs.
//! P25.04, row 1: every case of contracts/folder-schema/examples/scenarios.v1.json through the endpoints; the other rows
//! are in service/tests/folder_operations.rs and folder_sync.rs.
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

fn operate(changes: Value, key: &str, org: Option<&str>) -> wire::Request {
    let mut request = wire::apply_folder_operation_request(
        key,
        None,
        org,
        &wire::FolderOperationRequest { changes: vec![] },
    );
    request.body = Some(json!({ "changes": changes }).to_string());
    request
}

/// Every endpoint that names a folder.
fn on_folder(id: &str, org: Option<&str>) -> [wire::Request; 6] {
    [
        operate(json!([{"pin": {"folder": id}}]), "x4", org),
        operate(
            json!([{"place": {"messages": [MSG_A[0]], "to": id}}]),
            "x5",
            org,
        ),
        wire::list_folder_operations_request(id, None, None, org),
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
        (
            &json!(["place", "add", "close", "pause", "resume", "pin"]),
            &json!(90)
        )
    );
    assert_eq!(
        mine["limits"],
        json!({"folders":200,"pinned":8,"name_characters":80,"definition_bytes":65536,
               "senders":500,"cards":16,"rows":8,"values":50})
    );

    // An operation of the owner, for its undo by others.
    let r = call(
        &app,
        operate(json!([{"resume": {"folder": F1}}]), "o1", a),
        &owner,
    )
    .await;
    assert_eq!(r.0, 200, "{}", r.1);
    let operation = r.1["operation_id"].as_str().expect("operation").to_owned();
    let undo = |id: &str, org| wire::undo_folder_operation_request(id, "x6", None, org);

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
        let pairs = on_folder(F1, org).into_iter().zip(on_folder(UNKNOWN, org));
        for (foreign, unknown) in pairs.chain([(undo(&operation, org), undo(UNKNOWN, org))]) {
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
            wire::undo_folder_operation_request(UNKNOWN, "a2", None, None),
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
    let (status, gone) = call(&app, gone, &owner).await;
    assert_eq!((status, &gone["folder_id"]), (200, &json!(F1)));
    // P25.04: the answer names the deletion, so it can be undone at once.
    let back = wire::undo_folder_operation_request(
        gone["operation_id"].as_str().expect("operation"),
        "z1",
        None,
        a,
    );
    let (status, back) = call(&app, back, &owner).await;
    assert_eq!(
        (status, back["folders"].as_array().map(Vec::len)),
        (200, Some(2))
    );
    let gone = wire::delete_user_folder_request(F1, "d2", None, a);
    assert_eq!(call(&app, gone, &owner).await.0, 200);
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
    assert_eq!(folders["operations"].as_array().map(Vec::len), Some(6));
    assert!(folders["folders"][1]["deleted_at"].is_string());
}

const FOLDERS: [(&str, &str); 3] = [("A", F1), ("B", F2), ("C", UNKNOWN)];

/// The state in the form of the scenario file, read over HTTP and, for the placements, in the database.
async fn shown(f: &ApiFixture, app: &Router, names: &[(String, String)]) -> Value {
    let owner = token(U_OWNER_A);
    let list = wire::list_user_folders_request(None, Some(ORG_A));
    let (_, list) = call(app, list, &owner).await;
    let name = |id: &str| FOLDERS.iter().find(|(_, f)| *f == id).expect("folder").0;
    let (mut filters, mut pins) = (json!({}), Vec::new());
    for v in list["folders"].as_array().expect("folders") {
        let n = name(v["folder_id"].as_str().expect("id"));
        let text = v["definition"].as_str().expect("definition");
        filters[n] = serde_json::from_str(text).expect("definition");
        if let Some(at) = v["pin_position"].as_i64() {
            pins.push((at, n));
        }
    }
    pins.sort_unstable();
    let rows = f
        .texts("SELECT message_id::text || ' ' || coalesce(folder_id::text, place) FROM folder_placements WHERE place <> 'none'")
        .await;
    let mut placed = json!({});
    for row in rows {
        let (message, to) = row.split_once(' ').expect("row");
        let (m, _) = names.iter().find(|(_, id)| id == message).expect("message");
        placed[m] = json!(if to == "primary" { to } else { name(to) });
    }
    let pins: Vec<_> = pins.into_iter().map(|(_, n)| n).collect();
    json!({"placed": placed, "pinned": pins, "filters": filters})
}

/// P25.04, row 1: after every step the server holds what the file says. Where a message is seen follows from this state
/// (domain/tests/folder_definition.rs).
#[tokio::test(flavor = "multi_thread")]
async fn every_scenario_leaves_the_state_of_the_file() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let a = Some(ORG_A);
    let file = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../contracts/folder-schema/examples/scenarios.v1.json"
    );
    let file: Value =
        serde_json::from_str(&std::fs::read_to_string(file).expect("file")).expect("JSON");
    // One message for each name of any case.
    let mut names: Vec<(String, String)> = Vec::new();
    for case in file["cases"].as_array().expect("cases") {
        for m in case["messages"].as_object().expect("messages").keys() {
            if !names.iter().any(|(n, _)| n == m) {
                let id = format!("01900000-0000-7000-8000-0000004d{:04x}", names.len());
                f.exec(&format!(
                    "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
                     VALUES ('{id}', '{ORG_A}', '{ACCT_A}', 'jmap:{id}', '01900000-0000-7000-8000-00000007a001', now(), 1)"
                ))
                .await;
                names.push((m.clone(), id));
            }
        }
    }
    // The names of folders and messages in the changes of the file become IDs.
    fn with_ids(v: &Value, names: &[(String, String)]) -> Value {
        match v {
            Value::Array(l) => l.iter().map(|v| with_ids(v, names)).collect(),
            Value::Object(o) => o
                .iter()
                .map(|(k, v)| {
                    let ids = |v: &Value| {
                        let t = v.as_str().expect("name");
                        let folder = FOLDERS.iter().find(|(n, _)| *n == t).map(|(_, id)| *id);
                        let message = names
                            .iter()
                            .find(|(n, _)| n == t)
                            .map(|(_, id)| id.as_str());
                        json!(folder.or(message).unwrap_or(t))
                    };
                    let v = match k.as_str() {
                        "folder" | "to" => ids(v),
                        "messages" | "release" => {
                            v.as_array().expect("list").iter().map(ids).collect()
                        }
                        _ => with_ids(v, names),
                    };
                    (k.clone(), v)
                })
                .collect(),
            _ => v.clone(),
        }
    }
    let of = |n: &str| FOLDERS.iter().find(|(f, _)| *f == n).expect("folder").1;
    let mut steps = 0;
    for (c, case) in file["cases"].as_array().expect("cases").iter().enumerate() {
        let title = case["name"].as_str().expect("name");
        f.exec(
            "DELETE FROM folder_placements; DELETE FROM folder_operations; DELETE FROM folder_requests;
             DELETE FROM user_folders",
        )
        .await;
        let ok = async |request: wire::Request| -> Value {
            let r = call(&app, request, &owner).await;
            assert_eq!(r.0, 200, "{title}: {}", r.1);
            r.1
        };
        for (n, folder) in case["folders"].as_object().expect("folders") {
            let mut new = create(of(n), n, &format!("{c}-{n}"), a);
            let text = folder["definition"].to_string();
            new.body = Some(json!({"folder_id": of(n), "name": n, "definition": text}).to_string());
            ok(new).await;
            if let Some(at) = folder.get("paused_at") {
                let pause = json!([{"pause": {"folder": of(n), "at": at}}]);
                ok(operate(pause, &format!("{c}-{n}-pause"), a)).await;
            }
        }
        for (m, to) in case["before"]["placed"].as_object().expect("placed") {
            let change = json!([{"place": {"messages": [m], "to": to}}]);
            ok(operate(
                with_ids(&change, &names),
                &format!("{c}-{m}-at"),
                a,
            ))
            .await;
        }
        for (i, n) in case["before"]["pinned"]
            .as_array()
            .expect("pinned")
            .iter()
            .enumerate()
        {
            let mut pin = rename(of(n.as_str().expect("name")), "", &format!("{c}-pin{i}"), a);
            pin.body = Some(json!({"pinned": true}).to_string());
            ok(pin).await;
        }
        let state = |v: &Value| json!({"placed": v["placed"], "pinned": v["pinned"], "filters": v["filters"]});
        assert_eq!(
            shown(&f, &app, &names).await,
            state(&case["before"]),
            "{title}"
        );

        // The operations on the server for one of the file.
        let mut done: Vec<(String, Vec<String>)> = Vec::new();
        let mut last_revision = 0;
        for (i, step) in case["steps"].as_array().expect("steps").iter().enumerate() {
            let key = format!("{c}-s{i}");
            let id = |v: &Value| v["operation_id"].as_str().expect("operation").to_owned();
            if let Some(op) = step.get("operation") {
                let changes = with_ids(&op["changes"], &names);
                let mut changes = changes.as_array().expect("changes").clone();
                let mut ids = Vec::new();
                if let Some(new) = changes[0].get("create").cloned() {
                    changes.remove(0);
                    let mut request = create(F2, "B", &format!("{key}c"), a);
                    request.body = Some(
                        json!({"folder_id": new["folder"], "name": "B", "definition": new["definition"].to_string()})
                            .to_string(),
                    );
                    ok(request).await;
                    let page = wire::list_folder_operations_request(F2, None, None, a);
                    ids.push(id(&ok(page).await["operations"][0]));
                }
                if let Some(gone) = changes[0].get("delete") {
                    let folder = gone["folder"].as_str().expect("folder");
                    ids.push(id(&ok(wire::delete_user_folder_request(
                        folder, &key, None, a,
                    ))
                    .await));
                } else if let Some(edit) = changes[0].get("edit") {
                    let folder = edit["folder"].as_str().expect("folder");
                    let name = FOLDERS
                        .iter()
                        .find(|(_, f)| *f == folder)
                        .expect("folder")
                        .0;
                    let list = ok(wire::list_user_folders_request(None, a)).await;
                    let list = list["folders"].as_array().expect("folders").clone();
                    let mine = list
                        .iter()
                        .find(|v| v["folder_id"] == folder)
                        .expect("folder");
                    let now = mine["revision"].as_i64().expect("revision");
                    if step.get("waits").is_some() {
                        // The other device started from the revision before the last save.
                        let stale = format!("\"{last_revision}\"");
                        let r =
                            call(&app, save(folder, Some(&stale), EMPTY, &key, a), &owner).await;
                        assert_eq!(error(&r), (409, "conflict", "stale_revision"), "{title}");
                    } else {
                        let text = step["after"]["filters"][name].to_string();
                        ok(save(folder, Some(&format!("\"{now}\"")), &text, &key, a)).await;
                        last_revision = now;
                        let page = wire::list_folder_operations_request(folder, None, None, a);
                        ids.push(id(&ok(page).await["operations"][0]));
                    }
                } else {
                    let r = call(&app, operate(json!(changes), &key, a), &owner).await;
                    match step.get("refused") {
                        Some(code) => assert_eq!(
                            error(&r),
                            (404, "not_found", code.as_str().expect("code")),
                            "{title}"
                        ),
                        None => {
                            assert_eq!(r.0, 200, "{title}: {}", r.1);
                            assert_eq!(r.1["skipped"], json!([]), "{title}");
                            ids.push(id(&r.1));
                        }
                    }
                }
                done.push((op["id"].as_str().expect("id").to_owned(), ids));
            } else if let Some(op) = step.get("undo") {
                let (_, ids) = done.iter().find(|(n, _)| op == n).expect("operation");
                for (k, id) in ids.iter().rev().enumerate() {
                    let key = format!("{key}u{k}");
                    let first = ok(wire::undo_folder_operation_request(id, &key, None, a)).await;
                    let twice = format!("{key}t");
                    let again = ok(wire::undo_folder_operation_request(id, &twice, None, a)).await;
                    assert_eq!(first, again, "{title}: twice");
                }
            } else if let Some(n) = step.get("unpin") {
                let mut pin = rename(of(n.as_str().expect("name")), "", &key, a);
                pin.body = Some(json!({"pinned": false}).to_string());
                ok(pin).await;
            }
            steps += 1;
            assert_eq!(
                shown(&f, &app, &names).await,
                state(&step["after"]),
                "{title}, step {}",
                i + 1
            );
        }
    }
    assert!(steps > 100, "{steps}");
}

/// The shapes of an operation: exactly one change in each entry, IDs, times and senders.
#[tokio::test(flavor = "multi_thread")]
async fn a_malformed_operation_is_refused_with_its_reason() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let a = Some(ORG_A);
    assert_eq!(
        call(&app, create(F1, "Faturalar", "c1", a), &owner).await.0,
        200
    );
    let who = |kind: &str, value: &str| json!({"kind": kind, "value": value});
    let add = |sender: Value, after: Value| json!([{"add": {"folder": F1, "sender": sender, "after": after}}]);
    let s = || who("address", "ayse@firma.example");
    for (i, (changes, want)) in [
        (json!([]), (400, "bad_request", "changes is empty")),
        (
            json!([{}]),
            (400, "bad_request", "a change has exactly one property"),
        ),
        (
            json!([{"pin": {"folder": F1}, "resume": {"folder": F1}}]),
            (400, "bad_request", "a change has exactly one property"),
        ),
        (
            json!([{"delete": {"folder": F1}}]),
            (400, "bad_request", "a change has exactly one property"),
        ),
        (
            json!([{"pin": {"folder": "x"}}]),
            (400, "bad_request", "a folder is not a UUID"),
        ),
        (
            json!([{"place": {"messages": ["x"], "to": F1}}]),
            (400, "bad_request", "a message is not a UUID"),
        ),
        (
            json!([{"place": {"messages": [MSG_A[0]], "to": "Primary"}}]),
            (400, "bad_request", "a folder is not a UUID"),
        ),
        (
            add(s(), json!("yesterday")),
            (400, "bad_request", "a time is not RFC 3339"),
        ),
        (
            add(s(), json!("1960-01-01T00:00:00Z")),
            (400, "bad_request", "a time is not RFC 3339"),
        ),
        (
            add(who("address", "ayse"), Value::Null),
            (422, "invalid_policy", "invalid_address"),
        ),
        (
            add(who("domain", "com"), Value::Null),
            (422, "invalid_policy", "invalid_domain"),
        ),
        (
            add(who("regex", ".*"), Value::Null),
            (400, "bad_request", "malformed JSON body"),
        ),
        (
            json!([{"place": {"messages": [MSG_A_DELETED, MSG_B], "to": F1}}]),
            (404, "not_found", "messages_not_found"),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let r = call(&app, operate(changes.clone(), &format!("m{i}"), a), &owner).await;
        assert_eq!(error(&r), want, "{changes}");
    }
    // A thousand messages fit into the body; one more is told so, not cut off.
    let many = |n: usize| -> Vec<String> {
        (0..n)
            .map(|i| format!("01900000-0000-7000-8000-0000004e{i:04x}"))
            .collect()
    };
    let r = call(
        &app,
        operate(
            json!([{"place": {"messages": many(1000), "to": F1}}, {"pin": {"folder": F1}}]),
            "k1",
            a,
        ),
        &owner,
    )
    .await;
    assert_eq!(
        (r.0, r.1["skipped"].as_array().map(Vec::len)),
        (200, Some(1000))
    );
    let r = call(
        &app,
        operate(
            json!([{"place": {"messages": many(1001), "to": F1}}]),
            "k2",
            a,
        ),
        &owner,
    )
    .await;
    assert_eq!(error(&r), (422, "invalid_policy", "too_many_messages"));
    let page = wire::list_folder_operations_request(F1, Some("x"), None, a);
    assert_eq!(
        error(&call(&app, page, &owner).await),
        (400, "bad_request", "malformed cursor")
    );
}
