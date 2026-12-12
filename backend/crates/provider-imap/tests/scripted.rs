// SPDX-License-Identifier: AGPL-3.0-only
//! P7.05 acceptance against scripted IMAP servers (blueprint §7.5; `.claude/rules/sync-send.md`):
//!
//! * TLS only: implicit TLS and STARTTLS work; a server without STARTTLS, one that refuses it, one that
//!   injects bytes after its `OK`, a plaintext `PREAUTH`, a plaintext server on an implicit-TLS port, an
//!   untrusted or mismatched certificate — each is refused and no credential ever crosses plaintext.
//! * Every host goes through the SSRF guard: a loopback target under the official-cloud policy is refused
//!   before a socket opens.
//! * Legacy IMAP4rev1: plain `LIST` (no RETURN option), mUTF-7 names, NIL delimiter, `\Noselect`,
//!   capability model without delta/push/move; keys from `UID FETCH`, never sequence numbers; the `n:*` rule.
//! * Gmail: `X-GM-EXT-1`, special-use LIST, keys carry `X-GM-MSGID`, label model.
//! * Failure mapping: authentication, admin-disabled, throttling, missing UIDVALIDITY, UID 0, oversized
//!   responses.

mod support;

use std::num::NonZeroU32;

use domain::capability::{ArchiveSemantics, DeltaSupport, MailboxModel, PushSupport};
use domain::id::{FolderId, MailboxAccountId};
use egress::{AddressClass, EgressError, EgressGuard, EgressPolicy};
use provider_core::ProviderErrorKind;
use provider_imap::{
    Credentials, ImapError, ImapServer, ImapSession, Limits, MailboxName, Security, SpecialUse,
    TlsTrust, UidRange,
};
use support::{Script, ServerTls, loopback_guard, plain_b64, start, test_cert};

const HOST: &str = "imap.example.test";

fn account() -> MailboxAccountId {
    "01900000-0000-7000-8000-0000000000a1".parse().unwrap()
}
fn folder() -> FolderId {
    "01900000-0000-7000-8000-0000000000f1".parse().unwrap()
}
fn creds() -> Credentials {
    Credentials::password("alice@example.test", "correct horse")
}
fn server(port: u16, security: Security) -> ImapServer {
    ImapServer {
        host: HOST.into(),
        port,
        security,
    }
}
fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap()
}

/// Every command line that reached the server before TLS.
fn plaintext_commands(cmds: &[(bool, String)]) -> Vec<String> {
    cmds.iter()
        .filter(|(tls, _)| !tls)
        .map(|(_, l)| l.clone())
        .collect()
}

fn assert_no_credentials_in_plaintext(cmds: &[(bool, String)]) {
    for line in plaintext_commands(cmds) {
        let up = line.to_ascii_uppercase();
        assert!(
            !up.contains("LOGIN")
                && !up.contains("AUTHENTICATE")
                && !line.contains("correct horse"),
            "credential-bearing command in plaintext: {line}"
        );
    }
}

const LEGACY_LIST: &str = "* LIST (\\HasChildren) \".\" INBOX\r\n\
* LIST (\\HasNoChildren) \".\" \"INBOX.Entw&APw-rfe\"\r\n\
* LIST (\\HasNoChildren) \".\" \"INBOX.Gel&APY-schte\"\r\n\
* LIST (\\Noselect) NIL \"Public\"\r\n\
* LIST () \".\" {14}\r\nINBOX.Ar\"chive\r\n";

