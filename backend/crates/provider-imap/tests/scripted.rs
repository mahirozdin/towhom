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
//! * P20.08 (ADR-0032): reads of an open folder open it once; the envelope headers of up to 50 messages cost one
//!   `EXAMINE` and one `UID FETCH` per folder; only an unreadable or missing message is left out.
//! * P20.12: a folder the server refuses to open is unreadable, not gone, unless it says `[NONEXISTENT]` or lists it no
//!   more; a list without INBOX is a temporary error.
//! * Failure mapping: authentication, admin-disabled, throttling, missing UIDVALIDITY, UID 0, oversized
//!   responses.

mod support;

use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};

use domain::capability::{ArchiveSemantics, DeltaSupport, MailboxModel, PushSupport};
use domain::id::{FolderId, MailboxAccountId};
use egress::{AddressClass, EgressError, EgressGuard, EgressPolicy};
use provider_core::{AccountRef, ProviderAdapter, ProviderErrorKind, ProviderKey, ProviderRef};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapError, ImapServer, ImapSession, Limits, Login,
    LoginSource, MailboxName, RawSection, Security, SpecialUse, TlsTrust, UidRange,
};
use support::{
    LiveFolder, Loopback, Script, ScriptFolder, Server, ServerTls, TestCert, loopback_guard,
    plain_b64, start, test_cert,
};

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
    // `\All` hidden from IMAP: no archive (ADR-0031).
    let hidden = s.domain_capabilities(Some(&boxes[..2]));
    assert_eq!(hidden.archive, ArchiveSemantics::None);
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

/// P23.17: a command that takes longer than `Limits::slow` leaves one log line with its name and duration, also when
/// its caller gave it up; a quick one leaves none, and no argument is ever in a line.
#[tokio::test]
async fn a_slow_command_is_logged_by_name() {
    let listing = "* LIST () \"/\" \"Gizli\"\r\n".repeat(2);
    let script = || Script {
        pace: Some((1, std::time::Duration::from_millis(60))),
        ..Script::new(ServerTls::Implicit, "IMAP4rev1")
            .reply("LIST", &listing, "OK done")
            .reply("NOOP", "", "OK done")
    };
    let limits = |slow| Limits {
        slow: std::time::Duration::from_millis(slow),
        ..Limits::default()
    };
    let lines = |captured: Vec<String>| -> Vec<serde_json::Value> {
        assert_eq!(
            domain::log::scan_all(&captured, &["Gizli", "correct horse"]),
            []
        );
        captured
            .iter()
            .map(|l| serde_json::from_str(l).expect("a JSON line"))
            .collect()
    };

    let mut s = logged_in(script(), limits(100)).await;
    domain::log::start_capture();
    s.list_mailboxes().await.expect("list");
    s.ping().await.expect("noop");
    let found = lines(domain::log::finish_capture());
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0]["level"], "warn");
    assert_eq!(found[0]["event"], "provider.slow");
    assert_eq!(found[0]["operation"], "imap_list");
    assert!(found[0]["duration_ms"].as_u64().expect("a number") >= 100);

    // Given up by its caller after it became slow.
    let mut s = logged_in(script(), limits(20)).await;
    domain::log::start_capture();
    let cut = tokio::time::timeout(std::time::Duration::from_millis(50), s.list_mailboxes()).await;
    assert!(cut.is_err());
    let found = lines(domain::log::finish_capture());
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0]["operation"], "imap_list");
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

// ── P20.08: envelope reads ──────────────────────────────────────────────────────────────────────────────────────

/// A server whose every folder holds `uids` (UIDVALIDITY 9), and the handle that changes it while it runs.
fn envelope_script(uids: Vec<u32>, unreadable: Vec<u32>) -> (Script, Arc<Mutex<LiveFolder>>) {
    let mut script = Script::new(ServerTls::Implicit, "IMAP4rev1").reply(
        "LIST",
        "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasNoChildren) \"/\" \"Work\"\r\n",
        "OK LIST completed",
    );
    let live = Arc::<Mutex<LiveFolder>>::default();
    script.folder = Some(ScriptFolder {
        uids,
        unreadable,
        live: live.clone(),
        ..ScriptFolder::default()
    });
    (script, live)
}

