// SPDX-License-Identifier: AGPL-3.0-only
//! P20 judge repro (r2): what a move without `MOVE` must still do after the look into the destination.

mod support;

use std::num::NonZeroU32;

use provider_imap::{Credentials, ImapServer, ImapSession, Limits, MailboxName, Security};
use support::{Script, Server, ServerTls, loopback_guard, start, test_cert};

const HOST: &str = "imap.example.test";
const OPENED: &str = "* 9 EXISTS\r\n* OK [UIDVALIDITY 77] ok\r\n* OK [UIDNEXT 20] next\r\n";

fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap()
}

fn script(size: u64) -> Script {
    Script::new(ServerTls::Implicit, "IMAP4rev1 UIDPLUS")
        .reply("SELECT", OPENED, "OK [READ-WRITE] SELECT completed")
        .reply("EXAMINE", OPENED, "OK [READ-ONLY] EXAMINE completed")
        .reply("UID STORE", "", "OK STORE completed")
        .reply("UID EXPUNGE", "", "OK EXPUNGE completed")
        .reply(
            "UID FETCH 3 (UID RFC822.SIZE)",
            &format!("* 1 FETCH (UID 3 RFC822.SIZE {size})\r\n"),
            "OK FETCH completed",
        )
        .reply("UID COPY 3 ", "", "OK [COPYUID 77 3 41] COPY completed")
}

async fn open(script: Script) -> (Server, ImapSession) {
    let cert = test_cert(&[HOST]);
    let srv = start(script, &cert).await;
    let server = ImapServer {
        host: HOST.into(),
        port: srv.port,
        security: Security::ImplicitTls,
    };
    let mut s = ImapSession::connect(&loopback_guard(), &server, &cert.trust(), Limits::default())
        .await
        .expect("connect");
    s.login(&Credentials::password(
        "alice@example.test",
        "correct horse",
    ))
    .await
    .expect("login");
    s.select(&MailboxName::new("INBOX")).await.expect("select");
    (srv, s)
}

fn count(srv: &Server, verb: &str) -> usize {
    let all = srv.commands();
    all.iter().filter(|(_, l)| l.contains(verb)).count()
}

/// P20-R2-1: Archive already holds a separate, read message (40) with the same bytes. The first move of the starred,
/// unread message 3 must still copy it: otherwise its record and its flags are gone with the source.
#[tokio::test]
async fn a_first_move_copies_although_the_destination_has_an_equal_message() {
    let raw = "x".repeat(300);
    let whole = |uid: u32, flags: &str| {
        format!("* 1 FETCH (UID {uid} FLAGS ({flags}) BODY[] {{300}}\r\n{raw})\r\n")
    };
    let s = script(300)
        .reply("UID SEARCH (UNDELETED", "* SEARCH 40\r\n", "OK done")
        .reply(
            "UID FETCH 3 (UID FLAGS BODY.PEEK[])",
            &whole(3, "\\Flagged"),
            "OK done",
        )
        .reply(
            "UID FETCH 40 (UID FLAGS BODY.PEEK[])",
            &whole(40, "\\Seen"),
            "OK done",
        );
    let (srv, mut s) = open(s).await;
    let out = s
        .move_messages(nz(77), &[nz(3)], &MailboxName::new("Archive"))
        .await
        .expect("move");
    assert_eq!(count(&srv, "UID EXPUNGE 3"), 1);
    assert_eq!(
        count(&srv, "UID COPY 3 "),
        1,
        "source removed without a copy"
    );
    assert_eq!(out.mapping, [(nz(3), nz(41))]);
}

/// P20-R2-3: the user may insert into the shared folder (ACL `i`) but not read it (no `r`): `EXAMINE` is refused with
/// `[NOPERM]`, `UID COPY` is accepted (RFC 4314 section 4).
#[tokio::test]
async fn a_move_into_a_folder_that_takes_mail_but_cannot_be_read_still_works() {
    let s = script(300).reply("EXAMINE \"Shared\"", "", "NO [NOPERM] Permission denied");
    let (srv, mut s) = open(s).await;
    let out = s
        .move_messages(nz(77), &[nz(3)], &MailboxName::new("Shared"))
        .await;
    assert_eq!(out.map(|o| o.mapping), Ok(vec![(nz(3), nz(41))]));
    assert_eq!(count(&srv, "UID COPY 3 "), 1);
}