fn legacy_script(tls: ServerTls) -> Script {
    Script::new(tls, "IMAP4rev1")
        .reply("LIST", LEGACY_LIST, "OK LIST completed")
        .reply(
            "EXAMINE",
            "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* 3 EXISTS\r\n* 0 RECENT\r\n\
             * OK [UIDVALIDITY 1257610579] UIDs valid\r\n* OK [UIDNEXT 12] Predicted next UID\r\n",
            "OK [READ-ONLY] EXAMINE completed",
        )
        .reply(
            "UID FETCH 1:* (UID)",
            // Sequence numbers 1..3 must never become ids; the trailing FETCH without UID is an
            // unsolicited flag update.
            "* 1 FETCH (UID 4)\r\n* 2 FETCH (FLAGS (\\Seen) UID 9)\r\n* 3 FETCH (UID 11)\r\n\
             * 2 FETCH (FLAGS (\\Seen))\r\n",
            "OK UID FETCH completed",
        )
        .reply(
            "UID FETCH 12:* (UID)",
            // RFC 9051 §6.4.8: `12:*` with a highest UID of 11 still returns UID 11.
            "* 3 FETCH (UID 11)\r\n",
            "OK UID FETCH completed",
        )
}

#[tokio::test]
async fn legacy_imap4rev1_over_implicit_tls() {
    let cert = test_cert(&[HOST]);
    let srv = start(legacy_script(ServerTls::Implicit), &cert).await;
    let guard = loopback_guard();
    let mut s = ImapSession::connect(
        &guard,
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    assert_eq!(guard.resolver().asked.lock().unwrap().as_slice(), [HOST]);
    assert!(s.capabilities().is_imap4());
    assert!(!s.is_authenticated());
    s.login(&creds()).await.expect("login");

    let boxes = s.list_mailboxes().await.expect("list");
    let names: Vec<String> = boxes.iter().map(|b| b.display_name()).collect();
    assert_eq!(
        names,
        [
            "INBOX",
            "INBOX.Entwürfe",
            "INBOX.Gelöschte",
            "Public",
            "INBOX.Ar\"chive"
        ]
    );
    assert!(boxes.iter().all(|b| b.special_use().is_none()));
    assert_eq!(boxes[0].delimiter(), Some('.'));
    assert_eq!(boxes[3].delimiter(), None);
    assert!(!boxes[3].selectable());
    assert!(boxes[1].selectable());
    assert_eq!(boxes[1].name().as_bytes(), b"INBOX.Entw&APw-rfe");

    let caps = s.domain_capabilities(Some(&boxes));
    assert_eq!(caps.mailbox_model, MailboxModel::Folders);
    assert_eq!(caps.delta, DeltaSupport::None);
    assert_eq!(caps.push, PushSupport::None);
    assert!(!caps.atomic_move && !caps.uidplus && !caps.native_thread_ids);
    assert_eq!(caps.archive, ArchiveSemantics::None);
    assert!(caps.auth_methods.password && !caps.auth_methods.oauth2);

    let state = s
        .examine(&MailboxName::new("INBOX"))
        .await
        .expect("examine");
    assert_eq!(state.uidvalidity, nz(1_257_610_579));
    assert_eq!(state.uidnext, Some(12));
    assert_eq!(state.exists, 3);
    assert_eq!(state.highest_modseq, None);

    let keys = s
        .fetch_keys(account(), folder(), UidRange::all())
        .await
        .expect("keys");
    let uids: Vec<u32> = keys.iter().map(|k| k.uid.get()).collect();
    assert_eq!(uids, [4, 9, 11], "UIDs, not sequence numbers 1..3");
    for k in &keys {
        assert_eq!(k.account, account());
        assert_eq!(k.folder, folder());
        assert_eq!(k.uidvalidity, nz(1_257_610_579));
        assert_eq!(k.gm_msgid, None);
    }
    let newer = s
        .fetch_keys(
            account(),
            folder(),
            UidRange {
                first: nz(12),
                last: None,
            },
        )
        .await
        .expect("keys");
    assert!(
        newer.is_empty(),
        "the n:* rule must not return UID 11 as new"
    );
    s.logout().await;

    let cmds: Vec<String> = srv.commands().into_iter().map(|(_, l)| l).collect();
    assert!(
        cmds.iter().any(|l| l.ends_with("LIST \"\" \"*\"")),
        "{cmds:?}"
    );
    assert!(!cmds.iter().any(|l| l.contains("RETURN")), "{cmds:?}");
    assert!(
        !cmds.iter().any(|l| l.contains(" SELECT ")),
        "read-only EXAMINE only"
    );
    assert!(
        cmds.iter()
            .filter(|l| l.contains("FETCH"))
            .all(|l| l.contains("UID FETCH")),
        "{cmds:?}"
    );
    assert!(srv.commands().iter().all(|(tls, _)| *tls));
}

#[tokio::test]
async fn legacy_imap4rev1_over_starttls_with_authenticate_plain() {
    let cert = test_cert(&[HOST]);
    let mut script = legacy_script(ServerTls::StartTls {
        reply: "OK",
        inject: false,
    });
    script.caps_plain = "IMAP4rev1 STARTTLS LOGINDISABLED".into();
    script.caps_pre_auth = "IMAP4rev1 LOGINDISABLED AUTH=PLAIN".into();
    script.caps_post_auth = "IMAP4rev1 IDLE".into();
    let srv = start(script, &cert).await;
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::StartTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    // Pre-TLS capabilities are discarded and read again over TLS.
    assert!(s.capabilities().has("AUTH=PLAIN"));
    assert!(!s.capabilities().has("STARTTLS"));
    s.login(&creds()).await.expect("login");
    assert!(
        s.capabilities().has("IDLE"),
        "capabilities re-read after login"
    );
    let caps = s.domain_capabilities(None);
    assert_eq!(caps.push, PushSupport::Idle);
    assert!(
        caps.auth_methods.password,
        "AUTH=PLAIN from the pre-login set"
    );
    s.examine(&MailboxName::new("INBOX"))
        .await
        .expect("examine");

    let cmds = srv.commands();
    assert_eq!(
        plaintext_commands(&cmds),
        ["S1 CAPABILITY", "S2 STARTTLS"],
        "nothing but CAPABILITY and STARTTLS before TLS"
    );
    assert_no_credentials_in_plaintext(&cmds);
    let tls_cmds: Vec<&str> = cmds
        .iter()
        .filter(|(t, _)| *t)
        .map(|(_, l)| l.as_str())
        .collect();
    assert!(tls_cmds[0].ends_with("CAPABILITY"));
    assert!(tls_cmds.iter().any(|l| l.ends_with("AUTHENTICATE PLAIN")));
    let sasl = format!(
        "<sasl {}>",
        plain_b64("alice@example.test", "correct horse")
    );
    assert!(tls_cmds.contains(&sasl.as_str()));
}

async fn starttls_failure(mut script: Script) -> (ImapError, Vec<(bool, String)>) {
    let cert = test_cert(&[HOST]);
    if script.caps_plain == "IMAP4rev1" {
        script.caps_plain = "IMAP4rev1 STARTTLS".into();
    }
    let srv = start(script, &cert).await;
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::StartTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect_err("must be refused");
    // Give the server a moment to record anything the client might (wrongly) still send.
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let cmds = srv.commands();
    assert_no_credentials_in_plaintext(&cmds);
    (err, cmds)
}

#[tokio::test]
async fn starttls_not_offered_is_refused_without_plaintext_login() {
    let mut script = legacy_script(ServerTls::StartTls {
        reply: "OK",
        inject: false,
    });
    script.caps_plain = "IMAP4rev1 AUTH=PLAIN".into();
    let (err, cmds) = starttls_failure(script).await;
    assert_eq!(err, ImapError::StartTlsUnavailable);
    assert_eq!(err.kind(), ProviderErrorKind::Permanent);
    assert_eq!(plaintext_commands(&cmds), ["S1 CAPABILITY"]);
}

#[tokio::test]
async fn starttls_refused_by_server() {
    let (err, cmds) = starttls_failure(legacy_script(ServerTls::StartTls {
        reply: "NO",
        inject: false,
    }))
    .await;
    assert_eq!(err, ImapError::StartTlsRefused);
    assert!(cmds.iter().all(|(tls, _)| !tls));
}

#[tokio::test]
async fn starttls_response_injection_is_refused() {
    let (err, cmds) = starttls_failure(legacy_script(ServerTls::StartTls {
        reply: "OK",
        inject: true,
    }))
    .await;
    assert_eq!(err, ImapError::StartTlsInjection);
    assert!(
        cmds.iter().all(|(tls, _)| !tls),
        "no TLS session was started"
    );
}

#[tokio::test]
async fn plaintext_preauth_greeting_is_refused() {
    let mut script = legacy_script(ServerTls::StartTls {
        reply: "OK",
        inject: false,
    });
    script.greeting = "* PREAUTH [CAPABILITY IMAP4rev1 STARTTLS] logged in as alice".into();
    let (err, cmds) = starttls_failure(script).await;
    assert_eq!(err, ImapError::PlaintextPreauth);
    assert!(cmds.is_empty(), "{cmds:?}");
}

#[tokio::test]
async fn implicit_tls_never_falls_back_to_plaintext() {
    let cert = test_cert(&[HOST]);
    let srv = start(legacy_script(ServerTls::Plaintext), &cert).await;
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect_err("plaintext server on an implicit-TLS port");
    assert_eq!(err, ImapError::TlsHandshake);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    // The server may log fragments of the binary ClientHello as "lines"; no IMAP command is among them.
    let cmds = srv.commands();
    assert_no_credentials_in_plaintext(&cmds);
    assert!(
        cmds.iter().all(|(_, l)| !l.contains("CAPABILITY")),
        "no IMAP command was sent in plaintext"
    );
    assert_eq!(srv.accepted(), 1, "and no second (plaintext) attempt");
}

#[tokio::test]
async fn untrusted_or_mismatched_certificates_are_refused() {
    // A self-signed certificate is not in the public root store.
    let cert = test_cert(&[HOST]);
    let srv = start(legacy_script(ServerTls::Implicit), &cert).await;
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &TlsTrust::public_roots(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::TlsHandshake);

    // A trusted certificate for another name.
    let other = test_cert(&["other.example.test"]);
    let srv = start(legacy_script(ServerTls::Implicit), &other).await;
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &other.trust(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::TlsHandshake);

    // Same over STARTTLS: the handshake fails and no credential follows.
    let srv = start(
        {
            let mut s = legacy_script(ServerTls::StartTls {
                reply: "OK",
                inject: false,
            });
            s.caps_plain = "IMAP4rev1 STARTTLS".into();
            s
        },
        &other,
    )
    .await;
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::StartTls),
        &other.trust(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::TlsHandshake);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_no_credentials_in_plaintext(&srv.commands());
}

