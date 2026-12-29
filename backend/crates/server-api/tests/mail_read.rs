// SPDX-License-Identifier: AGPL-3.0-only
//! P14.18 acceptance (REST surface: folders, messages, threads, events) over HTTP against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §13.2/§13.4, docs/api/rest.md, docs/api/webhooks.md and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * `GET /v1/accounts/{id}/folders` lists the account's live provider folders; `GET /v1/messages?account_id=` the
//!   account's live messages newest first (deleted ones never), paged with an opaque token, optionally one folder's;
//!   `GET /v1/threads/{id}` a live thread with its live messages oldest first. Metadata only (I-06).
//! * Cross-tenant (I-09): another tenant's or an ungranted account, folder or thread is `404` (never `403`); a
//!   malformed page token, cursor or query ID is `400`.
//! * `GET /v1/events` replays the organization's events in ascending sequence after an opaque cursor: an account
//!   event only for a caller holding a grant on the account, a member event only for that member, an
//!   organization-wide event for everyone; never another tenant's.
//! * Scopes (P14.02): an agent needs `mail:metadata` for the mail reads and `events:read` for the replay (else `403
//!   scope_required`) and sees only the accounts its grant lists (an unlisted one is `404`, its events left out).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn ok<T>(&self, decode: fn(&wire::Response<'_>) -> Result<T, wire::ClientError>) -> T {
        assert!(
            (200..300).contains(&self.status),
            "{} {}",
            self.status,
            String::from_utf8_lossy(&self.body)
        );
        decode(&wire::Response {
            status: self.status,
            headers: &[],
            body: &self.body,
        })
        .expect("decode")
    }

    fn code(&self) -> (u16, String) {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
        )
    }
}

async fn call(app: &Router, req: wire::Request, bearer: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {bearer}"));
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
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply { status, body }
}

fn is(r: &Reply, expected: (u16, &str), case: &str) {
    assert_eq!(
        r.code(),
        (expected.0, expected.1.to_owned()),
        "{case}: {}",
        String::from_utf8_lossy(&r.body)
    );
}

const NOT_FOUND: (u16, &str) = (404, "not_found");
const FORBIDDEN: (u16, &str) = (403, "scope_required");
const BAD: (u16, &str) = (400, "bad_request");

const M_OWNER_A: &str = "01900000-0000-7000-8000-00000003a001";
const M_READER_A: &str = "01900000-0000-7000-8000-00000003a002";
const THREAD_A: &str = "01900000-0000-7000-8000-00000007a001";
const THREAD_B: &str = "01900000-0000-7000-8000-00000007b001";
const THREAD_UNKNOWN: &str = "01900000-0000-7000-8000-00000007d001";

/// Events of the fixture, in the order they are written (their sequence order).
const EV_ACCT_A: &str = "01900000-0000-7000-8000-0000000ee001";
const EV_ACCT_A2: &str = "01900000-0000-7000-8000-0000000ee002";
const EV_OWNER_ONLY: &str = "01900000-0000-7000-8000-0000000ee003";
const EV_READER_ONLY: &str = "01900000-0000-7000-8000-0000000ee004";
const EV_ORG_WIDE: &str = "01900000-0000-7000-8000-0000000ee005";
const EV_ORG_B: &str = "01900000-0000-7000-8000-0000000ee006";
const EV_ACCT_A_FOR_OWNER: &str = "01900000-0000-7000-8000-0000000ee007";

