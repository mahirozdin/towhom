// SPDX-License-Identifier: AGPL-3.0-only
//! P7.08 acceptance against scripted SMTP submission servers (blueprint §7.5, ADR-0006,
//! `.claude/rules/sync-send.md`):
//!
//! * TLS only: 587 STARTTLS and 465 implicit TLS work; no STARTTLS offered, STARTTLS refused, bytes injected
//!   after the `220`, a plaintext server on 465 and an untrusted certificate are each refused with no
//!   credential and no `MAIL` sent in plaintext; port 25 is refused; the SSRF guard applies.
//! * Extensions are re-read over TLS; `SIZE`, `8BITMIME` and `SMTPUTF8` are checked before anything is sent
//!   and announced in `MAIL FROM` only when needed.
//! * Stable Message-ID; BCC only in the envelope (the payload has no `Bcc` field); dot-stuffing.
//! * A rejected recipient abandons the whole transaction (`RSET`, no `DATA`).
//! * The DATA boundary: a lost or missing final reply after the marker is `ambiguous_submission` (the server
//!   did receive the whole message) and the session refuses to go on; a `4xx`/`5xx` final reply is a
//!   definite rejection.

mod support;

use std::time::Duration;

use domain::id::OperationId;
use egress::{AddressClass, Deployment, EgressError, EgressGuard, EgressPolicy, Resolve};
use provider_core::ProviderErrorKind;
use provider_imap::{
    Credentials, Envelope, OutgoingMessage, Security, SmtpConfig, SmtpError, SmtpServer,
    SmtpSession, SmtpStage, TlsTrust, stable_message_id,
};
use support::smtp::{AfterData, SmtpScript, start};
use support::{ServerTls, TestCert, loopback_guard, test_cert};

const HOST: &str = "smtp.example.test";
const FULL: &[&str] = &[
    "SIZE 100000",
    "8BITMIME",
    "SMTPUTF8",
    "AUTH PLAIN LOGIN",
    "PIPELINING",
];

fn creds() -> Credentials {
    Credentials::password("alice@example.test", "correct horse")
}

fn op() -> OperationId {
    "01900000-0000-7000-8000-0000000000c1".parse().unwrap()
}

fn server(port: u16, security: Security) -> SmtpServer {
    SmtpServer {
        host: HOST.into(),
        port,
        security,
    }
}

fn starttls() -> ServerTls {
    ServerTls::StartTls {
        reply: "220 2.0.0 ready for TLS",
        inject: false,
    }
}

fn config() -> SmtpConfig {
    SmtpConfig {
        data_timeout: Duration::from_millis(800),
        ..SmtpConfig::default()
    }
}

/// A message with a Bcc field, a UTF-8 subject (optional) and a body line that needs dot-stuffing.
fn message(subject: &str, body: &str) -> Vec<u8> {
    let id = stable_message_id(op(), "example.test").unwrap();
    format!(
        "From: Alice <alice@example.test>\r\nTo: Bob <bob@example.test>\r\n\
         Bcc: Carol <carol@example.test>\r\nSubject: {subject}\r\nMessage-ID: {id}\r\n\
         Date: Wed, 09 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\n{body}"
    )
    .into_bytes()
}

fn envelope() -> Envelope {
    Envelope::new(
        "alice@example.test",
        ["bob@example.test", "carol@example.test"],
    )
    .unwrap()
}

async fn connect(port: u16, security: Security, cert: &TestCert) -> Result<SmtpSession, SmtpError> {
    SmtpSession::connect(
        &loopback_guard(),
        &server(port, security),
        &cert.trust(),
        config(),
    )
    .await
}

async fn logged_in(port: u16, security: Security, cert: &TestCert) -> SmtpSession {
    let mut s = connect(port, security, cert).await.expect("connect");
    s.login(&creds()).await.expect("login");
    s
}