#[tokio::test]
async fn egress_guard_refuses_internal_targets_before_any_socket() {
    let cert = test_cert(&[HOST]);
    let srv = start(legacy_script(ServerTls::Implicit), &cert).await;
    let guard =
        EgressGuard::with_resolver(EgressPolicy::official_cloud(), support::Loopback::default());
    let err = ImapSession::connect(
        &guard,
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err,
        ImapError::Egress(EgressError::Denied(AddressClass::Loopback))
    );
    assert_eq!(err.kind(), ProviderErrorKind::Permanent);
    // An IP literal is checked the same way.
    let err = ImapSession::connect(
        &guard,
        &ImapServer {
            host: "127.0.0.1".into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        &cert.trust(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err,
        ImapError::Egress(EgressError::Denied(AddressClass::Loopback))
    );
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(srv.accepted(), 0, "no socket was opened");
}

const GMAIL_CAPS: &str = "IMAP4rev1 UNSELECT IDLE NAMESPACE QUOTA ID XLIST CHILDREN X-GM-EXT-1 UIDPLUS \
COMPRESS=DEFLATE ENABLE MOVE CONDSTORE ESEARCH UTF8=ACCEPT LIST-EXTENDED LIST-STATUS LITERAL- SPECIAL-USE \
APPENDLIMIT=35651584 AUTH=XOAUTH2 AUTH=PLAIN AUTH=OAUTHBEARER";

#[tokio::test]
async fn gmail_keys_carry_x_gm_msgid() {
    let cert = test_cert(&[HOST]);
    let mut script = Script::new(ServerTls::Implicit, GMAIL_CAPS)
        .reply(
            "LIST \"\" \"*\" RETURN (SPECIAL-USE)",
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n\
             * LIST (\\HasChildren \\Noselect) \"/\" \"[Gmail]\"\r\n\
             * LIST (\\All \\HasNoChildren) \"/\" \"[Gmail]/All Mail\"\r\n\
             * LIST (\\Drafts \\HasNoChildren) \"/\" \"[Gmail]/Drafts\"\r\n\
             * LIST (\\HasNoChildren \\Important) \"/\" \"[Gmail]/Important\"\r\n\
             * LIST (\\HasNoChildren \\Sent) \"/\" \"[Gmail]/Sent Mail\"\r\n\
             * LIST (\\HasNoChildren \\Junk) \"/\" \"[Gmail]/Spam\"\r\n\
             * LIST (\\Flagged \\HasNoChildren) \"/\" \"[Gmail]/Starred\"\r\n\
             * LIST (\\HasNoChildren \\Trash) \"/\" \"[Gmail]/Trash\"\r\n",
            "OK Success",
        )
        .reply(
            "EXAMINE",
            "* FLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen $NotPhishing $Phishing)\r\n\
             * OK [PERMANENTFLAGS ()] Flags permitted.\r\n* OK [UIDVALIDITY 1] UIDs valid.\r\n\
             * 2 EXISTS\r\n* 0 RECENT\r\n* OK [UIDNEXT 40] Predicted next UID.\r\n\
             * OK [HIGHESTMODSEQ 4142069] \r\n",
            "OK [READ-ONLY] [Gmail]/All Mail selected. (Success)",
        )
        .reply(
            "UID FETCH 1:* (UID X-GM-MSGID)",
            "* 1 FETCH (X-GM-MSGID 1278455344230334865 UID 37)\r\n\
             * 2 FETCH (UID 39 X-GM-MSGID 1278455344230334866)\r\n",
            "OK Success",
        );
    script.caps_post_auth = GMAIL_CAPS.replace(" AUTH=XOAUTH2 AUTH=PLAIN AUTH=OAUTHBEARER", "");
    let srv = start(script, &cert).await;
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    s.login(&creds()).await.expect("login");
    let boxes = s.list_mailboxes().await.expect("list");
    let uses: Vec<(String, Option<SpecialUse>)> = boxes
        .iter()
        .map(|b| (b.display_name(), b.special_use()))
        .collect();
    assert_eq!(uses[2], ("[Gmail]/All Mail".into(), Some(SpecialUse::All)));
    assert_eq!(uses[3].1, Some(SpecialUse::Drafts));
    assert_eq!(uses[4].1, Some(SpecialUse::Important));
    assert_eq!(uses[5].1, Some(SpecialUse::Sent));
    assert_eq!(uses[6].1, Some(SpecialUse::Junk));
    assert_eq!(uses[7].1, Some(SpecialUse::Flagged));
    assert_eq!(uses[8].1, Some(SpecialUse::Trash));
    assert!(!boxes[1].selectable());

    let caps = s.domain_capabilities(Some(&boxes));
    assert_eq!(caps.mailbox_model, MailboxModel::Labels);
    assert!(caps.native_thread_ids);
    assert_eq!(caps.archive, ArchiveSemantics::RemoveInboxLabel);
    assert_eq!(caps.delta, DeltaSupport::Condstore);
    assert!(caps.atomic_move && caps.uidplus);
    assert_eq!(caps.attachment_size_limit, Some(35_651_584));
    assert!(caps.auth_methods.oauth2, "AUTH= from before login survives");

    let state = s.examine(boxes[2].name()).await.expect("examine");
    assert_eq!(state.highest_modseq, Some(4_142_069));
    let keys = s
        .fetch_keys(account(), folder(), UidRange::all())
        .await
        .expect("keys");
    assert_eq!(keys.len(), 2);
    assert_eq!(
        (keys[0].uid, keys[0].gm_msgid),
        (nz(37), Some(1_278_455_344_230_334_865))
    );
    assert_eq!(
        (keys[1].uid, keys[1].gm_msgid),
        (nz(39), Some(1_278_455_344_230_334_866))
    );
    assert_ne!(keys[0], keys[1]);
}

async fn login_with(script: Script, password: &str) -> ImapError {
    let cert = test_cert(&[HOST]);
    let srv = start(script, &cert).await;
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    s.login(&Credentials::password("alice@example.test", password))
        .await
        .unwrap_err()
}

#[tokio::test]
async fn login_failures_map_to_the_taxonomy() {
    let err = login_with(legacy_script(ServerTls::Implicit), "wrong").await;
    assert_eq!(err, ImapError::AuthenticationFailed);
    assert_eq!(err.kind(), ProviderErrorKind::Unauthorized);

    let mut s = legacy_script(ServerTls::Implicit);
    s.login_failure = "NO [CONTACTADMIN] IMAP access is disabled for this account".into();
    let err = login_with(s, "wrong").await;
    assert_eq!(err.kind(), ProviderErrorKind::PermissionDenied);

    let mut s = legacy_script(ServerTls::Implicit);
    s.login_failure = "NO [LIMIT] Too many concurrent connections".into();
    let err = login_with(s, "wrong").await;
    assert_eq!(err.kind(), ProviderErrorKind::RateLimited);

    let mut s = legacy_script(ServerTls::Implicit);
    s.login_failure = "NO Login failed".into();
    assert_eq!(
        login_with(s, "wrong").await,
        ImapError::AuthenticationFailed
    );

    let s = Script::new(ServerTls::Implicit, "IMAP4rev1 LOGINDISABLED");
    assert_eq!(login_with(s, "x").await, ImapError::NoLoginMechanism);

    // A password that cannot be quoted goes as a literal (the scripted server then rejects it).
    let err = login_with(legacy_script(ServerTls::Implicit), "şifre\"").await;
    assert_eq!(err, ImapError::AuthenticationFailed);
}

#[tokio::test]
async fn not_an_imap4_server() {
    let cert = test_cert(&[HOST]);
    let srv = start(Script::new(ServerTls::Implicit, "IMAP2BIS"), &cert).await;
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::NotImap4);
    assert_eq!(err.kind(), ProviderErrorKind::Unsupported);
}

async fn logged_in(script: Script, limits: Limits) -> ImapSession {
    let cert = test_cert(&[HOST]);
    let srv = start(script, &cert).await;
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        limits,
    )
    .await
    .expect("connect");
    s.login(&creds()).await.expect("login");
    s
}