async fn envelope_session(srv: &Server, cert: &TestCert) -> ImapSession {
    let mut s = ImapSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    s.login(&creds()).await.expect("login");
    s
}

/// The `EXAMINE` and `UID FETCH` command lines, without their tags.
fn mailbox_commands(srv: &Server) -> Vec<String> {
    srv.commands()
        .into_iter()
        .filter_map(|(_, l)| l.split_once(' ').map(|(_, r)| r.to_owned()))
        .filter(|l| l.starts_with("EXAMINE") || l.starts_with("UID "))
        .collect()
}

fn examined(srv: &Server) -> usize {
    mailbox_commands(srv)
        .iter()
        .filter(|l| l.starts_with("EXAMINE"))
        .count()
}

/// The subject line number of a fetched block (`Konu <uid>`).
async fn read(s: &mut ImapSession, mailbox: &str, epoch: u32, uid: u32) -> Option<String> {
    s.fetch_raw(
        &MailboxName::new(mailbox),
        nz(epoch),
        nz(uid),
        RawSection::Full,
    )
    .await
    .expect("fetch")
    .map(|(_, raw)| String::from_utf8(raw).unwrap())
}

#[tokio::test]
async fn reads_of_an_open_folder_do_not_open_it_again() {
    let cert = test_cert(&[HOST]);
    let (script, _) = envelope_script(vec![4, 9], vec![]);
    let srv = start(script, &cert).await;
    let mut s = envelope_session(&srv, &cert).await;
    assert!(
        read(&mut s, "INBOX", 9, 4)
            .await
            .unwrap()
            .contains("Konu 4")
    );
    assert!(
        read(&mut s, "INBOX", 9, 9)
            .await
            .unwrap()
            .contains("Konu 9")
    );
    assert_eq!(examined(&srv), 1, "{:?}", mailbox_commands(&srv));
    // Another folder closes the first one: A, B, A opens three times.
    read(&mut s, "Work", 9, 4).await.unwrap();
    read(&mut s, "INBOX", 9, 4).await.unwrap();
    assert_eq!(examined(&srv), 3, "{:?}", mailbox_commands(&srv));
    // Never `\Seen`-setting (I-07).
    assert!(
        mailbox_commands(&srv)
            .iter()
            .filter(|l| l.starts_with("UID FETCH"))
            .all(|l| l.contains("BODY.PEEK["))
    );
}

#[tokio::test]
async fn a_message_that_arrived_after_the_folder_was_opened_is_found() {
    let cert = test_cert(&[HOST]);
    let (script, live) = envelope_script(vec![4], vec![]);
    let srv = start(script, &cert).await;
    let mut s = envelope_session(&srv, &cert).await;
    read(&mut s, "INBOX", 9, 4).await.unwrap();
    live.lock().unwrap().waiting.push(5);
    assert!(
        read(&mut s, "INBOX", 9, 5)
            .await
            .unwrap()
            .contains("Konu 5")
    );
    assert_eq!(examined(&srv), 2);
    // A message that really is gone costs one more look, not an endless one.
    live.lock().unwrap().gone.push(4);
    assert_eq!(read(&mut s, "INBOX", 9, 4).await, None);
    assert_eq!(examined(&srv), 3);
}

#[tokio::test]
async fn a_new_uidvalidity_is_not_found_and_never_another_message() {
    let cert = test_cert(&[HOST]);
    let (script, live) = envelope_script(vec![4], vec![]);
    let srv = start(script, &cert).await;
    let mut s = envelope_session(&srv, &cert).await;
    read(&mut s, "INBOX", 9, 4).await.unwrap();
    // The folder was recreated: UID 7 of epoch 10 is another message than UID 7 of epoch 9.
    {
        let mut l = live.lock().unwrap();
        l.epoch = Some(10);
        l.waiting.push(7);
    }
    assert_eq!(read(&mut s, "INBOX", 9, 7).await, None);
    assert_eq!(read(&mut s, "INBOX", 9, 4).await, None);
    assert!(read(&mut s, "INBOX", 10, 7).await.is_some());
}

struct TestLogin;

impl LoginSource for TestLogin {
    async fn login(&self) -> Result<Login, provider_core::ProviderError> {
        Ok(Login::Password(creds()))
    }
}