async fn seed_events(f: &ApiFixture) {
    let ev = |id: &str, org: &str, account: Option<&str>, membership: Option<&str>, ty: &str| {
        let q = |v: Option<&str>| v.map_or("NULL".to_owned(), |v| format!("'{v}'"));
        format!(
            "INSERT INTO webhook_events (id, organization_id, mailbox_account_id, membership_id, event_type,
                                         schema_version, data, occurred_at)
             VALUES ('{id}', '{org}', {}, {}, '{ty}', 1, '{{\"revision\": 2, \"message_id\": \"{MSG}\"}}',
                     '2026-12-17T10:00:00Z');",
            q(account),
            q(membership),
            MSG = MSG_A[0],
        )
    };
    let mut sql = String::new();
    sql += &ev(EV_ACCT_A, ORG_A, Some(ACCT_A), None, "message.received");
    sql += &ev(EV_ACCT_A2, ORG_A, Some(ACCT_A2), None, "message.received");
    sql += &ev(EV_OWNER_ONLY, ORG_A, None, Some(M_OWNER_A), "box.updated");
    sql += &ev(
        EV_READER_ONLY,
        ORG_A,
        None,
        Some(M_READER_A),
        "grant.revoked",
    );
    sql += &ev(EV_ORG_WIDE, ORG_A, None, None, "automation.completed");
    sql += &ev(EV_ORG_B, ORG_B, Some(ACCT_B), None, "message.received");
    sql += &ev(
        EV_ACCT_A_FOR_OWNER,
        ORG_A,
        Some(ACCT_A),
        Some(M_OWNER_A),
        "message.classified",
    );
    f.exec(&sql).await;
}

async fn agent(app: &Router, scopes: &[&str], accounts: &[&str], key: &str) -> String {
    call(
        app,
        wire::create_agent_grant_request(
            key,
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: key.to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                account_ids: accounts.iter().map(|s| (*s).to_owned()).collect(),
                expires_at: None,
            },
        ),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::create_agent_grant_decode)
    .token
}

fn message_ids(m: &[wire::MessageMeta]) -> Vec<&str> {
    m.iter().map(|m| m.message_id.as_str()).collect()
}

async fn events_of(app: &Router, bearer: &str, org: Option<&str>) -> Vec<String> {
    call(
        app,
        wire::list_events_request(None, None, None, org),
        bearer,
    )
    .await
    .ok(wire::list_events_decode)
    .events
    .into_iter()
    .map(|e| e.id)
    .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_are_the_granted_accounts_live_folders() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    for user in [U_OWNER_A, U_READER_A, U_TEAM_A] {
        let list = call(
            &app,
            wire::list_folders_request(ACCT_A, None, Some(ORG_A)),
            &token(user),
        )
        .await
        .ok(wire::list_folders_decode);
        let got: Vec<(&str, &str, Option<wire::FolderRole>)> = list
            .folders
            .iter()
            .map(|f| (f.folder_id.as_str(), f.name.as_str(), f.role))
            .collect();
        assert_eq!(
            got,
            vec![
                (FOLDER_A_INBOX, "Inbox", Some(wire::FolderRole::Inbox)),
                (FOLDER_A_ARCHIVE, "Archive", Some(wire::FolderRole::Archive)),
            ],
            "{user}"
        );
    }
    // A deleted folder is not listed.
    f.exec(&format!(
        "UPDATE folders SET deleted_at = now() WHERE id = '{FOLDER_A_ARCHIVE}'"
    ))
    .await;
    let list = call(
        &app,
        wire::list_folders_request(ACCT_A, None, Some(ORG_A)),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::list_folders_decode);
    assert_eq!(list.folders.len(), 1);
    // Cross-tenant and ungranted: the same 404.
    for (user, org, account, case) in [
        (
            U_OWNER_A,
            Some(ORG_A),
            ACCT_B,
            "another tenant's account named in A",
        ),
        (U_OWNER_A, Some(ORG_A), ACCT_UNKNOWN, "unknown account"),
        (U_OWNER_A, Some(ORG_A), "not-a-uuid", "malformed path id"),
        (U_OWNER_B, Some(ORG_A), ACCT_A, "another tenant naming A"),
        (U_OWNER_B, Some(ORG_B), ACCT_A, "A's account from B"),
        (U_NOGRANT_A, Some(ORG_A), ACCT_A, "ungranted member"),
        (
            U_READER_A,
            Some(ORG_A),
            ACCT_A2,
            "member without a grant on A2",
        ),
        (U_PERSONAL, None, ACCT_A, "personal organization"),
    ] {
        is(
            &call(
                &app,
                wire::list_folders_request(account, None, org),
                &token(user),
            )
            .await,
            NOT_FOUND,
            case,
        );
    }
}

