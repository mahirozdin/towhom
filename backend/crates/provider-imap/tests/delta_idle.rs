// SPDX-License-Identifier: AGPL-3.0-only
//! P7.06 acceptance against scripted IMAP servers (blueprint §7.5, ADR-0006, `.claude/rules/sync-send.md`):
//!
//! * QRESYNC: `ENABLE QRESYNC`, `EXAMINE … (QRESYNC (uidvalidity modseq known))`, `VANISHED (EARLIER)` →
//!   tombstones for known UIDs only (a range is never expanded), changed and new messages, new cursor.
//! * CONDSTORE: `CHANGEDSINCE`; expunges by count, a UID listing only when the count does not add up.
//! * Legacy full compare: flag diff, tombstones, new messages; the first listing without a cursor.
//! * UIDVALIDITY change → fingerprints of the new epoch; scoped re-map; pending actions re-targeted or sent
//!   to review; other folders untouched.
//! * Bounded IDLE: change notice, bound, keep-alives ignored, `BYE` and drop are transient errors.
//! * IDLE drop: the watcher reconnects with backoff and its first delta finds the mail that arrived while
//!   the connection was down. Polling without IDLE. Permanent failure stops the watcher.
//! * P21.17: while the account is watched closely the wait asks with `NOOP` between short IDLEs, so mail the server never
//!   pushes is found; without a watcher there is no `NOOP`; a throttling answer ends the short rounds; the delta after
//!   such a find serves INBOX on a page of its own before the other folders.
//! * P20.07b: no `UID FETCH` of a listing names more than 500 messages; a sparse folder costs few commands; mail
//!   arriving during the listing is found; a slow server never times a command out. The same holds for changed flags of
//!   known messages (everything marked read), and a few changes in a large folder cost few commands.
//! * Read-only throughout: `EXAMINE`, `BODY.PEEK`, never `SELECT`/`STORE`/`EXPUNGE` (I-07).

mod support;

use std::future::Future;
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::ImapKey;
use provider_core::{AccountRef, ProviderAdapter, ProviderErrorKind, RemoteChange};
use provider_imap::{
    AdapterConfig, Backoff, Credentials, DeltaMode, DeltaOutcome, DeltaStrategy, FolderCursor,
    FolderSink, FolderTarget, IdleEvent, ImapAdapter, ImapError, ImapServer, ImapSession,
    KnownMessage, KnownMessages, Limits, Login, LoginSource, MailboxName, PendingAction,
    RemapCandidate, Security, SessionFactory, TlsTrust, WatchConfig, WatchError, plan_remap,
    watch_folder,
};
use support::{
    IdleMode, Loopback, Script, ScriptFolder, ServerTls, TestCert, loopback_guard, start, test_cert,
};

const HOST: &str = "imap.example.test";
const QRESYNC_CAPS: &str = "IMAP4rev1 ENABLE CONDSTORE QRESYNC IDLE";

fn account() -> MailboxAccountId {
    "01900000-0000-7000-8000-0000000000a1".parse().unwrap()
}
fn folder() -> FolderId {
    "01900000-0000-7000-8000-0000000000f1".parse().unwrap()
}
fn other_folder() -> FolderId {
    "01900000-0000-7000-8000-0000000000f2".parse().unwrap()
}
fn op(n: u8) -> OperationId {
    format!("01900000-0000-7000-8000-0000000000{n:02x}")
        .parse()
        .unwrap()
}
fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap()
}
fn target() -> FolderTarget {
    FolderTarget {
        account: account(),
        folder: folder(),
        mailbox: MailboxName::new("INBOX"),
    }
}
fn key(uv: u32, uid: u32) -> ImapKey {
    ImapKey {
        account: account(),
        folder: folder(),
        uidvalidity: nz(uv),
        uid: nz(uid),
        gm_msgid: None,
    }
}
fn known(uids: &[u32]) -> KnownMessages {
    uids.iter()
        .map(|u| (nz(*u), KnownMessage::default()))
        .collect()
}
fn creds() -> Credentials {
    Credentials::password("alice@example.test", "correct horse")
}
fn server(port: u16) -> ImapServer {
    ImapServer {
        host: HOST.into(),
        port,
        security: Security::ImplicitTls,
    }
}
/// 2026-12-09 10:00:00 UTC.
const DEC9: Timestamp = Timestamp(1_796_810_400_000);

async fn session(port: u16, cert: &TestCert) -> ImapSession {
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &server(port),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    s.login(&creds()).await.expect("login");
    s
}

fn commands(srv: &support::Server) -> Vec<String> {
    srv.commands().into_iter().map(|(_, l)| l).collect()
}

fn assert_read_only(cmds: &[String]) {
    for c in cmds {
        let up = c.to_ascii_uppercase();
        for verb in [
            " SELECT ",
            " STORE",
            " EXPUNGE",
            " UID STORE",
            " MOVE",
            " COPY",
        ] {
            assert!(!up.contains(verb), "mutating command {c}");
        }
        if up.contains("BODY") {
            assert!(
                up.contains("BODY.PEEK"),
                "BODY without PEEK sets \\Seen: {c}"
            );
        }
    }
}

fn delta(outcome: DeltaOutcome) -> provider_imap::FolderDelta {
    match outcome {
        DeltaOutcome::Delta(d) => d,
        other => panic!("expected a delta, got {other:?}"),
    }
}

#[tokio::test]
async fn qresync_vanished_changed_and_new() {
    let cert = test_cert(&[HOST]);
    let script = Script::new(ServerTls::Implicit, QRESYNC_CAPS)
        .reply("ENABLE QRESYNC", "* ENABLED QRESYNC\r\n", "OK enabled")
        .reply(
            "EXAMINE",
            "* 7 EXISTS\r\n* OK [UIDVALIDITY 77] ok\r\n* OK [UIDNEXT 12] ok\r\n\
             * OK [HIGHESTMODSEQ 130] ok\r\n* VANISHED (EARLIER) 3:5,9,200:4294967295\r\n\
             * 2 FETCH (UID 2 FLAGS (\\Seen) MODSEQ (120))\r\n\
             * 6 FETCH (UID 10 FLAGS () MODSEQ (125))\r\n\
             * 7 FETCH (UID 11 FLAGS (\\Flagged) MODSEQ (129))\r\n",
            "OK [READ-ONLY] EXAMINE completed",
        )
        // Servers may limit the QRESYNC report to the known UIDs (Stalwart does): arrivals since the
        // cursor's UIDNEXT are fetched explicitly. UID 12 is reported only here.
        .reply(
            "UID FETCH 10:* (UID FLAGS MODSEQ) (CHANGEDSINCE 100)",
            "* 6 FETCH (UID 10 FLAGS () MODSEQ (125))\r\n* 8 FETCH (UID 12 FLAGS (\\Draft) MODSEQ (130))\r\n",
            "OK done",
        )
        // UID 11 was expunged between the commands: no metadata, so it is dropped (never known, no
        // tombstone).
        .reply(
            "UID FETCH 10:12 (UID RFC822.SIZE INTERNALDATE)",
            "* 6 FETCH (UID 10 RFC822.SIZE 2048 INTERNALDATE \"09-Dec-2026 13:00:00 +0300\")\r\n\
             * 8 FETCH (UID 12 RFC822.SIZE 1 INTERNALDATE \"09-Dec-2026 13:00:00 +0300\")\r\n",
            "OK done",
        );
    let srv = start(script, &cert).await;
    let mut s = session(srv.port, &cert).await;
    let cursor = FolderCursor {
        uidvalidity: nz(77),
        highest_modseq: Some(100),
        uidnext: Some(10),
    };
    let d = delta(
        s.delta(
            &target(),
            Some(&cursor),
            &known(&[1, 2, 3, 4, 7, 9]),
            DeltaStrategy::Auto,
        )
        .await
        .expect("delta"),
    );
    assert_eq!(d.mode, DeltaMode::Qresync);
    assert_eq!(
        d.vanished,
        [key(77, 3), key(77, 4), key(77, 9)],
        "tombstones only for known UIDs (5 and 200.. were never known)"
    );
    assert_eq!(d.changes.len(), 3, "{:?}", d.changes);
    assert_eq!(d.changes[0].key, key(77, 2));
    assert_eq!(
        d.changes[0].flags,
        MessageFlags {
            seen: true,
            ..Default::default()
        }
    );
    assert_eq!(d.changes[0].modseq, Some(120));
    assert!(d.changes[0].new.is_none());
    assert_eq!(d.changes[1].key, key(77, 10));
    let new = d.changes[1].new.expect("new message metadata");
    assert_eq!((new.size, new.received_at), (2048, DEC9));
    assert_eq!(
        d.changes[2].key,
        key(77, 12),
        "arrival outside the QRESYNC report"
    );
    assert!(d.changes[2].flags.draft && d.changes[2].new.is_some());
    assert_eq!(
        d.cursor,
        FolderCursor {
            uidvalidity: nz(77),
            highest_modseq: Some(130),
            uidnext: Some(12),
        }
    );
    let cmds = commands(&srv);
    assert!(
        cmds.iter().any(|c| c.ends_with("ENABLE QRESYNC")),
        "{cmds:?}"
    );
    assert!(
        cmds.iter()
            .any(|c| c.ends_with("EXAMINE \"INBOX\" (QRESYNC (77 100 1:4,7,9))")),
        "{cmds:?}"
    );
    assert_read_only(&cmds);
}