fn work() -> FolderId {
    "01900000-0000-7000-8000-0000000000f2".parse().unwrap()
}

fn owner() -> AccountRef {
    AccountRef::new(
        "01900000-0000-7000-8000-0000000000b1".parse().unwrap(),
        account(),
    )
}

/// An adapter with `INBOX` ([`folder`]) and `Work` ([`work`]) mapped.
async fn envelope_adapter(srv: &Server, cert: &TestCert) -> ImapAdapter<Loopback, TestLogin> {
    let mut config = AdapterConfig::new(server(srv.port, Security::ImplicitTls), None);
    config.trust = cert.trust();
    let adapter = ImapAdapter::new(owner(), Arc::new(loopback_guard()), config, TestLogin);
    adapter.list_folders(&owner()).await.expect("list folders");
    adapter.use_folder_map([("INBOX", folder()), ("Work", work())]);
    adapter
}

fn at(folder: FolderId, epoch: u32, uid: u32) -> ProviderRef {
    ProviderRef::new(
        owner(),
        ProviderKey::Imap(domain::provider::ImapKey {
            account: account(),
            folder,
            uidvalidity: nz(epoch),
            uid: nz(uid),
            gm_msgid: None,
        }),
    )
}

/// Which UIDs the answer names, by the subject each block carries; `None` = missing.
fn subjects(found: &[Option<provider_core::MessagePayload>]) -> Vec<Option<u32>> {
    found
        .iter()
        .map(|p| {
            p.as_ref().map(|p| {
                let raw = String::from_utf8(p.raw().to_vec()).unwrap();
                let (_, rest) = raw.split_once("Subject: Konu ").unwrap();
                rest.split_once("\r\n").unwrap().0.parse().unwrap()
            })
        })
        .collect()
}

#[tokio::test]
async fn fifty_envelope_headers_of_one_folder_cost_at_most_three_commands() {
    let cert = test_cert(&[HOST]);
    // Sparse UIDs, asked newest first.
    let uids: Vec<u32> = (1..=60).map(|n| n * 3).collect();
    let (script, _) = envelope_script(uids.clone(), vec![]);
    let srv = start(script, &cert).await;
    let adapter = envelope_adapter(&srv, &cert).await;
    let wanted: Vec<u32> = uids.into_iter().rev().take(50).collect();
    let refs: Vec<ProviderRef> = wanted.iter().map(|u| at(folder(), 9, *u)).collect();
    let found = adapter.fetch_headers(&refs).await.expect("headers");
    assert_eq!(
        subjects(&found),
        wanted.iter().copied().map(Some).collect::<Vec<_>>()
    );
    let cmds = mailbox_commands(&srv);
    assert!(cmds.len() <= 3, "{cmds:?}");
    assert!(
        cmds.iter()
            .filter(|l| l.starts_with("UID FETCH"))
            .all(|l| l.ends_with(
                "(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SENDER TO CC BCC REPLY-TO SUBJECT DATE)])"
            )),
        "headers only, never `\\Seen`-setting: {cmds:?}"
    );
}

#[tokio::test]
async fn envelope_headers_open_each_folder_once() {
    let cert = test_cert(&[HOST]);
    let (script, _) = envelope_script(vec![1, 2, 3, 4], vec![]);
    let srv = start(script, &cert).await;
    let adapter = envelope_adapter(&srv, &cert).await;
    // Alternating folders, one stale epoch and one folder that is not mapped.
    let unmapped = "01900000-0000-7000-8000-0000000000f3".parse().unwrap();
    let refs = [
        at(folder(), 9, 1),
        at(work(), 9, 2),
        at(folder(), 9, 3),
        at(work(), 9, 4),
        at(folder(), 8, 2),
        at(unmapped, 9, 1),
    ];
    let found = adapter.fetch_headers(&refs).await.expect("headers");
    assert_eq!(
        subjects(&found),
        [Some(1), Some(2), Some(3), Some(4), None, None]
    );
    let cmds = mailbox_commands(&srv);
    let fetches = cmds.iter().filter(|l| l.starts_with("UID FETCH")).count();
    assert_eq!(fetches, 2, "{cmds:?}");
    assert!(adapter.fetch_headers(&[]).await.expect("none").is_empty());
}

