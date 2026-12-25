// SPDX-License-Identifier: AGPL-3.0-only
//! P7.05 provider contract suite, IMAP part, against the reference server: a throwaway Stalwart
//! (`stalwartlabs/stalwart:v1.2.4`, the image of `infra/dev/compose.yaml`) in Docker on loopback, provisioned
//! for this run with a synthetic account and a certificate generated here (I-15: synthetic data only).
//!
//! * IMAPS (993) and STARTTLS (143) with certificate verification; the public root store does not trust the
//!   test certificate; an implicit-TLS attempt on a plain port fails without any plaintext fallback.
//! * CAPABILITY over TLS (IMAP4rev1 + IMAP4rev2, SPECIAL-USE, MOVE, UIDPLUS, QRESYNC, IDLE → domain model).
//! * `LIST … RETURN (SPECIAL-USE)` finds Inbox, Drafts, Sent, Trash and Junk.
//! * IDs: `(account, folder, UIDVALIDITY, UID)` keys equal the server's `APPENDUID`; after DELETE + CREATE of
//!   the same name the server restarts UIDs under a new UIDVALIDITY, so the old keys are stale and never
//!   collide with the new ones (G-05 finding).
//! * A wrong password is `unauthorized`; the official-cloud egress policy refuses the loopback server.
//! * P7.06 (`stalwart_delta_idle_remap`): a second session changes a flag, expunges one message and appends
//!   another; QRESYNC, CONDSTORE and the full compare all report the same tombstone and the same changes; a
//!   bounded IDLE wakes on another session's APPEND; DELETE + CREATE gives `UidValidityChanged` with
//!   fingerprints (Message-ID read with `BODY.PEEK`, the message stays unseen) and a scoped re-map.
//!
//! * P7.07 (`stalwart_mutations_search`): desired-state flags (a replay changes nothing), `UID MOVE` with the
//!   `COPYUID` mapping equal to the destination's keys, flags kept by the move, permanent delete of exactly
//!   its UIDs while another client's `\Deleted` message survives (no global `EXPUNGE`), archive to the
//!   chosen folder, an old UIDVALIDITY refused, and `UID SEARCH` (flags, subject with `CHARSET UTF-8`, a
//!   value carrying `" OR ALL` that cannot widen the query).
//!
//! * P7.08 (`stalwart_smtp_submission`): submission over 587 STARTTLS and 465 implicit TLS (extensions
//!   re-read over TLS, `SMTPUTF8`/`8BITMIME`/`SIZE` advertised); a wrong password is `unauthorized`; a
//!   message with a UTF-8 subject, a dot-stuffed line and a `Bcc` field reaches the `To` and the blind
//!   recipient exactly once, found by the stable Message-ID with a header fetch; Stalwart keeps no Sent copy,
//!   so the exactly-once append runs (a second call finds it and does nothing) and reconcile then finds it.
//!
//! * P8.22 (`stalwart_worker_adapter`): the canonical `ProviderAdapter` the worker drives. A snapshot in pages,
//!   newest first, with threading headers; a delta after another client's flag change, append and expunge
//!   (upsert, new message with headers, tombstone); a stale or foreign cursor is `cursor_invalid`; fetches
//!   (header block and whole message) leave the message unseen; flags, move to Trash with the new key, a draft
//!   saved and replaced, `find_by_message_id`, a submission over SMTP that reaches the recipient, leaves one Sent
//!   copy and removes the draft; search; an IDLE notice; another account's call is `not_found`.
//!
//! Needs Docker (like the PostgreSQL tests): without it the test fails, it never passes silently.

mod support;

use std::num::NonZeroU32;
use std::process::Command;
use std::time::{Duration, Instant};

use domain::capability::SentCopy;
use domain::capability::{DeltaSupport, MailboxModel, PushSupport};
use domain::id::{FolderId, MailboxAccountId};
use egress::{AddressClass, EgressError, EgressGuard, EgressPolicy};
use provider_core::ProviderErrorKind;
use provider_imap::{
    ArchiveTarget, DeleteOutcome, MoveMethod, SearchQuery, SystemFlag, archive_target,
};
use provider_imap::{
    Credentials, DeltaMode, DeltaOutcome, DeltaStrategy, FolderDelta, FolderTarget, IdleEvent,
    ImapError, ImapServer, ImapSession, KnownMessage, KnownMessages, Limits, Mailbox, MailboxName,
    PendingAction, RemapCandidate, Security, SpecialUse, TlsTrust, UidRange, plan_remap,
};
use provider_imap::{
    Envelope, OutgoingMessage, SentCopyOutcome, SmtpConfig, SmtpError, SmtpServer, SmtpSession,
    SmtpStage, SubmissionResolution, stable_message_id,
};
use serde_json::{Value, json};
use support::{TestCert, b64, loopback_guard, test_cert};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const IMAGE: &str = "stalwartlabs/stalwart:v1.2.4";
const HOST: &str = "imap.towhom.test";
const USER: &str = "alice@towhom.test";
const BOB: &str = "bob@towhom.test";

fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut buf))
        .expect("urandom");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// A throwaway Stalwart container; removed with its anonymous volumes on drop (also when an assertion fails).
struct Stalwart {
    id: String,
    admin_auth: String,
    user_password: String,
}