#[tokio::test]
async fn starttls_submission_with_bcc_envelope_only_and_utf8() {
    let cert = test_cert(&[HOST]);
    let srv = start(SmtpScript::new(starttls(), FULL), &cert).await;
    let mut s = logged_in(srv.port, Security::StartTls, &cert).await;
    assert!(
        !s.extensions().has("STARTTLS"),
        "extensions were re-read over TLS"
    );
    assert_eq!(s.extensions().size_limit(), Some(100_000));

    let raw = message("Grüße — çalışma", ".leading dot\r\nbody\r\n");
    let m = OutgoingMessage::prepare(&raw).unwrap();
    let sent = s.submit(&envelope(), &m).await.expect("accepted");
    assert_eq!(
        sent.message_id,
        "<01900000-0000-7000-8000-0000000000c1@example.test>"
    );
    s.quit().await;

    let cmds = srv.commands();
    // Before TLS only EHLO and STARTTLS; the credential and the transaction only over TLS.
    let plain: Vec<&str> = cmds
        .iter()
        .filter(|(tls, _)| !tls)
        .map(|(_, l)| l.as_str())
        .collect();
    assert_eq!(plain, ["EHLO [127.0.0.1]", "STARTTLS"]);
    let lines = srv.lines();
    let mail = lines.iter().find(|l| l.starts_with("MAIL FROM")).unwrap();
    assert_eq!(
        mail,
        &format!(
            "MAIL FROM:<alice@example.test> SIZE={} BODY=8BITMIME SMTPUTF8",
            m.len()
        )
    );
    let rcpts: Vec<&String> = lines.iter().filter(|l| l.starts_with("RCPT")).collect();
    assert_eq!(
        rcpts,
        ["RCPT TO:<bob@example.test>", "RCPT TO:<carol@example.test>"]
    );
    let payloads = srv.payloads();
    assert_eq!(payloads.len(), 1);
    let text = String::from_utf8(payloads[0].clone()).unwrap();
    assert!(!text.to_ascii_lowercase().contains("bcc"), "{text}");
    assert!(
        !text.contains("carol"),
        "the blind recipient is envelope-only"
    );
    assert!(text.contains("To: Bob <bob@example.test>\r\n"));
    assert!(text.contains("Subject: Grüße — çalışma\r\n"));
    assert!(
        text.contains("\r\n\r\n..leading dot\r\nbody\r\n"),
        "dot-stuffed"
    );
    assert!(text.contains(&format!("Message-ID: {}\r\n", sent.message_id)));
}

#[tokio::test]
async fn implicit_tls_with_auth_login_and_plain_ascii() {
    let cert = test_cert(&[HOST]);
    let srv = start(
        SmtpScript::new(ServerTls::Implicit, &["AUTH LOGIN", "8BITMIME"]),
        &cert,
    )
    .await;
    let mut s = logged_in(srv.port, Security::ImplicitTls, &cert).await;
    let m = OutgoingMessage::prepare(&message("plain", "ascii only\r\n")).unwrap();
    s.submit(&envelope(), &m).await.expect("accepted");
    let lines = srv.lines();
    assert!(lines.iter().any(|l| l == "AUTH LOGIN"));
    // No SIZE advertised → no SIZE parameter; ASCII → neither BODY nor SMTPUTF8.
    assert!(lines.contains(&"MAIL FROM:<alice@example.test>".to_string()));
    assert!(srv.commands().iter().all(|(tls, _)| *tls));
}

