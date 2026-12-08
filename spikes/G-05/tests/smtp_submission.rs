// SPDX-License-Identifier: AGPL-3.0-only
//! P2.02 acceptance (SMTP half): submission failure classification for the send state machine (ADR-0006).
//! A lost reply after `DATA` must surface as `ambiguous_submission` and be reconciled by Message-ID, never
//! blind-retried. A fault proxy in front of Stalwart's submission port drops the final reply (server queued
//! the message) or cuts the connection before the end-of-data marker (server did not); the client cannot
//! tell the two apart, the reconcile step can. All mail is synthetic and goes to the spike account itself.
//! Stalwart's default inbound throttle (5 connections per second per IP, also on the submission port) closes
//! excess connections without a reply, so these tests run one at a time and space their connections.
//! Run through `npm --prefix spikes/G-05 test`.

use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use towhom_spike_g05::{Config, Fault, FaultProxy, ImapSession, SubmitError, smtp_submit};

fn unique(label: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("g05-{label}-{nanos}")
}

/// A synthetic message with a stable Message-ID (set by the client before submission, as the product does).
fn message(local: &str) -> (String, Vec<u8>) {
    let id = format!("<{local}@towhom.test>");
    let raw = format!(
        "From: Alice <alice@towhom.test>\r\nTo: Alice <alice@towhom.test>\r\nSubject: G-05 submission probe\r\n\
         Message-ID: {id}\r\nDate: Tue, 08 Dec 2026 06:00:00 +0000\r\nMIME-Version: 1.0\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic probe.\r\n.a line that needs dot-stuffing\r\n"
    );
    (id, raw.into_bytes())
}

static SERIAL: Mutex<()> = Mutex::new(());

/// One SMTP test at a time (a failed test must not block the others, hence the poison recovery).
fn serial() -> MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(|e| e.into_inner())
}

fn submit(addr: &str, raw: &[u8]) -> Result<String, SubmitError> {
    let cfg = Config::from_env();
    // Stay under the 5 connections/s throttle.
    std::thread::sleep(Duration::from_millis(250));
    smtp_submit(addr, &cfg.user, &cfg.password, &cfg.user, &[&cfg.user], raw)
}

/// How many INBOX messages carry `id`, polled until `want` is seen or `timeout` passes (delivery is async).
/// The spike reconciles on the recipient side because the recipient is the spike account itself; the
/// product reconciles against Sent (ADR-0006), which Stalwart does not fill for SMTP submissions.
fn inbox_count(id: &str, want: usize, timeout: Duration) -> usize {
    mailbox_count("INBOX", id, want, timeout)
}

