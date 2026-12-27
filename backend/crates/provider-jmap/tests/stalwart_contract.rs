// SPDX-License-Identifier: AGPL-3.0-only
//! P8.01 provider contract suite, JMAP part, against the reference server: a throwaway Stalwart
//! (`stalwartlabs/stalwart:v1.2.4`, the image of `infra/dev/compose.yaml`) in Docker, provisioned for this run
//! with a synthetic account and a certificate generated here (I-15: synthetic data only). Its HTTPS listener
//! is published on port 443 of a random 127.x.y.z address, so the session's own URLs
//! (`https://jmap.towhom.test/jmap/…`) resolve there through the test resolver and the SSRF guard.
//!
//! * Discovery: `/.well-known/jmap` → same-origin `307` → session with core limits, mail, submission and
//!   EventSource; the domain capability model; mailbox roles.
//! * Upload + `Email/import`, `Email/query` (newest first), `Email/get` metadata, `Email/changes` paged with
//!   `maxChanges: 1` to the created ids, streamed blob download equal to the upload (and its byte bound).
//! * `ifInState`: a current state applies, a stale one is `stateMismatch` with nothing applied.
//! * A never-issued state (`szzzzzzz`) and a malformed one (`bogus`) → snapshot, on `Email`/`Mailbox`/`Thread`.
//! * EventSource: a write produces a `StateChange` whose `Email` state is a valid `sinceState` for a delta
//!   that contains the write.
//! * A wrong password is `unauthorized`; the official-cloud egress policy refuses the server.
//!
//! * P8.22 (`stalwart_worker_adapter`): the canonical `ProviderAdapter` the worker drives. A snapshot in anchored
//!   pages, newest first, with threading headers and the folder map applied; a delta after a keyword change,
//!   a new message and a destroy (upsert, tombstone); a foreign cursor is `cursor_invalid`; fetches; a
//!   desired-state flag (a replay changes nothing) and a move to Trash; a draft saved and replaced,
//!   `find_by_message_id`, `EmailSubmission/set` that delivers the draft and moves it to Sent; search; an
//!   EventSource notice; another account's call is `not_found`.
//!
//! * P12.18 (`stalwart_jmap_bcc_reaches_only_the_envelope`): a draft with a `Bcc` field, submitted through the
//!   adapter's `EmailSubmission/set` (no explicit envelope), reaches the `To` and the blind recipient, and neither
//!   delivered copy carries the `Bcc` field (the IMAP/SMTP path strips it itself, `provider_imap::smtp`).
//!
//! Needs Docker (like the PostgreSQL and IMAP contract tests): without it the test fails, never passes silently.

mod support;

use std::net::{IpAddr, Ipv4Addr};
use std::process::Command;
use std::time::{Duration, Instant};

use base64::Engine as _;
use bytes::Bytes;
use domain::capability::{DeltaSupport, MailboxModel, PushSupport};
use egress::EgressError;
use provider_jmap::{
    ChangesOutcome, DataType, EmailFilter, EmailPatch, EmailQuery, EmailSet, Invocation, JmapAuth,
    JmapClient, JmapError, JmapServer, Limits, PushEvent, QueryChangesOutcome, SetOutcome,
    response_for,
};
use serde_json::{Value, json};
use support::{Loopback, TestCert, cloud_guard, guard_to, test_cert};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const IMAGE: &str = "stalwartlabs/stalwart:v1.2.4";
const HOST: &str = "jmap.towhom.test";
const USER: &str = "alice@towhom.test";
/// The blind recipient of the P12.18 check (a second account on the same server).
const BOB: &str = "bob@towhom.test";

fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut buf))
        .expect("urandom");
    buf
}

fn random_hex(n: usize) -> String {
    random_bytes(n).iter().map(|b| format!("{b:02x}")).collect()
}

fn docker(args: &[&str]) -> String {
    let out = Command::new("docker")
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("docker is required for the Stalwart contract suite: {e}"));
    assert!(
        out.status.success(),
        "docker {}: {}",
        args.first().unwrap_or(&""),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A throwaway Stalwart container; removed with its anonymous volumes on drop.
struct Stalwart {
    id: String,
    ip: IpAddr,
    admin_auth: String,
    user_password: String,
}

impl Drop for Stalwart {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", "-v", &self.id])
            .output();
    }
}

impl Stalwart {
    fn admin_port(&self) -> u16 {
        let out = docker(&["port", &self.id, "8080/tcp"]);
        out.lines()
            .find_map(|l| l.strip_prefix("127.0.0.1:"))
            .and_then(|p| p.trim().parse().ok())
            .unwrap_or_else(|| {
                let state = docker(&["inspect", "-f", "{{.State.Status}}", &self.id]);
                panic!("no admin port (container {state}); a full Docker disk is a known cause")
            })
    }

