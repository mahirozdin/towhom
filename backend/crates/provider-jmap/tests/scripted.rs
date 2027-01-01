// SPDX-License-Identifier: AGPL-3.0-only
//! P8.01 acceptance tests against a scripted HTTPS server (deterministic; the Stalwart contract suite in
//! `stalwart_contract.rs` checks the same surface against the reference server):
//!
//! * guarded discovery: well-known → same-origin redirect with credentials, session limits and capability
//!   mapping; cross-origin, downgrade and endless redirects, `http` URLs, a session without mail, the
//!   official-cloud policy and a discovered `apiUrl` on a metadata address are all refused;
//! * `Email/get` batched by `maxObjectsInGet` and `maxCallsInRequest`; `Email/query`/`queryChanges`;
//! * `*/changes` paging, `cannotCalculateChanges`/`invalidArguments` → snapshot;
//! * `Email/set` desired-state patches under `ifInState`, `stateMismatch` → nothing applied;
//! * limits: request size, calls, objects, response size, deadlines, `429`/`limit`, concurrency;
//! * EventSource parsing (split chunks, CRLF, comments, ping), idle deadline, bounds, end of stream; a newly opened
//!   stream is a change notice itself;
//! * streamed blob download with a byte bound and guarded upload;
//! * no credential, subject or URL in `Debug`.

mod support;

use std::sync::Arc;
use std::time::Duration;

use egress::{AddressClass, EgressError};
use provider_core::ProviderError;
use provider_jmap::{
    ChangesOutcome, DataType, EmailFilter, EmailPatch, EmailQuery, EmailSet, JmapAuth, JmapClient,
    JmapError, JmapServer, Limits, MethodErrorType, PushEvent, QueryChangesOutcome, SetOutcome,
    expand_template,
};
use serde_json::{Value, json};
use support::{
    Body, Handler, Recorded, Reply, Server, TestCert, cloud_guard, loopback_guard, serve, test_cert,
};

const HOST: &str = "jmap.example.test";
const USER: &str = "alice@example.test";
const PASS: &str = "correct horse battery";

fn auth() -> JmapAuth {
    JmapAuth::basic(USER, PASS)
}

fn basic() -> String {
    // base64("alice@example.test:correct horse battery")
    "Basic YWxpY2VAZXhhbXBsZS50ZXN0OmNvcnJlY3QgaG9yc2UgYmF0dGVyeQ==".into()
}

fn session_doc(port: u16, core: Value) -> Value {
    let base = format!("https://{HOST}:{port}");
    let mut limits = json!({
        "maxSizeUpload": 1000, "maxConcurrentUpload": 1, "maxSizeRequest": 100000,
        "maxConcurrentRequests": 4, "maxCallsInRequest": 16, "maxObjectsInGet": 500,
        "maxObjectsInSet": 500, "collationAlgorithms": []
    });
    for (k, v) in core.as_object().cloned().unwrap_or_default() {
        limits[k] = v;
    }
    json!({
        "capabilities": {
            "urn:ietf:params:jmap:core": limits,
            "urn:ietf:params:jmap:mail": {},
            "urn:ietf:params:jmap:submission": {}
        },
        "accounts": {"a1": {"name": USER, "isPersonal": true, "isReadOnly": false, "accountCapabilities": {
            "urn:ietf:params:jmap:mail": {"maxMailboxesPerEmail": null, "maxSizeAttachmentsPerEmail": 25000000},
            "urn:ietf:params:jmap:submission": {"maxDelayedSend": 86400, "submissionExtensions": {"FUTURERELEASE": []}}
        }}},
        "primaryAccounts": {"urn:ietf:params:jmap:mail": "a1", "urn:ietf:params:jmap:submission": "a1"},
        "username": USER,
        "apiUrl": format!("{base}/jmap/"),
        "downloadUrl": format!("{base}/jmap/download/{{accountId}}/{{blobId}}/{{name}}?accept={{type}}"),
        "uploadUrl": format!("{base}/jmap/upload/{{accountId}}/"),
        "eventSourceUrl": format!("{base}/jmap/eventsource/?types={{types}}&closeafter={{closeafter}}&ping={{ping}}"),
        "state": "sess1"
    })
}

/// A server with the session at `/jmap/session` (well-known redirects there) and `api` answering
/// `/jmap/` requests (with `methodResponses` built by the closure from the parsed request).
async fn jmap_server(
    cert: &TestCert,
    core: Value,
    api: impl Fn(&Recorded) -> Reply + Send + Sync + 'static,
) -> Server {
    let api = Arc::new(api);
    serve(cert, move |port| -> Handler {
        let doc = session_doc(port, core);
        Arc::new(move |req: &Recorded| {
            if req.header("authorization") != Some(basic().as_str()) {
                return Reply::empty(401);
            }
            match req.path() {
                "/.well-known/jmap" => Reply::redirect(307, "/jmap/session"),
                "/jmap/session" => Reply::json(200, &doc),
                _ => api(req),
            }
        })
    })
    .await
}

fn responses(list: Vec<Value>) -> Reply {
    Reply::json(
        200,
        &json!({"methodResponses": list, "sessionState": "sess1"}),
    )
}

async fn connect(server: &Server, limits: Limits) -> JmapClient<support::Loopback> {
    let cert_trust = cert().trust();
    JmapClient::connect(
        loopback_guard(),
        cert_trust,
        &JmapServer::WellKnown {
            host: HOST.into(),
            port: Some(server.port),
        },
        &auth(),
        limits,
    )
    .await
    .expect("connect")
}

static CERT: std::sync::OnceLock<TestCert> = std::sync::OnceLock::new();

fn cert() -> &'static TestCert {
    CERT.get_or_init(|| test_cert(&[HOST, "other.example.test"]))
}