#[tokio::test]
async fn identity_needs_a_valid_uidvalidity_and_uid() {
    let script = Script::new(ServerTls::Implicit, "IMAP4rev1")
        .reply("EXAMINE \"NOUV\"", "* 1 EXISTS\r\n", "OK done")
        .reply("EXAMINE \"ZERO\"", "* OK [UIDVALIDITY 0] x\r\n", "OK done")
        .reply("EXAMINE \"GONE\"", "", "NO [NONEXISTENT] Unknown mailbox")
        .reply("EXAMINE \"INBOX\"", "* OK [UIDVALIDITY 7] x\r\n", "OK done")
        .reply("UID FETCH", "* 1 FETCH (UID 0)\r\n", "OK done");
    let mut s = logged_in(script, Limits::default()).await;
    assert_eq!(
        s.fetch_keys(account(), folder(), UidRange::all()).await,
        Err(ImapError::Protocol),
        "no keys without an examined mailbox"
    );
    assert_eq!(
        s.examine(&MailboxName::new("NOUV")).await,
        Err(ImapError::Protocol)
    );
    assert_eq!(
        s.examine(&MailboxName::new("ZERO")).await,
        Err(ImapError::Protocol)
    );
    let gone = s.examine(&MailboxName::new("GONE")).await.unwrap_err();
    assert_eq!(gone.kind(), ProviderErrorKind::NotFound);
    s.examine(&MailboxName::new("INBOX"))
        .await
        .expect("examine");
    assert_eq!(
        s.fetch_keys(account(), folder(), UidRange::all()).await,
        Err(ImapError::Protocol),
        "UID 0 is not a valid id"
    );
}

