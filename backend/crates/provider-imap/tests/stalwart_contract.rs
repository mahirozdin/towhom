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
//!
//! Needs Docker (like the PostgreSQL tests): without it the test fails, it never passes silently.

mod support;

use std::num::NonZeroU32;
use std::process::Command;
use std::time::{Duration, Instant};

use domain::capability::{DeltaSupport, MailboxModel, PushSupport};
use domain::id::{FolderId, MailboxAccountId};
use egress::{AddressClass, EgressError, EgressGuard, EgressPolicy};
use provider_core::ProviderErrorKind;
use provider_imap::{
    Credentials, ImapError, ImapServer, ImapSession, Limits, Mailbox, MailboxName, Security,
    SpecialUse, TlsTrust, UidRange,
};
use serde_json::{Value, json};
use support::{TestCert, b64, loopback_guard, test_cert};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const IMAGE: &str = "stalwartlabs/stalwart:v1.2.4";
const HOST: &str = "imap.towhom.test";
const USER: &str = "alice@towhom.test";

fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut buf))
        .expect("urandom");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// A throwaway Stalwart container; removed on drop (also when an assertion fails).
struct Stalwart {
    id: String,
    admin_auth: String,
    user_password: String,
}

impl Drop for Stalwart {
    fn drop(&mut self) {
        let _ = Command::new("docker").args(["rm", "-f", &self.id]).output();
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
    fn port(&self, container_port: u16) -> u16 {
        let out = docker(&["port", &self.id, &format!("{container_port}/tcp")]);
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
                    "useTls": true, "implicitTls": false}}}, "2"]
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