#[tokio::test]
async fn only_an_expunged_or_unreadable_message_misses_its_headers() {
    let cert = test_cert(&[HOST]);
    let (script, live) = envelope_script(vec![1, 2, 3, 4], vec![3]);
    live.lock().unwrap().gone.push(2);
    let srv = start(script, &cert).await;
    let adapter = envelope_adapter(&srv, &cert).await;
    let refs: Vec<ProviderRef> = (1..=4).map(|u| at(folder(), 9, u)).collect();
    let found = adapter.fetch_headers(&refs).await.expect("headers");
    assert_eq!(subjects(&found), [Some(1), None, None, Some(4)]);
}

#[tokio::test]
async fn envelope_headers_fail_as_a_whole_when_the_connection_is_lost() {
    let cert = test_cert(&[HOST]);
    let (script, live) = envelope_script(vec![1, 2], vec![]);
    live.lock().unwrap().hang_up = true;
    let srv = start(script, &cert).await;
    let adapter = envelope_adapter(&srv, &cert).await;
    let refs = [at(folder(), 9, 1), at(folder(), 9, 2)];
    let e = adapter.fetch_headers(&refs).await.expect_err("lost");
    assert_eq!(e.kind(), ProviderErrorKind::Transient);
    // The next call opens a new connection.
    live.lock().unwrap().hang_up = false;
    let found = adapter.fetch_headers(&refs).await.expect("headers");
    assert_eq!(subjects(&found), [Some(1), Some(2)]);
}

// ── P20.12: a temporary error never empties or drops a folder ───────────────────────────────────────────────────

const ONLY_INBOX: &str = "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n";
const EXAMINE_WORK: &str = "EXAMINE \"Work\"";

fn folder_of(m: &provider_core::RemoteMessage) -> FolderId {
    m.locations[0]
}

/// The snapshot of INBOX and Work (messages 1 and 2 in each) with one message per page, and its delta cursor.
async fn snapshot(
    adapter: &ImapAdapter<Loopback, TestLogin>,
) -> (
    Vec<provider_core::RemoteMessage>,
    Vec<Vec<FolderId>>,
    provider_core::OpaqueCursor,
) {
    let (mut messages, mut unreadable, mut next) = (Vec::new(), Vec::new(), None);
    loop {
        let page = adapter.bootstrap(&owner(), next).await.expect("snapshot");
        messages.extend(page.messages);
        unreadable.push(page.unreadable);
        if let Some(cursor) = page.delta_cursor {
            return (messages, unreadable, cursor);
        }
        next = page.next_page;
    }
}

async fn paged_adapter(srv: &Server, cert: &TestCert) -> ImapAdapter<Loopback, TestLogin> {
    let mut config = AdapterConfig::new(server(srv.port, Security::ImplicitTls), None);
    config.trust = cert.trust();
    config.page_size = 1;
    let adapter = ImapAdapter::new(owner(), Arc::new(loopback_guard()), config, TestLogin);
    adapter.list_folders(&owner()).await.expect("list folders");
    adapter.use_folder_map([("INBOX", folder()), ("Work", work())]);
    adapter
}

#[tokio::test]
async fn a_listed_folder_that_refuses_to_open_is_unreadable_on_every_page() {
    let cert = test_cert(&[HOST]);
    for no in [
        "NO [SERVERBUG] try later",
        "NO try later",
        "NO [UNAVAILABLE] try later",
        "NO [INUSE] locked",
        "NO [NOPERM] not yours",
    ] {
        let (script, live) = envelope_script(vec![1, 2], vec![]);
        let srv = start(script.once(EXAMINE_WORK, "", no), &cert).await;
        let adapter = paged_adapter(&srv, &cert).await;
        let (messages, unreadable, cursor) = snapshot(&adapter).await;
        assert_eq!(messages.len(), 2, "{no}");
        assert!(messages.iter().all(|m| folder_of(m) == folder()));
        assert_eq!(unreadable, vec![vec![work()]; 2], "{no}");
        assert_eq!(srv.accepted(), 1, "the connection stays: {no}");

        // The store may hold rows of the folder that this adapter never saw, so the next run asks for a whole
        // snapshot (P20 review r1).
        let e = adapter.changes(&owner(), cursor).await.unwrap_err();
        assert_eq!(e.kind(), ProviderErrorKind::CursorInvalid, "{no}");
        let (messages, unreadable, cursor) = snapshot(&adapter).await;
        assert_eq!(messages.len(), 4, "{no}");
        assert!(unreadable.iter().all(Vec::is_empty));
        let page = adapter.changes(&owner(), cursor).await.expect("delta");
        assert_eq!(page.changes, []);
        // It then follows the folder as usual.
        live.lock().unwrap().gone = vec![1];
        let page = adapter.changes(&owner(), page.cursor).await.expect("delta");
        assert_eq!(page.changes.len(), 2, "gone from both: {:?}", page.changes);
    }
}