fn condstore_script(examine: &str, changed: &str) -> Script {
    Script::new(ServerTls::Implicit, "IMAP4rev1 CONDSTORE IDLE")
        .reply("EXAMINE", examine, "OK [READ-ONLY] EXAMINE completed")
        .reply(
            "UID FETCH 1:* (UID FLAGS MODSEQ) (CHANGEDSINCE 10)",
            changed,
            "OK done",
        )
        .reply(
            "UID FETCH 3 (UID RFC822.SIZE INTERNALDATE)",
            "* 3 FETCH (UID 3 RFC822.SIZE 10 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\")\r\n",
            "OK done",
        )
        .reply("UID SEARCH UID 1:*", "* SEARCH 1 3\r\n", "OK done")
}

#[tokio::test]
async fn condstore_counts_before_listing() {
    let cert = test_cert(&[HOST]);
    let cursor = FolderCursor {
        uidvalidity: nz(5),
        highest_modseq: Some(10),
        uidnext: Some(3),
    };

    // EXISTS 3 = 2 known + 1 new: nothing vanished, no UID listing.
    let srv = start(
        condstore_script(
            "* 3 EXISTS\r\n* OK [UIDVALIDITY 5] ok\r\n* OK [UIDNEXT 4] ok\r\n* OK [HIGHESTMODSEQ 15] ok\r\n",
            "* 1 FETCH (UID 1 FLAGS (\\Seen \\Answered) MODSEQ (12))\r\n* 3 FETCH (UID 3 FLAGS () MODSEQ (15))\r\n",
        ),
        &cert,
    )
    .await;
    let mut s = session(srv.port, &cert).await;
    let d = delta(
        s.delta(
            &target(),
            Some(&cursor),
            &known(&[1, 2]),
            DeltaStrategy::Auto,
        )
        .await
        .expect("delta"),
    );
    assert_eq!(d.mode, DeltaMode::Condstore);
    assert!(d.vanished.is_empty());
    let uids: Vec<u32> = d.changes.iter().map(|c| c.key.uid.get()).collect();
    assert_eq!(uids, [1, 3]);
    assert!(d.changes[0].flags.seen && d.changes[0].flags.answered);
    assert!(d.changes[1].new.is_some());
    assert_eq!(d.cursor.highest_modseq, Some(15));
    let cmds = commands(&srv);
    assert!(
        cmds.iter()
            .any(|c| c.ends_with("EXAMINE \"INBOX\" (CONDSTORE)")),
        "{cmds:?}"
    );
    assert!(!cmds.iter().any(|c| c.contains("SEARCH")), "{cmds:?}");
    assert!(!cmds.iter().any(|c| c.contains("ENABLE")), "{cmds:?}");
    assert_read_only(&cmds);

    // EXISTS 2 with 3 known and nothing new: the UID listing finds the expunged one.
    let srv = start(
        condstore_script(
            "* 2 EXISTS\r\n* OK [UIDVALIDITY 5] ok\r\n* OK [UIDNEXT 4] ok\r\n* OK [HIGHESTMODSEQ 16] ok\r\n",
            "",
        ),
        &cert,
    )
    .await;
    let mut s = session(srv.port, &cert).await;
    let d = delta(
        s.delta(
            &target(),
            Some(&cursor),
            &known(&[1, 2, 3]),
            DeltaStrategy::Condstore,
        )
        .await
        .expect("delta"),
    );
    assert_eq!(d.vanished, [key(5, 2)]);
    assert!(d.changes.is_empty());
    assert!(
        commands(&srv)
            .iter()
            .any(|c| c.ends_with("UID SEARCH UID 1:*"))
    );
}

fn legacy_script() -> Script {
    Script::new(ServerTls::Implicit, "IMAP4rev1")
        .reply(
            "EXAMINE",
            "* 3 EXISTS\r\n* OK [UIDVALIDITY 9] ok\r\n* OK [UIDNEXT 12] ok\r\n",
            "OK [READ-ONLY] EXAMINE completed",
        )
        .listing(
            1,
            "(UID FLAGS)",
            // Sequence numbers are not ids; the trailing FETCH without UID is an unsolicited update.
            "* 1 FETCH (UID 4 FLAGS (\\Seen))\r\n* 2 FETCH (UID 9 FLAGS (\\Flagged))\r\n\
             * 3 FETCH (UID 11 FLAGS ())\r\n* 2 FETCH (FLAGS (\\Seen))\r\n",
        )
        .reply(
            "UID FETCH 11 (UID RFC822.SIZE INTERNALDATE)",
            "* 3 FETCH (UID 11 RFC822.SIZE 5 INTERNALDATE \" 9-Dec-2026 10:00:00 +0000\")\r\n",
            "OK done",
        )
        .reply(
            "UID FETCH 4,9,11 (UID RFC822.SIZE INTERNALDATE)",
            "* 1 FETCH (UID 4 RFC822.SIZE 1 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\")\r\n\
             * 2 FETCH (UID 9 RFC822.SIZE 2 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\")\r\n\
             * 3 FETCH (UID 11 RFC822.SIZE 5 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\")\r\n",
            "OK done",
        )
}

