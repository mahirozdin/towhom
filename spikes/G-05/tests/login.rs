// SPDX-License-Identifier: AGPL-3.0-only
//! P2.01 acceptance: the pinned Rust toolchain talks to the local Stalwart reference server
//! (spikes/G-05/compose.yaml) and logs in over IMAP and JMAP with the synthetic spike account.
//! Negative cases prove the login is real: a wrong password is refused on both protocols.
//! Run through `npm --prefix spikes/G-05 test` (starts and provisions Stalwart when it is not up).

use towhom_spike_g05::{Config, ImapSession, JmapClient, JmapError};

fn cfg() -> Config {
    Config::from_env()
}

#[test]
fn imap_login_select_inbox_and_logout() {
    let cfg = cfg();
    let mut imap = ImapSession::connect(&cfg.imap_addr).expect("connect to Stalwart IMAP");
    assert!(
        imap.greeting().starts_with("* OK"),
        "greeting: {}",
        imap.greeting()
    );

    let caps = imap.capability().expect("CAPABILITY");
    assert!(
        caps.iter().any(|c| c == "IMAP4rev1" || c == "IMAP4rev2"),
        "caps: {caps:?}"
    );

    imap.login(&cfg.user, &cfg.password)
        .expect("LOGIN accepted");
    let inbox = imap.select("INBOX").expect("SELECT INBOX");
    assert!(
        inbox.uid_validity > 0,
        "UIDVALIDITY must be a non-zero u32: {inbox:?}"
    );
    assert!(inbox.uid_next >= 1, "UIDNEXT: {inbox:?}");
    imap.logout().expect("LOGOUT");
}

#[test]
fn imap_wrong_password_is_refused() {
    let cfg = cfg();
    let mut imap = ImapSession::connect(&cfg.imap_addr).expect("connect to Stalwart IMAP");
    let err = imap
        .login(&cfg.user, "definitely-not-the-password")
        .expect_err("LOGIN with a wrong password must fail");
    assert!(err.contains("NO"), "expected a tagged NO, got: {err}");
}

#[test]
fn imap_quoting_survives_special_characters() {
    // A password with a quote and a backslash must be sent as a valid quoted string; the server
    // answers NO (wrong credentials), not BAD (syntax error).
    let cfg = cfg();
    let mut imap = ImapSession::connect(&cfg.imap_addr).expect("connect to Stalwart IMAP");
    let err = imap
        .login(&cfg.user, "q\"uo\\te ğüş")
        .expect_err("LOGIN must fail");
    assert!(err.contains(" NO"), "expected NO, not BAD: {err}");
}

#[test]
fn jmap_session_and_inbox_via_mailbox_get() {
    let cfg = cfg();
    let client = JmapClient::new(&cfg.jmap_url, &cfg.user, &cfg.password);
    let session = client.session().expect("JMAP session");
    assert!(
        session
            .capabilities
            .iter()
            .any(|c| c == "urn:ietf:params:jmap:mail"),
        "capabilities: {:?}",
        session.capabilities
    );
    assert!(!session.mail_account_id.is_empty(), "primary mail account");
    assert!(
        session.api_url.starts_with("http://") || session.api_url.starts_with("https://"),
        "apiUrl resolved to an absolute URL: {}",
        session.api_url
    );

    let mailboxes = client.mailboxes(&session).expect("Mailbox/get");
    assert!(
        mailboxes.iter().any(|m| m.role.as_deref() == Some("inbox")),
        "an inbox role exists: {mailboxes:?}"
    );
}

#[test]
fn jmap_wrong_password_is_refused() {
    let cfg = cfg();
    let client = JmapClient::new(&cfg.jmap_url, &cfg.user, "definitely-not-the-password");
    match client.session() {
        Err(JmapError::Status(401)) => {}
        other => panic!("expected HTTP 401, got {other:?}"),
    }
}