#[tokio::test]
async fn a_folder_that_is_not_listed_any_more_or_says_nonexistent_is_gone() {
    let cert = test_cert(&[HOST]);
    for (no, unlisted) in [
        ("NO no such mailbox", true),
        ("NO [NONEXISTENT] Unknown mailbox", false),
    ] {
        let (script, _) = envelope_script(vec![1, 2], vec![]);
        let once = script.once.clone();
        let srv = start(script, &cert).await;
        let adapter = paged_adapter(&srv, &cert).await;
        let refuse = || {
            let mut once = once.lock().unwrap();
            once.push((EXAMINE_WORK.to_uppercase(), String::new(), no.to_owned()));
            if unlisted {
                once.push(("LIST".into(), ONLY_INBOX.into(), "OK done".into()));
            }
        };
        refuse();
        let (messages, unreadable, cursor) = snapshot(&adapter).await;
        assert_eq!(messages.len(), 2, "{no}");
        assert_eq!(unreadable, vec![Vec::new(); 2], "{no}");
        assert!(once.lock().unwrap().is_empty(), "{no}");
        // In a delta it leads to a snapshot, as before.
        refuse();
        let e = adapter.changes(&owner(), cursor).await.unwrap_err();
        assert_eq!(e.kind(), ProviderErrorKind::CursorInvalid, "{no}");
    }
}

#[tokio::test]
async fn a_delta_skips_a_folder_that_refuses_and_catches_up_later() {
    let cert = test_cert(&[HOST]);
    let (script, live) = envelope_script(vec![1, 2], vec![]);
    let once = script.once.clone();
    let srv = start(script, &cert).await;
    let adapter = paged_adapter(&srv, &cert).await;
    let (messages, _, mut cursor) = snapshot(&adapter).await;
    assert_eq!(messages.len(), 4);
    live.lock().unwrap().arrived = vec![3];
    let refuse = |name: &str| {
        let line = format!("EXAMINE \"{name}\"").to_uppercase();
        let no = (line, String::new(), "NO [SERVERBUG] x".to_owned());
        once.lock().unwrap().push(no);
    };
    let mut seen = Vec::new();
    for _ in 0..2 {
        refuse("Work");
        let page = adapter.changes(&owner(), cursor).await.expect("delta");
        assert_eq!(page.unreadable, [work()]);
        seen.push(page.changes.len());
        cursor = page.cursor;
    }
    assert_eq!(seen, [1, 0], "the new message of INBOX");
    let page = adapter.changes(&owner(), cursor).await.expect("delta");
    assert_eq!((page.changes.len(), page.unreadable.len()), (1, 0));
    assert!(matches!(&page.changes[0],
        provider_core::RemoteChange::Upsert(m) if folder_of(m) == work()));

    // Nothing could be read at all: that is a failed run, and the cursor still holds.
    refuse("INBOX");
    refuse("Work");
    let cursor = page.cursor;
    let e = adapter.changes(&owner(), cursor.clone()).await.unwrap_err();
    assert_eq!(e.kind(), ProviderErrorKind::Transient);
    let page = adapter.changes(&owner(), cursor).await.expect("delta");
    assert!(page.changes.is_empty());
}

