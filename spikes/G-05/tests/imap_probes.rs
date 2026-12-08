// SPDX-License-Identifier: AGPL-3.0-only
//! P2.02 acceptance (IMAP half): the provider-engine behaviours ADR-0006 depends on, probed against the
//! Stalwart reference server — UIDVALIDITY on mailbox re-creation, QRESYNC resync after flag changes and
//! expunges (and its fallback when UIDVALIDITY changed), IDLE push, UID MOVE with COPYUID, APPEND with
//! APPENDUID. Every test works in its own uniquely named mailboxes with synthetic messages (I-15), so the
//! tests run in parallel and against a server that is kept running between runs.
//! Run through `npm --prefix spikes/G-05 test`.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use towhom_spike_g05::{Config, ImapSession, code_tokens, sequence_set};

fn unique(label: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("g05-{label}-{nanos}")
}

fn session() -> ImapSession {
    let cfg = Config::from_env();
    let mut imap = ImapSession::connect(&cfg.imap_addr).expect("connect to Stalwart IMAP");
    imap.login(&cfg.user, &cfg.password).expect("LOGIN");
    imap
}

/// A synthetic RFC 5322 message (CRLF line ends, ASCII headers, UTF-8 8bit body).
fn message(id: &str, subject: &str, body: &str) -> Vec<u8> {
    format!(
        "From: Alice <alice@towhom.test>\r\nTo: Alice <alice@towhom.test>\r\nSubject: {subject}\r\n\
         Message-ID: <{id}@towhom.test>\r\nDate: Tue, 08 Dec 2026 06:00:00 +0000\r\nMIME-Version: 1.0\r\n\
         Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n{body}\r\n"
    )
    .into_bytes()
}

/// UIDs mentioned in `* VANISHED [(EARLIER)] <set>` lines.
fn vanished(lines: &[String]) -> Vec<u32> {
    lines
        .iter()
        .filter_map(|l| l.strip_prefix("* VANISHED "))
        .flat_map(|rest| {
            let set = rest.strip_prefix("(EARLIER) ").unwrap_or(rest);
            sequence_set(set.trim())
        })
        .collect()
}

/// `(uid, line)` for every untagged FETCH line that carries a UID.
fn fetched(lines: &[String]) -> Vec<(u32, String)> {
    lines
        .iter()
        .filter(|l| l.starts_with("* ") && l.contains(" FETCH ("))
        .filter_map(|l| {
            let at = l.find("UID ")? + 4;
            let uid = l[at..]
                .split(|c: char| !c.is_ascii_digit())
                .next()?
                .parse()
                .ok()?;
            Some((uid, l.clone()))
        })
        .collect()
}

#[test]
fn capabilities_cover_the_probe_set() {
    let mut imap = session();
    let caps = imap.capability().expect("CAPABILITY");
    for want in ["CONDSTORE", "QRESYNC", "IDLE", "MOVE", "UIDPLUS", "ENABLE"] {
        assert!(caps.iter().any(|c| c == want), "missing {want}: {caps:?}");
    }
    imap.logout().unwrap();
}

#[test]
fn append_returns_appenduid_and_round_trips_the_message() {
    let mut imap = session();
    let mbox = unique("append");
    imap.create(&mbox).expect("CREATE");
    let msg = message(
        &unique("draft"),
        "=?utf-8?B?VMO8cmvDp2UgdGFzbGFr?=",
        "Gövde: ğüşıöç — line two\r\n.leading dot is fine in IMAP",
    );
    let (uv, uid) = imap
        .append(&mbox, "\\Draft \\Seen", &msg)
        .expect("APPEND with APPENDUID");
    let sel = imap.select(&mbox).expect("SELECT");
    assert_eq!(sel.uid_validity, uv, "APPENDUID UIDVALIDITY matches SELECT");
    assert_eq!(sel.exists, 1);
    assert!(sel.uid_next > uid, "UIDNEXT {} > {uid}", sel.uid_next);

    let resp = imap
        .run(&format!("UID FETCH {uid} (FLAGS RFC822.SIZE BODY.PEEK[])"))
        .expect("UID FETCH");
    let line = &fetched(&resp.untagged)
        .into_iter()
        .find(|(u, _)| *u == uid)
        .expect("FETCH for the appended UID")
        .1;
    assert!(line.contains("\\Draft"), "flags kept: {line}");
    assert!(
        line.contains(&format!("RFC822.SIZE {}", msg.len())),
        "size {} preserved byte for byte: {line}",
        msg.len()
    );
    let body = String::from_utf8(msg.clone()).unwrap();
    assert!(
        line.contains(&body),
        "BODY[] literal equals the appended bytes"
    );

    imap.run("UNSELECT").expect("UNSELECT");
    imap.delete(&mbox).expect("DELETE");
    imap.logout().unwrap();
}