#[tokio::test]
async fn legacy_full_compare_and_first_listing() {
    let cert = test_cert(&[HOST]);
    let srv = start(legacy_script(), &cert).await;
    let mut s = session(srv.port, &cert).await;

    // First listing: no cursor, everything is new.
    let d = delta(
        s.delta(&target(), None, &KnownMessages::new(), DeltaStrategy::Auto)
            .await
            .expect("first"),
    );
    assert_eq!(d.mode, DeltaMode::Full);
    let uids: Vec<u32> = d.changes.iter().map(|c| c.key.uid.get()).collect();
    assert_eq!(uids, [4, 9, 11]);
    assert!(d.changes.iter().all(|c| c.new.is_some()));
    assert_eq!(d.cursor.highest_modseq, None);
    assert_eq!(d.cursor.uidnext, Some(12));

    // Full compare: flag change on 9, 10 expunged, 11 new, 4 unchanged.
    let mut k = known(&[4, 9, 10]);
    k.get_mut(&nz(4)).unwrap().flags.seen = true;
    let d = delta(
        s.delta(&target(), Some(&d.cursor), &k, DeltaStrategy::Auto)
            .await
            .expect("delta"),
    );
    assert_eq!(d.vanished, [key(9, 10)]);
    let uids: Vec<u32> = d.changes.iter().map(|c| c.key.uid.get()).collect();
    assert_eq!(uids, [9, 11]);
    assert!(d.changes[0].flags.flagged && d.changes[0].new.is_none());
    assert_eq!(d.changes[1].new.map(|n| n.size), Some(5));

    assert_eq!(
        s.delta(
            &target(),
            None,
            &KnownMessages::new(),
            DeltaStrategy::Qresync
        )
        .await
        .unwrap_err(),
        ImapError::Unsupported
    );
    assert_eq!(
        s.delta(
            &target(),
            None,
            &KnownMessages::new(),
            DeltaStrategy::Condstore
        )
        .await
        .unwrap_err(),
        ImapError::Unsupported
    );
    assert_read_only(&commands(&srv));
}

#[tokio::test]
async fn uidvalidity_change_remaps_one_folder_and_reviews_pending() {
    let cert = test_cert(&[HOST]);
    let header = |id: &str| {
        let h = format!("Message-ID: <{id}@example.test>\r\n\r\n");
        format!("{{{}}}\r\n{h}", h.len())
    };
    let listing = format!(
        "* 1 FETCH (UID 1 RFC822.SIZE 100 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\" \
         BODY[HEADER.FIELDS (MESSAGE-ID)] {})\r\n\
         * 2 FETCH (UID 2 RFC822.SIZE 50 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\" \
         BODY[HEADER.FIELDS (MESSAGE-ID)] {})\r\n\
         * 3 FETCH (UID 3 RFC822.SIZE 50 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\" \
         BODY[HEADER.FIELDS (MESSAGE-ID)] {})\r\n",
        header("a"),
        header("dup"),
        header("dup")
    );
    let script = Script::new(ServerTls::Implicit, QRESYNC_CAPS)
        .reply("ENABLE QRESYNC", "* ENABLED QRESYNC\r\n", "OK enabled")
        .reply(
            "EXAMINE",
            // QRESYNC with a stale UIDVALIDITY: the server sends no VANISHED/FETCH (G-05).
            "* 3 EXISTS\r\n* OK [UIDVALIDITY 78] ok\r\n* OK [UIDNEXT 4] ok\r\n* OK [HIGHESTMODSEQ 3] ok\r\n",
            "OK [READ-ONLY] EXAMINE completed",
        )
        .listing(
            1,
            "(UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])",
            &listing,
        );
    let srv = start(script, &cert).await;
    let mut s = session(srv.port, &cert).await;
    let cursor = FolderCursor {
        uidvalidity: nz(77),
        highest_modseq: Some(500),
        uidnext: Some(9),
    };
    let outcome = s
        .delta(
            &target(),
            Some(&cursor),
            &known(&[5, 6, 8]),
            DeltaStrategy::Auto,
        )
        .await
        .expect("delta");
    let DeltaOutcome::UidValidityChanged {
        previous,
        state,
        fingerprints,
        cursor: new_cursor,
    } = outcome
    else {
        panic!("expected a UIDVALIDITY change, got {outcome:?}")
    };
    assert_eq!(previous, nz(77));
    assert_eq!(state.uidvalidity, nz(78));
    assert_eq!(new_cursor.uidvalidity, nz(78));
    assert_eq!(
        new_cursor.highest_modseq, None,
        "the first delta after a re-map is a full compare"
    );
    assert_eq!(fingerprints.len(), 3);
    assert_eq!(
        fingerprints[0].message_id.as_deref(),
        Some(&b"<a@example.test>"[..])
    );
    assert_eq!(fingerprints[0].received_at, DEC9);
    assert!(
        !format!("{fingerprints:?}").contains("example.test"),
        "Debug redacts Message-IDs"
    );
    assert_read_only(&commands(&srv));

    let cand = |uid: u32, mid: Option<&str>, size: u64| RemapCandidate {
        key: key(77, uid),
        message_id: mid.map(|m| format!("<{m}@example.test>").into_bytes()),
        size,
        received_at: DEC9,
    };
    let old = [
        cand(5, Some("a"), 100),
        cand(6, Some("dup"), 50),
        cand(8, None, 1),
    ];
    let elsewhere = ImapKey {
        folder: other_folder(),
        ..key(77, 5)
    };
    let pending = [
        PendingAction {
            operation: op(1),
            target: key(77, 5),
        },
        PendingAction {
            operation: op(2),
            target: key(77, 6),
        },
        PendingAction {
            operation: op(3),
            target: key(77, 8),
        },
        PendingAction {
            operation: op(4),
            target: elsewhere,
        },
    ];
    let plan = plan_remap(account(), folder(), nz(78), &old, &fingerprints, &pending);
    assert_eq!(plan.mapped, [(key(77, 5), key(78, 1))]);
    assert_eq!(
        plan.vanished,
        [key(77, 6), key(77, 8)],
        "a Message-ID seen twice in the new epoch is ambiguous; no evidence is no match"
    );
    assert_eq!(plan.added, [key(78, 2), key(78, 3)]);
    assert_eq!(plan.retarget, [(op(1), key(78, 1))]);
    assert_eq!(
        plan.review,
        [op(2), op(3)],
        "the other folder's action is untouched"
    );
}

#[test]
fn gmail_remap_uses_x_gm_msgid() {
    let gm = |uv: u32, uid: u32, g: u64| ImapKey {
        gm_msgid: Some(g),
        ..key(uv, uid)
    };
    let old = [
        RemapCandidate {
            key: gm(1, 10, 111),
            message_id: Some(b"<same@x>".to_vec()),
            size: 1,
            received_at: DEC9,
        },
        RemapCandidate {
            key: gm(1, 11, 222),
            message_id: Some(b"<same@x>".to_vec()),
            size: 1,
            received_at: DEC9,
        },
    ];
    let new = [
        provider_imap::Fingerprint {
            uid: nz(1),
            gm_msgid: Some(222),
            message_id: Some(b"<same@x>".to_vec()),
            size: 1,
            received_at: DEC9,
        },
        provider_imap::Fingerprint {
            uid: nz(2),
            gm_msgid: Some(111),
            message_id: Some(b"<same@x>".to_vec()),
            size: 1,
            received_at: DEC9,
        },
    ];
    let plan = plan_remap(account(), folder(), nz(2), &old, &new, &[]);
    assert_eq!(
        plan.mapped,
        [
            (gm(1, 10, 111), gm(2, 2, 111)),
            (gm(1, 11, 222), gm(2, 1, 222))
        ]
    );
    assert!(plan.vanished.is_empty() && plan.added.is_empty());
}

fn idle_script(modes: Vec<IdleMode>) -> Script {
    let mut s = Script::new(ServerTls::Implicit, QRESYNC_CAPS).reply(
        "EXAMINE",
        "* 1 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 2] ok\r\n",
        "OK [READ-ONLY] EXAMINE completed",
    );
    s.idle = modes;
    s
}