    async fn http(&self, method: &str, path: &str, body: Option<&Value>) -> Option<(u16, Value)> {
        let mut sock = tokio::net::TcpStream::connect(("127.0.0.1", self.admin_port()))
            .await
            .ok()?;
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let req = format!(
            "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Basic {}\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            self.admin_auth,
            body.len()
        );
        sock.write_all(req.as_bytes()).await.ok()?;
        let mut resp = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), sock.read_to_end(&mut resp))
            .await
            .ok()?
            .ok()?;
        let text = String::from_utf8_lossy(&resp);
        let (head, payload) = text.split_once("\r\n\r\n")?;
        let status = head.split_whitespace().nth(1)?.parse().ok()?;
        Some((status, serde_json::from_str(payload).unwrap_or(Value::Null)))
    }

    async fn wait_http(&self) {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(90) {
            if let Some((200, _)) = self.http("GET", "/jmap/session", None).await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        panic!("Stalwart HTTP did not come up");
    }

    async fn admin(&self, calls: Value) -> Vec<Value> {
        let body = json!({"using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], "methodCalls": calls});
        let (status, resp) = self
            .http("POST", "/jmap/", Some(&body))
            .await
            .expect("registry call");
        assert_eq!(status, 200, "registry call failed: {resp}");
        let responses = resp["methodResponses"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for r in &responses {
            assert!(
                r[0] != "error"
                    && r[1].get("notCreated").is_none()
                    && r[1].get("notUpdated").is_none(),
                "registry call refused: {r}"
            );
        }
        responses
    }

    async fn restart(&self) {
        docker(&["restart", &self.id]);
        self.wait_http().await;
    }

    async fn start(cert: &TestCert) -> Self {
        let r = random_bytes(2);
        let ip = IpAddr::V4(Ipv4Addr::new(127, 83, r[0] % 250 + 1, r[1] % 250 + 1));
        let admin_password = random_hex(16);
        let id = docker(&[
            "run",
            "-d",
            "--label",
            "t3.project=towhom",
            "--label",
            "towhom.purpose=jmap-contract",
            "-e",
            &format!("STALWART_HOSTNAME={HOST}"),
            "-e",
            &format!("STALWART_RECOVERY_ADMIN=admin:{admin_password}"),
            "-p",
            "127.0.0.1::8080",
            "-p",
            &format!("{ip}:443:443"),
            IMAGE,
        ]);
        let server = Self {
            id,
            ip,
            admin_auth: base64::engine::general_purpose::STANDARD
                .encode(format!("admin:{admin_password}")),
            user_password: format!("contract-{}", random_hex(8)),
        };
        server.wait_http().await;
        server
            .admin(
                json!([["x:Bootstrap/set", {"accountId": "x", "update": {"singleton": {
                "defaultHostname": HOST, "defaultDomain": "towhom.test",
                "requestTlsCertificate": false, "generateDkimKeys": false}}}, "0"]]),
            )
            .await;
        server.restart().await;
        let domains = server
            .admin(json!([["x:Domain/get", {"accountId": "x"}, "0"]]))
            .await;
        let domain_id = domains[0][1]["list"]
            .as_array()
            .and_then(|l| l.iter().find(|d| d["name"] == "towhom.test"))
            .and_then(|d| d["id"].as_str())
            .expect("domain towhom.test")
            .to_owned();
        server
            .admin(json!([
                ["x:Certificate/set", {"accountId": "x", "create": {"c1": {
                    "certificate": {"@type": "Text", "value": cert.cert_pem},
                    "privateKey": {"@type": "Text", "secret": cert.key_pem}}}}, "0"],
                ["x:Account/set", {"accountId": "x", "create": {"u1": {
                    "@type": "User", "name": "alice", "domainId": domain_id,
                    "credentials": {"0": {"@type": "Password", "secret": server.user_password}},
                    "roles": {"@type": "User"}}}}, "1"]
            ]))
            .await;
        server.restart().await;
        server
    }

    /// Adds a second user (`name@towhom.test`) with `password` (P12.18).
    async fn add_user(&self, name: &str, password: &str) {
        let domains = self
            .admin(json!([["x:Domain/get", {"accountId": "x"}, "0"]]))
            .await;
        let domain_id = domains[0][1]["list"]
            .as_array()
            .and_then(|l| l.iter().find(|d| d["name"] == "towhom.test"))
            .and_then(|d| d["id"].as_str())
            .expect("domain towhom.test")
            .to_owned();
        self.admin(
            json!([["x:Account/set", {"accountId": "x", "create": {"u2": {
            "@type": "User", "name": name, "domainId": domain_id,
            "credentials": {"0": {"@type": "Password", "secret": password}},
            "roles": {"@type": "User"}}}}, "0"]]),
        )
        .await;
    }

    fn guard(&self) -> egress::EgressGuard<Loopback> {
        guard_to(self.ip)
    }

    fn auth(&self) -> JmapAuth {
        JmapAuth::basic(USER, self.user_password.clone())
    }
}

fn well_known() -> JmapServer {
    JmapServer::WellKnown {
        host: HOST.into(),
        port: None,
    }
}

/// Connects, retrying while the HTTPS listener comes up with the new certificate.
async fn client(server: &Stalwart, cert: &TestCert) -> JmapClient<Loopback> {
    client_as(server, cert, &server.auth()).await
}

/// [`client`] with `auth`.
async fn client_as(server: &Stalwart, cert: &TestCert, auth: &JmapAuth) -> JmapClient<Loopback> {
    let start = Instant::now();
    loop {
        match JmapClient::connect(
            server.guard(),
            cert.trust(),
            &well_known(),
            auth,
            Limits::default(),
        )
        .await
        {
            Ok(c) => return c,
            Err(e) if start.elapsed() > Duration::from_secs(60) => panic!("JMAP connect: {e}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
}

fn message(n: u32, tag: &str) -> Vec<u8> {
    format!(
        "From: Contract Sender <sender@towhom.test>\r\nTo: {USER}\r\nSubject: P8.01 contract {n}\r\n\
         Message-ID: <p801-{n}-{tag}@towhom.test>\r\nDate: Wed, 09 Dec 2026 10:00:0{n} +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic JMAP contract message {n}.\r\n"
    )
    .into_bytes()
}

async fn email_state(c: &JmapClient<Loopback>) -> String {
    c.get_emails(&["zzzzzz".into()])
        .await
        .expect("Email/get")
        .state
}

async fn all_changes(
    c: &JmapClient<Loopback>,
    mut since: String,
) -> (Vec<String>, Vec<String>, usize) {
    let (mut created, mut updated, mut pages) = (Vec::new(), Vec::new(), 0);
    loop {
        let ChangesOutcome::Changes(ch) = c
            .changes(DataType::Email, &since, Some(1))
            .await
            .expect("changes")
        else {
            panic!("snapshot from a state the server issued")
        };
        pages += 1;
        created.extend(ch.created);
        updated.extend(ch.updated);
        since = ch.new_state;
        if !ch.has_more {
            return (created, updated, pages);
        }
        assert!(pages < 200, "changes paging does not end");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_jmap_contract() {
    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let c = client(&stalwart, &cert).await;

    // Session, limits, capabilities, mailbox roles.
    let s = c.session();
    assert!(
        s.submission_account().is_some(),
        "Stalwart offers submission"
    );
    assert!(s.has_event_source());
    assert_eq!(s.limits().max_calls_in_request, 16);
    assert_eq!(s.limits().max_concurrent_requests, 4);
    assert_eq!(s.limits().max_objects_in_get, 500);
    let caps = c.domain_capabilities().await.expect("caps");
    assert_eq!(caps.mailbox_model, MailboxModel::Labels);
    assert_eq!(caps.delta, DeltaSupport::JmapState);
    assert_eq!(caps.push, PushSupport::JmapEventSource);
    assert!(caps.native_thread_ids && caps.native_scheduled_send);
    let (_, boxes) = c.mailboxes().await.expect("mailboxes");
    for role in ["inbox", "drafts", "sent", "trash", "junk"] {
        assert!(
            boxes.iter().any(|b| b.role.as_deref() == Some(role)),
            "{role} mailbox"
        );
    }
    let account = s.mail_account().to_owned();

    // A test mailbox and three imported messages.
    let r = c
        .call(&[Invocation::new(
            "Mailbox/set",
            json!({"accountId": account, "create": {"m": {"name": format!("Contract-{}", random_hex(4))}}}),
        )])
        .await
        .expect("Mailbox/set");
    let mbox = response_for(&r, 0).unwrap()["created"]["m"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let s0 = email_state(&c).await;
    let tag = random_hex(4);
    let mut imported = Vec::new();
    for n in 1..=3 {
        let raw = message(n, &tag);
        let blob = c
            .upload_blob("message/rfc822", Bytes::from(raw.clone()))
            .await
            .expect("upload");
        assert_eq!(blob.size, raw.len() as u64);
        let r = c
            .call(&[Invocation::new(
                "Email/import",
                json!({"accountId": account, "emails": {"k": {"blobId": blob.blob_id,
                    "mailboxIds": {mbox.clone(): true}, "keywords": {},
                    "receivedAt": format!("2026-12-09T10:00:0{n}Z")}}}),
            )])
            .await
            .expect("Email/import");
        let id = response_for(&r, 0).unwrap()["created"]["k"]["id"]
            .as_str()
            .expect("imported")
            .to_owned();
        imported.push((id, raw));
    }

    // Query newest first, metadata get, paged changes to the created ids.
    let q = EmailQuery {
        filter: EmailFilter {
            in_mailbox: Some(mbox.clone()),
            ..Default::default()
        },
        position: 0,
        limit: 10,
    };
    let page = c.query_emails(&q).await.expect("query");
    let want: Vec<String> = imported.iter().rev().map(|(id, _)| id.clone()).collect();
    assert_eq!(page.ids, want, "newest first");
    let got = c.get_emails(&page.ids).await.expect("get");
    assert_eq!(got.list.len(), 3);
    for e in &got.list {
        let (_, raw) = imported.iter().find(|(id, _)| *id == e.id).unwrap();
        assert_eq!(e.size, raw.len() as u64);
        assert_eq!(e.mailbox_ids, vec![mbox.clone()]);
        assert!(
            e.message_id[0].starts_with("p801-")
                && e.message_id[0].ends_with(&format!("{tag}@towhom.test"))
        );
        assert!(e.subject.as_deref().unwrap().starts_with("P8.01 contract"));
        assert!(!e.thread_id.is_empty() && !e.blob_id.is_empty());
    }
    let (created, _, pages) = all_changes(&c, s0.clone()).await;
    for (id, _) in &imported {
        assert!(created.contains(id), "created id in the delta");
    }
    assert!(pages >= 3, "maxChanges: 1 pages");

    // Streamed blob download equals the import; the byte bound holds.
    let first = got.list.iter().find(|e| e.id == imported[0].0).unwrap();
    let mut sink = Vec::new();
    c.download_blob(&first.blob_id, "message/rfc822", 1 << 20, &mut sink)
        .await
        .expect("download");
    assert_eq!(sink, imported[0].1);
    let mut small = Vec::new();
    assert_eq!(
        c.download_blob(&first.blob_id, "message/rfc822", 16, &mut small)
            .await
            .unwrap_err(),
        JmapError::ResponseTooLarge
    );

    // EventSource open before the write; ifInState with the current state applies.
    let mut es = c
        .event_source(&[DataType::Email], 30)
        .await
        .expect("eventsource");
    let current = email_state(&c).await;
    let id1 = imported[0].0.clone();
    let seen = EmailSet {
        if_in_state: Some(current.clone()),
        update: vec![(
            id1.clone(),
            EmailPatch::new().keyword("$seen", true).unwrap(),
        )],
        destroy: vec![],
    };
    let SetOutcome::Applied(applied) = c.set_emails(&seen).await.expect("set") else {
        panic!("current state applies")
    };
    assert_eq!(applied.updated, vec![id1.clone()]);
    assert_eq!(applied.old_state.as_deref(), Some(current.as_str()));

    // The push: a StateChange whose Email state is a valid sinceState.
    let deadline = Instant::now() + Duration::from_secs(20);
    let pushed = loop {
        assert!(Instant::now() < deadline, "no StateChange after the write");
        match es.next(Duration::from_secs(20)).await.expect("event") {
            PushEvent::StateChange(sc) => {
                if let Some(st) = sc.state_of(&account, DataType::Email) {
                    break st.to_owned();
                }
            }
            PushEvent::Ping => {}
        }
    };
    drop(es);
    let ChangesOutcome::Changes(after_push) = c
        .changes(DataType::Email, &current, None)
        .await
        .expect("changes")
    else {
        panic!("pushed state usable")
    };
    assert!(after_push.updated.contains(&id1));
    assert!(matches!(
        c.changes(DataType::Email, &pushed, None)
            .await
            .expect("changes from pushed state"),
        ChangesOutcome::Changes(_)
    ));

    // A stale ifInState applies nothing.
    let stale = EmailSet {
        if_in_state: Some(current),
        update: vec![(
            id1.clone(),
            EmailPatch::new().keyword("$flagged", true).unwrap(),
        )],
        destroy: vec![],
    };
    assert_eq!(
        c.set_emails(&stale).await.expect("set"),
        SetOutcome::StateMismatch
    );
    let e = c
        .get_emails(std::slice::from_ref(&id1))
        .await
        .unwrap()
        .list
        .remove(0);
    // Stalwart adds its own `$hasnoattachment`; only our two keywords matter.
    assert!(e.keywords.contains(&"$seen".to_string()));
    assert!(
        !e.keywords.contains(&"$flagged".to_string()),
        "nothing applied by the stale write"
    );

    // Unusable states → controlled snapshot.
    for state in ["szzzzzzz", "bogus"] {
        for ty in [DataType::Email, DataType::Mailbox, DataType::Thread] {
            assert_eq!(
                c.changes(ty, state, None).await.expect("changes"),
                ChangesOutcome::SnapshotRequired,
                "{ty:?} from {state}"
            );
        }
    }
    // queryChanges either gives a delta or asks for a snapshot; never an error.
    let qc = c
        .query_changes(&q, &page.query_state, Some(50))
        .await
        .expect("queryChanges");
    assert!(matches!(
        qc,
        QueryChangesOutcome::Changes(_) | QueryChangesOutcome::SnapshotRequired
    ));

    // Wrong password; official cloud.
    let err = JmapClient::connect(
        stalwart.guard(),
        cert.trust(),
        &well_known(),
        &JmapAuth::basic(USER, "wrong-password"),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, JmapError::Unauthorized);
    let err = JmapClient::connect(
        cloud_guard(),
        cert.trust(),
        &well_known(),
        &stalwart.auth(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, JmapError::Egress(EgressError::Denied(_))));
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_worker_adapter() {
    use domain::id::{FolderId, OperationId, OrganizationId};
    use provider_core::{
        AccountRef, DraftMessage, FetchFields, OpaqueCursor, ProviderAction, ProviderAdapter,
        ProviderCommand, ProviderErrorKind, ProviderQuery, ProviderRef, RemoteChange,
        SubmissionOutcome,
    };
    use provider_jmap::JmapAdapter;

    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let c = client(&stalwart, &cert).await;
    let account = c.session().mail_account().to_owned();
    let (_, boxes) = c.mailboxes().await.expect("mailboxes");
    let inbox = boxes
        .iter()
        .find(|b| b.role.as_deref() == Some("inbox"))
        .unwrap()
        .id
        .clone();
    let tag = random_hex(4);
    let import = async |n: u32, second: u32| {
        let raw = message(n, &tag);
        let blob = c
            .upload_blob("message/rfc822", Bytes::from(raw))
            .await
            .expect("upload");
        let r = c
            .call(&[Invocation::new(
                "Email/import",
                json!({"accountId": account, "emails": {"k": {"blobId": blob.blob_id,
                    "mailboxIds": {inbox.clone(): true}, "keywords": {},
                    "receivedAt": format!("2026-12-09T10:00:{second:02}Z")}}}),
            )])
            .await
            .expect("Email/import");
        response_for(&r, 0).unwrap()["created"]["k"]["id"]
            .as_str()
            .expect("imported")
            .to_owned()
    };
    let mut seeded = Vec::new();
    for (n, second) in [(1, 1), (2, 3), (3, 2)] {
        seeded.push(import(n, second).await);
    }

    // A user folder that is deleted later, while the adapter's folder map still holds it.
    let short_lived = c
        .call(&[Invocation::new(
            "Mailbox/set",
            json!({"accountId": account, "create": {"k": {"name": "Short-lived"}}}),
        )])
        .await
        .expect("Mailbox/set create");
    let short_lived = response_for(&short_lived, 0).unwrap()["created"]["k"]["id"]
        .as_str()
        .expect("a mailbox")
        .to_owned();

    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let adapter = JmapAdapter::new(acct, client(&stalwart, &cert).await).with_page_size(2);
    let limit = adapter.message_limit(&acct).await.expect("limit");
    assert!(limit.is_some_and(|n| n > 0), "Stalwart announces one");
    let listed = adapter.list_folders(&acct).await.expect("list");
    let map: Vec<(String, FolderId)> = listed
        .iter()
        .enumerate()
        .map(|(i, m)| {
            (
                m.id.as_str().to_owned(),
                format!("01900000-0000-7000-8000-0000000010{i:02x}")
                    .parse()
                    .unwrap(),
            )
        })
        .collect();
    let folder_of_role = |role: &str| {
        let id = listed
            .iter()
            .find(|m| m.role.as_deref() == Some(role))
            .unwrap()
            .id
            .as_str();
        map.iter().find(|(m, _)| m == id).unwrap().1
    };
    adapter.use_folder_map(map.iter().map(|(m, f)| (m.as_str(), *f)));
    let inbox_folder = folder_of_role("inbox");

    // Snapshot: pages of two, newest first.
    let mut page = adapter.bootstrap(&acct, None).await.expect("snapshot");
    let mut all = page.messages.clone();
    while let Some(token) = page.next_page.clone() {
        page = adapter.bootstrap(&acct, Some(token)).await.expect("page");
        all.extend(page.messages.clone());
    }
    let cursor = page.delta_cursor.clone().expect("delta cursor");
    let keys: Vec<String> = all
        .iter()
        .map(|m| match &m.key {
            provider_core::ProviderKey::Jmap(k) => k.email_id.as_str().to_owned(),
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(
        keys,
        vec![seeded[1].clone(), seeded[2].clone(), seeded[0].clone()],
        "newest first"
    );
    assert!(
        all.iter()
            .all(|m| m.locations == vec![inbox_folder] && m.thread.is_some())
    );
    assert_eq!(
        all[0].headers.message_id.as_deref(),
        Some(format!("p801-2-{tag}@towhom.test").as_str())
    );
    assert!(all[0].received_at > all[1].received_at && all[0].size > 0);

    // A keyword change, a new message and a destroy.
    let mut set = provider_jmap::EmailSet::default();
    set.update.push((
        seeded[0].clone(),
        provider_jmap::EmailPatch::new()
            .keyword("$seen", true)
            .unwrap(),
    ));
    set.destroy.push(seeded[2].clone());
    assert!(matches!(
        c.set_emails(&set).await.unwrap(),
        provider_jmap::SetOutcome::Applied(_)
    ));
    let fresh = import(4, 4).await;
    let mut cursor = cursor;
    let (mut seen, mut created, mut gone) = (false, false, false);
    loop {
        let delta = adapter.changes(&acct, cursor.clone()).await.expect("delta");
        for ch in &delta.changes {
            match ch {
                RemoteChange::Upsert(m) if m.key == all[2].key => seen |= m.flags.seen,
                RemoteChange::Upsert(m) => {
                    created |= m.headers.message_id.as_deref()
                        == Some(format!("p801-4-{tag}@towhom.test").as_str())
                }
                RemoteChange::Vanished(k) => gone |= *k == all[1].key,
            }
        }
        cursor = delta.cursor;
        if !delta.more {
            break;
        }
    }
    assert!(seen && created && gone);
    assert_eq!(
        adapter
            .changes(&acct, OpaqueCursor::new("bogus").unwrap())
            .await
            .unwrap_err()
            .kind(),
        ProviderErrorKind::CursorInvalid
    );

    // Fetch: header block and whole message.
    let target = ProviderRef::new(acct, all[0].key.clone());
    let head = adapter
        .fetch_message(&target, FetchFields::Headers)
        .await
        .expect("headers");
    assert!(head.raw().ends_with(b"\r\n\r\n") && !head.raw().windows(9).any(|w| w == b"Synthetic"));
    let full = adapter
        .fetch_message(&target, FetchFields::Full)
        .await
        .expect("full");
    assert!(full.raw().windows(9).any(|w| w == b"Synthetic"));

    // P20.08: the envelope headers of every message at once; the message destroyed above (`all[1]`) and a key that
    // names nothing are `None`.
    let mut refs: Vec<ProviderRef> = all
        .iter()
        .map(|m| ProviderRef::new(acct, m.key.clone()))
        .collect();
    refs.push(ProviderRef::new(
        acct,
        domain::provider::ProviderKey::Jmap(domain::provider::JmapKey {
            account: acct.account(),
            email_id: domain::provider::OpaqueId::new("zzzz").unwrap(),
        }),
    ));
    let heads = adapter.fetch_headers(&refs).await.expect("bulk headers");
    assert_eq!(heads.len(), refs.len());
    assert!(heads[1].is_none() && heads[all.len()].is_none());
    for h in [&heads[0], &heads[2]] {
        let h = h.as_ref().expect("live message");
        let parsed = mime::parse(h.raw(), &mime::Limits::default()).expect("header block");
        assert!(parsed.headers.subject.is_some() && !parsed.headers.from.is_empty());
        assert!(!h.raw().windows(9).any(|w| w == b"Synthetic"));
    }

    // Desired-state flag (a replay is a no-op) and a move to Trash.
    let op: OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let flag = ProviderCommand::new(op, target.clone(), ProviderAction::SetFlagged(true));
    assert!(adapter.apply(&flag).await.expect("flag").applied);
    assert!(!adapter.apply(&flag).await.expect("replay").applied);
    let trash = ProviderCommand::new(op, target.clone(), ProviderAction::Trash);
    let moved = adapter.apply(&trash).await.expect("trash");
    assert!(moved.applied && moved.new_key.is_none());
    let delta = adapter
        .changes(&acct, cursor.clone())
        .await
        .expect("delta after move");
    assert!(
        delta
            .changes
            .iter()
            .any(|ch| matches!(ch, RemoteChange::Upsert(m)
        if m.key == all[0].key && m.locations == vec![folder_of_role("trash")] && m.flags.flagged))
    );
    // P20.26: back to every folder it had, not to the inbox alone.
    let second = folder_of_role("junk");
    let back = ProviderAction::Move { to: inbox_folder };
    let back = ProviderCommand::new(op, target.clone(), back).also_in(vec![second]);
    assert!(adapter.apply(&back).await.expect("move back").applied);
    assert!(!adapter.apply(&back).await.expect("replay").applied);
    let delta = adapter
        .changes(&acct, delta.cursor)
        .await
        .expect("delta after the move back");
    let at = delta.changes.iter().find_map(|ch| match ch {
        RemoteChange::Upsert(m) if m.key == all[0].key => Some(m.locations.clone()),
        _ => None,
    });
    let mut at = at.expect("the moved message");
    at.sort();
    let mut both = vec![inbox_folder, second];
    both.sort();
    assert_eq!(at, both);
    // P20 review r1: a further folder deleted at the provider does not keep the message out of the others.
    assert!(adapter.apply(&trash).await.expect("trash again").applied);
    let gone = map.iter().find(|(m, _)| *m == short_lived).unwrap().1;
    let r = c
        .call(&[Invocation::new(
            "Mailbox/set",
            json!({"accountId": account, "destroy": [short_lived]}),
        )])
        .await
        .expect("Mailbox/set destroy");
    assert_eq!(
        response_for(&r, 0).unwrap()["destroyed"],
        json!([short_lived])
    );
    let back = ProviderAction::Move { to: inbox_folder };
    let back = ProviderCommand::new(op, target.clone(), back).also_in(vec![gone, second]);
    assert!(adapter.apply(&back).await.expect("move back").applied);
    let delta = adapter
        .changes(&acct, delta.cursor)
        .await
        .expect("delta after the second move back");
    let at = delta.changes.iter().find_map(|ch| match ch {
        RemoteChange::Upsert(m) if m.key == all[0].key => Some(m.locations.clone()),
        _ => None,
    });
    let mut at = at.expect("the moved message");
    at.sort();
    assert_eq!(at, both);

    // Drafts and submission.
    let identities = c
        .call(&[Invocation::new(
            "Identity/get",
            json!({"accountId": account, "ids": null}),
        )])
        .await
        .expect("Identity/get");
    if response_for(&identities, 0).unwrap()["list"]
        .as_array()
        .is_none_or(|l| l.is_empty())
    {
        let r = c
            .call(&[Invocation::new(
                "Identity/set",
                json!({"accountId": account, "create": {"i": {"name": "Alice", "email": USER}}}),
            )])
            .await
            .expect("Identity/set");
        assert!(
            response_for(&r, 0).unwrap()["created"]["i"]["id"].is_string(),
            "identity"
        );
    }
    let draft_id = format!("p822-draft-{tag}@towhom.test");
    let draft_raw = |body: &str| {
        format!(
            "From: Alice <{USER}>\r\nTo: Alice <{USER}>\r\nSubject: P8.22 draft\r\nMessage-ID: <{draft_id}>\r\n\
             Date: Wed, 09 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{body}\r\n"
        )
        .into_bytes()
    };
    let drafts = folder_of_role("drafts");
    let first = adapter
        .save_draft(&acct, &DraftMessage::new(draft_raw("first")), None)
        .await
        .expect("draft");
    let second = adapter
        .save_draft(&acct, &DraftMessage::new(draft_raw("second")), Some(&first))
        .await
        .expect("replace");
    assert_eq!(
        adapter
            .find_by_message_id(&acct, drafts, &format!("<{}>", draft_id.to_uppercase()))
            .await
            .unwrap(),
        vec![second.clone()]
    );
    let sent = folder_of_role("sent");
    assert!(
        adapter
            .find_by_message_id(&acct, sent, &draft_id)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        adapter
            .submit(&ProviderRef::new(acct, second.clone()), op)
            .await
            .expect("submit"),
        SubmissionOutcome::Accepted
    );
    let start = Instant::now();
    loop {
        let in_sent = adapter
            .find_by_message_id(&acct, sent, &draft_id)
            .await
            .unwrap();
        let in_inbox = adapter
            .find_by_message_id(&acct, inbox_folder, &draft_id)
            .await
            .unwrap();
        if in_sent == vec![second.clone()] && !in_inbox.is_empty() {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "sent {in_sent:?} inbox {in_inbox:?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    assert!(
        adapter
            .find_by_message_id(&acct, drafts, &draft_id)
            .await
            .unwrap()
            .is_empty()
    );

    // Search (indexing is asynchronous).
    let start = Instant::now();
    while adapter
        .search(&acct, ProviderQuery::new("Synthetic", 10))
        .await
        .expect("search")
        .hits
        .is_empty()
    {
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "search found nothing"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let _ = fresh;

    // EventSource notice.
    let adapter = std::sync::Arc::new(adapter);
    // The new stream is a notice itself (P20 review r1).
    let opened = adapter.wait_for_change(Duration::from_secs(20)).await;
    assert_eq!(opened, Ok(true));
    let w = adapter.clone();
    let wait = tokio::spawn(async move { w.wait_for_change(Duration::from_secs(20)).await });
    tokio::time::sleep(Duration::from_secs(2)).await;
    import(5, 5).await;
    assert_eq!(wait.await.unwrap(), Ok(true), "EventSource notice");

    // P12.21 (ADR-0027): the sender identities offered for the From picker, read live: the account's own address
    // is among them; another account of the organization is unknown to this adapter.
    let identities = adapter.sender_identities(&acct).await.expect("identities");
    assert!(
        identities
            .iter()
            .any(|i| i.email.eq_ignore_ascii_case(USER)),
        "{identities:?}"
    );

    let stranger = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a9".parse().unwrap());
    assert_eq!(
        adapter.bootstrap(&stranger, None).await.unwrap_err().kind(),
        ProviderErrorKind::NotFound
    );
    assert_eq!(
        adapter
            .sender_identities(&stranger)
            .await
            .unwrap_err()
            .kind(),
        ProviderErrorKind::NotFound
    );
}

/// The delivered copies of the message `message_id` in `c`'s account: (`bcc` parsed, raw `Bcc` header) per copy.
async fn copies(c: &JmapClient<Loopback>, message_id: &str) -> Vec<(Value, Value)> {
    let account = c.session().mail_account().to_owned();
    let r = c
        .call(&[
            Invocation::new("Email/query", json!({"accountId": account})),
            Invocation::new(
                "Email/get",
                json!({
                    "accountId": account,
                    "#ids": {"resultOf": "c0", "name": "Email/query", "path": "/ids"},
                    "properties": ["messageId", "bcc", "header:Bcc", "keywords"],
                }),
            ),
        ])
        .await
        .expect("Email/query + get");
    response_for(&r, 1).unwrap()["list"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|e| e["messageId"][0] == message_id && e["keywords"]["$draft"].is_null())
        .map(|e| (e["bcc"].clone(), e["header:Bcc"].clone()))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_jmap_bcc_reaches_only_the_envelope() {
    use domain::id::{FolderId, OperationId, OrganizationId};
    use provider_core::{
        AccountRef, DraftMessage, ProviderAdapter, ProviderRef, SubmissionOutcome,
    };
    use provider_jmap::JmapAdapter;

    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let bob_password = format!("contract-{}", random_hex(8));
    stalwart.add_user("bob", &bob_password).await;
    let c = client(&stalwart, &cert).await;
    let bob = client_as(
        &stalwart,
        &cert,
        &JmapAuth::basic(BOB, bob_password.clone()),
    )
    .await;
    let account = c.session().mail_account().to_owned();
    let identities = c
        .call(&[Invocation::new(
            "Identity/get",
            json!({"accountId": account, "ids": null}),
        )])
        .await
        .expect("Identity/get");
    if response_for(&identities, 0).unwrap()["list"]
        .as_array()
        .is_none_or(|l| l.is_empty())
    {
        c.call(&[Invocation::new(
            "Identity/set",
            json!({"accountId": account, "create": {"i": {"name": "Alice", "email": USER}}}),
        )])
        .await
        .expect("Identity/set");
    }

    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a1".parse().unwrap());
    let adapter = JmapAdapter::new(acct, client(&stalwart, &cert).await);
    let listed = adapter.list_folders(&acct).await.expect("list");
    adapter.use_folder_map(listed.iter().enumerate().map(|(i, m)| {
        let f: FolderId = format!("01900000-0000-7000-8000-0000000010{i:02x}")
            .parse()
            .unwrap();
        (m.id.as_str(), f)
    }));

    // The draft as the backend composes it (service::drafts::compose): the blind recipient in its Bcc field.
    let message_id = format!("p1218-{}@towhom.test", random_hex(4));
    let raw = format!(
        "From: {USER}\r\nTo: {USER}\r\nBcc: {BOB}\r\nSubject: P12.18 blind copy\r\n\
         Date: Thu, 17 Dec 2026 10:00:00 +0000\r\nMessage-ID: <{message_id}>\r\n\
         In-Reply-To: <p1218-parent@towhom.test>\r\nReferences: <p1218-parent@towhom.test>\r\n\
         MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic blind copy.\r\n"
    );
    let key = adapter
        .save_draft(&acct, &DraftMessage::new(raw.into_bytes()), None)
        .await
        .expect("draft");
    let op: OperationId = "01900000-0000-7000-8000-0000000012f1".parse().unwrap();
    assert_eq!(
        adapter
            .submit(&ProviderRef::new(acct, key), op)
            .await
            .expect("submit"),
        SubmissionOutcome::Accepted
    );

    // Delivered to the To (Alice's inbox) and to the envelope-only blind recipient (Bob), Bcc on neither copy.
    let start = Instant::now();
    let (to_copies, blind_copies) = loop {
        let mine: Vec<_> = copies(&c, &message_id).await.into_iter().collect();
        let theirs = copies(&bob, &message_id).await;
        // Alice also holds the submitted draft moved to Sent (no $draft keyword): wait for the inbox copy too.
        if mine.len() >= 2 && !theirs.is_empty() {
            break (mine, theirs);
        }
        assert!(
            start.elapsed() < Duration::from_secs(30),
            "alice {mine:?} bob {theirs:?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    assert_eq!(
        blind_copies.len(),
        1,
        "delivered once to the blind recipient"
    );
    for (bcc, header) in &blind_copies {
        assert!(
            bcc.is_null() && header.is_null(),
            "blind copy carries Bcc: {bcc} {header}"
        );
    }
    // One of Alice's copies is her Sent copy (the draft itself, Bcc kept for her record); the delivered one has none.
    let delivered: Vec<_> = to_copies.iter().filter(|(bcc, _)| bcc.is_null()).collect();
    assert_eq!(delivered.len(), 1, "{to_copies:?}");
    assert!(delivered[0].1.is_null(), "{to_copies:?}");
}