#[tokio::test]
async fn deletions_during_an_unreadable_snapshot_are_not_missed() {
    let cert = test_cert(&[HOST]);
    let (script, live) = envelope_script(vec![1, 2], vec![]);
    let once = script.once.clone();
    let srv = start(script, &cert).await;
    let adapter = paged_adapter(&srv, &cert).await;
    snapshot(&adapter).await;
    live.lock().unwrap().gone = vec![1];
    let no = "NO [SERVERBUG] x".to_owned();
    once.lock()
        .unwrap()
        .push((EXAMINE_WORK.to_uppercase(), String::new(), no));
    let (messages, _, cursor) = snapshot(&adapter).await;
    assert_eq!(messages.len(), 1);
    let page = adapter.changes(&owner(), cursor).await.expect("delta");
    let gone: Vec<&ProviderKey> = page
        .changes
        .iter()
        .filter_map(|c| match c {
            provider_core::RemoteChange::Vanished(k) => Some(k),
            provider_core::RemoteChange::Upsert(_) => None,
        })
        .collect();
    assert_eq!(gone, [at(work(), 9, 1).key()]);

    // A new UIDVALIDITY of the folder that was not read is noticed too.
    once.lock().unwrap().push((
        EXAMINE_WORK.to_uppercase(),
        String::new(),
        "NO [SERVERBUG] x".to_owned(),
    ));
    let (_, _, cursor) = snapshot(&adapter).await;
    live.lock().unwrap().epoch = Some(10);
    let e = adapter.changes(&owner(), cursor).await.unwrap_err();
    assert_eq!(e.kind(), ProviderErrorKind::CursorInvalid);
}

#[tokio::test]
async fn envelope_headers_of_a_folder_that_refuses_are_an_error_not_missing() {
    let cert = test_cert(&[HOST]);
    let (script, _) = envelope_script(vec![1, 2], vec![]);
    let script = script.once(EXAMINE_WORK, "", "NO [SERVERBUG] try later");
    let srv = start(script, &cert).await;
    let adapter = envelope_adapter(&srv, &cert).await;
    let refs = [at(folder(), 9, 1), at(work(), 9, 1)];
    let e = adapter.fetch_headers(&refs).await.unwrap_err();
    assert_eq!(e.kind(), ProviderErrorKind::Transient);
    let found = adapter.fetch_headers(&refs).await.expect("headers");
    assert_eq!(subjects(&found), [Some(1), Some(1)]);
    assert_eq!(srv.accepted(), 1);
}

#[tokio::test]
async fn a_list_without_inbox_is_a_temporary_error() {
    let cert = test_cert(&[HOST]);
    let work_only = "* LIST (\\HasNoChildren) \"/\" \"Work\"\r\n";
    for short in ["", work_only] {
        let (script, _) = envelope_script(vec![1], vec![]);
        let script = script.once("LIST", short, "OK done");
        let srv = start(script, &cert).await;
        let mut config = AdapterConfig::new(server(srv.port, Security::ImplicitTls), None);
        config.trust = cert.trust();
        let adapter = ImapAdapter::new(owner(), Arc::new(loopback_guard()), config, TestLogin);
        let e = adapter.list_folders(&owner()).await.unwrap_err();
        assert_eq!(e.kind(), ProviderErrorKind::Transient);
        assert_eq!(adapter.list_folders(&owner()).await.unwrap().len(), 2);
    }
}

/// P24.02: the adapter passes the path of a mailbox on, whatever the delimiter of the server is.
#[tokio::test]
async fn listed_folders_carry_their_path() {
    let cert = test_cert(&[HOST]);
    let (script, _) = envelope_script(vec![1], vec![]);
    let list =
        "* LIST () \".\" INBOX\r\n* LIST () \".\" \"&ATABXw-.Fatura\"\r\n* LIST () NIL \"a/b\"\r\n";
    let srv = start(script.once("LIST", list, "OK done"), &cert).await;
    let mut config = AdapterConfig::new(server(srv.port, Security::ImplicitTls), None);
    config.trust = cert.trust();
    let adapter = ImapAdapter::new(owner(), Arc::new(loopback_guard()), config, TestLogin);
    let listed = adapter.list_folders(&owner()).await.expect("list folders");
    let paths: Vec<Option<Vec<&str>>> = listed
        .iter()
        .map(|m| Some(m.path.as_ref()?.iter().map(String::as_str).collect()))
        .collect();
    assert_eq!(
        paths,
        [
            Some(vec!["INBOX"]),
            Some(vec!["\u{130}\u{15f}", "Fatura"]),
            Some(vec!["a/b"])
        ]
    );
}