impl Drop for Stalwart {
    fn drop(&mut self) {
        // `-v`: the image declares volumes; without it every run leaves two anonymous volumes behind.
        let _ = Command::new("docker")
            .args(["rm", "-f", "-v", &self.id])
            .output();
    }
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

impl Stalwart {
    /// The loopback host port mapped to `container_port` (it changes on every restart).
    /// A container that is not running has no published port; then the failure names its state and Stalwart's
    /// last log lines (e.g. `Startup failed: … No space left on device`) instead of Docker's bare "no public port".
    fn port(&self, container_port: u16) -> u16 {
        let out = Command::new("docker")
            .args(["port", &self.id, &format!("{container_port}/tcp")])
            .output()
            .unwrap_or_else(|e| panic!("docker is required for the Stalwart contract suite: {e}"));
        if !out.status.success() {
            let state = docker(&[
                "inspect",
                "-f",
                "{{.State.Status}} {{.State.ExitCode}}",
                &self.id,
            ]);
            let (status, code) = state.split_once(' ').unwrap_or((&state, "?"));
            if status != "running" {
                let logs = Command::new("docker")
                    .args(["logs", "--tail", "20", &self.id])
                    .output()
                    .map(|l| {
                        format!(
                            "{}{}",
                            String::from_utf8_lossy(&l.stdout),
                            String::from_utf8_lossy(&l.stderr)
                        )
                    })
                    .unwrap_or_default();
                panic!(
                    "Stalwart container {} is not running (status {status}, exit code {code}); \
                     a full Docker disk is a known cause. Last log lines:\n{}",
                    self.id,
                    logs.trim()
                );
            }
            panic!(
                "docker port {container_port}/tcp: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        let out = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        out.lines()
            .find_map(|l| l.strip_prefix("127.0.0.1:"))
            .and_then(|p| p.trim().parse().ok())
            .unwrap_or_else(|| panic!("no loopback port for {container_port}: {out:?}"))
    }

    async fn http(&self, method: &str, path: &str, body: Option<&Value>) -> Option<(u16, Value)> {
        let port = self.port(8080);
        let mut sock = tokio::net::TcpStream::connect(("127.0.0.1", port))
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

    /// One registry API call (Stalwart v1.x is configured through JMAP, as `spikes/G-05/scripts/stalwart.sh`).
    async fn jmap(&self, calls: Value) -> Vec<Value> {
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
        let admin_password = random_hex(16);
        let id = docker(&[
            "run",
            "-d",
            "--label",
            "t3.project=towhom",
            "--label",
            "towhom.purpose=imap-contract",
            "-e",
            &format!("STALWART_HOSTNAME={HOST}"),
            "-e",
            &format!("STALWART_RECOVERY_ADMIN=admin:{admin_password}"),
            "-p",
            "127.0.0.1::8080",
            "-p",
            "127.0.0.1::993",
            "-p",
            "127.0.0.1::143",
            "-p",
            "127.0.0.1::587",
            "-p",
            "127.0.0.1::465",
            IMAGE,
        ]);
        let server = Self {
            id,
            admin_auth: b64(format!("admin:{admin_password}").as_bytes()),
            user_password: format!("contract-{}", random_hex(8)),
        };
        server.wait_http().await;
        // 1. Leave bootstrap mode: domain, hostname, no ACME, no DKIM.
        server
            .jmap(
                json!([["x:Bootstrap/set", {"accountId": "x", "update": {"singleton": {
                "defaultHostname": HOST, "defaultDomain": "towhom.test",
                "requestTlsCertificate": false, "generateDkimKeys": false}}}, "0"]]),
            )
            .await;
        server.restart().await;
        // 2. This run's certificate, the synthetic account and a STARTTLS listener on 143.
        let domains = server
            .jmap(json!([["x:Domain/get", {"accountId": "x"}, "0"]]))
            .await;
        let domain_id = domains[0][1]["list"]
            .as_array()
            .and_then(|l| l.iter().find(|d| d["name"] == "towhom.test"))
            .and_then(|d| d["id"].as_str())
            .expect("domain towhom.test")
            .to_owned();
        server
            .jmap(json!([
                ["x:Certificate/set", {"accountId": "x", "create": {"c1": {
                    "certificate": {"@type": "Text", "value": cert.cert_pem},
                    "privateKey": {"@type": "Text", "secret": cert.key_pem}}}}, "0"],
                ["x:Account/set", {"accountId": "x", "create": {"u1": {
                    "@type": "User", "name": "alice", "domainId": domain_id,
                    "credentials": {"0": {"@type": "Password", "secret": server.user_password}},
                    "roles": {"@type": "User"}}}}, "1"],
                ["x:NetworkListener/set", {"accountId": "x", "create": {"l1": {
                    "name": "imap", "bind": {"[::]:143": true}, "protocol": "imap",
                    "useTls": true, "implicitTls": false}}}, "2"],
                // P7.08: submission with STARTTLS on 587 (465 implicit TLS is a default listener) and a
                // second synthetic account as the blind-copy recipient.
                ["x:NetworkListener/set", {"accountId": "x", "create": {"l2": {
                    "name": "submission", "bind": {"[::]:587": true}, "protocol": "smtp",
                    "useTls": true, "implicitTls": false}}}, "3"],
                ["x:Account/set", {"accountId": "x", "create": {"u2": {
                    "@type": "User", "name": "bob", "domainId": domain_id,
                    "credentials": {"0": {"@type": "Password", "secret": server.user_password}},
                    "roles": {"@type": "User"}}}}, "4"]
            ]))
            .await;
        server.restart().await;
        server
    }

    fn imaps(&self) -> ImapServer {
        ImapServer {
            host: HOST.into(),
            port: self.port(993),
            security: Security::ImplicitTls,
        }
    }

    fn starttls(&self) -> ImapServer {
        ImapServer {
            host: HOST.into(),
            port: self.port(143),
            security: Security::StartTls,
        }
    }

    fn creds(&self) -> Credentials {
        Credentials::password(USER, self.user_password.clone())
    }

    fn bob(&self) -> Credentials {
        Credentials::password(BOB, self.user_password.clone())
    }

    fn submission(&self) -> SmtpServer {
        SmtpServer {
            host: HOST.into(),
            port: self.port(587),
            security: Security::StartTls,
        }
    }

    fn submissions(&self) -> SmtpServer {
        SmtpServer {
            host: HOST.into(),
            port: self.port(465),
            security: Security::ImplicitTls,
        }
    }
}

/// Connects and logs in, retrying while the server finishes starting its listeners.
async fn session(server: &ImapServer, trust: &TlsTrust, creds: &Credentials) -> ImapSession {
    let start = Instant::now();
    loop {
        let attempt = async {
            let mut s =
                ImapSession::connect(&loopback_guard(), server, trust, Limits::default()).await?;
            s.login(creds).await?;
            Ok::<_, ImapError>(s)
        };
        match attempt.await {
            Ok(s) => return s,
            Err(e) if start.elapsed() > Duration::from_secs(60) => panic!("IMAP session: {e}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
}

fn account() -> MailboxAccountId {
    "01900000-0000-7000-8000-0000000000a1".parse().unwrap()
}
fn folder() -> FolderId {
    "01900000-0000-7000-8000-0000000000f1".parse().unwrap()
}

fn message(n: u32) -> Vec<u8> {
    format!(
        "From: Contract Sender <sender@towhom.test>\r\nTo: {USER}\r\nSubject: P7.05 contract {n}\r\n\
         Message-ID: <p705-{n}-{}@towhom.test>\r\nDate: Wed, 09 Dec 2026 10:00:00 +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic contract message {n}.\r\n",
        random_hex(4)
    )
    .into_bytes()
}

fn find(boxes: &[Mailbox], use_: SpecialUse) -> Option<&Mailbox> {
    boxes.iter().find(|b| b.special_use() == Some(use_))
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_imap_contract() {
    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let trust = cert.trust();

    // Implicit TLS: capabilities over TLS and their domain mapping.
    let mut s = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    let caps = s.capabilities().clone();
    for atom in [
        "IMAP4REV1",
        "IMAP4REV2",
        "SPECIAL-USE",
        "MOVE",
        "UIDPLUS",
        "QRESYNC",
        "IDLE",
    ] {
        assert!(caps.has(atom), "Stalwart advertises {atom}");
    }
    assert!(caps.list_special_use());

    // Special-use LIST.
    let boxes = s.list_mailboxes().await.expect("list");
    assert!(boxes.iter().any(|b| b.name().is_inbox()), "INBOX listed");
    for use_ in [
        SpecialUse::Drafts,
        SpecialUse::Sent,
        SpecialUse::Trash,
        SpecialUse::Junk,
    ] {
        let b = find(&boxes, use_).unwrap_or_else(|| panic!("{use_:?} folder"));
        assert!(b.selectable());
    }
    assert_eq!(
        find(&boxes, SpecialUse::Drafts).unwrap().display_name(),
        "Drafts"
    );
    let dc = s.domain_capabilities(Some(&boxes));
    assert_eq!(dc.mailbox_model, MailboxModel::Folders);
    assert_eq!(dc.delta, DeltaSupport::Qresync);
    assert_eq!(dc.push, PushSupport::Idle);
    assert!(dc.atomic_move && dc.uidplus && !dc.native_thread_ids);
    assert!(dc.auth_methods.password && dc.auth_methods.oauth2);

    // IDs: APPENDUID == fetched keys; UIDVALIDITY epoch after DELETE + CREATE.
    let name = format!("Contract-{}", random_hex(4));
    let mbox = MailboxName::new(name.clone());
    s.raw_command("CREATE", &[name.as_bytes()])
        .await
        .expect("create");
    let a1 = s
        .append(&mbox, &["\\Seen"], &message(1))
        .await
        .expect("append")
        .expect("APPENDUID");
    let a2 = s
        .append(&mbox, &[], &message(2))
        .await
        .expect("append")
        .expect("APPENDUID");
    let state = s.examine(&mbox).await.expect("examine");
    assert_eq!(state.uidvalidity, a1.0);
    assert_eq!(state.exists, 2);
    // RFC 7162 §3.1.2.1: HIGHESTMODSEQ only once CONDSTORE is enabled (P7.06 enables it); Stalwart obeys.
    assert_eq!(state.highest_modseq, None);
    let keys = s
        .fetch_keys(account(), folder(), UidRange::all())
        .await
        .expect("keys");
    let got: Vec<(NonZeroU32, NonZeroU32)> = keys.iter().map(|k| (k.uidvalidity, k.uid)).collect();
    assert_eq!(got, [a1, a2]);
    assert!(
        keys.iter()
            .all(|k| k.account == account() && k.folder == folder() && k.gm_msgid.is_none())
    );
    let beyond = UidRange {
        first: a2.1.checked_add(1).unwrap(),
        last: None,
    };
    assert!(
        s.fetch_keys(account(), folder(), beyond)
            .await
            .expect("keys")
            .is_empty()
    );

    s.raw_command("UNSELECT", &[]).await.ok();
    s.raw_command("DELETE", &[name.as_bytes()])
        .await
        .expect("delete");
    s.raw_command("CREATE", &[name.as_bytes()])
        .await
        .expect("re-create");
    let b1 = s
        .append(&mbox, &[], &message(3))
        .await
        .expect("append")
        .expect("APPENDUID");
    let state2 = s.examine(&mbox).await.expect("examine");
    assert_ne!(
        state2.uidvalidity, state.uidvalidity,
        "a re-created mailbox has a new UIDVALIDITY"
    );
    let new_keys = s
        .fetch_keys(account(), folder(), UidRange::all())
        .await
        .expect("keys");
    assert_eq!(new_keys.len(), 1);
    assert_eq!((new_keys[0].uidvalidity, new_keys[0].uid), b1);
    assert!(
        keys.iter().all(|k| k.is_stale(state2.uidvalidity)),
        "old keys are stale"
    );
    assert!(
        keys.iter().all(|k| !new_keys.contains(k)),
        "keys never collide across epochs"
    );
    s.raw_command("UNSELECT", &[]).await.ok();
    s.raw_command("DELETE", &[name.as_bytes()])
        .await
        .expect("cleanup");
    s.logout().await;

    // STARTTLS on 143.
    let mut st = session(&stalwart.starttls(), &trust, &stalwart.creds()).await;
    assert!(st.capabilities().has("IMAP4REV1"));
    assert!(
        !st.capabilities().has("STARTTLS"),
        "capabilities were re-read over TLS"
    );
    assert!(
        st.list_mailboxes()
            .await
            .expect("list")
            .iter()
            .any(|b| b.name().is_inbox())
    );
    st.logout().await;

    // Wrong password.
    let err = async {
        let mut s = ImapSession::connect(
            &loopback_guard(),
            &stalwart.imaps(),
            &trust,
            Limits::default(),
        )
        .await?;
        s.login(&Credentials::password(USER, "not-the-password"))
            .await
    }
    .await
    .unwrap_err();
    assert_eq!(err.kind(), ProviderErrorKind::Unauthorized, "{err}");

    // The public root store does not trust the test certificate; no fallback follows.
    let err = ImapSession::connect(
        &loopback_guard(),
        &stalwart.imaps(),
        &TlsTrust::public_roots(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::TlsHandshake);

    // Implicit TLS against the plaintext STARTTLS port fails; the client never continues in plaintext.
    let err = ImapSession::connect(
        &loopback_guard(),
        &ImapServer {
            security: Security::ImplicitTls,
            ..stalwart.starttls()
        },
        &trust,
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::TlsHandshake);

    // The official cloud never reaches a loopback mail server.
    let cloud =
        EgressGuard::with_resolver(EgressPolicy::official_cloud(), support::Loopback::default());
    let err = ImapSession::connect(&cloud, &stalwart.imaps(), &trust, Limits::default())
        .await
        .unwrap_err();
    assert_eq!(
        err,
        ImapError::Egress(EgressError::Denied(AddressClass::Loopback))
    );
}

fn as_delta(o: DeltaOutcome) -> FolderDelta {
    match o {
        DeltaOutcome::Delta(d) => d,
        other => panic!("expected a delta, got {other:?}"),
    }
}

fn uids_of(d: &FolderDelta) -> Vec<u32> {
    d.changes.iter().map(|c| c.key.uid.get()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_delta_idle_remap() {
    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let trust = cert.trust();
    let mut s = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    let mut m = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;

    let name = format!("Delta-{}", random_hex(4));
    let mbox = MailboxName::new(name.clone());
    m.raw_command("CREATE", &[name.as_bytes()])
        .await
        .expect("create");
    let mut uids = Vec::new();
    for n in 1..=3 {
        let (_, uid) = m
            .append(&mbox, &[], &message(n))
            .await
            .expect("append")
            .expect("APPENDUID");
        uids.push(uid);
    }
    let target = FolderTarget {
        account: account(),
        folder: folder(),
        mailbox: mbox.clone(),
    };

    // First listing.
    let first = as_delta(
        s.delta(&target, None, &KnownMessages::new(), DeltaStrategy::Auto)
            .await
            .expect("first delta"),
    );
    assert_eq!(
        uids_of(&first),
        uids.iter().map(|u| u.get()).collect::<Vec<_>>()
    );
    assert!(
        first
            .changes
            .iter()
            .all(|c| c.new.is_some_and(|n| n.size > 0))
    );
    assert!(first.vanished.is_empty());
    let cursor = first.cursor;
    assert!(cursor.highest_modseq.is_some(), "QRESYNC/CONDSTORE cursor");
    let known: KnownMessages = first
        .changes
        .iter()
        .map(|c| {
            (
                c.key.uid,
                KnownMessage {
                    flags: c.flags,
                    gm_msgid: None,
                },
            )
        })
        .collect();

    // Another session: \Seen on the first, expunge the second, append a fourth.
    m.raw_command("SELECT", &[name.as_bytes()])
        .await
        .expect("select");
    m.raw_command(
        &format!("UID STORE {} +FLAGS.SILENT (\\Seen)", uids[0]),
        &[],
    )
    .await
    .expect("store");
    m.raw_command(
        &format!("UID STORE {} +FLAGS.SILENT (\\Deleted)", uids[1]),
        &[],
    )
    .await
    .expect("delete flag");
    m.raw_command(&format!("UID EXPUNGE {}", uids[1]), &[])
        .await
        .expect("uid expunge");
    m.raw_command("UNSELECT", &[]).await.expect("unselect");
    let (_, uid4) = m
        .append(&mbox, &[], &message(4))
        .await
        .expect("append")
        .expect("APPENDUID");

    let mut results = Vec::new();
    for strategy in [
        DeltaStrategy::Auto,
        DeltaStrategy::Condstore,
        DeltaStrategy::Full,
    ] {
        let d = as_delta(
            s.delta(&target, Some(&cursor), &known, strategy)
                .await
                .unwrap_or_else(|e| panic!("{strategy:?}: {e}")),
        );
        assert_eq!(
            d.vanished.iter().map(|k| k.uid).collect::<Vec<_>>(),
            [uids[1]],
            "{strategy:?}: tombstone for the expunged message"
        );
        assert_eq!(uids_of(&d), [uids[0].get(), uid4.get()], "{strategy:?}");
        assert!(
            d.changes[0].flags.seen && d.changes[0].new.is_none(),
            "{strategy:?}"
        );
        assert!(d.changes[1].new.is_some(), "{strategy:?}");
        results.push(d.mode);
    }
    assert_eq!(
        results,
        [DeltaMode::Qresync, DeltaMode::Condstore, DeltaMode::Full]
    );

    // Bounded IDLE wakes on another session's APPEND.
    let latest = as_delta(
        s.delta(&target, Some(&cursor), &known, DeltaStrategy::Auto)
            .await
            .expect("delta"),
    );
    let appender = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let r = m
            .append(&MailboxName::new(name.clone()), &[], &message(5))
            .await;
        (m, name, r)
    });
    let started = Instant::now();
    let ev = s.idle(Duration::from_secs(20)).await.expect("idle");
    assert_eq!(ev, IdleEvent::Changed);
    assert!(started.elapsed() < Duration::from_secs(10));
    let (mut m, name, appended) = appender.await.unwrap();
    appended.expect("append during IDLE");
    let mut known2: KnownMessages = known.clone();
    known2.remove(&uids[1]);
    for c in &latest.changes {
        known2.insert(
            c.key.uid,
            KnownMessage {
                flags: c.flags,
                gm_msgid: None,
            },
        );
    }
    let after_idle = as_delta(
        s.delta(&target, Some(&latest.cursor), &known2, DeltaStrategy::Auto)
            .await
            .expect("delta after IDLE"),
    );
    assert_eq!(after_idle.changes.len(), 1);
    assert!(after_idle.changes[0].new.is_some());
    assert!(after_idle.vanished.is_empty());

    // UIDVALIDITY change: DELETE + CREATE, one message again.
    s.raw_command("UNSELECT", &[]).await.ok();
    m.raw_command("DELETE", &[name.as_bytes()])
        .await
        .expect("delete");
    m.raw_command("CREATE", &[name.as_bytes()])
        .await
        .expect("re-create");
    m.append(&mbox, &[], &message(6))
        .await
        .expect("append")
        .expect("APPENDUID");
    let outcome = s
        .delta(
            &target,
            Some(&after_idle.cursor),
            &known2,
            DeltaStrategy::Auto,
        )
        .await
        .expect("delta after re-create");
    let DeltaOutcome::UidValidityChanged {
        previous,
        state,
        fingerprints,
        cursor: new_cursor,
    } = outcome
    else {
        panic!("expected UidValidityChanged, got {outcome:?}")
    };
    assert_eq!(previous, cursor.uidvalidity);
    assert_ne!(state.uidvalidity, previous);
    assert_eq!(new_cursor.uidvalidity, state.uidvalidity);
    assert_eq!(fingerprints.len(), 1);
    let mid = fingerprints[0].message_id.clone().expect("Message-ID read");
    assert!(mid.starts_with(b"<p705-6-"));
    // BODY.PEEK: the message is still unseen.
    let check = as_delta(
        s.delta(
            &target,
            Some(&new_cursor),
            &KnownMessages::new(),
            DeltaStrategy::Full,
        )
        .await
        .expect("delta"),
    );
    assert!(
        !check.changes[0].flags.seen,
        "fingerprinting must not set \\Seen"
    );

    let old_key = first.changes[0].key;
    let plan = plan_remap(
        account(),
        folder(),
        state.uidvalidity,
        &[RemapCandidate {
            key: old_key,
            message_id: Some(b"<not-there@towhom.test>".to_vec()),
            size: 1,
            received_at: fingerprints[0].received_at,
        }],
        &fingerprints,
        &[PendingAction {
            operation: "01900000-0000-7000-8000-0000000000c1".parse().unwrap(),
            target: old_key,
        }],
    );
    assert_eq!(plan.vanished, [old_key]);
    assert_eq!(plan.added.len(), 1);
    assert_eq!(plan.review.len(), 1, "the pending action goes to review");

    s.raw_command("UNSELECT", &[]).await.ok();
    m.raw_command("DELETE", &[name.as_bytes()])
        .await
        .expect("cleanup");
    s.logout().await;
    m.logout().await;
}

fn subject_message(subject_header: &str) -> Vec<u8> {
    format!(
        "From: Contract Sender <sender@towhom.test>\r\nTo: {USER}\r\nSubject: {subject_header}\r\n\
         Message-ID: <p707-{}@towhom.test>\r\nDate: Wed, 09 Dec 2026 10:00:00 +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic contract message.\r\n",
        random_hex(4)
    )
    .into_bytes()
}

/// P20.07b: in a folder of more than 500 messages the changed UIDs are asked first (`UID SEARCH … MODSEQ`), then
/// fetched in chunks.
#[tokio::test]
async fn stalwart_bulk_flag_change() {
    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let trust = cert.trust();
    let mut s = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    let mut m = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    let name = format!("Bulk-{}", random_hex(4));
    let mbox = MailboxName::new(name.clone());
    m.raw_command("CREATE", &[name.as_bytes()])
        .await
        .expect("create");
    for n in 1..=503 {
        m.append(&mbox, &[], &message(n)).await.expect("append");
    }
    let target = FolderTarget {
        account: account(),
        folder: folder(),
        mailbox: mbox,
    };
    let first = as_delta(
        s.delta(&target, None, &KnownMessages::new(), DeltaStrategy::Auto)
            .await
            .expect("first delta"),
    );
    let all = uids_of(&first);
    assert_eq!(all.len(), 503);
    let known: KnownMessages = first
        .changes
        .iter()
        .map(|c| (c.key.uid, KnownMessage::default()))
        .collect();

    // One message, then every message but the last, marked read by another session.
    m.raw_command("SELECT", &[name.as_bytes()])
        .await
        .expect("select");
    for changed in [1, 502] {
        let set = format!("{}:{}", all[0], all[changed - 1]);
        m.raw_command(&format!("UID STORE {set} +FLAGS.SILENT (\\Seen)"), &[])
            .await
            .expect("store");
        let d = as_delta(
            s.delta(&target, Some(&first.cursor), &known, DeltaStrategy::Auto)
                .await
                .expect("delta"),
        );
        assert_eq!(d.mode, DeltaMode::Condstore);
        assert_eq!(uids_of(&d), all[..changed]);
        assert!(d.changes.iter().all(|c| c.flags.seen && c.new.is_none()));
        assert!(d.vanished.is_empty());
        let next = as_delta(
            s.delta(&target, Some(&d.cursor), &known, DeltaStrategy::Auto)
                .await
                .expect("next delta"),
        );
        assert!(next.changes.is_empty(), "nothing changed since the cursor");
    }
}

/// Polls a text search until it returns `want` matches (or 30 s pass) and returns the UIDs.
async fn text_search(s: &mut ImapSession, q: &SearchQuery, want: usize) -> Vec<NonZeroU32> {
    let start = Instant::now();
    loop {
        let r = s.search(q, 100).await.expect("search");
        if r.uids.len() >= want || start.elapsed() > Duration::from_secs(30) {
            return r.uids;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn uids_in(s: &mut ImapSession, mbox: &MailboxName) -> Vec<NonZeroU32> {
    s.examine(mbox).await.expect("examine");
    s.fetch_keys(account(), folder(), UidRange::all())
        .await
        .expect("keys")
        .iter()
        .map(|k| k.uid)
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_mutations_search() {
    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let trust = cert.trust();
    let mut s = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    let mut other = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;

    let tag = random_hex(4);
    let (src_name, dst_name) = (format!("Src-{tag}"), format!("Dst-{tag}"));
    let (src, dst) = (
        MailboxName::new(src_name.clone()),
        MailboxName::new(dst_name.clone()),
    );
    for n in [&src_name, &dst_name] {
        s.raw_command("CREATE", &[n.as_bytes()])
            .await
            .expect("create");
    }
    let utf8_subject = format!("=?UTF-8?B?{}?=", b64("Çalışma planı".as_bytes()));
    let mut uids = Vec::new();
    for subject in [
        "Quarterly report",
        "Quarterly numbers",
        "Lunch",
        utf8_subject.as_str(),
    ] {
        let (_, uid) = s
            .append(&src, &[], &subject_message(subject))
            .await
            .expect("append")
            .expect("APPENDUID");
        uids.push(uid);
    }
    let (u1, u2, u3, u4) = (uids[0], uids[1], uids[2], uids[3]);

    // Flags: a desired state; the replay is harmless.
    let uv = s.select(&src).await.expect("select").uidvalidity;
    for _ in 0..2 {
        s.set_flag(uv, &[u1, u2], SystemFlag::Seen, true)
            .await
            .expect("seen");
    }
    s.set_flag(uv, &[u2], SystemFlag::Flagged, true)
        .await
        .expect("flag");
    assert_eq!(
        s.set_flag(uv.checked_add(1).unwrap(), &[u1], SystemFlag::Seen, false)
            .await,
        Err(ImapError::UidValidityMismatch),
        "an old epoch changes nothing"
    );

    // Search.
    let found = |r: provider_imap::SearchResult| r.uids;
    assert_eq!(
        found(s.search(&SearchQuery::Seen(true), 100).await.expect("seen")),
        [u1, u2]
    );
    assert_eq!(
        found(
            s.search(&SearchQuery::Seen(false), 100)
                .await
                .expect("unseen")
        ),
        [u3, u4]
    );
    // Stalwart indexes text asynchronously after APPEND: text criteria are polled until the index caught up.
    assert_eq!(
        text_search(
            &mut s,
            &SearchQuery::And(vec![
                SearchQuery::Subject("quarterly".into()),
                SearchQuery::Not(Box::new(SearchQuery::Flagged(true))),
            ]),
            1
        )
        .await,
        [u1]
    );
    assert_eq!(
        text_search(&mut s, &SearchQuery::Subject("Çalışma".into()), 1).await,
        [u4],
        "non-ASCII value (CHARSET UTF-8) matches an RFC 2047 subject"
    );
    assert!(
        s.search(&SearchQuery::From("x\" OR ALL".into()), 100)
            .await
            .expect("injection")
            .uids
            .is_empty(),
        "a quoted value cannot widen the query"
    );
    let r = s.search(&SearchQuery::All, 2).await.expect("limit");
    assert_eq!((r.uids.as_slice(), r.total), ([u3, u4].as_slice(), 4));

    // Another client marks u3 \Deleted but does not expunge it.
    other
        .raw_command("SELECT", &[src_name.as_bytes()])
        .await
        .expect("select");
    other
        .raw_command(&format!("UID STORE {u3} +FLAGS.SILENT (\\Deleted)"), &[])
        .await
        .expect("mark");

    // MOVE with the COPYUID mapping; the flags travel with the messages.
    let moved = s.move_messages(uv, &[u2, u1], &dst).await.expect("move");
    assert_eq!(moved.method, MoveMethod::Move);
    assert_eq!(
        moved.mapping.iter().map(|(a, _)| *a).collect::<Vec<_>>(),
        [u1, u2]
    );
    // Permanent delete of u4 only: u3 (\Deleted by the other client) survives.
    assert_eq!(
        s.delete_permanently(uv, &[u4]).await,
        Ok(DeleteOutcome::Expunged)
    );
    assert_eq!(uids_in(&mut s, &src).await, [u3], "no global EXPUNGE");
    let dst_state = s.examine(&dst).await.expect("examine");
    assert_eq!(moved.dest_uidvalidity, Some(dst_state.uidvalidity));
    let dst_uids: Vec<NonZeroU32> = moved.mapping.iter().map(|(_, b)| *b).collect();
    assert_eq!(uids_in(&mut s, &dst).await, dst_uids);
    assert_eq!(
        found(s.search(&SearchQuery::Seen(true), 100).await.expect("seen")),
        dst_uids,
        "flags kept by the move"
    );
    assert_eq!(
        found(
            s.search(&SearchQuery::Flagged(true), 100)
                .await
                .expect("flagged")
        ),
        [moved.mapping[1].1]
    );

    // Archive to the chosen folder.
    let boxes = s.list_mailboxes().await.expect("list");
    let target = archive_target(s.capabilities(), &boxes, Some(&dst));
    assert_eq!(target, ArchiveTarget::Folder(dst.clone()));
    s.select(&src).await.expect("select");
    let archived = s
        .archive(uv, &[u3], &target)
        .await
        .expect("archive")
        .expect("folder move");
    assert_eq!(archived.mapping.len(), 1);
    assert!(uids_in(&mut s, &src).await.is_empty());
    assert_eq!(uids_in(&mut s, &dst).await.len(), 3);

    s.raw_command("UNSELECT", &[]).await.ok();
    other.raw_command("UNSELECT", &[]).await.ok();
    for n in [&src_name, &dst_name] {
        s.raw_command("DELETE", &[n.as_bytes()])
            .await
            .expect("cleanup");
    }
    other.logout().await;
    s.logout().await;
}

/// Connects to submission, retrying while the listener starts and pacing under Stalwart's 5 connections/s.
async fn smtp(server: &SmtpServer, trust: &TlsTrust) -> SmtpSession {
    let start = Instant::now();
    loop {
        tokio::time::sleep(Duration::from_millis(300)).await;
        match SmtpSession::connect(&loopback_guard(), server, trust, SmtpConfig::default()).await {
            Ok(s) => return s,
            Err(e) if start.elapsed() > Duration::from_secs(60) => panic!("SMTP session: {e}"),
            Err(_) => {}
        }
    }
}

/// UIDs carrying `message_id` in `mailbox`, polled until `want` are seen (delivery is asynchronous).
async fn wait_for(
    s: &mut ImapSession,
    mailbox: &MailboxName,
    message_id: &str,
    want: usize,
) -> Vec<NonZeroU32> {
    let start = Instant::now();
    loop {
        let found = s
            .find_by_message_id(mailbox, message_id, None)
            .await
            .expect("Message-ID lookup");
        if found.len() >= want || start.elapsed() > Duration::from_secs(20) {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

fn submission_message(op: &str, subject: &str) -> (String, Vec<u8>) {
    let id = stable_message_id(op.parse().unwrap(), "towhom.test").unwrap();
    let raw = format!(
        "From: Alice <{USER}>\r\nTo: Alice <{USER}>\r\nBcc: Bob <{BOB}>\r\nSubject: {subject}\r\n\
         Message-ID: {id}\r\nDate: Wed, 09 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic submission.\r\n.a line that needs dot-stuffing\r\n"
    );
    (id, raw.into_bytes())
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_smtp_submission() {
    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let trust = cert.trust();
    let inbox = MailboxName::new("INBOX");

    // 587 STARTTLS: extensions re-read over TLS.
    let mut s = smtp(&stalwart.submission(), &trust).await;
    let ext = s.extensions().clone();
    assert!(!ext.has("STARTTLS"), "extensions were re-read over TLS");
    assert!(ext.smtputf8() && ext.eight_bit_mime() && ext.auth("PLAIN"));
    assert!(ext.size_limit().is_some());
    let err = s
        .login(&Credentials::password(USER, "definitely-not-the-password"))
        .await
        .unwrap_err();
    assert_eq!(
        err,
        SmtpError::Rejected {
            stage: SmtpStage::Auth,
            code: 535
        }
    );
    assert_eq!(err.kind(), ProviderErrorKind::Unauthorized);
    s.quit().await;

    let mut s = smtp(&stalwart.submission(), &trust).await;
    s.login(&stalwart.creds()).await.expect("login");
    let (id, raw) = submission_message("01900000-0000-7000-8000-0000000000d1", "Grüße — P7.08");
    let m = OutgoingMessage::prepare(&raw).unwrap();
    let envelope = Envelope::new(USER, [USER, BOB]).unwrap();
    let sent = s.submit(&envelope, &m).await.expect("accepted");
    assert_eq!(sent.message_id, id);
    s.quit().await;

    let mut alice = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    assert_eq!(
        wait_for(&mut alice, &inbox, &id, 1).await.len(),
        1,
        "delivered once to To"
    );
    let mut bob = session(&stalwart.imaps(), &trust, &stalwart.bob()).await;
    assert_eq!(
        wait_for(&mut bob, &inbox, &id, 1).await.len(),
        1,
        "delivered once to the envelope-only blind recipient"
    );

    // Stalwart keeps no Sent copy of a submission (G-05): reconcile finds nothing, the append runs once.
    let boxes = alice.list_mailboxes().await.expect("list");
    let sent_box = find(&boxes, SpecialUse::Sent).expect("Sent").name().clone();
    assert!(
        alice
            .find_by_message_id(&sent_box, &id, None)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        alice
            .reconcile_submission(&sent_box, &id, SentCopy::ProviderSaves, None)
            .await
            .unwrap(),
        SubmissionResolution::UnknownOutcome
    );
    let first = alice
        .append_sent_copy(&sent_box, &raw, &id, None)
        .await
        .expect("append");
    assert!(
        matches!(first, SentCopyOutcome::Appended(Some(_))),
        "{first:?}"
    );
    assert_eq!(
        alice
            .append_sent_copy(&sent_box, &raw, &id, None)
            .await
            .expect("second append"),
        SentCopyOutcome::AlreadyPresent
    );
    let in_sent = alice
        .find_by_message_id(&sent_box, &id, None)
        .await
        .unwrap();
    assert_eq!(in_sent.len(), 1, "exactly one Sent copy");
    assert_eq!(
        alice
            .reconcile_submission(&sent_box, &id, SentCopy::ProviderSaves, None)
            .await
            .unwrap(),
        SubmissionResolution::SentReconciled { uids: in_sent }
    );
    assert_eq!(
        alice
            .reconcile_submission(&sent_box, &id, SentCopy::ClientAppends, None)
            .await
            .unwrap(),
        SubmissionResolution::UnknownOutcome,
        "without provider Sent copies an ambiguous send stays unknown"
    );

    // 465 implicit TLS.
    let mut s = smtp(&stalwart.submissions(), &trust).await;
    s.login(&stalwart.creds()).await.expect("login");
    let (id2, raw2) = submission_message("01900000-0000-7000-8000-0000000000d2", "implicit TLS");
    let m2 = OutgoingMessage::prepare(&raw2).unwrap();
    s.submit(&Envelope::new(USER, [USER]).unwrap(), &m2)
        .await
        .expect("accepted");
    s.quit().await;
    assert_eq!(wait_for(&mut alice, &inbox, &id2, 1).await.len(), 1);
    alice.logout().await;
    bob.logout().await;
}

/// P7 review r2: when Stalwart dies at startup (K2 hit `Failed to open database: … No space left on device`),
/// the port lookup used to fail with Docker's bare "no public port '8080/tcp' published", which hid the cause.
/// The failure must name the container state and carry Stalwart's own last log lines.
#[test]
fn stalwart_exit_is_reported_with_state_and_log() {
    let id = docker(&[
        "run",
        "-d",
        "--label",
        "t3.project=towhom",
        "--label",
        "towhom.purpose=imap-contract",
        "-p",
        "127.0.0.1::8080",
        "--entrypoint",
        "/bin/sh",
        IMAGE,
        "-c",
        "echo 'Startup failed: synthetic disk full' >&2; exit 1",
    ]);
    let server = Stalwart {
        id,
        admin_auth: String::new(),
        user_password: String::new(),
    };
    docker(&["wait", &server.id]);
    let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| server.port(8080)))
        .expect_err("an exited container has no port");
    let msg = panic
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| panic.downcast_ref::<&str>().map(|s| (*s).to_owned()))
        .unwrap_or_default();
    assert!(msg.contains("is not running"), "{msg}");
    assert!(msg.contains("status exited, exit code 1"), "{msg}");
    assert!(msg.contains("Startup failed: synthetic disk full"), "{msg}");
}

/// Hands the test account's password to the adapter for every new connection.
struct TestLogin(Credentials, std::sync::atomic::AtomicUsize);

impl provider_imap::LoginSource for TestLogin {
    async fn login(&self) -> Result<provider_imap::Login, provider_core::ProviderError> {
        self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(provider_imap::Login::Password(self.0.clone()))
    }
}

fn dated_message(n: u32, day: u32) -> (String, Vec<u8>) {
    let id = format!("p822-{n}-{}@towhom.test", random_hex(4));
    let raw = format!(
        "From: Contract Sender <sender@towhom.test>\r\nTo: {USER}\r\nSubject: P8.22 adapter {n}\r\n\
         Message-ID: <{id}>\r\nDate: {day:02} Dec 2026 10:00:00 +0000\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic adapter message {n}.\r\n"
    );
    (id, raw.into_bytes())
}

#[tokio::test(flavor = "multi_thread")]
async fn stalwart_worker_adapter() {
    use provider_core::{
        AccountRef, DraftMessage, FetchFields, OpaqueCursor, ProviderAction, ProviderAdapter,
        ProviderCommand, ProviderKey, ProviderQuery, ProviderRef, RemoteChange, SubmissionOutcome,
    };
    use provider_imap::{AdapterConfig, ImapAdapter};

    let cert = test_cert(&[HOST]);
    let stalwart = Stalwart::start(&cert).await;
    let trust = cert.trust();
    let inbox = MailboxName::new("INBOX");
    // The other client; also waits until the listeners are up.
    let mut other = session(&stalwart.imaps(), &trust, &stalwart.creds()).await;
    let mut seeded = Vec::new();
    for (n, day) in [(1, 1), (2, 3), (3, 2)] {
        let (id, raw) = dated_message(n, day);
        // APPEND with an explicit internal date is not exposed; the append order is the receive order.
        other.append(&inbox, &[], &raw).await.expect("seed");
        seeded.push(id);
        tokio::time::sleep(Duration::from_millis(1100)).await;
    }

    let org: domain::id::OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    let acct = AccountRef::new(org, account());
    let mut config = AdapterConfig::new(stalwart.imaps(), Some(stalwart.submission()));
    config.trust = trust.clone();
    config.sent_copy = SentCopy::ClientAppends;
    config.page_size = 2;
    let archive = MailboxName::new("Kept-P2010");
    other
        .raw_command("CREATE", &[b"Kept-P2010"])
        .await
        .expect("create");
    config.archive = Some(archive.clone());
    let login = TestLogin(stalwart.creds(), std::sync::atomic::AtomicUsize::new(0));
    let adapter = ImapAdapter::new(acct, std::sync::Arc::new(loopback_guard()), config, login);

    // Folder map: one ToWhom folder id per selectable mailbox.
    let listed = adapter.list_folders(&acct).await.expect("list folders");
    let mut map: Vec<(String, FolderId)> = Vec::new();
    for (i, (id, _, _, _)) in listed.iter().enumerate() {
        let folder: FolderId = format!("01900000-0000-7000-8000-0000000010{i:02x}")
            .parse()
            .unwrap();
        map.push((id.as_str().to_owned(), folder));
    }
    let folder_of = |name: &str| map.iter().find(|(n, _)| n == name).unwrap().1;
    let use_of = |u: SpecialUse| {
        let (id, ..) = listed.iter().find(|(_, _, s, _)| *s == Some(u)).unwrap();
        folder_of(id.as_str())
    };
    adapter.use_folder_map(map.iter().map(|(n, f)| (n.as_str(), *f)));
    let inbox_id = folder_of("INBOX");

    // Snapshot in pages of two, newest first, with threading headers.
    let mut page = adapter.bootstrap(&acct, None).await.expect("snapshot");
    let mut all = page.messages.clone();
    let first_token = page.next_page.clone().expect("more than one page");
    while let Some(token) = page.next_page.clone() {
        assert!(page.delta_cursor.is_none());
        page = adapter.bootstrap(&acct, Some(token)).await.expect("page");
        all.extend(page.messages.clone());
    }
    let cursor = page
        .delta_cursor
        .clone()
        .expect("delta cursor on the last page");
    assert_eq!(all.len(), 3);
    assert!(
        all.windows(2).all(|w| w[0].received_at >= w[1].received_at),
        "newest first"
    );
    let ids: Vec<String> = all
        .iter()
        .filter_map(|m| m.headers.message_id.clone())
        .collect();
    assert_eq!(
        ids,
        vec![seeded[2].clone(), seeded[1].clone(), seeded[0].clone()]
    );
    assert!(
        all.iter()
            .all(|m| m.locations == vec![inbox_id] && !m.flags.seen)
    );
    // A page token of a finished snapshot is refused (the engine restarts the snapshot).
    assert_eq!(
        adapter
            .bootstrap(&acct, Some(first_token))
            .await
            .unwrap_err()
            .kind(),
        ProviderErrorKind::CursorInvalid
    );

    // Nothing changed yet.
    let quiet = adapter.changes(&acct, cursor.clone()).await.expect("delta");
    assert!(quiet.changes.is_empty() && !quiet.more);
    // The previous cursor is now an older generation.
    assert_eq!(
        adapter
            .changes(&acct, cursor.clone())
            .await
            .unwrap_err()
            .kind(),
        ProviderErrorKind::CursorInvalid
    );
    let cursor = quiet.cursor;

    // Fetches never set \Seen.
    let ProviderKey::Imap(newest) = all[0].key.clone() else {
        panic!("imap key")
    };
    let target = ProviderRef::new(acct, all[0].key.clone());
    let head = adapter
        .fetch_message(&target, FetchFields::Headers)
        .await
        .expect("headers");
    assert!(head.raw().starts_with(b"From:") && !head.raw().windows(9).any(|w| w == b"Synthetic"));
    let full = adapter
        .fetch_message(&target, FetchFields::Full)
        .await
        .expect("full");
    assert!(full.raw().windows(9).any(|w| w == b"Synthetic") && !full.flags().seen);

    // P20.08: the envelope headers of every message at once; a key that names nothing is `None`.
    let mut refs: Vec<ProviderRef> = all
        .iter()
        .map(|m| ProviderRef::new(acct, m.key.clone()))
        .collect();
    refs.push(ProviderRef::new(acct, {
        let ProviderKey::Imap(k) = all[0].key.clone() else {
            panic!()
        };
        ProviderKey::Imap(domain::provider::ImapKey {
            uid: NonZeroU32::new(4_000_000).unwrap(),
            ..k
        })
    }));
    let heads = adapter.fetch_headers(&refs).await.expect("bulk headers");
    assert_eq!(heads.len(), refs.len());
    assert!(heads[all.len()].is_none());
    for h in &heads[..all.len()] {
        let h = h.as_ref().expect("live message");
        let parsed = mime::parse(h.raw(), &mime::Limits::default()).expect("header block");
        assert!(parsed.headers.subject.is_some() && !parsed.headers.from.is_empty());
        assert!(!h.raw().windows(9).any(|w| w == b"Synthetic"));
        assert!(!h.flags().seen, "a header read never marks as read");
    }

    // Another client: \Seen on the oldest, a new message, the middle one expunged.
    let ProviderKey::Imap(oldest) = all[2].key.clone() else {
        panic!()
    };
    let ProviderKey::Imap(middle) = all[1].key.clone() else {
        panic!()
    };
    other.select(&inbox).await.unwrap();
    other
        .set_flag(oldest.uidvalidity, &[oldest.uid], SystemFlag::Seen, true)
        .await
        .unwrap();
    other
        .delete_permanently(middle.uidvalidity, &[middle.uid])
        .await
        .unwrap();
    let (new_id, raw) = dated_message(4, 4);
    other.append(&inbox, &[], &raw).await.unwrap();
    let delta = adapter.changes(&acct, cursor.clone()).await.expect("delta");
    let mut saw_seen = false;
    let mut saw_new = false;
    let mut saw_gone = false;
    for c in &delta.changes {
        match c {
            RemoteChange::Upsert(m) if m.key == all[2].key => saw_seen = m.flags.seen,
            RemoteChange::Upsert(m) => {
                saw_new |= m.headers.message_id.as_deref() == Some(new_id.as_str()) && m.size > 0;
            }
            RemoteChange::Vanished(k) => saw_gone = *k == all[1].key,
        }
    }
    assert!(saw_seen && saw_new && saw_gone, "{:?}", delta.changes);
    // A cursor of another adapter instance is refused.
    let foreign = OpaqueCursor::new("imapacct1.0000000000000001.1").unwrap();
    assert_eq!(
        adapter.changes(&acct, foreign).await.unwrap_err().kind(),
        ProviderErrorKind::CursorInvalid
    );
    let cursor = delta.cursor;

    // Desired-state flag and a move to Trash with the new key.
    let op: domain::id::OperationId = "01900000-0000-7000-8000-0000000000c1".parse().unwrap();
    let flag = ProviderCommand::new(op, target.clone(), ProviderAction::SetFlagged(true));
    assert!(adapter.apply(&flag).await.expect("flag").applied);
    let trash = use_of(SpecialUse::Trash);
    // Undo before the next sync, still with the key from before the move, brings the message back (P20.09).
    let ProviderKey::Imap(first) = *target.key() else {
        panic!("an IMAP key")
    };
    let back = ProviderAction::Move { to: first.folder };
    for (action, folder) in [(ProviderAction::Trash, trash), (back, first.folder)] {
        let done = adapter
            .apply(&ProviderCommand::new(op, target.clone(), action))
            .await
            .expect("there and back");
        assert!(
            matches!(done.new_key, Some(ProviderKey::Imap(k)) if k.folder == folder && k.uid != first.uid),
            "{done:?}"
        );
    }
    let moved = adapter
        .apply(&ProviderCommand::new(
            op,
            target.clone(),
            ProviderAction::Trash,
        ))
        .await
        .expect("trash");
    let Some(ProviderKey::Imap(in_trash)) = moved.new_key else {
        panic!("new key {moved:?}")
    };
    assert_eq!(in_trash.folder, trash);
    assert_ne!(in_trash.uid, newest.uid);
    let after = adapter
        .changes(&acct, cursor)
        .await
        .expect("delta after move");
    assert!(
        after
            .changes
            .iter()
            .any(|c| matches!(c, RemoteChange::Vanished(k) if *k == all[0].key))
    );
    assert!(after.changes.iter().any(|c| matches!(c, RemoteChange::Upsert(m) if m.key == ProviderKey::Imap(in_trash) && m.flags.flagged)));

    // P20.10: archive, delta, back. The delta names the message by the key the archive returned, and that key takes it
    // back.
    let name_archived =
        |key: ProviderKey, action| ProviderCommand::new(op, ProviderRef::new(acct, key), action);
    let done = adapter
        .apply(&name_archived(all[2].key.clone(), ProviderAction::Archive))
        .await
        .expect("archive");
    let archived = done.new_key.expect("a new key");
    let synced = adapter.changes(&acct, after.cursor).await.expect("delta");
    assert!(
        synced.changes.iter().any(
            |c| matches!(c, RemoteChange::Upsert(m) if m.key == archived && m.received_at == all[2].received_at)
        ) && synced.changes.contains(&RemoteChange::Vanished(all[2].key.clone())),
        "{:?}",
        synced.changes
    );
    let done = adapter
        .apply(&name_archived(archived, back))
        .await
        .expect("back");
    assert!(
        matches!(done.new_key, Some(ProviderKey::Imap(k)) if k.folder == inbox_id),
        "{done:?}"
    );
    for (mailbox, copies) in [(&inbox, 1), (&archive, 0)] {
        let found = other
            .find_by_message_id(mailbox, &seeded[0], None)
            .await
            .expect("lookup");
        assert_eq!(found.len(), copies, "{mailbox:?}");
    }

    // Drafts: save, replace (the old copy goes), find by Message-ID, submit.
    let draft_id = "<p822-draft@towhom.test>".to_owned();
    let draft_raw = |body: &str| {
        format!(
            "From: Alice <{USER}>\r\nTo: Alice <{USER}>\r\nSubject: P8.22 draft\r\nMessage-ID: {draft_id}\r\n\
             Date: Wed, 09 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{body}\r\n"
        )
        .into_bytes()
    };
    let drafts = use_of(SpecialUse::Drafts);
    let first = adapter
        .save_draft(&acct, &DraftMessage::new(draft_raw("first")), None)
        .await
        .expect("save draft");
    let second = adapter
        .save_draft(&acct, &DraftMessage::new(draft_raw("second")), Some(&first))
        .await
        .expect("replace draft");
    let found = adapter
        .find_by_message_id(&acct, drafts, &draft_id)
        .await
        .expect("find");
    assert_eq!(found, vec![second.clone()], "the edit replaced the draft");
    let sent = use_of(SpecialUse::Sent);
    assert!(
        adapter
            .find_by_message_id(&acct, sent, &draft_id)
            .await
            .unwrap()
            .is_empty()
    );
    let send_op: domain::id::OperationId = "01900000-0000-7000-8000-0000000000d9".parse().unwrap();
    // P20.04: the mail and its Sent copy carry the operation's id at the sender's domain, not the draft's.
    let outgoing_id = stable_message_id(send_op, USER.rsplit_once('@').unwrap().1).unwrap();
    assert_ne!(outgoing_id, draft_id);
    assert_eq!(
        adapter
            .submit(&ProviderRef::new(acct, second.clone()), send_op)
            .await
            .expect("submit"),
        SubmissionOutcome::Accepted
    );
    assert_eq!(
        wait_for(&mut other, &inbox, &outgoing_id, 1).await.len(),
        1,
        "delivered"
    );
    assert_eq!(
        adapter
            .find_by_message_id(&acct, sent, &outgoing_id)
            .await
            .unwrap()
            .len(),
        1,
        "one Sent copy"
    );
    assert!(
        adapter
            .find_by_message_id(&acct, drafts, &draft_id)
            .await
            .unwrap()
            .is_empty(),
        "draft removed"
    );
    assert!(
        adapter
            .find_by_message_id(&acct, sent, &draft_id)
            .await
            .unwrap()
            .is_empty(),
        "the draft's id is nowhere in Sent"
    );

    // P20.04b: a draft removed after the fact: another id at that UID changes nothing, its own id removes it, and a
    // second call finds it gone.
    let late = adapter
        .save_draft(&acct, &DraftMessage::new(draft_raw("late")), None)
        .await
        .expect("save draft");
    let late = ProviderRef::new(acct, late);
    for (id, left) in [
        ("other@towhom.test", 1),
        (draft_id.as_str(), 0),
        (&draft_id, 0),
    ] {
        adapter.remove_draft(&late, id).await.expect("remove draft");
        assert_eq!(
            adapter
                .find_by_message_id(&acct, drafts, &draft_id)
                .await
                .unwrap()
                .len(),
            left,
            "{id}"
        );
    }

    // P20.20: a missing Sent copy is filed once under the mail's id, without a delivery; a second call adds none.
    let late = adapter
        .save_draft(&acct, &DraftMessage::new(draft_raw("filed later")), None)
        .await
        .expect("save draft");
    let late = ProviderRef::new(acct, late);
    let late_op: domain::id::OperationId = "01900000-0000-7000-8000-0000000000da".parse().unwrap();
    let late_id = stable_message_id(late_op, USER.rsplit_once('@').unwrap().1).unwrap();
    for _ in 0..2 {
        adapter
            .file_sent_copy(&late, late_op)
            .await
            .expect("file the Sent copy");
        let found = adapter.find_by_message_id(&acct, sent, &late_id).await;
        assert_eq!(found.unwrap().len(), 1, "one Sent copy");
    }
    adapter
        .remove_draft(&late, &draft_id)
        .await
        .expect("remove draft");
    let gone = adapter.file_sent_copy(&late, late_op).await;
    assert_eq!(gone.unwrap_err().kind(), ProviderErrorKind::NotFound);

    // Search (Stalwart indexes asynchronously).
    let start = Instant::now();
    loop {
        let hits = adapter
            .search(&acct, ProviderQuery::new("Synthetic", 10))
            .await
            .expect("search")
            .hits;
        if !hits.is_empty() {
            assert!(hits.iter().all(|k| k.account() == account()));
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "search found nothing"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    // IDLE: another client's append wakes the wait.
    assert!(adapter.capabilities(&acct).await.expect("caps").drafts);
    let waiter = std::sync::Arc::new(adapter);
    // The new connection is a notice itself (P20 review r1).
    let opened = waiter.wait_for_change(Duration::from_secs(20)).await;
    assert_eq!(opened, Ok(true));
    let w = waiter.clone();
    let wait = tokio::spawn(async move { w.wait_for_change(Duration::from_secs(20)).await });
    tokio::time::sleep(Duration::from_secs(2)).await;
    let (_, raw) = dated_message(5, 5);
    other.append(&inbox, &[], &raw).await.unwrap();
    assert_eq!(wait.await.unwrap(), Ok(true), "IDLE notice");

    // P12.21 (ADR-0027): the one-time test submission of a From alias. The account's own address is accepted and
    // delivered once to the To address (nothing else is kept: no Sent copy, no draft); an address the account may
    // not send as is a refusal of the sender (permission_denied), not a transient failure.
    let check = |from: &str, id: &str| {
        DraftMessage::new(
            format!(
                "From: {from}\r\nTo: {USER}\r\nSubject: ToWhom sender address check\r\nMessage-ID: <{id}>\r\n\
                 Date: Thu, 17 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\n\
                 Content-Type: text/plain; charset=utf-8\r\n\r\ncheck\r\n"
            )
            .into_bytes(),
        )
    };
    let own_id = "sender-check-own@towhom.test";
    waiter
        .submit_sender_check(&acct, &check(USER, own_id))
        .await
        .expect("own address accepted");
    assert_eq!(
        wait_for(&mut other, &inbox, own_id, 1).await.len(),
        1,
        "delivered once"
    );
    let refused = waiter
        .submit_sender_check(&acct, &check(BOB, "sender-check-bob@towhom.test"))
        .await
        .expect_err("another user's address");
    assert_eq!(
        refused.kind(),
        ProviderErrorKind::PermissionDenied,
        "{refused:?}"
    );

    // Another account of the organization does not exist for this adapter.
    let stranger = AccountRef::new(org, "01900000-0000-7000-8000-0000000000a9".parse().unwrap());
    assert_eq!(
        waiter.bootstrap(&stranger, None).await.unwrap_err().kind(),
        ProviderErrorKind::NotFound
    );
    assert_eq!(
        waiter
            .submit_sender_check(&stranger, &check(USER, "x@towhom.test"))
            .await
            .unwrap_err()
            .kind(),
        ProviderErrorKind::NotFound
    );
    other.logout().await;
}