#[tokio::test(flavor = "current_thread")]
async fn well_known_discovery_follows_same_origin_redirect_and_maps_capabilities() {
    let cert = cert();
    let server = jmap_server(cert, json!({"maxCallsInRequest": 8}), |_| {
        responses(vec![
            json!(["Mailbox/get", {"accountId": "a1", "state": "m1", "list": [
            {"id": "inbox1", "name": "Inbox", "role": "inbox", "totalEmails": 3, "unreadEmails": 1},
            {"id": "arch1", "name": "Archive", "role": "archive", "parentId": null}
        ], "notFound": []}, "c0"]),
        ])
    })
    .await;
    let client = connect(&server, Limits::default()).await;

    // Discovery: well-known, then the same-origin 307 with the credentials re-sent.
    let reqs = server.requests();
    assert_eq!(reqs[0].path(), "/.well-known/jmap");
    assert_eq!(reqs[1].path(), "/jmap/session");
    assert!(
        reqs.iter()
            .all(|r| r.header("authorization") == Some(basic().as_str()))
    );
    assert_eq!(
        reqs[1].header("host"),
        Some(format!("{HOST}:{}", server.port).as_str())
    );

    let s = client.session();
    assert_eq!(s.mail_account(), "a1");
    assert_eq!(s.submission_account(), Some("a1"));
    assert_eq!(s.limits().max_calls_in_request, 8);
    assert_eq!(client.max_calls(), 8);
    assert!(s.has_event_source());

    let caps = client.domain_capabilities().await.expect("caps");
    use domain::capability::*;
    assert_eq!(caps.mailbox_model, MailboxModel::Labels);
    assert_eq!(caps.delta, DeltaSupport::JmapState);
    assert_eq!(caps.push, PushSupport::JmapEventSource);
    assert_eq!(caps.archive, ArchiveSemantics::ArchiveFolder);
    assert!(caps.native_thread_ids && caps.atomic_move && caps.native_scheduled_send);
    assert_eq!(caps.attachment_size_limit, Some(25_000_000));
    assert!(caps.auth_methods.password && !caps.auth_methods.api_token);

    // The Mailbox/get request declared core + mail + submission.
    let api = server.to("/jmap/");
    let body = api[0].json();
    assert_eq!(
        body["using"],
        json!([
            "urn:ietf:params:jmap:core",
            "urn:ietf:params:jmap:mail",
            "urn:ietf:params:jmap:submission"
        ])
    );

    // Redaction: no password, user or URL in Debug.
    let dbg = format!(
        "{client:?} {:?} {:?}",
        auth(),
        JmapAuth::bearer("tok-secret")
    );
    for secret in [PASS, USER, HOST, "tok-secret", "a1"] {
        assert!(!dbg.contains(secret), "{secret} leaked in {dbg}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn discovery_refuses_unsafe_redirects_urls_and_sessions() {
    let cert = cert();
    let trust = cert.trust();
    let server = serve(cert, |port| -> Handler {
        Arc::new(move |req: &Recorded| match req.path() {
            "/.well-known/jmap" => Reply::redirect(
                302,
                &format!("https://other.example.test:{port}/jmap/session"),
            ),
            "/downgrade" => Reply::redirect(301, &format!("http://{HOST}:{port}/jmap/session")),
            "/loop" => Reply::redirect(307, "/loop"),
            "/plain-api" => {
                let mut doc = session_doc(port, json!({}));
                doc["apiUrl"] = json!(format!("http://{HOST}:{port}/jmap/"));
                Reply::json(200, &doc)
            }
            "/no-mail" => {
                let mut doc = session_doc(port, json!({}));
                doc["capabilities"]
                    .as_object_mut()
                    .unwrap()
                    .remove("urn:ietf:params:jmap:mail");
                Reply::json(200, &doc)
            }
            "/metadata-api" => {
                let mut doc = session_doc(port, json!({}));
                doc["apiUrl"] = json!("https://169.254.169.254/jmap/");
                Reply::json(200, &doc)
            }
            "/private-api" => {
                let mut doc = session_doc(port, json!({}));
                doc["apiUrl"] = json!(format!("https://10.1.2.3:{port}/jmap/"));
                Reply::json(200, &doc)
            }
            _ => Reply::empty(404),
        })
    })
    .await;
    let url = |p: &str| JmapServer::SessionUrl(format!("https://{HOST}:{}{p}", server.port));
    let try_connect = |s: JmapServer| {
        let trust = trust.clone();
        async move { JmapClient::connect(loopback_guard(), trust, &s, &auth(), Limits::default()).await }
    };

    let wk = JmapServer::WellKnown {
        host: HOST.into(),
        port: Some(server.port),
    };
    assert_eq!(
        try_connect(wk).await.unwrap_err(),
        JmapError::CrossOriginRedirect
    );
    assert_eq!(
        try_connect(url("/downgrade")).await.unwrap_err(),
        JmapError::Egress(EgressError::RedirectDowngrade)
    );
    assert_eq!(
        try_connect(url("/loop")).await.unwrap_err(),
        JmapError::Egress(EgressError::TooManyRedirects)
    );
    assert_eq!(server.to("/loop").len(), 4, "3 hops followed, then refused");
    assert_eq!(
        try_connect(url("/plain-api")).await.unwrap_err(),
        JmapError::InsecureUrl
    );
    assert_eq!(
        try_connect(url("/no-mail")).await.unwrap_err(),
        JmapError::NotJmap
    );
    assert_eq!(
        try_connect(url("/missing")).await.unwrap_err(),
        JmapError::NotFound
    );
    let before = server.requests().len();
    assert_eq!(
        try_connect(JmapServer::SessionUrl(format!(
            "http://{HOST}:{}/jmap/session",
            server.port
        )))
        .await
        .unwrap_err(),
        JmapError::InsecureUrl
    );
    assert_eq!(
        server.requests().len(),
        before,
        "an http URL is never contacted"
    );

    // A discovered apiUrl on a metadata or (unlisted) private address is refused at use, before connecting.
    for path in ["/metadata-api", "/private-api"] {
        let client = try_connect(url(path))
            .await
            .expect("session itself is fine");
        let err = client.mailboxes().await.unwrap_err();
        assert!(
            matches!(err, JmapError::Egress(EgressError::Denied(_))),
            "{path}: {err:?}"
        );
    }
    let err = try_connect(url("/metadata-api"))
        .await
        .unwrap()
        .mailboxes()
        .await
        .unwrap_err();
    assert_eq!(
        err,
        JmapError::Egress(EgressError::Denied(AddressClass::Metadata))
    );

    // The official cloud never reaches the loopback server.
    let before = server.requests().len();
    let err = JmapClient::connect(
        cloud_guard(),
        trust.clone(),
        &url("/jmap/session"),
        &auth(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, JmapError::Egress(EgressError::Denied(_))));
    assert_eq!(server.requests().len(), before);

    // A certificate for another name is refused (no plaintext fallback).
    let other = test_cert(&["nobody.example.test"]);
    let err = JmapClient::connect(
        loopback_guard(),
        other.trust(),
        &url("/jmap/session"),
        &auth(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, JmapError::TlsHandshake);
}

fn calls(req: &Recorded) -> Vec<Value> {
    req.json()["methodCalls"].as_array().unwrap().clone()
}

#[tokio::test(flavor = "current_thread")]
async fn email_get_is_batched_by_object_and_call_limits() {
    let cert = cert();
    let server = jmap_server(cert, json!({"maxObjectsInGet": 2, "maxCallsInRequest": 2}), |req| {
        let out = calls(req)
            .into_iter()
            .map(|c| {
                let ids = c[1]["ids"].as_array().unwrap().clone();
                let list: Vec<Value> = ids
                    .iter()
                    .filter(|id| *id != "gone")
                    .map(|id| json!({"id": id, "blobId": format!("b{}", id.as_str().unwrap()),
                        "threadId": "t1", "mailboxIds": {"inbox1": true, "x": false},
                        "keywords": {"$Seen": true}, "size": 42, "receivedAt": "2026-12-09T10:00:00Z",
                        "messageId": ["m@example.test"], "subject": "Secret subject",
                        "from": [{"name": "Bob", "email": "bob@example.test"}]}))
                    .collect();
                let nf: Vec<&Value> = ids.iter().filter(|id| *id == "gone").collect();
                json!(["Email/get", {"accountId": "a1", "state": "e7", "list": list, "notFound": nf}, c[2]])
            })
            .collect();
        responses(out)
    })
    .await;
    let client = connect(&server, Limits::default()).await;
    let ids: Vec<String> = ["e1", "e2", "e3", "gone", "e5"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let page = client.get_emails(&ids).await.expect("get");

    let api = server.to("/jmap/");
    assert_eq!(api.len(), 2, "5 ids → 3 calls → 2 requests");
    let sizes: Vec<Vec<usize>> = api
        .iter()
        .map(|r| {
            calls(r)
                .iter()
                .map(|c| c[1]["ids"].as_array().unwrap().len())
                .collect()
        })
        .collect();
    assert_eq!(sizes, vec![vec![2, 2], vec![1]]);
    let props = &calls(&api[0])[0][1]["properties"];
    assert!(
        !props
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p == "bodyValues" || p == "preview" || p == "textBody")
    );

    assert_eq!(page.state, "e7");
    assert_eq!(page.list.len(), 4);
    assert_eq!(page.not_found, vec!["gone".to_string()]);
    let e = &page.list[0];
    assert_eq!(e.mailbox_ids, vec!["inbox1".to_string()]);
    assert_eq!(e.keywords, vec!["$seen".to_string()]);
    assert_eq!(e.blob_id, "be1");
    assert_eq!(e.from[0].email, "bob@example.test");
    let dbg = format!("{page:?}");
    assert!(!dbg.contains("Secret subject") && !dbg.contains("bob@example.test"));

    // Invalid ids are refused before anything is sent.
    let n = server.requests().len();
    assert_eq!(
        client.get_emails(&["a/b".into()]).await.unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(server.requests().len(), n);
}

#[tokio::test(flavor = "current_thread")]
async fn changes_page_and_unusable_state_means_snapshot() {
    let cert = cert();
    let server = jmap_server(cert, json!({}), |req| {
        let c = &calls(req)[0];
        let since = c[1]["sinceState"].as_str().unwrap();
        match since {
            "s1" => responses(vec![
                json!(["Email/changes", {"accountId": "a1", "oldState": "s1",
                "newState": "s2", "hasMoreChanges": true, "created": ["e1"], "updated": ["e2"],
                "destroyed": ["e3"]}, c[2]]),
            ]),
            "never" => responses(vec![json!(["error", {"type": "cannotCalculateChanges",
                "description": "user text here"}, c[2]])]),
            "bogus" => responses(vec![json!(["error", {"type": "invalidArguments"}, c[2]])]),
            _ => responses(vec![json!(["error", {"type": "serverFail"}, c[2]])]),
        }
    })
    .await;
    let client = connect(&server, Limits::default()).await;
    let ChangesOutcome::Changes(ch) = client
        .changes(DataType::Email, "s1", Some(1))
        .await
        .unwrap()
    else {
        panic!("changes")
    };
    assert_eq!(
        (ch.old_state.as_str(), ch.new_state.as_str(), ch.has_more),
        ("s1", "s2", true)
    );
    assert_eq!(
        (ch.created, ch.updated, ch.destroyed),
        (vec!["e1".into()], vec!["e2".into()], vec!["e3".into()])
    );
    let sent = &calls(&server.to("/jmap/")[0])[0];
    assert_eq!(sent[0], "Email/changes");
    assert_eq!(sent[1]["maxChanges"], 1);

    for state in ["never", "bogus"] {
        for ty in [DataType::Email, DataType::Mailbox, DataType::Thread] {
            assert_eq!(
                client.changes(ty, state, None).await.unwrap(),
                ChangesOutcome::SnapshotRequired
            );
        }
    }
    let err = client
        .changes(DataType::Email, "other", None)
        .await
        .unwrap_err();
    assert_eq!(err, JmapError::Method(MethodErrorType::ServerFail));
    assert_eq!(err.to_string(), "jmap_method_server_fail");
    assert_eq!(
        ProviderError::from(err).kind(),
        domain::error::ProviderErrorKind::Transient
    );
}

#[tokio::test(flavor = "current_thread")]
async fn query_and_query_changes() {
    let cert = cert();
    let server = jmap_server(cert, json!({}), |req| {
        let c = &calls(req)[0];
        match c[0].as_str().unwrap() {
            "Email/query" => responses(vec![json!(["Email/query", {"accountId": "a1", "queryState": "q1",
                "canCalculateChanges": true, "position": 0, "ids": ["e9", "e8"], "total": 2}, c[2]])]),
            _ if c[1]["sinceQueryState"] == "q1" => responses(vec![json!(["Email/queryChanges", {"accountId": "a1",
                "oldQueryState": "q1", "newQueryState": "q2", "removed": ["e8"], "added": [{"id": "e10", "index": 0}],
                "total": 2}, c[2]])]),
            _ => responses(vec![json!(["error", {"type": "cannotCalculateChanges"}, c[2]])]),
        }
    })
    .await;
    let client = connect(
        &server,
        Limits {
            max_objects_per_call: 50,
            ..Limits::default()
        },
    )
    .await;
    let q = EmailQuery {
        filter: EmailFilter {
            in_mailbox: Some("inbox1".into()),
            not_keyword: Some("$Seen".into()),
            ..Default::default()
        },
        position: 0,
        limit: 10_000,
    };
    let page = client.query_emails(&q).await.unwrap();
    assert_eq!(page.ids, vec!["e9".to_string(), "e8".into()]);
    assert!(page.can_calculate_changes);
    let sent = &calls(&server.to("/jmap/")[0])[0][1];
    assert_eq!(
        sent["filter"],
        json!({"inMailbox": "inbox1", "notKeyword": "$seen"})
    );
    assert_eq!(
        sent["sort"],
        json!([{"property": "receivedAt", "isAscending": false}])
    );
    assert_eq!(sent["limit"], 50, "page size capped by the engine bound");

    let QueryChangesOutcome::Changes(qc) = client.query_changes(&q, "q1", Some(100)).await.unwrap()
    else {
        panic!("query changes")
    };
    assert_eq!(qc.removed, vec!["e8".to_string()]);
    assert_eq!(qc.added, vec![("e10".to_string(), 0)]);
    assert_eq!(
        client.query_changes(&q, "q0", None).await.unwrap(),
        QueryChangesOutcome::SnapshotRequired
    );
}

#[tokio::test(flavor = "current_thread")]
async fn email_set_uses_if_in_state_and_desired_state_patches() {
    let cert = cert();
    let server = jmap_server(cert, json!({"maxObjectsInSet": 2}), |req| {
        let c = &calls(req)[0];
        if c[1]["ifInState"] == "stale" {
            return responses(vec![json!(["error", {"type": "stateMismatch"}, c[2]])]);
        }
        responses(vec![
            json!(["Email/set", {"accountId": "a1", "oldState": c[1]["ifInState"], "newState": "s5",
            "updated": {"e1": null}, "notUpdated": {"e2": {"type": "notFound", "description": "x"}},
            "destroyed": ["e3"]}, c[2]]),
        ])
    })
    .await;
    let client = connect(&server, Limits::default()).await;
    let patch = EmailPatch::new()
        .keyword("$Seen", true)
        .unwrap()
        .keyword("$flagged", false)
        .unwrap()
        .keyword("a/b~c", true)
        .unwrap()
        .mailbox("inbox1", false)
        .unwrap()
        .mailbox("arch1", true)
        .unwrap();
    let set = EmailSet {
        if_in_state: Some("s4".into()),
        update: vec![("e1".into(), patch.clone())],
        destroy: vec!["e3".into()],
    };
    let SetOutcome::Applied(r) = client.set_emails(&set).await.unwrap() else {
        panic!("applied")
    };
    assert_eq!(r.new_state, "s5");
    assert_eq!(r.old_state.as_deref(), Some("s4"));
    assert_eq!(r.updated, vec!["e1".to_string()]);
    assert_eq!(r.destroyed, vec!["e3".to_string()]);
    assert_eq!(
        r.not_updated,
        vec![("e2".to_string(), "notFound".to_string())]
    );
    let sent = &calls(&server.to("/jmap/")[0])[0];
    assert_eq!(sent[0], "Email/set");
    assert_eq!(sent[1]["ifInState"], "s4");
    assert_eq!(
        sent[1]["update"]["e1"],
        json!({"keywords/$seen": true, "keywords/$flagged": null, "keywords/a~1b~0c": true,
               "mailboxIds/inbox1": null, "mailboxIds/arch1": true})
    );
    assert_eq!(sent[1]["destroy"], json!(["e3"]));

    let stale = EmailSet {
        if_in_state: Some("stale".into()),
        ..set.clone()
    };
    assert_eq!(
        client.set_emails(&stale).await.unwrap(),
        SetOutcome::StateMismatch
    );

    // Refused before sending: bad keyword, bad id, conflicting patch, too many objects, nothing to do.
    let n = server.requests().len();
    assert_eq!(
        EmailPatch::new().keyword("(bad", true).unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(
        EmailPatch::new().keyword("", true).unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(
        EmailPatch::new().mailbox("in box", true).unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(
        EmailPatch::new()
            .keyword("$seen", true)
            .unwrap()
            .keyword("$SEEN", false)
            .unwrap_err(),
        JmapError::InvalidRequest,
        "a toggle inside one patch is ambiguous"
    );
    let three = EmailSet {
        if_in_state: None,
        update: vec![("e1".into(), patch.clone()), ("e2".into(), patch.clone())],
        destroy: vec!["e3".into()],
    };
    assert_eq!(
        client.set_emails(&three).await.unwrap_err(),
        JmapError::RequestTooLarge
    );
    assert_eq!(
        client.set_emails(&EmailSet::default()).await.unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(server.requests().len(), n);
}

#[tokio::test(flavor = "current_thread")]
async fn request_limits_errors_and_deadlines() {
    let cert = cert();
    let server = jmap_server(cert, json!({"maxSizeRequest": 600, "maxCallsInRequest": 2}), |req| {
        let c = &calls(req)[0];
        let text = c[1]["filter"]["text"].as_str().unwrap_or("");
        match text {
            "limit" => Reply::json(400, &json!({"type": "urn:ietf:params:jmap:error:limit", "limit": "maxConcurrentRequests"})),
            "429" => Reply::empty(429).header("Retry-After", "7"),
            "503" => Reply::empty(503),
            "big" => Reply::json(200, &json!({"methodResponses": [], "pad": "x".repeat(5000)})),
            "slow" => responses(vec![]).delayed(Duration::from_millis(1500)),
            "junk" => Reply::json(200, &json!({"nope": 1})),
            _ => Reply::empty(401),
        }
    })
    .await;
    let limits = Limits {
        max_response_bytes: 2000,
        request_timeout: Duration::from_millis(700),
        ..Limits::default()
    };
    let client = connect(&server, limits).await;
    let q = |t: &str| EmailQuery {
        filter: EmailFilter {
            text: Some(t.into()),
            ..Default::default()
        },
        position: 0,
        limit: 10,
    };
    let err = client.query_emails(&q("limit")).await.unwrap_err();
    assert_eq!(err, JmapError::RateLimited(None));
    let err = client.query_emails(&q("429")).await.unwrap_err();
    assert_eq!(err, JmapError::RateLimited(Some(7)));
    assert_eq!(
        ProviderError::from(err).retry_after(),
        Some(Duration::from_secs(7))
    );
    assert_eq!(
        client.query_emails(&q("503")).await.unwrap_err(),
        JmapError::ServerError
    );
    assert_eq!(
        client.query_emails(&q("big")).await.unwrap_err(),
        JmapError::ResponseTooLarge
    );
    assert_eq!(
        client.query_emails(&q("slow")).await.unwrap_err(),
        JmapError::Timeout
    );
    assert_eq!(
        client.query_emails(&q("junk")).await.unwrap_err(),
        JmapError::Protocol
    );
    assert_eq!(
        client.query_emails(&q("other")).await.unwrap_err(),
        JmapError::Unauthorized
    );
    // P20.13: a refused credential is not presented again by this client.
    let refused = server.requests().len();
    assert_eq!(
        client.query_emails(&q("503")).await.unwrap_err(),
        JmapError::Unauthorized
    );
    assert_eq!(server.requests().len(), refused);

    // Refused before sending: over maxSizeRequest, over maxCallsInRequest.
    let n = server.requests().len();
    assert_eq!(
        client.query_emails(&q(&"x".repeat(700))).await.unwrap_err(),
        JmapError::RequestTooLarge
    );
    let many: Vec<provider_jmap::Invocation> = (0..3)
        .map(|_| provider_jmap::Invocation::new("Mailbox/get", json!({"accountId": "a1"})))
        .collect();
    assert_eq!(
        client.call(&many).await.unwrap_err(),
        JmapError::RequestTooLarge
    );
    assert_eq!(server.requests().len(), n);

    // A wrong password at discovery.
    let err = JmapClient::connect(
        loopback_guard(),
        cert.trust(),
        &JmapServer::WellKnown {
            host: HOST.into(),
            port: Some(server.port),
        },
        &JmapAuth::basic(USER, "wrong"),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, JmapError::Unauthorized);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_requests_stay_within_max_concurrent_requests() {
    let cert = cert();
    let server = jmap_server(cert, json!({"maxConcurrentRequests": 2}), |req| {
        let c = &calls(req)[0];
        responses(vec![json!(["Mailbox/get", {"accountId": "a1", "state": "m1", "list": [], "notFound": []}, c[2]])])
            .delayed(Duration::from_millis(150))
    })
    .await;
    let client = Arc::new(connect(&server, Limits::default()).await);
    let tasks: Vec<_> = (0..6)
        .map(|_| {
            let c = client.clone();
            tokio::spawn(async move { c.mailboxes().await })
        })
        .collect();
    for t in tasks {
        t.await.unwrap().expect("mailboxes");
    }
    assert_eq!(server.to("/jmap/").len(), 6);
    assert_eq!(
        server
            .max_in_flight
            .load(std::sync::atomic::Ordering::SeqCst),
        2
    );
}

fn sse(chunks: Vec<&str>, hold: bool) -> Reply {
    Reply {
        status: 200,
        headers: vec![(
            "Content-Type".into(),
            "text/event-stream; charset=utf-8".into(),
        )],
        body: Body::Chunks {
            chunks: chunks
                .into_iter()
                .map(|c| (Duration::from_millis(20), c.as_bytes().to_vec()))
                .collect(),
            hold,
        },
        delay: Duration::ZERO,
    }
}

#[tokio::test(flavor = "current_thread")]
async fn event_source_parses_state_changes_as_hints() {
    let cert = cert();
    let server = jmap_server(cert, json!({}), |req| {
        let q = req.target.split('?').nth(1).unwrap_or("");
        if q.ends_with("ping=1") {
            return sse(vec![": open\n\n"], true);
        }
        if q.ends_with("ping=2") {
            return sse(vec![&format!("data: {}", "x".repeat(400))], true);
        }
        if q.ends_with("ping=3") {
            return Reply::json(200, &json!({}));
        }
        sse(
            vec![
                ": comment\r\n",
                "event: ping\r\ndata: {\"interval\":30}\r\n\r\n",
                "event: state\r\nda",
                "ta: {\"@type\":\"StateChange\",\"changed\":{\"a1\":{\"Email\":\"s9\",\"Mailbox\":\"m3\"}}}\r",
                "\n\r\nevent: state\ndata: {\"@type\":\"StateChange\",\n",
                "data: \"changed\":{\"a1\":{\"Email\":\"s10\"}}}\n\n",
                "event: other\ndata: 1\n\n",
            ],
            false,
        )
    })
    .await;
    let client = connect(
        &server,
        Limits {
            max_event_bytes: 256,
            ..Limits::default()
        },
    )
    .await;
    let mut es = client
        .event_source(&[DataType::Email, DataType::Mailbox], 30)
        .await
        .unwrap();
    let idle = Duration::from_secs(5);
    assert_eq!(es.next(idle).await.unwrap(), PushEvent::Ping);
    let PushEvent::StateChange(sc) = es.next(idle).await.unwrap() else {
        panic!("state")
    };
    assert_eq!(sc.state_of("a1", DataType::Email), Some("s9"));
    assert_eq!(sc.state_of("a1", DataType::Mailbox), Some("m3"));
    let PushEvent::StateChange(sc) = es.next(idle).await.unwrap() else {
        panic!("state")
    };
    assert_eq!(
        sc.state_of("a1", DataType::Email),
        Some("s10"),
        "multi-line data joined"
    );
    assert_eq!(
        es.next(idle).await.unwrap_err(),
        JmapError::ConnectionClosed
    );
    let es_req = server.to("/jmap/eventsource/");
    assert_eq!(
        es_req[0].target,
        "/jmap/eventsource/?types=Email%2CMailbox&closeafter=no&ping=30"
    );
    assert_eq!(es_req[0].header("accept"), Some("text/event-stream"));

    let mut silent = client.event_source(&[], 1).await.unwrap();
    assert!(
        server.to("/jmap/eventsource/")[1]
            .target
            .contains("types=%2A")
    );
    assert_eq!(
        silent.next(Duration::from_millis(300)).await.unwrap_err(),
        JmapError::Timeout
    );
    let mut huge = client.event_source(&[], 2).await.unwrap();
    assert_eq!(
        huge.next(idle).await.unwrap_err(),
        JmapError::ResponseTooLarge
    );
    assert_eq!(
        client.event_source(&[], 3).await.unwrap_err(),
        JmapError::Protocol
    );
}

/// P20 review r1: the stream does not repeat what changed before it opened, so opening it is a notice itself. Mail that
/// came between the last delta and the open would otherwise wait for the poll interval.
#[tokio::test(flavor = "current_thread")]
async fn a_newly_opened_event_source_is_a_change_notice() {
    let server = jmap_server(cert(), json!({}), |_| sse(vec![": open\n\n"], true)).await;
    let account = provider_core::AccountRef::new(
        "01900000-0000-7000-8000-0000000000b1".parse().unwrap(),
        "01900000-0000-7000-8000-0000000000a1".parse().unwrap(),
    );
    let adapter =
        provider_jmap::JmapAdapter::new(account, connect(&server, Limits::default()).await);
    let mut notices = Vec::new();
    for _ in 0..3 {
        notices.push(
            adapter
                .wait_for_change(Duration::from_millis(300))
                .await
                .unwrap(),
        );
    }
    assert_eq!(notices, [true, false, false], "once per stream");
    assert_eq!(server.to("/jmap/eventsource/").len(), 1);
}

/// P23.06: a stream that broke off may mean that the server is away, and only the next sync tells, so the wait ends soon;
/// but a server that ends every stream is not asked more often than others.
#[tokio::test(flavor = "current_thread")]
async fn a_lost_event_source_ends_the_wait_soon_but_not_again_and_again() {
    let server = jmap_server(cert(), json!({}), |_| sse(vec![": open\n\n"], false)).await;
    let account = provider_core::AccountRef::new(
        "01900000-0000-7000-8000-0000000000b1".parse().unwrap(),
        "01900000-0000-7000-8000-0000000000a1".parse().unwrap(),
    );
    let adapter =
        provider_jmap::JmapAdapter::new(account, connect(&server, Limits::default()).await);
    let long = Duration::from_secs(20);
    assert_eq!(adapter.wait_for_change(long).await, Ok(true), "opened");
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(long).await, Ok(false));
    let took = started.elapsed();
    assert!(took >= provider_jmap::adapter::AFTER_LOSS, "{took:?}");
    assert!(took < long / 2, "{took:?}");

    assert_eq!(adapter.wait_for_change(long).await, Ok(true), "opened");
    let bound = provider_jmap::adapter::AFTER_LOSS * 2;
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(bound).await, Ok(false));
    assert!(started.elapsed() >= bound, "the second loss waits its time");
}

/// P21.06: the limit known before Send is the `maxSizeUpload` the server announces; the engine's fallback for a server
/// that announces none is not passed off as its limit.
#[tokio::test(flavor = "current_thread")]
async fn the_message_limit_is_the_announced_upload_limit() {
    use provider_core::{AccountRef, ProviderAdapter, ProviderErrorKind};

    let account = |id: &str| {
        AccountRef::new(
            "01900000-0000-7000-8000-0000000000b1".parse().unwrap(),
            id.parse().unwrap(),
        )
    };
    let own = account("01900000-0000-7000-8000-0000000000a1");
    let another = account("01900000-0000-7000-8000-0000000000a2");
    for (announced, expected) in [
        (json!(50_000_000), Some(50_000_000)),
        (json!(1), Some(1)),
        (json!(0), None),
        (json!(null), None),
        (json!("50000000"), None),
    ] {
        let core = json!({"maxSizeUpload": announced});
        let server = jmap_server(cert(), core, |_| Reply::empty(404)).await;
        let adapter =
            provider_jmap::JmapAdapter::new(own, connect(&server, Limits::default()).await);
        assert_eq!(
            adapter.message_limit(&own).await.expect("limit"),
            expected,
            "maxSizeUpload {announced}"
        );
        let other = adapter.message_limit(&another).await.unwrap_err();
        assert_eq!(other.kind(), ProviderErrorKind::NotFound, "another account");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn blobs_stream_with_bounds_and_uploads_respect_max_size() {
    let cert = cert();
    let server = jmap_server(cert, json!({"maxSizeUpload": 64}), |req| {
        if req.path().starts_with("/jmap/download/") {
            return Reply {
                status: 200,
                headers: vec![("Content-Type".into(), "message/rfc822".into())],
                body: Body::Chunks {
                    chunks: vec![
                        (Duration::ZERO, b"From: a@example.test\r\n".to_vec()),
                        (Duration::from_millis(10), b"Subject: hi\r\n\r\n".to_vec()),
                        (Duration::from_millis(10), b"body\r\n".to_vec()),
                    ],
                    hold: false,
                },
                delay: Duration::ZERO,
            };
        }
        if req.path() == "/jmap/upload/a1/" {
            return Reply::json(201, &json!({"accountId": "a1", "blobId": "up1", "type": "message/rfc822", "size": req.body.len()}));
        }
        Reply::empty(404)
    })
    .await;
    let client = connect(&server, Limits::default()).await;
    let mut sink = Vec::new();
    let n = client
        .download_blob("blob-1", "message/rfc822", 1 << 20, &mut sink)
        .await
        .unwrap();
    assert_eq!(sink, b"From: a@example.test\r\nSubject: hi\r\n\r\nbody\r\n");
    assert_eq!(n, sink.len() as u64);
    let dl = server
        .requests()
        .into_iter()
        .find(|r| r.path().starts_with("/jmap/download/"))
        .unwrap();
    assert_eq!(
        dl.target,
        "/jmap/download/a1/blob-1/blob?accept=message%2Frfc822"
    );

    let mut small = Vec::new();
    let err = client
        .download_blob("blob-1", "message/rfc822", 30, &mut small)
        .await
        .unwrap_err();
    assert_eq!(err, JmapError::ResponseTooLarge);
    assert!(small.len() <= 30);
    assert_eq!(
        client
            .download_blob("../x", "message/rfc822", 30, &mut small)
            .await
            .unwrap_err(),
        JmapError::InvalidRequest
    );

    let up = client
        .upload_blob(
            "message/rfc822",
            bytes::Bytes::from_static(b"Subject: x\r\n\r\ny\r\n"),
        )
        .await
        .unwrap();
    assert_eq!(up.blob_id, "up1");
    let req = server.to("/jmap/upload/a1/").pop().unwrap();
    assert_eq!(req.header("content-type"), Some("message/rfc822"));
    assert_eq!(req.body, b"Subject: x\r\n\r\ny\r\n");
    let n = server.requests().len();
    assert_eq!(
        client
            .upload_blob("message/rfc822", bytes::Bytes::from(vec![b'a'; 65]))
            .await
            .unwrap_err(),
        JmapError::RequestTooLarge
    );
    assert_eq!(server.requests().len(), n);
}

#[test]
fn template_expansion_percent_encodes_values() {
    assert_eq!(
        expand_template(
            "https://h/d/{accountId}/{blobId}/{name}?accept={type}&x={unknown}",
            &[
                ("accountId", "a1"),
                ("blobId", "b/../c"),
                ("name", "a b"),
                ("type", "text/plain"),
            ]
        ),
        "https://h/d/a1/b%2F..%2Fc/a%20b?accept=text%2Fplain&x="
    );
}

// P8.09 (blueprint §8.5): a draft is uploaded and imported into Drafts with `$draft` + `$seen`; an edit destroys
// the previous copy in the same request, after the import; a refused import destroys nothing.
#[tokio::test(flavor = "current_thread")]
async fn save_draft_imports_into_drafts_and_destroys_the_previous_copy() {
    let cert = cert();
    let server = jmap_server(cert, json!({}), |req| {
        if req.path() == "/jmap/upload/a1/" {
            return Reply::json(201, &json!({"accountId": "a1", "blobId": "b9", "type": "message/rfc822", "size": req.body.len()}));
        }
        let cs = calls(req);
        let import = &cs[0];
        if import[1]["emails"]["draft"]["mailboxIds"]["full"] == true {
            return responses(vec![json!(["Email/import", {"accountId": "a1",
                "notCreated": {"draft": {"type": "overQuota"}}}, import[2]])]);
        }
        let mut out = vec![json!(["Email/import", {"accountId": "a1", "newState": "s2",
            "created": {"draft": {"id": "e42", "blobId": "b9", "threadId": "t1", "size": 20}}}, import[2]])];
        if let Some(set) = cs.get(1) {
            out.push(json!(["Email/set", {"accountId": "a1", "newState": "s3", "destroyed": set[1]["destroy"]}, set[2]]));
        }
        responses(out)
    })
    .await;
    let client = connect(&server, Limits::default()).await;
    let raw = bytes::Bytes::from_static(b"Subject: d\r\n\r\nbody\r\n");
    let first = client
        .save_draft("mb-drafts", raw.clone(), None)
        .await
        .unwrap();
    assert_eq!(first.email_id, "e42");
    assert!(!first.replaced);
    let edit = client
        .save_draft("mb-drafts", raw.clone(), Some("e41"))
        .await
        .unwrap();
    assert!(edit.replaced);
    let api = server.to("/jmap/");
    let first_calls = calls(&api[0]);
    assert_eq!(first_calls.len(), 1, "no destroy without a previous copy");
    assert_eq!(first_calls[0][0], "Email/import");
    assert_eq!(
        first_calls[0][1]["emails"]["draft"],
        json!({"blobId": "b9", "mailboxIds": {"mb-drafts": true}, "keywords": {"$draft": true, "$seen": true}})
    );
    let edit_calls = calls(&api[1]);
    assert_eq!(edit_calls[0][0], "Email/import");
    assert_eq!(edit_calls[1][0], "Email/set");
    assert_eq!(edit_calls[1][1]["destroy"], json!(["e41"]));
    assert_eq!(
        server.to("/jmap/upload/a1/")[1].body,
        b"Subject: d\r\n\r\nbody\r\n"
    );

    // Refused import: a typed error, nothing else written.
    assert_eq!(
        client
            .save_draft("full", raw.clone(), Some("e42"))
            .await
            .unwrap_err(),
        JmapError::RequestRejected
    );
    // Invalid ids are refused before any upload.
    let n = server.requests().len();
    assert_eq!(
        client
            .save_draft("bad id", raw.clone(), None)
            .await
            .unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(
        client
            .save_draft("mb", raw, Some("../x"))
            .await
            .unwrap_err(),
        JmapError::InvalidRequest
    );
    assert_eq!(server.requests().len(), n);
}

/// The provider side of the P8.26 submission scenarios: one draft, the submissions it holds, and how the next
/// `EmailSubmission/set` behaves.
#[derive(Default)]
struct Outbox {
    in_sent: bool,
    draft_keyword: bool,
    /// `(id, emailId, undoStatus)`.
    submissions: Vec<(String, String, String)>,
    /// `EmailSubmission/set` creations the provider accepted (each one a delivery).
    delivered: usize,
    /// The next accepted submission's response is lost (it arrives after the client's deadline).
    lose_next_response: bool,
    /// Whether `onSuccessUpdateEmail` takes effect on acceptance.
    apply_on_success: bool,
}

fn outbox_reply(outbox: &std::sync::Mutex<Outbox>, req: &Recorded) -> Reply {
    let mut o = outbox.lock().unwrap();
    let mut out = Vec::new();
    let mut lost = false;
    for c in calls(req) {
        let (name, args, id) = (c[0].as_str().unwrap(), &c[1], c[2].clone());
        let matching = |o: &Outbox| -> Vec<(String, String, String)> {
            o.submissions
                .iter()
                .filter(|(_, e, _)| e == "e7")
                .cloned()
                .collect()
        };
        let r = match name {
            "Mailbox/get" => json!({"accountId": "a1", "state": "m1", "notFound": [], "list": [
                {"id": "mb-in", "name": "Inbox", "role": "inbox"},
                {"id": "mb-d", "name": "Drafts", "role": "drafts"},
                {"id": "mb-s", "name": "Sent", "role": "sent"}]}),
            "Email/get" => {
                let mailbox = if o.in_sent { "mb-s" } else { "mb-d" };
                let mut keywords = json!({"$seen": true});
                if o.draft_keyword {
                    keywords["$draft"] = json!(true);
                }
                json!({"accountId": "a1", "state": "s1", "notFound": [], "list": [{
                    "id": "e7", "blobId": "b7", "threadId": "t7", "mailboxIds": {mailbox: true},
                    "keywords": keywords, "size": 10, "messageId": ["d7@example.test"],
                    "from": [{"name": "Alice", "email": USER}], "to": [{"name": null, "email": USER}]}]})
            }
            "Identity/get" => json!({"accountId": "a1", "state": "i1", "notFound": [], "list": [
                {"id": "id-other", "email": "other@example.test"}, {"id": "id-alice", "email": USER}]}),
            "EmailSubmission/query" => {
                assert_eq!(args["filter"], json!({"emailIds": ["e7"]}));
                let ids: Vec<String> = matching(&o).into_iter().map(|(i, _, _)| i).collect();
                json!({"accountId": "a1", "queryState": "q1", "canCalculateChanges": false,
                    "position": 0, "ids": ids})
            }
            "EmailSubmission/get" => {
                assert_eq!(args["#ids"]["resultOf"], "c1");
                let list: Vec<Value> = matching(&o)
                    .into_iter()
                    .map(|(i, e, u)| json!({"id": i, "emailId": e, "undoStatus": u}))
                    .collect();
                json!({"accountId": "a1", "state": "es1", "notFound": [], "list": list})
            }
            "EmailSubmission/set" => {
                let create = &args["create"]["send"];
                assert_eq!(create["identityId"], "id-alice");
                assert_eq!(create["emailId"], "e7");
                o.delivered += 1;
                let sid = format!("s{}", o.submissions.len() + 1);
                o.submissions
                    .push((sid.clone(), "e7".into(), "final".into()));
                if o.apply_on_success {
                    let update = &args["onSuccessUpdateEmail"]["#send"];
                    assert_eq!(update["keywords/$draft"], Value::Null);
                    assert_eq!(update["mailboxIds/mb-s"], true);
                    o.in_sent = true;
                    o.draft_keyword = false;
                }
                lost |= std::mem::take(&mut o.lose_next_response);
                json!({"accountId": "a1", "newState": "es2", "created": {"send": {"id": sid}}})
            }
            other => panic!("unexpected method {other}"),
        };
        out.push(json!([name, r, id]));
    }
    let reply = responses(out);
    if lost {
        reply.delayed(Duration::from_millis(1500))
    } else {
        reply
    }
}

fn submission_methods(server: &Server) -> Vec<String> {
    server
        .to("/jmap/")
        .iter()
        .flat_map(|r| {
            calls(r)
                .into_iter()
                .map(|c| c[0].as_str().unwrap().to_owned())
        })
        .collect()
}

// P8.26 (blueprint §8.5, `.claude/rules/sync-send.md`): the provider accepts `EmailSubmission/set` but its response
// is lost (deadline). The send engine retries; the retried submission finds the earlier acceptance (the draft in Sent
// without `$draft`, or the provider's non-cancelled submission of that Email) and never submits the draft again. A
// cancelled earlier submission is no evidence: the draft is submitted.
#[tokio::test(flavor = "current_thread")]
async fn a_retried_submission_after_a_lost_response_delivers_once() {
    use domain::id::{FolderId, OperationId, OrganizationId};
    use provider_core::{AccountRef, ProviderAdapter, ProviderKey, ProviderRef, SubmissionOutcome};
    use provider_jmap::JmapAdapter;

    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let cert = cert();

    // `(lose the first response, onSuccessUpdateEmail applied, earlier cancelled submission)`.
    for (lose, apply_on_success, cancelled) in [
        (true, true, false),
        (true, false, false),
        (false, true, false),
        (false, true, true),
    ] {
        let outbox = Arc::new(std::sync::Mutex::new(Outbox {
            draft_keyword: true,
            lose_next_response: lose,
            apply_on_success,
            ..Outbox::default()
        }));
        if cancelled {
            outbox
                .lock()
                .unwrap()
                .submissions
                .push(("s0".into(), "e7".into(), "canceled".into()));
        }
        let state = outbox.clone();
        let server = jmap_server(cert, json!({}), move |req| outbox_reply(&state, req)).await;
        let limits = Limits {
            request_timeout: Duration::from_millis(500),
            ..Limits::default()
        };
        let adapter = JmapAdapter::new(acct, connect(&server, limits).await);
        let folders = [("mb-in", 1u8), ("mb-d", 2), ("mb-s", 3)].map(|(m, i)| {
            let f: FolderId = format!("01900000-0000-7000-8000-0000000010{i:02x}")
                .parse()
                .unwrap();
            (m, f)
        });
        if lose {
            adapter.list_folders(&acct).await.unwrap();
            adapter.use_folder_map(folders);
        } else {
            // P20.06: the enumeration failed; the stored roles name Drafts and Sent as well as a listing does.
            let roles = [("inbox", "mb-in"), ("drafts", "mb-d"), ("sent", "mb-s")];
            adapter.use_stored_folders(folders, roles);
        }
        let key = ProviderKey::Jmap(domain::provider::JmapKey {
            account: acct.account(),
            email_id: domain::provider::OpaqueId::new("e7").unwrap(),
        });
        let draft = ProviderRef::new(acct, key);
        let case = format!("lose={lose} on_success={apply_on_success} cancelled={cancelled}");

        let first = adapter.submit(&draft, op).await;
        if lose {
            assert!(first.is_err(), "{case}: the lost response is an error");
            let before = server.to("/jmap/").len();
            assert_eq!(
                adapter.submit(&draft, op).await.unwrap(),
                SubmissionOutcome::Accepted,
                "{case}: the retry reports the earlier acceptance"
            );
            let retry: Vec<String> = server.to("/jmap/")[before..]
                .iter()
                .flat_map(|r| {
                    calls(r)
                        .into_iter()
                        .map(|c| c[0].as_str().unwrap().to_owned())
                })
                .collect();
            assert!(
                !retry.iter().any(|m| m == "EmailSubmission/set"),
                "{case}: the retry submits nothing: {retry:?}"
            );
        } else {
            assert_eq!(first.unwrap(), SubmissionOutcome::Accepted, "{case}");
        }
        assert_eq!(
            outbox.lock().unwrap().delivered,
            1,
            "{case}: delivered once"
        );
        // A further retry of the accepted send never delivers again either.
        assert_eq!(
            adapter.submit(&draft, op).await.unwrap(),
            SubmissionOutcome::Accepted,
            "{case}"
        );
        assert_eq!(outbox.lock().unwrap().delivered, 1, "{case}: still once");
        assert_eq!(
            submission_methods(&server)
                .iter()
                .filter(|m| *m == "EmailSubmission/set")
                .count(),
            1,
            "{case}"
        );
    }
}

// P20.12: the worker asks for the mailboxes a second time when one is missing, and keeps a mailbox that one of the two
// lists has. Such a mailbox keeps its role, so a send still finds Drafts and Sent.
#[tokio::test(flavor = "current_thread")]
async fn a_mailbox_missing_from_one_of_two_lists_keeps_its_role() {
    use domain::id::{FolderId, OperationId, OrganizationId};
    use provider_core::{AccountRef, ProviderAdapter, ProviderKey, ProviderRef, SubmissionOutcome};
    use provider_jmap::JmapAdapter;

    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let outbox = Arc::new(std::sync::Mutex::new(Outbox {
        draft_keyword: true,
        apply_on_success: true,
        ..Outbox::default()
    }));
    let lists = std::sync::atomic::AtomicUsize::new(0);
    let state = outbox.clone();
    let server = jmap_server(cert(), json!({}), move |req| {
        let c = calls(req);
        if c[0][0] == "Mailbox/get" && lists.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
            return responses(vec![json!(["Mailbox/get", {"accountId": "a1", "state": "m1",
                "notFound": [], "list": [{"id": "mb-in", "name": "Inbox", "role": "inbox"}]}, c[0][2]])]);
        }
        outbox_reply(&state, req)
    })
    .await;
    let adapter = JmapAdapter::new(acct, connect(&server, Limits::default()).await);
    assert_eq!(adapter.list_folders(&acct).await.unwrap().len(), 3);
    assert_eq!(adapter.list_folders(&acct).await.unwrap().len(), 1);
    adapter.use_folder_map([("mb-in", 1u8), ("mb-d", 2), ("mb-s", 3)].map(|(m, i)| {
        let f: FolderId = format!("01900000-0000-7000-8000-0000000010{i:02x}")
            .parse()
            .unwrap();
        (m, f)
    }));
    let key = ProviderKey::Jmap(domain::provider::JmapKey {
        account: acct.account(),
        email_id: domain::provider::OpaqueId::new("e7").unwrap(),
    });
    let sent = adapter.submit(&ProviderRef::new(acct, key), op).await;
    assert_eq!(sent.unwrap(), SubmissionOutcome::Accepted);
    assert!(outbox.lock().unwrap().in_sent);
}

// P16 review r1 (P16-R3-4): a header-only fetch reads the blob only up to the end of its header block. A message
// larger than the whole-message bound (`MAX_MESSAGE_BYTES`) still yields its headers, so one oversized message never
// fails the envelope batch of its mailbox; a header block that never ends within the header bound is refused.
#[tokio::test(flavor = "current_thread")]
async fn a_header_fetch_of_a_message_over_the_size_bound_reads_only_its_header_block() {
    use provider_core::{AccountRef, FetchFields, ProviderAdapter, ProviderKey, ProviderRef};
    use provider_jmap::{JmapAdapter, MAX_HEADER_BYTES, MAX_MESSAGE_BYTES};

    let org: domain::id::OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let cert = cert();
    let mib = vec![b'x'; 1 << 20];
    let body_chunks = usize::try_from(MAX_MESSAGE_BYTES >> 20).unwrap() + 1;
    let server = jmap_server(cert, json!({}), move |req| {
        if req.path().starts_with("/jmap/download/") {
            let head: &[u8] = if req.path().contains("/b-big/") {
                b"From: Ali <ali@example.test>\r\nSubject: Big\r\n\r\n"
            } else {
                b"From: Ali <ali@example.test>\r\n"
            };
            let mut chunks = vec![(Duration::ZERO, head.to_vec())];
            chunks.extend((0..body_chunks).map(|_| (Duration::ZERO, mib.clone())));
            return Reply {
                status: 200,
                headers: vec![("Content-Type".into(), "message/rfc822".into())],
                body: Body::Chunks { chunks, hold: false },
                delay: Duration::ZERO,
            };
        }
        let mut out = Vec::new();
        for c in calls(req) {
            let (name, args, id) = (c[0].as_str().unwrap(), &c[1], c[2].clone());
            assert_eq!(name, "Email/get");
            let e = args["ids"][0].as_str().unwrap().to_owned();
            out.push(json!([name, {"accountId": "a1", "state": "s1", "notFound": [], "list": [{
                "id": e, "blobId": format!("b-{e}"), "threadId": "t1", "mailboxIds": {"mb-in": true},
                "keywords": {}, "size": MAX_MESSAGE_BYTES + 1024}]}, id]));
        }
        responses(out)
    })
    .await;
    let adapter = JmapAdapter::new(acct, connect(&server, Limits::default()).await);
    let at = |e: &str| {
        ProviderRef::new(
            acct,
            ProviderKey::Jmap(domain::provider::JmapKey {
                account: acct.account(),
                email_id: domain::provider::OpaqueId::new(e).unwrap(),
            }),
        )
    };
    let head = adapter
        .fetch_message(&at("big"), FetchFields::Headers)
        .await
        .expect("the header block of an oversized message");
    assert_eq!(
        head.raw(),
        b"From: Ali <ali@example.test>\r\nSubject: Big\r\n\r\n"
    );
    // a header block without its end within the header bound is not read to the message bound: it degrades to the
    // complete fields within the header bound (P16.31; earlier this was refused, which failed the whole batch)
    const { assert!(MAX_HEADER_BYTES < MAX_MESSAGE_BYTES) };
    let endless = adapter
        .fetch_message(&at("endless"), FetchFields::Headers)
        .await
        .expect("a degraded header block, not an error");
    assert_eq!(endless.raw(), b"From: Ali <ali@example.test>\r\n\r\n");
}

// P16.31 (P16-R1-1): a header block longer than `MAX_HEADER_BYTES` (a long `Received:` / `References:` chain) no
// longer fails the header fetch, which would fail the whole envelope batch, search hit, draft or send header read.
// The fetch degrades per message: it yields the complete header fields within the bound (a folded field is kept or
// dropped whole) as a well-formed header block that `mime::parse` reads; the next message is unaffected.
#[tokio::test(flavor = "current_thread")]
async fn an_oversized_header_block_degrades_to_its_fields_within_the_bound() {
    use provider_core::{AccountRef, FetchFields, ProviderAdapter, ProviderKey, ProviderRef};
    use provider_jmap::{JmapAdapter, MAX_HEADER_BYTES};

    let org: domain::id::OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let cert = cert();
    let max = usize::try_from(MAX_HEADER_BYTES).unwrap();
    let first = "From: Ayşe Yılmaz <ayse@example.test>\r\nSubject: Çok uzun başlık\r\nMessage-ID: <big@example.test>\r\n";
    // folded `Received:` fields (two lines each) until the block is well past the bound, then the real end
    let received = "Received: from relay.example.test by mx.example.test;\r\n\tThu, 17 Dec 2026 10:00:00 +0000\r\n";
    let mut big = first.as_bytes().to_vec();
    while big.len() <= max + 64 * 1024 {
        big.extend_from_slice(received.as_bytes());
    }
    big.extend_from_slice(b"X-Last: never reached\r\n\r\nbody\r\n");
    let chunk = big.clone();
    let server = jmap_server(cert, json!({}), move |req| {
        if req.path().starts_with("/jmap/download/") {
            let blob: Vec<u8> = if req.path().contains("/b-big/") {
                chunk.clone()
            } else {
                b"From: Ali <ali@example.test>\r\nSubject: Small\r\n\r\nhi\r\n".to_vec()
            };
            // 64 KiB chunks, so the bound falls inside a chunk and inside a folded field
            let chunks = blob
                .chunks(64 * 1024 + 7)
                .map(|c| (Duration::ZERO, c.to_vec()))
                .collect();
            return Reply {
                status: 200,
                headers: vec![("Content-Type".into(), "message/rfc822".into())],
                body: Body::Chunks { chunks, hold: false },
                delay: Duration::ZERO,
            };
        }
        let mut out = Vec::new();
        for c in calls(req) {
            let (name, args, id) = (c[0].as_str().unwrap(), &c[1], c[2].clone());
            assert_eq!(name, "Email/get");
            let e = args["ids"][0].as_str().unwrap().to_owned();
            out.push(json!([name, {"accountId": "a1", "state": "s1", "notFound": [], "list": [{
                "id": e, "blobId": format!("b-{e}"), "threadId": "t1", "mailboxIds": {"mb-in": true},
                "keywords": {}, "size": 4096}]}, id]));
        }
        responses(out)
    })
    .await;
    let adapter = JmapAdapter::new(acct, connect(&server, Limits::default()).await);
    let at = |e: &str| {
        ProviderRef::new(
            acct,
            ProviderKey::Jmap(domain::provider::JmapKey {
                account: acct.account(),
                email_id: domain::provider::OpaqueId::new(e).unwrap(),
            }),
        )
    };
    let head = adapter
        .fetch_message(&at("big"), FetchFields::Headers)
        .await
        .expect("an oversized header block degrades, it does not fail");
    let raw = head.raw();
    // only whole fields within the bound, closed by an empty line
    let fields = (max - first.len()) / received.len();
    let mut expected = first.as_bytes().to_vec();
    for _ in 0..fields {
        expected.extend_from_slice(received.as_bytes());
    }
    expected.extend_from_slice(b"\r\n");
    assert_eq!(raw.len(), expected.len());
    assert!(
        raw == expected.as_slice(),
        "the degraded block is the whole fields within the bound"
    );
    assert!(raw.len() <= max + 2);
    let parsed = mime::parse(raw, &mime::Limits::default()).expect("a well-formed header block");
    assert_eq!(
        parsed.headers.message_id.as_deref(),
        Some("big@example.test")
    );
    // the next message of the batch is unaffected
    let small = adapter
        .fetch_message(&at("small"), FetchFields::Headers)
        .await
        .expect("the next header fetch");
    assert_eq!(
        small.raw(),
        b"From: Ali <ali@example.test>\r\nSubject: Small\r\n\r\n"
    );
}

// P20.26: a message is in a set of mailboxes here. A move that names further folders (the undo of an archive) leaves it
// in exactly those, whatever it was in; without them it is in the destination alone. A repeat writes nothing.
#[tokio::test(flavor = "current_thread")]
async fn a_move_sets_exactly_the_folders_it_names() {
    use domain::id::{FolderId, OperationId, OrganizationId};
    use provider_core::{
        AccountRef, ProviderAction, ProviderAdapter, ProviderCommand, ProviderErrorKind,
        ProviderKey, ProviderRef,
    };
    use provider_jmap::JmapAdapter;

    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let boxes = Arc::new(std::sync::Mutex::new(vec!["mb-arch".to_owned()]));
    let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (held, wrote) = (boxes.clone(), writes.clone());
    let server = jmap_server(cert(), json!({}), move |req| {
        let mut held = held.lock().unwrap();
        let mut out = Vec::new();
        for c in calls(req) {
            let (name, args, id) = (c[0].as_str().unwrap(), &c[1], c[2].clone());
            if name == "Email/set" {
                wrote.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                assert_eq!(args["ifInState"], "s1");
                for (path, v) in args["update"]["e1"].as_object().unwrap() {
                    let mb = path.strip_prefix("mailboxIds/").unwrap();
                    held.retain(|m| m != mb);
                    if *v == json!(true) {
                        held.push(mb.to_owned());
                    }
                }
                out.push(
                    json!([name, {"accountId": "a1", "oldState": "s1", "newState": "s1",
                    "updated": {"e1": null}}, id]),
                );
                continue;
            }
            assert_eq!(name, "Email/get");
            let ids: serde_json::Map<String, Value> =
                held.iter().map(|m| (m.clone(), json!(true))).collect();
            out.push(
                json!([name, {"accountId": "a1", "state": "s1", "notFound": [], "list": [{
                "id": "e1", "blobId": "b1", "threadId": "t1", "mailboxIds": ids, "keywords": {},
                "size": 1}]}, id]),
            );
        }
        responses(out)
    })
    .await;
    let adapter = JmapAdapter::new(acct, connect(&server, Limits::default()).await);
    let folder = |i: u8| -> FolderId {
        format!("01900000-0000-7000-8000-0000000010{i:02x}")
            .parse()
            .unwrap()
    };
    let (inbox, work, bills) = (folder(1), folder(2), folder(3));
    adapter.use_folder_map([
        ("mb-in", inbox),
        ("mb-work", work),
        ("mb-bills", bills),
        ("mb-arch", folder(4)),
    ]);
    let key = ProviderKey::Jmap(domain::provider::JmapKey {
        account: acct.account(),
        email_id: domain::provider::OpaqueId::new("e1").unwrap(),
    });
    let to = |also: &[FolderId]| {
        ProviderCommand::new(
            op,
            ProviderRef::new(acct, key.clone()),
            ProviderAction::Move { to: inbox },
        )
        .also_in(also.to_vec())
    };
    let now = || {
        let mut b = boxes.lock().unwrap().clone();
        b.sort();
        b
    };
    let count = || writes.load(std::sync::atomic::Ordering::SeqCst);

    assert!(adapter.apply(&to(&[work, bills])).await.unwrap().applied);
    assert_eq!(now(), ["mb-bills", "mb-in", "mb-work"]);
    assert!(!adapter.apply(&to(&[bills, work])).await.unwrap().applied);
    assert_eq!(count(), 1, "already there: nothing is written");
    // One of them left, another one came: both are put right.
    assert!(adapter.apply(&to(&[work])).await.unwrap().applied);
    assert_eq!(now(), ["mb-in", "mb-work"]);
    // A folder the account does not have refuses the command, and nothing is written.
    let refused = adapter.apply(&to(&[folder(9)])).await.unwrap_err();
    assert_eq!(refused.kind(), ProviderErrorKind::NotFound);
    assert_eq!(now(), ["mb-in", "mb-work"]);
    assert!(adapter.apply(&to(&[])).await.unwrap().applied);
    assert_eq!(now(), ["mb-in"]);
}

// P20 review r1: a further folder of the move was deleted elsewhere and the folder map still holds it. The server
// refuses the whole update; the message still comes back to the folders that are left. Only a folder that is gone is
// dropped: another refusal, or a destination that is gone, fails as before.
#[tokio::test(flavor = "current_thread")]
async fn a_move_leaves_out_a_further_folder_deleted_at_the_provider() {
    use domain::id::{FolderId, OperationId, OrganizationId};
    use provider_core::{
        AccountRef, ProviderAction, ProviderAdapter, ProviderCommand, ProviderErrorKind,
        ProviderKey, ProviderRef,
    };
    use provider_jmap::JmapAdapter;

    struct Mail {
        there: Vec<&'static str>,
        held: Vec<String>,
        read_only: bool,
        sets: usize,
    }
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let mail = Arc::new(std::sync::Mutex::new(Mail {
        there: vec!["mb-in", "mb-bills", "mb-arch"],
        held: vec!["mb-arch".to_owned()],
        read_only: false,
        sets: 0,
    }));
    let served = mail.clone();
    let server = jmap_server(cert(), json!({}), move |req| {
        let mut m = served.lock().unwrap();
        let mut out = Vec::new();
        for c in calls(req) {
            let (name, args, id) = (c[0].as_str().unwrap(), &c[1], c[2].clone());
            let body = match name {
                "Email/set" => {
                    m.sets += 1;
                    let mut held = m.held.clone();
                    for (path, v) in args["update"]["e1"].as_object().unwrap() {
                        let mb = path.strip_prefix("mailboxIds/").unwrap();
                        held.retain(|x| x != mb);
                        if *v == json!(true) {
                            held.push(mb.to_owned());
                        }
                    }
                    let error = if m.read_only {
                        Some("forbidden")
                    } else if held.iter().any(|h| !m.there.contains(&h.as_str())) {
                        Some("invalidProperties")
                    } else {
                        None
                    };
                    match error {
                        Some(t) => json!({"accountId": "a1", "oldState": "s1", "newState": "s1",
                            "notUpdated": {"e1": {"type": t}}}),
                        None => {
                            m.held = held;
                            json!({"accountId": "a1", "oldState": "s1", "newState": "s1",
                                "updated": {"e1": null}})
                        }
                    }
                }
                "Mailbox/get" => {
                    let list: Vec<Value> = m
                        .there
                        .iter()
                        .map(|id| json!({"id": id, "name": id}))
                        .collect();
                    json!({"accountId": "a1", "state": "m1", "notFound": [], "list": list})
                }
                _ => {
                    assert_eq!(name, "Email/get");
                    let ids: serde_json::Map<String, Value> =
                        m.held.iter().map(|b| (b.clone(), json!(true))).collect();
                    json!({"accountId": "a1", "state": "s1", "notFound": [], "list": [{
                        "id": "e1", "blobId": "b1", "threadId": "t1", "mailboxIds": ids,
                        "keywords": {}, "size": 1}]})
                }
            };
            out.push(json!([name, body, id]));
        }
        responses(out)
    })
    .await;
    let adapter = JmapAdapter::new(acct, connect(&server, Limits::default()).await);
    let folder = |i: u8| -> FolderId {
        format!("01900000-0000-7000-8000-0000000010{i:02x}")
            .parse()
            .unwrap()
    };
    let (inbox, work, bills) = (folder(1), folder(2), folder(3));
    adapter.use_folder_map([
        ("mb-in", inbox),
        ("mb-work", work),
        ("mb-bills", bills),
        ("mb-arch", folder(4)),
    ]);
    let key = ProviderKey::Jmap(domain::provider::JmapKey {
        account: acct.account(),
        email_id: domain::provider::OpaqueId::new("e1").unwrap(),
    });
    let back = |to: FolderId, also: &[FolderId]| {
        ProviderCommand::new(
            op,
            ProviderRef::new(acct, key.clone()),
            ProviderAction::Move { to },
        )
        .also_in(also.to_vec())
    };
    let now = || {
        let mut b = mail.lock().unwrap().held.clone();
        b.sort();
        b
    };

    let done = adapter.apply(&back(inbox, &[work, bills])).await;
    assert!(done.expect("the move back").applied);
    assert_eq!(now(), ["mb-bills", "mb-in"]);
    // The same undo again: nothing is left to change.
    let again = adapter.apply(&back(inbox, &[work, bills])).await;
    assert!(!again.expect("a replay").applied);
    assert_eq!(now(), ["mb-bills", "mb-in"]);
    // The destination itself is gone: the move fails, it does not turn into another one.
    let gone = adapter.apply(&back(work, &[bills])).await.unwrap_err();
    assert_eq!(gone.kind(), ProviderErrorKind::Permanent);
    assert_eq!(now(), ["mb-bills", "mb-in"]);
    // A refusal with every folder still there is not tried again.
    let before = {
        let mut m = mail.lock().unwrap();
        m.read_only = true;
        m.sets
    };
    let archived = adapter.apply(&back(folder(4), &[bills])).await.unwrap_err();
    assert_eq!(archived.kind(), ProviderErrorKind::PermissionDenied);
    assert_eq!(mail.lock().unwrap().sets, before + 1);
}

/// P24.02: two mailboxes with one name under different parents have different paths. A chain that does not end at the root
/// (a parent that is not listed, a cycle, too many levels) or has an empty name gives no path, and the mailbox stays.
#[tokio::test(flavor = "current_thread")]
async fn a_listed_mailbox_carries_the_names_of_its_parents() {
    use provider_core::AccountRef;
    use provider_jmap::JmapAdapter;

    let mut list = vec![
        json!({"id": "f1", "name": "Fatura", "parentId": "is"}),
        json!({"id": "is", "name": "\u{130}\u{15f}", "parentId": null}),
        json!({"id": "ki", "name": "Ki\u{15f}isel"}),
        json!({"id": "f2", "name": "Fatura", "parentId": "ki"}),
        json!({"id": "orphan", "name": "Yetim", "parentId": "gone"}),
        json!({"id": "under", "name": "Alt", "parentId": "orphan"}),
        json!({"id": "a", "name": "A", "parentId": "b"}),
        json!({"id": "b", "name": "B", "parentId": "a"}),
        json!({"id": "self", "name": "S", "parentId": "self"}),
        json!({"id": "blank", "name": "", "parentId": "is"}),
        json!({"id": "child", "name": "C", "parentId": "blank"}),
        json!({"id": "l1", "name": "1"}),
    ];
    for n in 2..=65 {
        list.push(json!({"id": format!("l{n}"), "name": n.to_string(), "parentId": format!("l{}", n - 1)}));
    }
    let count = list.len();
    let server = jmap_server(cert(), json!({}), move |req| {
        responses(vec![
            json!(["Mailbox/get", {"accountId": "a1", "state": "m1", "notFound": [], "list": list},
            calls(req)[0][2]]),
        ])
    })
    .await;
    let acct = AccountRef::new(
        "01900000-0000-7000-8000-0000000000b1".parse().unwrap(),
        "01900000-0000-7000-8000-0000000000a1".parse().unwrap(),
    );
    let adapter = JmapAdapter::new(acct, connect(&server, Limits::default()).await);
    let listed = adapter.list_folders(&acct).await.expect("list");
    assert_eq!(listed.len(), count);
    let path = |id: &str| {
        let m = listed.iter().find(|m| m.id.as_str() == id).expect("listed");
        m.path.as_ref().map(|p| p.join("|"))
    };
    assert_eq!(path("f1").as_deref(), Some("\u{130}\u{15f}|Fatura"));
    assert_eq!(path("f2").as_deref(), Some("Ki\u{15f}isel|Fatura"));
    assert_eq!(path("is").as_deref(), Some("\u{130}\u{15f}"));
    for id in ["orphan", "under", "a", "b", "self", "blank", "child", "l65"] {
        assert_eq!(path(id), None, "{id}");
    }
    assert_eq!(path("l64").map(|p| p.split('|').count()), Some(64));
    // The parent is known also when the list lacks it (P24.12).
    let parent = |id: &str| {
        let m = listed.iter().find(|m| m.id.as_str() == id).expect("listed");
        m.parent.as_deref()
    };
    assert_eq!(parent("f1"), Some("is"));
    assert_eq!(parent("orphan"), Some("gone"));
    assert_eq!(parent("is"), None);
    assert_eq!(parent("ki"), None);
}