#[tokio::test]
async fn bounded_idle() {
    let cert = test_cert(&[HOST]);
    let inbox = MailboxName::new("INBOX");

    // A change notice ends the IDLE with DONE.
    let srv = start(
        idle_script(vec![IdleMode::Push("* 2 EXISTS\r\n".into())]),
        &cert,
    )
    .await;
    let mut s = session(srv.port, &cert).await;
    assert_eq!(
        s.idle(Duration::from_secs(5)).await,
        Err(ImapError::Protocol),
        "nothing selected"
    );
    s.examine(&inbox).await.unwrap();
    assert_eq!(s.idle(Duration::from_secs(5)).await, Ok(IdleEvent::Changed));
    let cmds = commands(&srv);
    let i = cmds
        .iter()
        .position(|c| c.ends_with(" IDLE"))
        .expect("IDLE sent");
    assert_eq!(cmds[i + 1], "DONE");
    // The session is usable afterwards.
    s.examine(&inbox).await.expect("examine after IDLE");

    // Keep-alives and notices about other mailboxes do not count; the bound ends the IDLE.
    let srv = start(
        idle_script(vec![IdleMode::Push(
            "* OK Still here\r\n* STATUS \"Sent\" (MESSAGES 3)\r\n* LIST () \"/\" \"New\"\r\n"
                .into(),
        )]),
        &cert,
    )
    .await;
    let mut s = session(srv.port, &cert).await;
    s.examine(&inbox).await.unwrap();
    let started = std::time::Instant::now();
    assert_eq!(
        s.idle(Duration::from_millis(200)).await,
        Ok(IdleEvent::Timeout)
    );
    assert!(started.elapsed() >= Duration::from_millis(200));
    assert_eq!(commands(&srv).last().map(String::as_str), Some("DONE"));

    // BYE and a silent drop are transient errors (reconnect, then delta).
    for mode in [IdleMode::Bye, IdleMode::Drop] {
        let srv = start(idle_script(vec![mode.clone()]), &cert).await;
        let mut s = session(srv.port, &cert).await;
        s.examine(&inbox).await.unwrap();
        let err = s.idle(Duration::from_secs(5)).await.unwrap_err();
        assert!(
            matches!(err, ImapError::ConnectionClosed | ImapError::Io),
            "{mode:?}: {err:?}"
        );
        assert_eq!(err.kind(), ProviderErrorKind::Transient);
    }

    // No IDLE capability: unsupported (the folder is polled instead).
    let mut script = idle_script(vec![IdleMode::Silent]);
    script.caps_post_auth = "IMAP4rev1".into();
    script.caps_pre_auth = "IMAP4rev1".into();
    let srv = start(script, &cert).await;
    let mut s = session(srv.port, &cert).await;
    s.examine(&inbox).await.unwrap();
    assert_eq!(
        s.idle(Duration::from_secs(1)).await,
        Err(ImapError::Unsupported)
    );
    assert!(!commands(&srv).iter().any(|c| c.ends_with("IDLE")));
}

struct Factory {
    port: u16,
    trust: TlsTrust,
    creds: Credentials,
    opened: Arc<AtomicUsize>,
}

impl SessionFactory for Factory {
    fn open(&self) -> impl Future<Output = provider_imap::Result<ImapSession>> + Send {
        let (port, trust, creds, opened) = (
            self.port,
            self.trust.clone(),
            self.creds.clone(),
            self.opened.clone(),
        );
        async move {
            opened.fetch_add(1, Ordering::SeqCst);
            let guard = loopback_guard();
            let mut s =
                ImapSession::connect(&guard, &server(port), &trust, Limits::default()).await?;
            s.login(&creds).await?;
            Ok(s)
        }
    }
}

/// Committed cursor, known messages and every committed outcome.
type SinkState = (Option<FolderCursor>, KnownMessages, Vec<DeltaOutcome>);

#[derive(Clone, Default)]
struct MemorySink {
    inner: Arc<Mutex<SinkState>>,
}

impl FolderSink for MemorySink {
    type Error = ();
    fn state(
        &mut self,
    ) -> impl Future<Output = Result<(Option<FolderCursor>, KnownMessages), ()>> + Send {
        let g = self.inner.lock().unwrap();
        let out = (g.0, g.1.clone());
        async move { Ok(out) }
    }
    fn commit(&mut self, outcome: DeltaOutcome) -> impl Future<Output = Result<(), ()>> + Send {
        let mut g = self.inner.lock().unwrap();
        match &outcome {
            DeltaOutcome::Delta(d) => {
                g.0 = Some(d.cursor);
                for c in &d.changes {
                    g.1.insert(
                        c.key.uid,
                        KnownMessage {
                            flags: c.flags,
                            gm_msgid: c.key.gm_msgid,
                        },
                    );
                }
                for v in &d.vanished {
                    g.1.remove(&v.uid);
                }
            }
            DeltaOutcome::UidValidityChanged { cursor, .. } => {
                g.0 = Some(*cursor);
                g.1.clear();
            }
        }
        g.2.push(outcome);
        async { Ok(()) }
    }
}

impl MemorySink {
    fn commits(&self) -> usize {
        self.inner.lock().unwrap().2.len()
    }
}