#[tokio::test]
async fn oversized_responses_are_bounded() {
    let huge = format!("* LIST () \"/\" \"{}\"\r\n", "x".repeat(10_000));
    let script = Script::new(ServerTls::Implicit, "IMAP4rev1").reply("LIST", &huge, "OK done");
    let limits = Limits {
        max_response: 4096,
        ..Limits::default()
    };
    let mut s = logged_in(script, limits).await;
    assert_eq!(s.list_mailboxes().await, Err(ImapError::ResponseTooLarge));

    let many = "* LIST () \"/\" \"a\"\r\n".repeat(50);
    let script = Script::new(ServerTls::Implicit, "IMAP4rev1").reply("LIST", &many, "OK done");
    let limits = Limits {
        max_untagged: 10,
        ..Limits::default()
    };
    let mut s = logged_in(script, limits).await;
    assert_eq!(s.list_mailboxes().await, Err(ImapError::ResponseTooLarge));
}

/// P7.10: a server that sends close to `max_untagged` LIST lines (hostile or just huge) is de-duplicated in
/// linear time; the first line for a name wins and the server's order is kept. The old per-line scan of every
/// earlier mailbox was quadratic and took far longer than the bound here.
#[tokio::test]
async fn many_list_lines_are_deduplicated_in_linear_time() {
    const DISTINCT: usize = 60_000;
    let mut lines = String::with_capacity(DISTINCT * 40);
    for i in 0..DISTINCT {
        lines.push_str(&format!("* LIST () \"/\" \"box{i}\"\r\n"));
    }
    // Repeats of the first and a middle name, with other attributes: the first line wins.
    for _ in 0..3 {
        lines.push_str("* LIST (\\Noselect) \"/\" \"box0\"\r\n");
        lines.push_str("* LIST (\\Noselect) \"/\" \"box30000\"\r\n");
    }
    let script = Script::new(ServerTls::Implicit, "IMAP4rev1").reply("LIST", &lines, "OK done");
    let mut s = logged_in(script, Limits::default()).await;

    let started = std::time::Instant::now();
    let boxes = s.list_mailboxes().await.expect("list");
    let elapsed = started.elapsed();

    assert_eq!(boxes.len(), DISTINCT);
    assert_eq!(boxes[0].display_name(), "box0");
    assert!(boxes[0].selectable(), "the first LIST line for a name wins");
    assert!(boxes[30_000].selectable());
    assert_eq!(
        boxes[DISTINCT - 1].display_name(),
        format!("box{}", DISTINCT - 1)
    );
    assert!(
        elapsed < std::time::Duration::from_secs(10),
        "listing {DISTINCT} mailboxes took {elapsed:?}"
    );
}

#[tokio::test]
async fn a_silent_server_times_out() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hold = tokio::spawn(async move {
        let (sock, _) = listener.accept().await.unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        drop(sock);
    });
    let cert = test_cert(&[HOST]);
    let limits = Limits {
        connect_timeout: std::time::Duration::from_millis(300),
        ..Limits::default()
    };
    let err = ImapSession::connect(
        &loopback_guard(),
        &server(port, Security::ImplicitTls),
        &cert.trust(),
        limits,
    )
    .await
    .unwrap_err();
    assert_eq!(err, ImapError::Timeout);
    assert_eq!(err.kind(), ProviderErrorKind::Transient);
    hold.abort();
}