#[test]
fn uidvalidity_is_stable_and_changes_when_a_mailbox_is_recreated() {
    let mut imap = session();
    let mbox = unique("uidvalidity");
    imap.create(&mbox).expect("CREATE");
    let (uv1, uid1) = imap
        .append(&mbox, "", &message(&unique("uv"), "uv probe", "one"))
        .expect("APPEND");
    let first = imap.select(&mbox).expect("SELECT");
    let again = imap.select(&mbox).expect("re-SELECT");
    assert_eq!(first.uid_validity, uv1);
    assert_eq!(
        again.uid_validity, uv1,
        "UIDVALIDITY is stable while the mailbox lives"
    );
    imap.run("UNSELECT").expect("UNSELECT");

    imap.delete(&mbox).expect("DELETE");
    imap.create(&mbox).expect("re-CREATE same name");
    let (uv2, uid2) = imap
        .append(&mbox, "", &message(&unique("uv"), "uv probe", "two"))
        .expect("APPEND after re-create");
    let recreated = imap.select(&mbox).expect("SELECT re-created");
    eprintln!("G05 uidvalidity: before={uv1}/uid {uid1} after-recreate={uv2}/uid {uid2}");
    assert_eq!(recreated.uid_validity, uv2);
    // RFC 9051 §2.3.1.1: a re-created mailbox must not reuse (UIDVALIDITY, UID) pairs. The canonical key
    // (account, mailbox, uidvalidity, uid) therefore distinguishes old and new messages (ADR-0006).
    assert_ne!(
        uv2, uv1,
        "re-created mailbox gets a new UIDVALIDITY (old {uv1}, new {uv2})"
    );
    imap.run("UNSELECT").expect("UNSELECT");
    imap.delete(&mbox).expect("DELETE");
    imap.logout().unwrap();
}