async fn until(sink: MemorySink, n: usize) {
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while sink.commits() < n {
        assert!(
            std::time::Instant::now() < deadline,
            "watcher made no progress"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn idle_drop_reconnects_with_backoff_and_resyncs() {
    let cert = test_cert(&[HOST]);
    let script = Script::new(ServerTls::Implicit, QRESYNC_CAPS)
        .reply("ENABLE QRESYNC", "* ENABLED QRESYNC\r\n", "OK enabled")
        // Connection 1: first listing (no cursor yet).
        .reply(
            "EXAMINE",
            "* 1 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 2] ok\r\n* OK [HIGHESTMODSEQ 100] ok\r\n",
            "OK [READ-ONLY] EXAMINE completed",
        )
        .listing(1, "(UID FLAGS)", "* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n")
        .reply(
            "UID FETCH 1 (UID RFC822.SIZE INTERNALDATE)",
            "* 1 FETCH (UID 1 RFC822.SIZE 9 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\")\r\n",
            "OK done",
        )
        .reply(
            "UID FETCH 2 (UID RFC822.SIZE INTERNALDATE)",
            "* 2 FETCH (UID 2 RFC822.SIZE 7 INTERNALDATE \"09-Dec-2026 10:00:01 +0000\")\r\n",
            "OK done",
        )
        .reply(
            "UID FETCH 2:* (UID FLAGS MODSEQ) (CHANGEDSINCE 100)",
            "* 2 FETCH (UID 2 FLAGS () MODSEQ (101))\r\n",
            "OK done",
        )
        // After the reconnect: a message arrived while the connection was down (its EXISTS was lost).
        .later(
            "EXAMINE",
            "* 2 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 3] ok\r\n* OK [HIGHESTMODSEQ 101] ok\r\n\
             * 2 FETCH (UID 2 FLAGS () MODSEQ (101))\r\n",
            "OK [READ-ONLY] EXAMINE completed",
        );
    let mut script = script;
    script.idle = vec![IdleMode::Drop, IdleMode::Silent];
    let srv = start(script, &cert).await;
    let factory = Factory {
        port: srv.port,
        trust: cert.trust(),
        creds: creds(),
        opened: Arc::default(),
    };
    let mut sink = MemorySink::default();
    let observer = sink.clone();
    let mut backoff = Backoff::new(Duration::from_millis(20), Duration::from_millis(100), 7);
    let report = watch_folder(
        &factory,
        &target(),
        &mut sink,
        WatchConfig::default(),
        &mut backoff,
        until(observer.clone(), 2),
    )
    .await
    .expect("watch");
    assert_eq!(report.connections, 2, "{report:?}");
    assert_eq!(report.drops, 1);
    assert_eq!(report.deltas, 2);
    assert_eq!(srv.accepted(), 2);
    let (cursor, known, _) = sink.inner.lock().unwrap().clone();
    assert_eq!(
        known.keys().map(|u| u.get()).collect::<Vec<_>>(),
        [1, 2],
        "the mail that arrived during the drop was found by the delta after the reconnect"
    );
    assert_eq!(cursor.and_then(|c| c.highest_modseq), Some(101));
    let cmds = commands(&srv);
    assert!(
        cmds.iter()
            .any(|c| c.ends_with("EXAMINE \"INBOX\" (QRESYNC (7 100 1))")),
        "the reconnect resumes from the committed cursor: {cmds:?}"
    );
    assert_read_only(&cmds);
}

#[tokio::test]
async fn polling_without_idle_and_permanent_failure_stops() {
    let cert = test_cert(&[HOST]);
    let srv = start(legacy_script(), &cert).await;
    let factory = Factory {
        port: srv.port,
        trust: cert.trust(),
        creds: creds(),
        opened: Arc::default(),
    };
    let mut sink = MemorySink::default();
    let observer = sink.clone();
    let mut backoff = Backoff::new(Duration::from_millis(20), Duration::from_millis(100), 7);
    let config = WatchConfig {
        poll_interval: Duration::from_millis(30),
        ..WatchConfig::default()
    };
    let report = watch_folder(
        &factory,
        &target(),
        &mut sink,
        config,
        &mut backoff,
        until(observer.clone(), 3),
    )
    .await
    .expect("watch");
    assert_eq!(report.connections, 1);
    assert!(report.deltas >= 3);
    assert!(
        !commands(&srv).iter().any(|c| c.ends_with("IDLE")),
        "no IDLE without the capability"
    );

    // Wrong credentials: permanent, no retry loop.
    let bad = Factory {
        creds: Credentials::password("alice@example.test", "wrong"),
        opened: Arc::default(),
        ..factory
    };
    let err = watch_folder(
        &bad,
        &target(),
        &mut MemorySink::default(),
        config,
        &mut backoff,
        std::future::pending(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, WatchError::Provider(ImapError::AuthenticationFailed));
    assert_eq!(bad.opened.load(Ordering::SeqCst), 1);
}

/// How many UIDs a `UID FETCH` command line names (`first:*` counts as unlimited).
fn named(line: &str) -> Option<u64> {
    let set = line.split_once("UID FETCH ")?.1.split(' ').next()?;
    Some(
        set.split(',')
            .map(|p| match p.split_once(':') {
                Some((_, "*")) => u64::from(u32::MAX),
                Some((a, b)) => b.parse::<u64>().unwrap() - a.parse::<u64>().unwrap() + 1,
                None => 1,
            })
            .sum(),
    )
}

fn folder_script(uids: Vec<u32>, arrives: Option<u32>) -> Script {
    let mut script = Script::new(ServerTls::Implicit, "IMAP4rev1");
    script.folder = Some(ScriptFolder {
        uids,
        arrives,
        ..ScriptFolder::default()
    });
    script
}

async fn first_listing(srv: &support::Server, cert: &TestCert) -> Vec<u32> {
    let mut s = session(srv.port, cert).await;
    let d = delta(
        s.delta(&target(), None, &KnownMessages::new(), DeltaStrategy::Auto)
            .await
            .expect("first listing"),
    );
    assert!(d.changes.iter().all(|c| c.new.is_some() && c.flags.seen));
    d.changes.iter().map(|c| c.key.uid.get()).collect()
}

#[tokio::test]
async fn no_fetch_names_more_than_500_messages() {
    // P20.07b: 5,000 consecutive UIDs are one range, but a command must end within its deadline.
    let cert = test_cert(&[HOST]);
    let srv = start(folder_script((1..=5_000).collect(), None), &cert).await;
    assert_eq!(first_listing(&srv, &cert).await, Vec::from_iter(1..=5_000));
    // The other whole-folder reads: the Message-ID scan, the re-map fingerprints and the threading headers.
    let inbox = MailboxName::new("INBOX");
    let mut s = session(srv.port, &cert).await;
    assert_eq!(
        s.find_by_message_id(&inbox, "<m4321@example.test>", None)
            .await,
        Ok(vec![nz(4_321)])
    );
    let old_epoch = FolderCursor {
        uidvalidity: nz(8),
        highest_modseq: None,
        uidnext: None,
    };
    let DeltaOutcome::UidValidityChanged { fingerprints, .. } = s
        .delta(
            &target(),
            Some(&old_epoch),
            &known(&[1]),
            DeltaStrategy::Auto,
        )
        .await
        .expect("new epoch")
    else {
        panic!("expected a UIDVALIDITY change")
    };
    assert_eq!(fingerprints.len(), 5_000);
    let all: Vec<NonZeroU32> = (1..=5_000).map(nz).collect();
    let headers = s.fetch_thread_headers(&inbox, nz(9), &all).await.unwrap();
    assert_eq!(headers.len(), 5_000);

    let cmds = commands(&srv);
    let most = cmds.iter().filter_map(|c| named(c)).max();
    assert_eq!(most, Some(500));
    assert_read_only(&cmds);
}

#[tokio::test]
async fn a_large_folder_is_searched_in_windows_and_a_sparse_one_costs_few_commands() {
    let cert = test_cert(&[HOST]);
    // More messages than one SEARCH window holds, with gaps at the window borders.
    let uids: Vec<u32> = (1..=20_400)
        .filter(|u| ![1, 20_000, 20_001].contains(u))
        .chain([45_000, 45_002])
        .collect();
    let srv = start(folder_script(uids.clone(), None), &cert).await;
    assert_eq!(first_listing(&srv, &cert).await, uids);
    let most = commands(&srv).iter().filter_map(|c| named(c)).max();
    assert_eq!(most, Some(500));

    let srv = start(folder_script(vec![7, 450_000, 900_000], None), &cert).await;
    assert_eq!(first_listing(&srv, &cert).await, [7, 450_000, 900_000]);
    let n = commands(&srv).len();
    assert!(n < 60, "{n} commands for three messages");

    // An empty folder is listed without a FETCH.
    let srv = start(folder_script(vec![], None), &cert).await;
    assert_eq!(first_listing(&srv, &cert).await, [0u32; 0]);
    assert!(commands(&srv).iter().all(|c| named(c).is_none()));
}

#[tokio::test]
async fn mail_that_arrives_during_the_listing_is_found() {
    let cert = test_cert(&[HOST]);
    for uids in [vec![], vec![3, 4], (1..=700).collect::<Vec<u32>>()] {
        let next = uids.last().map_or(1, |u| u + 1);
        let srv = start(folder_script(uids.clone(), Some(next)), &cert).await;
        let mut expected = uids;
        expected.push(next);
        assert_eq!(first_listing(&srv, &cert).await, expected);
    }
}

#[tokio::test]
async fn a_slow_server_never_times_out_a_command() {
    // 2,500 answers (three lines each) take 5 s on this link, 500 take 1 s; a command may take 3 s.
    let cert = test_cert(&[HOST]);
    let mut script = folder_script((1..=2_500).collect(), None);
    script.pace = Some((150, Duration::from_millis(100)));
    let srv = start(script, &cert).await;
    let limits = Limits {
        command_timeout: Duration::from_secs(3),
        ..Limits::default()
    };
    let mut s = ImapSession::connect(&loopback_guard(), &server(srv.port), &cert.trust(), limits)
        .await
        .expect("connect");
    s.login(&creds()).await.expect("login");
    let found = s
        .find_by_message_id(&MailboxName::new("INBOX"), "<m2500@example.test>", None)
        .await;
    assert_eq!(found, Ok(vec![nz(2_500)]));
}

/// Many arrivals since the cursor (a long downtime) are named and fetched in chunks by both incremental modes, and
/// the changes of known messages still arrive.
#[tokio::test]
async fn many_arrivals_since_the_cursor_are_fetched_in_chunks() {
    let cert = test_cert(&[HOST]);
    let examine = "* 1202 EXISTS\r\n* OK [UIDVALIDITY 5] ok\r\n* OK [UIDNEXT 1203] ok\r\n\
                   * OK [HIGHESTMODSEQ 15] ok\r\n";
    let lines = |from: u32, to: u32, data: &str| -> String {
        (from..=to)
            .map(|u| format!("* {u} FETCH (UID {u} {data})\r\n"))
            .collect()
    };
    let found: String = (3..=1_202).map(|u| format!(" {u}")).collect();
    for caps in ["IMAP4rev1 CONDSTORE", QRESYNC_CAPS] {
        let qresync = caps == QRESYNC_CAPS;
        let seen = "* 1 FETCH (UID 1 FLAGS (\\Seen) MODSEQ (12))\r\n";
        let mut script = Script::new(ServerTls::Implicit, caps)
            .reply("ENABLE QRESYNC", "* ENABLED QRESYNC\r\n", "OK enabled")
            .reply(
                "EXAMINE",
                &format!("{examine}{}", if qresync { seen } else { "" }),
                "OK [READ-ONLY] EXAMINE completed",
            )
            .reply(
                "UID SEARCH UID 1:* MODSEQ 11",
                &format!("* SEARCH 1{found} (MODSEQ 14)\r\n"),
                "OK done",
            )
            .reply(
                "UID SEARCH UID 3:*",
                &format!("* SEARCH{found}\r\n"),
                "OK done",
            );
        // CONDSTORE names the changed known message together with the arrivals.
        let sets = if qresync {
            [
                ("3:502", 3, 502),
                ("503:1002", 503, 1_002),
                ("1003:1202", 1_003, 1_202),
            ]
        } else {
            [
                ("1,3:501", 3, 501),
                ("502:1001", 502, 1_001),
                ("1002:1202", 1_002, 1_202),
            ]
        };
        for (i, (set, a, b)) in sets.into_iter().enumerate() {
            let known = if i == 0 && !qresync { seen } else { "" };
            script = script.reply(
                &format!("UID FETCH {set} (UID FLAGS MODSEQ) (CHANGEDSINCE 10)"),
                &format!("{known}{}", lines(a, b, "FLAGS () MODSEQ (14)")),
                "OK done",
            );
        }
        for (a, b) in [(3, 502), (503, 1_002), (1_003, 1_202)] {
            script = script.reply(
                &format!("UID FETCH {a}:{b} (UID RFC822.SIZE INTERNALDATE)"),
                &lines(
                    a,
                    b,
                    "RFC822.SIZE 9 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\"",
                ),
                "OK done",
            );
        }
        let srv = start(script, &cert).await;
        let mut s = session(srv.port, &cert).await;
        let cursor = FolderCursor {
            uidvalidity: nz(5),
            highest_modseq: Some(10),
            uidnext: Some(3),
        };
        let d = delta(
            s.delta(
                &target(),
                Some(&cursor),
                &known(&[1, 2]),
                DeltaStrategy::Auto,
            )
            .await
            .unwrap_or_else(|e| panic!("{caps}: {e:?} {:?}", commands(&srv))),
        );
        assert!(d.vanished.is_empty(), "{caps}");
        assert_eq!(d.changes.len(), 1_201, "{caps}");
        assert!(d.changes[0].flags.seen && d.changes[0].new.is_none());
        assert!(d.changes[1..].iter().all(|c| c.new.is_some()));
        assert_eq!(d.cursor.highest_modseq, Some(15));
    }
}

/// A delta of a folder with mod-sequences since MODSEQ 10; `known` messages are unread.
async fn changes_since(
    srv: &support::Server,
    cert: &TestCert,
    known_uids: &[u32],
    uidnext: u32,
) -> provider_imap::FolderDelta {
    let limits = Limits {
        command_timeout: Duration::from_secs(3),
        ..Limits::default()
    };
    let mut s = ImapSession::connect(&loopback_guard(), &server(srv.port), &cert.trust(), limits)
        .await
        .expect("connect");
    s.login(&creds()).await.expect("login");
    let cursor = FolderCursor {
        uidvalidity: nz(9),
        highest_modseq: Some(10),
        uidnext: Some(uidnext),
    };
    delta(
        s.delta(
            &target(),
            Some(&cursor),
            &known(known_uids),
            DeltaStrategy::Auto,
        )
        .await
        .expect("delta"),
    )
}

fn modseq_script(caps: &str, uids: Vec<u32>, changed: Vec<u32>) -> Script {
    let mut script = Script::new(ServerTls::Implicit, caps).reply(
        "ENABLE QRESYNC",
        "* ENABLED QRESYNC\r\n",
        "OK enabled",
    );
    script.folder = Some(ScriptFolder {
        uids,
        changed: Some(changed),
        ..ScriptFolder::default()
    });
    script
}

#[tokio::test]
async fn a_whole_folder_marked_read_arrives_in_chunks_on_a_slow_link() {
    // 2,500 changed messages take 5 s on this link, 500 take 1 s; a command may take 3 s.
    let cert = test_cert(&[HOST]);
    let all: Vec<u32> = (1..=2_500).collect();
    for caps in ["IMAP4rev1 CONDSTORE", QRESYNC_CAPS] {
        for refuses in [false, true] {
            let mut script = modseq_script(caps, all.clone(), all.clone());
            script.folder.as_mut().unwrap().refuses_modseq_search = refuses;
            script.pace = Some((50, Duration::from_millis(100)));
            let srv = start(script, &cert).await;
            let d = changes_since(&srv, &cert, &all, 2_501).await;
            let uids: Vec<u32> = d.changes.iter().map(|c| c.key.uid.get()).collect();
            assert_eq!(uids, all, "{caps}");
            assert!(d.changes.iter().all(|c| c.flags.seen && c.new.is_none()));
            assert!(d.vanished.is_empty(), "{caps}");
            assert_eq!(d.cursor.highest_modseq, Some(20));
            let cmds = commands(&srv);
            assert_eq!(cmds.iter().filter_map(|c| named(c)).max(), Some(500));
            assert_read_only(&cmds);
        }
    }
}

#[tokio::test]
async fn a_few_changes_in_a_large_folder_cost_few_commands() {
    let cert = test_cert(&[HOST]);
    // 40,000 messages; 1 and 30,000 changed, 77 was expunged, 40,001 arrived.
    let known_uids: Vec<u32> = (1..=40_000).collect();
    let uids: Vec<u32> = (1..=40_001).filter(|u| *u != 77).collect();
    for caps in ["IMAP4rev1 CONDSTORE", QRESYNC_CAPS] {
        let script = modseq_script(caps, uids.clone(), vec![1, 30_000, 40_001]);
        let srv = start(script, &cert).await;
        let d = changes_since(&srv, &cert, &known_uids, 40_001).await;
        let got: Vec<(u32, bool)> = d
            .changes
            .iter()
            .map(|c| (c.key.uid.get(), c.new.is_some()))
            .collect();
        assert_eq!(got, [(1, false), (30_000, false), (40_001, true)], "{caps}");
        assert_eq!(d.vanished, [key(9, 77)], "{caps}");
        let cmds = commands(&srv);
        assert!(cmds.iter().filter_map(|c| named(c)).all(|n| n <= 500));
        let mail = cmds
            .iter()
            .filter(|c| c.contains("UID FETCH") || c.contains("UID SEARCH"))
            .count();
        // The changed UIDs, their flags, the listing that finds the expunged one (3 windows), the new one's metadata.
        assert_eq!(mail, 6, "{caps}");

        // Nothing changed: one search, no fetch.
        let srv = start(modseq_script(caps, known_uids.clone(), vec![]), &cert).await;
        let d = changes_since(&srv, &cert, &known_uids, 40_001).await;
        assert!(d.changes.is_empty() && d.vanished.is_empty(), "{caps}");
        let cmds = commands(&srv);
        assert_eq!(cmds.iter().filter(|c| c.contains("UID SEARCH")).count(), 1);
        assert!(cmds.iter().all(|c| named(c).is_none()), "{caps}");
    }
}

struct AdapterLogin;

impl LoginSource for AdapterLogin {
    async fn login(&self) -> Result<Login, provider_core::ProviderError> {
        Ok(Login::Password(creds()))
    }
}

fn account_ref() -> AccountRef {
    let org: OrganizationId = "01900000-0000-7000-8000-0000000000b1".parse().unwrap();
    AccountRef::new(org, account())
}

const ROUND: Duration = Duration::from_millis(100);

/// A server that never pushes anything: INBOX holds the messages 1 and 2.
fn quiet_script() -> Script {
    let mut script =
        Script::new(ServerTls::Implicit, "IMAP4rev1 IDLE").reply("NOOP", "", "OK NOOP");
    script.folder = Some(ScriptFolder {
        uids: vec![1, 2],
        ..ScriptFolder::default()
    });
    script.reply(
        "LIST",
        "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasNoChildren) \"/\" \"Archive\"\r\n",
        "OK LIST completed",
    )
}

/// An adapter with rounds of [`ROUND`] that has not connected yet.
fn idle_adapter(
    srv: &support::Server,
    cert: &TestCert,
    calm: Duration,
) -> ImapAdapter<Loopback, AdapterLogin> {
    ImapAdapter::new(
        account_ref(),
        Arc::new(loopback_guard()),
        idle_config(srv, cert, calm),
        AdapterLogin,
    )
}

fn idle_config(srv: &support::Server, cert: &TestCert, calm: Duration) -> AdapterConfig {
    let mut config = AdapterConfig::new(server(srv.port), None);
    config.trust = cert.trust();
    config.short_round = ROUND;
    config.calm = calm;
    config
}

/// An [`idle_adapter`] whose IDLE connection is open.
async fn waiting_adapter(
    srv: &support::Server,
    cert: &TestCert,
    calm: Duration,
) -> ImapAdapter<Loopback, AdapterLogin> {
    let adapter = idle_adapter(srv, cert, calm);
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(true), "opened");
    adapter
}

fn count(srv: &support::Server, command: &str) -> usize {
    commands(srv)
        .iter()
        .filter(|c| c.split_once(' ').map_or(c.as_str(), |(_, r)| r) == command)
        .count()
}

async fn counted(srv: &support::Server, command: &str, n: usize) {
    for _ in 0..2_000 {
        if count(srv, command) >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{command} was not sent {n} times: {:?}", commands(srv));
}

const LONG: Duration = Duration::from_secs(20);

#[tokio::test]
async fn short_rounds_find_mail_the_server_never_pushes() {
    let cert = test_cert(&[HOST]);
    let script = quiet_script();
    let once = script.once.clone();
    let srv = start(script, &cert).await;
    let adapter = waiting_adapter(&srv, &cert, LONG).await;

    // Nobody has the app open: one IDLE for the whole wait and no NOOP.
    assert_eq!(adapter.wait_for_change(ROUND * 5).await, Ok(false));
    assert_eq!((count(&srv, "IDLE"), count(&srv, "NOOP")), (1, 0));

    // The first question changes nothing (the same count again is no news), the second one tells the new mail.
    for lines in ["* 2 EXISTS\r\n", "* 3 EXISTS\r\n"] {
        let reply = ("NOOP".to_owned(), lines.to_owned(), "OK NOOP".to_owned());
        once.lock().unwrap().push(reply);
    }
    adapter.watch_closely(true);
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(LONG).await, Ok(true));
    assert!(started.elapsed() < LONG / 2, "{:?}", started.elapsed());
    assert_eq!((count(&srv, "IDLE"), count(&srv, "NOOP")), (3, 2));
    assert_eq!(count(&srv, "DONE"), 3, "no NOOP inside an IDLE");

    // Still one connection; the wait has its bound in short rounds too.
    assert_eq!(adapter.wait_for_change(ROUND * 3).await, Ok(false));
    assert_eq!(srv.accepted(), 1);

    // The last watcher left: long waits again.
    adapter.watch_closely(false);
    let asked = count(&srv, "NOOP");
    assert_eq!(adapter.wait_for_change(ROUND * 4).await, Ok(false));
    assert_eq!(count(&srv, "NOOP"), asked);
}

/// P22.45: the caller ends its own wait: at once, in order (`DONE`), with the connection kept; in a long wait, in short rounds
/// and on a server without IDLE. A call without a wait ends no later one.
#[tokio::test]
async fn a_wait_can_be_ended_early_and_keeps_its_connection() {
    let cert = test_cert(&[HOST]);
    let srv = start(quiet_script(), &cert).await;
    let adapter = waiting_adapter(&srv, &cert, LONG).await;
    adapter.end_wait();
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(false));
    assert!(started.elapsed() >= ROUND, "the earlier call is over");
    for closely in [false, true] {
        adapter.watch_closely(closely);
        let idles = count(&srv, "IDLE");
        let end = async {
            counted(&srv, "IDLE", idles + 1).await;
            adapter.end_wait();
        };
        let started = std::time::Instant::now();
        let (waited, ()) = tokio::join!(adapter.wait_for_change(LONG), end);
        assert_eq!(waited, Ok(false));
        assert!(started.elapsed() < LONG / 2, "{:?}", started.elapsed());
        assert_eq!(count(&srv, "IDLE"), count(&srv, "DONE"));
    }
    adapter.watch_closely(false);
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(false));
    assert_eq!(srv.accepted(), 1);

    let mut script = quiet_script();
    script.caps_post_auth = script.caps_post_auth.replace("IDLE", "");
    let srv = start(script, &cert).await;
    let adapter = idle_adapter(&srv, &cert, LONG);
    let end = async {
        tokio::time::sleep(ROUND).await;
        adapter.end_wait();
    };
    let started = std::time::Instant::now();
    let (waited, ()) = tokio::join!(adapter.wait_for_change(LONG), end);
    assert_eq!(waited, Ok(false));
    assert!(started.elapsed() < LONG / 2);
}

#[tokio::test]
async fn a_watcher_who_comes_during_a_long_wait_gets_short_rounds_at_once() {
    let cert = test_cert(&[HOST]);
    let srv = start(quiet_script(), &cert).await;
    let adapter = waiting_adapter(&srv, &cert, LONG).await;
    let come_and_go = async {
        counted(&srv, "IDLE", 1).await;
        adapter.watch_closely(true);
        counted(&srv, "NOOP", 2).await;
        adapter.watch_closely(false);
        // The round that was running ends, then nothing more is asked.
        tokio::time::sleep(ROUND * 5).await;
        let then = commands(&srv).len();
        tokio::time::sleep(ROUND * 5).await;
        assert_eq!(commands(&srv).len(), then, "{:?}", commands(&srv));
    };
    tokio::select! {
        r = adapter.wait_for_change(LONG) => panic!("nothing changed: {r:?}"),
        () = come_and_go => {}
    }
}

#[tokio::test]
async fn a_throttling_answer_ends_the_short_rounds_for_a_while() {
    let cert = test_cert(&[HOST]);
    let script = quiet_script();
    let once = script.once.clone();
    let srv = start(script, &cert).await;
    let calm = Duration::from_millis(1_500);
    let adapter = waiting_adapter(&srv, &cert, calm).await;
    assert_eq!(adapter.throttled_until(), None);
    once.lock().unwrap().push((
        "NOOP".to_owned(),
        String::new(),
        "NO [THROTTLED] slow down".to_owned(),
    ));
    adapter.watch_closely(true);
    domain::log::start_capture();
    assert_eq!(adapter.wait_for_change(ROUND * 6).await, Ok(false));
    // L19: whoever runs the server can see that the provider asked for patience; nothing but that is written.
    assert_eq!(
        domain::log::finish_capture(),
        [r#"{"level":"warn","event":"provider.throttled"}"#]
    );
    assert_eq!((count(&srv, "IDLE"), count(&srv, "NOOP")), (2, 1));
    assert!(adapter.throttled_until().is_some());
    // The connection is kept: signing in again would not be patient.
    assert_eq!(srv.accepted(), 1);
    // Once the server had its rest the rounds go on, also inside a running wait.
    tokio::select! {
        r = adapter.wait_for_change(LONG) => panic!("nothing changed: {r:?}"),
        () = counted(&srv, "NOOP", 3) => {}
    }
}

#[tokio::test]
async fn a_throttling_answer_while_the_idle_connection_opens_ends_the_short_rounds_too() {
    let cert = test_cert(&[HOST]);
    let script = quiet_script();
    script.once.lock().unwrap().push((
        "EXAMINE".to_owned(),
        String::new(),
        "NO [THROTTLED] slow down".to_owned(),
    ));
    let srv = start(script, &cert).await;
    let adapter = idle_adapter(&srv, &cert, LONG);
    adapter.watch_closely(true);
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(false));
    assert!(adapter.throttled_until().is_some());
    // The next wait opens the connection, the one after it only listens.
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(true));
    assert_eq!(adapter.wait_for_change(ROUND * 4).await, Ok(false));
    assert_eq!((count(&srv, "IDLE"), count(&srv, "NOOP")), (1, 0));
}