/// P24.02: the folder list and the snapshot say the names from the root to a folder; not known = absent. Who may not read
/// the account gets the same 404 as before.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_carries_its_path_only_where_it_is_known() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    f.exec(&format!(
        "UPDATE folders SET path = ARRAY['\u{130}\u{15f}', 'Archive'] WHERE id = '{FOLDER_A_ARCHIVE}'"
    ))
    .await;
    let list = || wire::list_folders_request(ACCT_A, None, Some(ORG_A));
    let snapshot = || wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A));
    let owner = token(U_OWNER_A);
    let listed = call(&app, list(), &owner)
        .await
        .ok(wire::list_folders_decode)
        .folders;
    let synced = call(&app, snapshot(), &owner)
        .await
        .ok(wire::get_account_snapshot_decode)
        .folders;
    for folders in [listed, synced] {
        let path = |id: &str| {
            let f = folders.iter().find(|f| f.folder_id == id).expect("folder");
            f.path.clone()
        };
        assert_eq!(
            path(FOLDER_A_ARCHIVE),
            Some(vec!["\u{130}\u{15f}".to_owned(), "Archive".to_owned()])
        );
        assert_eq!(path(FOLDER_A_INBOX), None);
    }
    for (user, org) in [(U_OWNER_B, ORG_B), (U_NOGRANT_A, ORG_A)] {
        for request in [
            wire::list_folders_request(ACCT_A, None, Some(org)),
            wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(org)),
        ] {
            is(&call(&app, request, &token(user)).await, NOT_FOUND, user);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_are_listed_newest_first_paged_and_scoped() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let list = |folder: Option<&'static str>, page: Option<String>, limit: Option<i64>| {
        wire::list_messages_request(ACCT_A, folder, page.as_deref(), limit, None, Some(ORG_A))
    };
    // Newest first, the tombstoned message never.
    let all = call(&app, list(None, None, None), &owner)
        .await
        .ok(wire::list_messages_decode);
    assert_eq!(all.account_id, ACCT_A);
    assert_eq!(
        message_ids(&all.messages),
        vec![MSG_A[2], MSG_A[1], MSG_A[0]]
    );
    assert!(all.next_page_token.is_none());
    let first = &all.messages[2];
    assert_eq!(
        (first.thread_id.as_str(), first.flags.seen, first.size),
        (THREAD_A, true, 1000)
    );
    assert_eq!(first.received_at, "2026-12-09T08:00:00.000000Z");
    assert_eq!(first.folder_ids, vec![FOLDER_A_INBOX.to_owned()]);
    // Two pages of two: every message once.
    let p1 = call(&app, list(None, None, Some(2)), &owner)
        .await
        .ok(wire::list_messages_decode);
    assert_eq!(message_ids(&p1.messages), vec![MSG_A[2], MSG_A[1]]);
    let p2 = call(
        &app,
        list(None, p1.next_page_token.clone(), Some(2)),
        &owner,
    )
    .await
    .ok(wire::list_messages_decode);
    assert_eq!(message_ids(&p2.messages), vec![MSG_A[0]]);
    assert!(p2.next_page_token.is_none());
    // One folder: the inbox holds all three, the archive none.
    let inbox = call(&app, list(Some(FOLDER_A_INBOX), None, None), &owner)
        .await
        .ok(wire::list_messages_decode);
    assert_eq!(inbox.messages.len(), 3);
    let archive = call(&app, list(Some(FOLDER_A_ARCHIVE), None, None), &owner)
        .await
        .ok(wire::list_messages_decode);
    assert!(archive.messages.is_empty());
    // A read-only grantee and a team member read too.
    for user in [U_READER_A, U_TEAM_A] {
        let r = call(&app, list(None, None, None), &token(user))
            .await
            .ok(wire::list_messages_decode);
        assert_eq!(r.messages.len(), 3, "{user}");
    }
    // Another account's folder, a foreign or ungranted account: 404.
    is(
        &call(&app, list(Some(FOLDER_B_INBOX), None, None), &owner).await,
        NOT_FOUND,
        "B's folder on A's account",
    );
    for (user, org, account, case) in [
        (U_OWNER_A, Some(ORG_A), ACCT_B, "another tenant's account"),
        (U_OWNER_A, Some(ORG_A), ACCT_UNKNOWN, "unknown account"),
        (U_OWNER_B, Some(ORG_A), ACCT_A, "another tenant naming A"),
        (U_OWNER_B, Some(ORG_B), ACCT_A, "A's account from B"),
        (U_NOGRANT_A, Some(ORG_A), ACCT_A, "ungranted member"),
        (U_PERSONAL, None, ACCT_A, "personal organization"),
    ] {
        is(
            &call(
                &app,
                wire::list_messages_request(account, None, None, None, None, org),
                &token(user),
            )
            .await,
            NOT_FOUND,
            case,
        );
    }
    // Malformed inputs: 400.
    for (req, case) in [
        (
            wire::list_messages_request("not-a-uuid", None, None, None, None, Some(ORG_A)),
            "malformed account",
        ),
        (
            wire::list_messages_request(ACCT_A, Some("x"), None, None, None, Some(ORG_A)),
            "malformed folder",
        ),
        (
            wire::list_messages_request(ACCT_A, None, Some("garbage"), None, None, Some(ORG_A)),
            "malformed page token",
        ),
        (
            wire::list_messages_request(ACCT_A, None, None, Some(0), None, Some(ORG_A)),
            "limit 0",
        ),
    ] {
        is(&call(&app, req, &owner).await, BAD, case);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_is_its_live_messages_oldest_first() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let t = call(
        &app,
        wire::get_thread_request(THREAD_A, None, None, None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::get_thread_decode);
    assert_eq!(
        (t.thread_id.as_str(), t.account_id.as_str(), t.revision),
        (THREAD_A, ACCT_A, 1)
    );
    assert_eq!(t.confidence, wire::ThreadPageConfidence::High);
    assert_eq!(t.status, wire::ThreadPageStatus::Open);
    assert_eq!(t.last_activity_at, "2026-12-09T10:00:00.000000Z");
    assert_eq!(message_ids(&t.messages), vec![MSG_A[0], MSG_A[1], MSG_A[2]]);
    // Paged: oldest two, then the newest.
    let p1 = call(
        &app,
        wire::get_thread_request(THREAD_A, None, Some(2), None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::get_thread_decode);
    assert_eq!(message_ids(&p1.messages), vec![MSG_A[0], MSG_A[1]]);
    let p2 = call(
        &app,
        wire::get_thread_request(
            THREAD_A,
            p1.next_page_token.as_deref(),
            Some(2),
            None,
            Some(ORG_A),
        ),
        &owner,
    )
    .await
    .ok(wire::get_thread_decode);
    assert_eq!(message_ids(&p2.messages), vec![MSG_A[2]]);
    assert!(p2.next_page_token.is_none());
    // A message-list token is no thread token.
    let list = call(
        &app,
        wire::list_messages_request(ACCT_A, None, None, Some(1), None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::list_messages_decode);
    is(
        &call(
            &app,
            wire::get_thread_request(
                THREAD_A,
                list.next_page_token.as_deref(),
                None,
                None,
                Some(ORG_A),
            ),
            &owner,
        )
        .await,
        BAD,
        "list token on a thread",
    );
    // B's owner reads B's thread in B.
    let b = call(
        &app,
        wire::get_thread_request(THREAD_B, None, None, None, Some(ORG_B)),
        &token(U_OWNER_B),
    )
    .await
    .ok(wire::get_thread_decode);
    assert_eq!(message_ids(&b.messages), vec![MSG_B]);
    for (user, org, thread, case) in [
        (
            U_OWNER_A,
            Some(ORG_A),
            THREAD_B,
            "another tenant's thread named in A",
        ),
        (U_OWNER_A, Some(ORG_A), THREAD_UNKNOWN, "unknown thread"),
        (U_OWNER_A, Some(ORG_A), "not-a-uuid", "malformed path id"),
        (U_OWNER_B, Some(ORG_A), THREAD_A, "another tenant naming A"),
        (U_OWNER_B, Some(ORG_B), THREAD_A, "A's thread from B"),
        (U_NOGRANT_A, Some(ORG_A), THREAD_A, "ungranted member"),
        (U_PERSONAL, None, THREAD_A, "personal organization"),
    ] {
        is(
            &call(
                &app,
                wire::get_thread_request(thread, None, None, None, org),
                &token(user),
            )
            .await,
            NOT_FOUND,
            case,
        );
    }
    // A deleted thread is gone.
    f.exec(&format!(
        "UPDATE threads SET deleted_at = now() WHERE id = '{THREAD_A}'"
    ))
    .await;
    is(
        &call(
            &app,
            wire::get_thread_request(THREAD_A, None, None, None, Some(ORG_A)),
            &owner,
        )
        .await,
        NOT_FOUND,
        "deleted thread",
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn events_replay_only_what_the_caller_may_receive() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    seed_events(&f).await;
    // The owner holds grants on A and A2: every A event except the reader's own.
    assert_eq!(
        events_of(&app, &token(U_OWNER_A), Some(ORG_A)).await,
        vec![
            EV_ACCT_A,
            EV_ACCT_A2,
            EV_OWNER_ONLY,
            EV_ORG_WIDE,
            EV_ACCT_A_FOR_OWNER
        ]
    );
    // The reader holds a read grant on A only: A's account event, its own member event, the organization-wide one.
    assert_eq!(
        events_of(&app, &token(U_READER_A), Some(ORG_A)).await,
        vec![EV_ACCT_A, EV_READER_ONLY, EV_ORG_WIDE]
    );
    // An ungranted member: only the organization-wide event.
    assert_eq!(
        events_of(&app, &token(U_NOGRANT_A), Some(ORG_A)).await,
        vec![EV_ORG_WIDE]
    );
    // B sees only B's; the reader's admin membership in B (no grant on B's account) reaches neither A's events nor
    // B's account event.
    assert_eq!(
        events_of(&app, &token(U_OWNER_B), Some(ORG_B)).await,
        vec![EV_ORG_B]
    );
    assert!(
        events_of(&app, &token(U_READER_A), Some(ORG_B))
            .await
            .is_empty()
    );
    assert!(events_of(&app, &token(U_PERSONAL), None).await.is_empty());
    for (user, org, case) in [
        (U_OWNER_B, Some(ORG_A), "another tenant naming A"),
        (U_OUTSIDER, Some(ORG_A), "no membership"),
        (U_OWNER_A, Some(ORG_UNKNOWN), "unknown organization"),
    ] {
        is(
            &call(
                &app,
                wire::list_events_request(None, None, None, org),
                &token(user),
            )
            .await,
            NOT_FOUND,
            case,
        );
    }
    // The envelope fields, metadata only.
    let page = call(
        &app,
        wire::list_events_request(None, Some(1), None, Some(ORG_A)),
        &token(U_READER_A),
    )
    .await
    .ok(wire::list_events_decode);
    let e = &page.events[0];
    assert_eq!(
        (
            e.id.as_str(),
            e.r#type.as_str(),
            e.schema_version,
            e.occurred_at.as_str(),
            e.account_id.as_deref()
        ),
        (
            EV_ACCT_A,
            "message.received",
            1,
            "2026-12-17T10:00:00.000Z",
            Some(ACCT_A)
        )
    );
    let data: serde_json::Value = serde_json::from_str(&e.data).expect("data is JSON");
    assert_eq!(
        data,
        serde_json::json!({"message_id": MSG_A[0], "revision": 2})
    );
    assert!(page.has_more);
    // Cursor paging: one event per page, each once, in order; the end repeats the cursor with nothing new.
    let mut cursor = Some(page.next_cursor.clone());
    let mut seen = vec![e.id.clone()];
    loop {
        let p = call(
            &app,
            wire::list_events_request(cursor.as_deref(), Some(1), None, Some(ORG_A)),
            &token(U_READER_A),
        )
        .await
        .ok(wire::list_events_decode);
        seen.extend(p.events.iter().map(|e| e.id.clone()));
        let done = !p.has_more;
        if p.events.is_empty() {
            assert_eq!(cursor.as_deref(), Some(p.next_cursor.as_str()));
        }
        cursor = Some(p.next_cursor);
        if done {
            break;
        }
    }
    assert_eq!(seen, vec![EV_ACCT_A, EV_READER_ONLY, EV_ORG_WIDE]);
    // A grant revoked since: the account's events are left out from then on.
    f.exec(
        "UPDATE mailbox_grants SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-00000006a003'",
    )
    .await;
    assert_eq!(
        events_of(&app, &token(U_READER_A), Some(ORG_A)).await,
        vec![EV_READER_ONLY, EV_ORG_WIDE]
    );
    for bad in ["garbage", "ZTF8LTE", "eDF8NQ"] {
        is(
            &call(
                &app,
                wire::list_events_request(Some(bad), None, None, Some(ORG_A)),
                &token(U_OWNER_A),
            )
            .await,
            BAD,
            bad,
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_need_the_scope_and_see_only_listed_accounts() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    seed_events(&f).await;
    let reader = agent(&app, &["mail:metadata"], &[ACCT_A], "metadata-agent").await;
    let events = agent(&app, &["events:read"], &[ACCT_A], "events-agent").await;
    // `mail:metadata` reads the listed account.
    let list = call(
        &app,
        wire::list_messages_request(ACCT_A, None, None, None, None, None),
        &reader,
    )
    .await
    .ok(wire::list_messages_decode);
    assert_eq!(list.messages.len(), 3);
    call(
        &app,
        wire::list_folders_request(ACCT_A, None, None),
        &reader,
    )
    .await
    .ok(wire::list_folders_decode);
    call(
        &app,
        wire::get_thread_request(THREAD_A, None, None, None, None),
        &reader,
    )
    .await
    .ok(wire::get_thread_decode);
    // An account of its member that the grant does not list, or another tenant's: 404.
    for (req, case) in [
        (
            wire::list_messages_request(ACCT_A2, None, None, None, None, None),
            "unlisted account messages",
        ),
        (
            wire::list_folders_request(ACCT_A2, None, None),
            "unlisted account folders",
        ),
        (
            wire::list_messages_request(ACCT_B, None, None, None, None, None),
            "another tenant's account",
        ),
        (
            wire::get_thread_request(THREAD_B, None, None, None, None),
            "another tenant's thread",
        ),
        (
            wire::list_messages_request(ACCT_A, None, None, None, None, Some(ORG_B)),
            "another organization named",
        ),
    ] {
        is(&call(&app, req, &reader).await, NOT_FOUND, case);
    }
    // Without the operation's scope: 403 whatever the resource.
    is(
        &call(
            &app,
            wire::list_events_request(None, None, None, None),
            &reader,
        )
        .await,
        FORBIDDEN,
        "events without events:read",
    );
    for (req, case) in [
        (
            wire::list_messages_request(ACCT_A, None, None, None, None, None),
            "messages without mail:metadata",
        ),
        (
            wire::list_folders_request(ACCT_A, None, None),
            "folders without mail:metadata",
        ),
        (
            wire::get_thread_request(THREAD_A, None, None, None, None),
            "thread without mail:metadata",
        ),
    ] {
        is(&call(&app, req, &events).await, FORBIDDEN, case);
    }
    // `events:read`: the member's events, but only the accounts the grant lists (A2's event left out).
    assert_eq!(
        events_of(&app, &events, None).await,
        vec![EV_ACCT_A, EV_OWNER_ONLY, EV_ORG_WIDE, EV_ACCT_A_FOR_OWNER]
    );
    is(
        &call(
            &app,
            wire::list_events_request(None, None, None, Some(ORG_B)),
            &events,
        )
        .await,
        NOT_FOUND,
        "events naming another organization",
    );
}