fn mailbox_count(mailbox: &str, id: &str, want: usize, timeout: Duration) -> usize {
    let cfg = Config::from_env();
    let mut imap = ImapSession::connect(&cfg.imap_addr).expect("connect IMAP");
    imap.login(&cfg.user, &cfg.password).expect("LOGIN");
    let deadline = Instant::now() + timeout;
    loop {
        imap.select(mailbox).expect("SELECT");
        let n = imap
            .uids_with_message_id(id)
            .expect("Message-ID scan")
            .len();
        if n >= want || Instant::now() >= deadline {
            let _ = imap.logout();
            return n;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

const DELIVERY: Duration = Duration::from_secs(20);

#[test]
fn submission_is_accepted_and_delivered_once() {
    let _serial = serial();
    let cfg = Config::from_env();
    let (id, raw) = message(&unique("ok"));
    let reply = submit(&cfg.smtp_addr, &raw).expect("final 250");
    eprintln!("G05 smtp ok: {reply}");
    assert_eq!(inbox_count(&id, 1, DELIVERY), 1, "delivered exactly once");
    // Stalwart v1.2.4 does not save SMTP submissions to Sent: the engine must APPEND to Sent exactly once
    // for such a provider, and an ambiguous submission cannot be reconciled against Sent there.
    assert_eq!(
        mailbox_count("Sent Items", &id, 0, Duration::ZERO),
        0,
        "no server-side copy in Sent"
    );
}

#[test]
fn wrong_password_is_a_definite_rejection() {
    let _serial = serial();
    let cfg = Config::from_env();
    // Through the fault proxy: a session that ends before DATA must not leave the proxy waiting on the server
    // (regression: the relay hung when the client left first).
    let proxy = FaultProxy::start(&cfg.smtp_addr, Fault::DropFinalReply).expect("proxy");
    let (_, raw) = message(&unique("badauth"));
    std::thread::sleep(Duration::from_millis(250));
    let outcome = smtp_submit(
        &proxy.addr,
        &cfg.user,
        "definitely-not-the-password",
        &cfg.user,
        &[&cfg.user],
        &raw,
    );
    match outcome {
        Err(SubmitError::Rejected { code, .. }) => {
            assert_eq!(code / 100, 5, "permanent AUTH failure: {code}")
        }
        other => panic!("expected Rejected, got {other:?}"),
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || tx.send(proxy.finish()).ok());
    let swallowed = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("proxy ends when the client leaves before DATA");
    assert!(swallowed.is_empty(), "fault never fired: {swallowed:?}");
}

#[test]
fn unreachable_server_is_not_sent() {
    let _serial = serial();
    // Bind and drop a listener to get a local port with nothing behind it.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let (_, raw) = message(&unique("down"));
    let cfg = Config::from_env();
    match smtp_submit(
        &format!("127.0.0.1:{port}"),
        &cfg.user,
        &cfg.password,
        &cfg.user,
        &[&cfg.user],
        &raw,
    ) {
        Err(SubmitError::NotSent(_)) => {}
        other => panic!("expected NotSent, got {other:?}"),
    }
}

#[test]
fn lost_final_reply_is_ambiguous_and_the_server_did_deliver() {
    let _serial = serial();
    let cfg = Config::from_env();
    let proxy = FaultProxy::start(&cfg.smtp_addr, Fault::DropFinalReply).expect("proxy");
    let (id, raw) = message(&unique("lostreply"));
    let outcome = submit(&proxy.addr, &raw);
    let swallowed = String::from_utf8_lossy(&proxy.finish()).into_owned();
    eprintln!("G05 smtp lost reply: client={outcome:?} server-said={swallowed:?}");
    assert!(
        matches!(outcome, Err(SubmitError::Ambiguous(_))),
        "no final reply after end-of-data must be Ambiguous, got {outcome:?}"
    );
    assert!(
        swallowed.starts_with("250"),
        "the server accepted the message the client never heard about: {swallowed:?}"
    );
    // Reconcile by Message-ID: the message exists, so the send is done. A blind retry would duplicate it.
    assert_eq!(
        inbox_count(&id, 1, DELIVERY),
        1,
        "reconcile finds exactly one copy"
    );
}

#[test]
fn cut_before_end_of_data_is_ambiguous_and_reconcile_allows_one_resend() {
    let _serial = serial();
    let cfg = Config::from_env();
    let proxy = FaultProxy::start(&cfg.smtp_addr, Fault::CutBeforeEndOfData).expect("proxy");
    let (id, raw) = message(&unique("cut"));
    let outcome = submit(&proxy.addr, &raw);
    proxy.finish();
    // The client wrote the marker and got no reply: from its side this is indistinguishable from a lost reply.
    assert!(
        matches!(outcome, Err(SubmitError::Ambiguous(_))),
        "got {outcome:?}"
    );

    // Barrier: a later control message on a clean connection is delivered first, so absence is meaningful.
    let (control_id, control) = message(&unique("control"));
    submit(&cfg.smtp_addr, &control).expect("control submission");
    assert_eq!(
        inbox_count(&control_id, 1, DELIVERY),
        1,
        "control delivered"
    );
    assert_eq!(
        inbox_count(&id, 0, Duration::ZERO),
        0,
        "the cut transaction was not delivered"
    );

    // Reconciled as not sent → exactly one resend with the same Message-ID.
    submit(&cfg.smtp_addr, &raw).expect("resend");
    assert_eq!(
        inbox_count(&id, 1, DELIVERY),
        1,
        "one copy after the single resend"
    );
}