#[tokio::test]
async fn a_throttled_command_ends_the_short_rounds_too() {
    let cert = test_cert(&[HOST]);
    let script = quiet_script();
    script.once.lock().unwrap().push((
        "LIST".to_owned(),
        String::new(),
        "NO [THROTTLED] slow down".to_owned(),
    ));
    let srv = start(script, &cert).await;
    let adapter = waiting_adapter(&srv, &cert, LONG).await;
    adapter.watch_closely(true);
    let refused = adapter.list_folders(&account_ref()).await.unwrap_err();
    assert_eq!(refused.kind(), ProviderErrorKind::RateLimited);
    assert_eq!(adapter.wait_for_change(ROUND * 4).await, Ok(false));
    assert_eq!(count(&srv, "NOOP"), 0);
}

#[tokio::test]
async fn a_lost_connection_ends_the_wait_soon_but_not_again_and_again() {
    let cert = test_cert(&[HOST]);
    let mut script = quiet_script();
    script.idle = vec![IdleMode::Drop];
    let srv = start(script, &cert).await;
    let mut config = idle_config(&srv, &cert, LONG);
    config.after_loss = ROUND;
    let adapter = ImapAdapter::new(
        account_ref(),
        Arc::new(loopback_guard()),
        config,
        AdapterLogin,
    );
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(true), "opened");
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(LONG).await, Ok(false));
    let took = started.elapsed();
    assert!(took >= ROUND && took < LONG / 4, "{took:?}");

    // A server that drops every IDLE is not asked more often than before.
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(true), "opened");
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(ROUND * 10).await, Ok(false));
    assert!(
        started.elapsed() >= ROUND * 10,
        "the second loss waits its time"
    );
}