#[test]
fn qresync_reports_only_changes_since_the_known_modseq() {
    let mut a = session();
    let enabled = a.enable("QRESYNC").expect("ENABLE QRESYNC");
    assert!(
        enabled.iter().any(|c| c == "QRESYNC"),
        "enabled: {enabled:?}"
    );
    let mbox = unique("qresync");
    a.create(&mbox).expect("CREATE");
    let mut uids = Vec::new();
    for n in 1..=3 {
        let (_, uid) = a
            .append(
                &mbox,
                "",
                &message(&unique("q"), &format!("q{n}"), "qresync"),
            )
            .expect("APPEND");
        uids.push(uid);
    }
    let base = a.select(&mbox).expect("SELECT");
    assert!(
        base.highest_modseq > 0,
        "HIGHESTMODSEQ advertised: {base:?}"
    );
    let (seen_uid, gone_uid, untouched_uid) = (uids[0], uids[1], uids[2]);

    // Changes after the client's checkpoint: one flag change, one expunge.
    a.run(&format!("UID STORE {seen_uid} +FLAGS.SILENT (\\Seen)"))
        .expect("STORE \\Seen");
    a.run(&format!("UID STORE {gone_uid} +FLAGS.SILENT (\\Deleted)"))
        .expect("STORE \\Deleted");
    a.run(&format!("UID EXPUNGE {gone_uid}"))
        .expect("UID EXPUNGE (UIDPLUS)");
    a.logout().unwrap();

    // A reconnecting client resyncs from (uidvalidity, modseq) in one round trip.
    let mut b = session();
    b.enable("QRESYNC").expect("ENABLE QRESYNC");
    let sync = b
        .select_qresync(&mbox, base.uid_validity, base.highest_modseq)
        .expect("SELECT (QRESYNC …)");
    eprintln!("G05 qresync untagged: {:?}", sync.untagged);
    assert_eq!(sync.uid_validity, base.uid_validity);
    assert!(sync.highest_modseq > base.highest_modseq, "{sync:?}");
    assert_eq!(
        vanished(&sync.untagged),
        vec![gone_uid],
        "VANISHED (EARLIER) names exactly the expunged UID"
    );
    let changed = fetched(&sync.untagged);
    let seen_line = changed
        .iter()
        .find(|(u, _)| *u == seen_uid)
        .map(|(_, l)| l.as_str())
        .unwrap_or_else(|| panic!("FETCH for the flag change: {changed:?}"));
    assert!(
        seen_line.contains("\\Seen") && seen_line.contains("MODSEQ"),
        "{seen_line}"
    );
    assert!(
        !changed.iter().any(|(u, _)| *u == untouched_uid),
        "unchanged message is not resent: {changed:?}"
    );
    b.run("UNSELECT").expect("UNSELECT");

    // Stale checkpoint (UIDVALIDITY no longer matches): the server ignores the QRESYNC data, so the
    // engine must fall back to a full re-map of the folder (ADR-0006).
    let stale = b
        .select_qresync(
            &mbox,
            base.uid_validity.wrapping_add(1),
            base.highest_modseq,
        )
        .expect("SELECT with a stale UIDVALIDITY");
    assert!(
        vanished(&stale.untagged).is_empty() && fetched(&stale.untagged).is_empty(),
        "no incremental data for a stale UIDVALIDITY: {:?}",
        stale.untagged
    );
    b.run("UNSELECT").expect("UNSELECT");
    b.delete(&mbox).expect("DELETE");
    b.logout().unwrap();
}

#[test]
fn idle_pushes_a_new_message_to_a_waiting_session() {
    let mbox = unique("idle");
    let mut setup = session();
    setup.create(&mbox).expect("CREATE");

    let mut watcher = session();
    let before = watcher.select(&mbox).expect("SELECT");
    let tag = watcher.idle_start().expect("IDLE continuation");

    let started = Instant::now();
    setup
        .append(&mbox, "", &message(&unique("idle"), "idle probe", "push"))
        .expect("APPEND from a second session");
    let want = format!("* {} EXISTS", before.exists + 1);
    let lines = watcher
        .idle_wait(Duration::from_secs(10), |l| l == want)
        .expect("EXISTS while idling");
    eprintln!("G05 idle: {want} after {:?} ({lines:?})", started.elapsed());
    watcher.idle_done(&tag).expect("DONE → tagged OK");
    watcher.logout().unwrap();

    setup.delete(&mbox).expect("DELETE");
    setup.logout().unwrap();
}