#[tokio::test]
async fn tls_refusals_never_send_a_credential_in_plaintext() {
    let cert = test_cert(&[HOST]);
    let mut no_starttls = SmtpScript::new(starttls(), FULL);
    no_starttls.ehlo_plain = FULL.iter().map(|s| s.to_string()).collect();
    let cases = [
        (no_starttls, SmtpError::StartTlsUnavailable),
        (
            SmtpScript::new(
                ServerTls::StartTls {
                    reply: "454 4.7.0 TLS not available",
                    inject: false,
                },
                FULL,
            ),
            SmtpError::StartTlsRefused,
        ),
        (
            SmtpScript::new(
                ServerTls::StartTls {
                    reply: "220 2.0.0 go",
                    inject: true,
                },
                FULL,
            ),
            SmtpError::StartTlsInjection,
        ),
    ];
    for (script, want) in cases {
        let srv = start(script, &cert).await;
        let err = connect(srv.port, Security::StartTls, &cert)
            .await
            .unwrap_err();
        assert_eq!(err, want);
        assert_eq!(err.kind(), ProviderErrorKind::Permanent);
        assert!(
            srv.lines()
                .iter()
                .all(|l| l.starts_with("EHLO") || l == "STARTTLS"),
            "{:?}",
            srv.lines()
        );
    }

    // A plaintext server on the implicit-TLS port: handshake fails, nothing readable is sent.
    let plain = start(SmtpScript::new(ServerTls::Plaintext, FULL), &cert).await;
    let err = connect(plain.port, Security::ImplicitTls, &cert)
        .await
        .unwrap_err();
    assert_eq!(err, SmtpError::TlsHandshake);
    assert!(
        !plain
            .lines()
            .iter()
            .any(|l| l.contains("EHLO") || l.contains("AUTH"))
    );

    // An untrusted certificate (public roots only): refused, no plaintext retry.
    let srv = start(SmtpScript::new(ServerTls::Implicit, FULL), &cert).await;
    let err = SmtpSession::connect(
        &loopback_guard(),
        &server(srv.port, Security::ImplicitTls),
        &TlsTrust::public_roots(),
        config(),
    )
    .await
    .unwrap_err();
    assert_eq!(err, SmtpError::TlsHandshake);
    assert!(srv.lines().is_empty());

    // Port 25 is relay, never submission.
    let err = connect(25, Security::StartTls, &cert).await.unwrap_err();
    assert_eq!(err, SmtpError::RelayPortRefused);

    // The official cloud never reaches a loopback server.
    let cloud =
        EgressGuard::with_resolver(EgressPolicy::official_cloud(), support::Loopback::default());
    let err = SmtpSession::connect(
        &cloud,
        &server(srv.port, Security::ImplicitTls),
        &cert.trust(),
        config(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err,
        SmtpError::Egress(EgressError::Denied(AddressClass::Loopback))
    );
}

#[tokio::test]
async fn checks_before_sending_anything() {
    let cert = test_cert(&[HOST]);
    // Wrong password: a definite AUTH rejection.
    let mut script = SmtpScript::new(ServerTls::Implicit, &["SIZE 300", "AUTH PLAIN"]);
    script.password = "something else".into();
    let srv = start(script, &cert).await;
    let mut s = connect(srv.port, Security::ImplicitTls, &cert)
        .await
        .unwrap();
    let small = OutgoingMessage::prepare(&message("x", "y\r\n")).unwrap();
    assert_eq!(
        s.submit(&envelope(), &small).await.unwrap_err(),
        SmtpError::NotAuthenticated
    );
    let err = s.login(&creds()).await.unwrap_err();
    assert_eq!(
        err,
        SmtpError::Rejected {
            stage: SmtpStage::Auth,
            code: 535
        }
    );
    assert_eq!(err.kind(), ProviderErrorKind::Unauthorized);
    // P20.13: the submission server alone refuses; the mailbox sign-in was not refused.
    assert!(!provider_core::ProviderError::from(err).sign_in_refused());

    let srv = start(
        SmtpScript::new(ServerTls::Implicit, &["SIZE 300", "AUTH PLAIN"]),
        &cert,
    )
    .await;
    let mut s = logged_in(srv.port, Security::ImplicitTls, &cert).await;
    let big = OutgoingMessage::prepare(&message("big", &"z".repeat(400))).unwrap();
    assert_eq!(
        s.submit(&envelope(), &big).await.unwrap_err(),
        SmtpError::TooLarge
    );
    let utf8 = OutgoingMessage::prepare(&message("Grüße", "y\r\n")).unwrap();
    assert_eq!(
        s.submit(&envelope(), &utf8).await.unwrap_err(),
        SmtpError::SmtpUtf8Unsupported
    );
    let eight = OutgoingMessage::prepare(&message("x", "Grüße\r\n")).unwrap();
    assert_eq!(
        s.submit(&envelope(), &eight).await.unwrap_err(),
        SmtpError::EightBitUnsupported
    );
    let intl = Envelope::new("alice@example.test", ["müller@example.test"]).unwrap();
    assert_eq!(
        s.submit(&intl, &small).await.unwrap_err(),
        SmtpError::SmtpUtf8Unsupported
    );
    assert!(
        !srv.lines().iter().any(|l| l.starts_with("MAIL")),
        "nothing was started: {:?}",
        srv.lines()
    );
    // The session is still usable for a message that fits.
    s.submit(&envelope(), &small).await.expect("accepted");
}

#[tokio::test]
async fn rejected_recipient_abandons_the_whole_transaction() {
    let cert = test_cert(&[HOST]);
    let srv = start(
        SmtpScript::new(ServerTls::Implicit, FULL)
            .reply("RCPT TO:<CAROL", "550 5.1.1 no such user"),
        &cert,
    )
    .await;
    let mut s = logged_in(srv.port, Security::ImplicitTls, &cert).await;
    let m = OutgoingMessage::prepare(&message("x", "y\r\n")).unwrap();
    let err = s.submit(&envelope(), &m).await.unwrap_err();
    assert_eq!(
        err,
        SmtpError::Rejected {
            stage: SmtpStage::RcptTo,
            code: 550
        }
    );
    assert_eq!(err.kind(), ProviderErrorKind::Permanent);
    let lines = srv.lines();
    assert!(lines.contains(&"RSET".to_string()));
    assert!(!lines.contains(&"DATA".to_string()), "no partial send");
    assert!(srv.payloads().is_empty());
    // After RSET the same session can send to the valid recipient.
    let only_bob = Envelope::new("alice@example.test", ["bob@example.test"]).unwrap();
    s.submit(&only_bob, &m).await.expect("accepted");
    assert_eq!(srv.payloads().len(), 1);
}

#[tokio::test]
async fn lost_final_reply_is_ambiguous_and_never_retried() {
    let cert = test_cert(&[HOST]);
    for after in [AfterData::Close, AfterData::Silent] {
        let mut script = SmtpScript::new(ServerTls::Implicit, FULL);
        script.after_data = after.clone();
        let srv = start(script, &cert).await;
        let mut s = logged_in(srv.port, Security::ImplicitTls, &cert).await;
        let m = OutgoingMessage::prepare(&message("x", "y\r\n")).unwrap();
        let err = s.submit(&envelope(), &m).await.unwrap_err();
        assert_eq!(err, SmtpError::Ambiguous, "{after:?}");
        assert_eq!(err.kind(), ProviderErrorKind::AmbiguousSubmission);
        assert_eq!(err.code(), "ambiguous_submission");
        // The server holds the whole message: a blind retry would duplicate it.
        assert_eq!(srv.payloads().len(), 1);
        // The session refuses to continue; nothing more reaches the server.
        let before = srv.lines().len();
        assert_eq!(
            s.submit(&envelope(), &m).await.unwrap_err(),
            SmtpError::ConnectionClosed
        );
        assert_eq!(srv.lines().len(), before);
        assert_eq!(srv.payloads().len(), 1);
    }
}

#[tokio::test]
async fn final_reply_rejections_are_definite() {
    let cert = test_cert(&[HOST]);
    for (reply, code, kind) in [
        ("554 5.7.1 rejected", 554, ProviderErrorKind::Permanent),
        ("451 4.3.0 try later", 451, ProviderErrorKind::Transient),
    ] {
        let mut script = SmtpScript::new(ServerTls::Implicit, FULL);
        script.after_data = AfterData::Reply(reply.into());
        let srv = start(script, &cert).await;
        let mut s = logged_in(srv.port, Security::ImplicitTls, &cert).await;
        let m = OutgoingMessage::prepare(&message("x", "y\r\n")).unwrap();
        let err = s.submit(&envelope(), &m).await.unwrap_err();
        assert_eq!(
            err,
            SmtpError::Rejected {
                stage: SmtpStage::EndOfData,
                code
            }
        );
        assert_eq!(err.kind(), kind);
    }
    // DATA itself refused: nothing transferred.
    let srv = start(
        SmtpScript::new(ServerTls::Implicit, FULL).reply("DATA", "554 5.5.1 no valid recipients"),
        &cert,
    )
    .await;
    let mut s = logged_in(srv.port, Security::ImplicitTls, &cert).await;
    let m = OutgoingMessage::prepare(&message("x", "y\r\n")).unwrap();
    assert_eq!(
        s.submit(&envelope(), &m).await.unwrap_err(),
        SmtpError::Rejected {
            stage: SmtpStage::Data,
            code: 554
        }
    );
    assert!(srv.payloads().is_empty());
}

/// Two addresses for every name; the first one accepts TCP and closes, so it never gets through TLS.
struct Two;

impl Two {
    const DEAD_END: [u8; 4] = [127, 74, 0, 1];

    async fn guard(port: u16) -> EgressGuard<Self> {
        let dead_end =
            tokio::net::TcpListener::bind(std::net::SocketAddr::from((Self::DEAD_END, port)))
                .await
                .unwrap();
        tokio::spawn(async move { while dead_end.accept().await.is_ok() {} });
        let policy =
            EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]).unwrap();
        EgressGuard::with_resolver(policy, Self)
    }
}

impl Resolve for Two {
    async fn lookup(&self, _: &str, port: u16) -> std::io::Result<Vec<std::net::SocketAddr>> {
        Ok([Self::DEAD_END, [127, 0, 0, 1]]
            .map(|ip| (ip, port).into())
            .to_vec())
    }
}

/// P23 root cause: an address that accepts TCP but is no submission server does not hide the one behind it.
#[tokio::test]
async fn an_address_that_does_not_get_through_tls_leaves_its_turn_to_the_next() {
    let cert = test_cert(&[HOST]);
    for (tls, security) in [
        (starttls(), Security::StartTls),
        (ServerTls::Implicit, Security::ImplicitTls),
    ] {
        let srv = start(SmtpScript::new(tls, FULL), &cert).await;
        let guard = Two::guard(srv.port).await;
        let server = server(srv.port, security);
        let mut s = SmtpSession::connect(&guard, &server, &cert.trust(), config())
            .await
            .expect("the second address");
        s.login(&creds()).await.expect("login");
    }
}