#[tokio::test]
async fn a_server_that_went_silent_is_noticed_and_both_connections_are_given_up() {
    let cert = test_cert(&[HOST]);
    // The connection stays open and nothing answers any more: a cut network.
    let mut script = quiet_script();
    script.idle = vec![IdleMode::Mute];
    let srv = start(script, &cert).await;
    let mut config = idle_config(&srv, &cert, LONG);
    config.after_loss = ROUND;
    config.answer_within = ROUND * 3;
    let adapter = ImapAdapter::new(
        account_ref(),
        Arc::new(loopback_guard()),
        config,
        AdapterLogin,
    );
    adapter.list_folders(&account_ref()).await.expect("list");
    assert_eq!(adapter.wait_for_change(ROUND).await, Ok(true), "opened");
    assert_eq!(srv.accepted(), 2);
    adapter.watch_closely(true);
    let started = std::time::Instant::now();
    assert_eq!(adapter.wait_for_change(LONG).await, Ok(false));
    assert!(started.elapsed() < LONG / 4, "{:?}", started.elapsed());
    // The command connection is as old as the silent one: the next call asks on a new one.
    adapter.list_folders(&account_ref()).await.expect("list");
    assert_eq!(srv.accepted(), 3);
}

#[tokio::test]
async fn the_delta_after_a_find_serves_inbox_before_the_other_folders() {
    let cert = test_cert(&[HOST]);
    let script = quiet_script();
    let once = script.once.clone();
    let live = script.folder.as_ref().unwrap().live.clone();
    let srv = start(script, &cert).await;
    let adapter = waiting_adapter(&srv, &cert, LONG).await;
    let me = account_ref();
    adapter.list_folders(&me).await.expect("list");
    // INBOX has the higher folder id: its place must not depend on that.
    let archive = "01900000-0000-7000-8000-0000000000e0".parse().unwrap();
    adapter.use_folder_map([("Archive", archive), ("INBOX", folder())]);
    let snapshot = adapter.bootstrap(&me, None).await.expect("snapshot");
    let first = snapshot.delta_cursor.expect("one page");

    live.lock().unwrap().arrived.push(3);
    let news = ("NOOP".into(), "* 3 EXISTS\r\n".into(), "OK NOOP".into());
    once.lock().unwrap().push(news);
    adapter.watch_closely(true);
    assert_eq!(adapter.wait_for_change(LONG).await, Ok(true));

    let folders = |changes: &[RemoteChange]| -> Vec<FolderId> {
        let at = changes.iter().map(|c| match c {
            RemoteChange::Upsert(m) => m.locations[0],
            RemoteChange::Vanished(k) => panic!("{k:?} is still there"),
        });
        at.collect()
    };
    let page = adapter.changes(&me, first.clone()).await.expect("INBOX");
    assert_eq!(folders(&page.changes), [folder()]);
    assert!(page.more, "the other folders were not read yet");
    let rest = adapter.changes(&me, page.cursor).await.expect("the rest");
    assert_eq!(folders(&rest.changes), [archive]);
    assert!(!rest.more);
    // A later delta is one page again, and an old cursor is refused as ever.
    let last = adapter.changes(&me, rest.cursor).await.expect("nothing");
    assert!(last.changes.is_empty() && !last.more);
    let stale = adapter.changes(&me, first).await.unwrap_err();
    assert_eq!(stale.kind(), ProviderErrorKind::CursorInvalid);
}