#[test]
fn uid_move_reports_copyuid_and_removes_the_source() {
    let mut imap = session();
    let src = unique("move-src");
    let dst = unique("move-dst");
    imap.create(&src).expect("CREATE src");
    imap.create(&dst).expect("CREATE dst");
    let id = unique("move");
    let (_, uid) = imap
        .append(&src, "\\Flagged", &message(&id, "move probe", "move me"))
        .expect("APPEND");
    imap.select(&src).expect("SELECT src");

    let resp = imap
        .run(&format!("UID MOVE {uid} \"{dst}\""))
        .expect("UID MOVE");
    eprintln!("G05 move: {:?} / {}", resp.untagged, resp.tagged);
    let copyuid = resp
        .untagged
        .iter()
        .chain(std::iter::once(&resp.tagged))
        .find_map(|l| code_tokens(l, "COPYUID"))
        .expect("COPYUID response code (RFC 6851 §4.3 with UIDPLUS)");
    let [dst_uv, from, to] = copyuid.as_slice() else {
        panic!("COPYUID shape: {copyuid:?}")
    };
    assert_eq!(sequence_set(from), vec![uid], "source UID set");
    assert!(
        resp.untagged
            .iter()
            .any(|l| l == "* 1 EXPUNGE" || l.starts_with("* VANISHED")),
        "source expunge reported: {:?}",
        resp.untagged
    );
    let src_after = imap.select(&src).expect("re-SELECT src");
    assert_eq!(src_after.exists, 0, "source is empty after MOVE");

    let dst_sel = imap.select(&dst).expect("SELECT dst");
    assert_eq!(dst_sel.uid_validity.to_string(), *dst_uv);
    let new_uid = sequence_set(to)[0];
    let found = imap
        .uids_with_message_id(&format!("<{id}@towhom.test>"))
        .expect("Message-ID scan");
    assert_eq!(
        found,
        vec![new_uid],
        "the moved message is at the COPYUID destination UID"
    );
    let f = imap
        .run(&format!("UID FETCH {new_uid} (FLAGS)"))
        .expect("FETCH");
    assert!(
        f.untagged.iter().any(|l| l.contains("\\Flagged")),
        "flags move with the message: {:?}",
        f.untagged
    );
    imap.run("UNSELECT").expect("UNSELECT");
    imap.delete(&src).expect("DELETE src");
    imap.delete(&dst).expect("DELETE dst");
    imap.logout().unwrap();
}

#[test]
fn stalwart_header_search_misses_message_id_so_reconcile_scans_headers() {
    // Observed on the pinned Stalwart v1.2.4: `UID SEARCH HEADER Message-ID …` returns no match even for the
    // exact value (also after 40 s), while `HEADER From` works once the index has caught up. Reconciliation by Message-ID (ADR-0006) therefore cannot rely
    // on server-side SEARCH; the engine needs a header-fetch fallback. If this assertion starts failing
    // after an image bump, the quirk is fixed: update the G-05 report and this test.
    let mut imap = session();
    let mbox = unique("msgid");
    imap.create(&mbox).expect("CREATE");
    let local = unique("msgid");
    let id = format!("<{local}@towhom.test>");
    let (_, noise) = imap
        .append(&mbox, "", &message(&unique("other"), "other", "noise"))
        .expect("APPEND noise");
    let (_, uid) = imap
        .append(&mbox, "", &message(&local, "find me", "x"))
        .expect("APPEND");
    imap.select(&mbox).expect("SELECT");

    // The search index is updated asynchronously: under load (cold start, parallel tests) a fresh APPEND can
    // be missing from SEARCH for a moment. Wait until HEADER From sees both messages, so an empty Message-ID
    // result below is the quirk, not index lag.
    let started = Instant::now();
    let by_from = loop {
        let found = imap
            .uid_search("HEADER From \"alice@towhom.test\"")
            .expect("SEARCH From");
        if found.len() == 2 || started.elapsed() > Duration::from_secs(20) {
            break found;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    eprintln!(
        "G05 msgid: HEADER From indexed after {:?}",
        started.elapsed()
    );
    assert_eq!(by_from, vec![noise, uid], "HEADER search works for From");
    let by_search = imap
        .uid_search(&format!("HEADER Message-ID \"{id}\""))
        .expect("SEARCH Message-ID");
    eprintln!("G05 msgid: SEARCH HEADER Message-ID → {by_search:?}");
    assert!(
        by_search.is_empty(),
        "Stalwart v1.2.4 quirk changed: {by_search:?}"
    );
    assert_eq!(
        imap.uids_with_message_id(&id).expect("scan"),
        vec![uid],
        "header scan finds exactly the message"
    );
    imap.run("UNSELECT").expect("UNSELECT");
    imap.delete(&mbox).expect("DELETE");
    imap.logout().unwrap();
}
