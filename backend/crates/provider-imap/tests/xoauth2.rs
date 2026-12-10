// SPDX-License-Identifier: AGPL-3.0-only
//! P8.05 acceptance, wire leg: SASL `XOAUTH2` on IMAP and SMTP submission against scripted TLS servers
//! (blueprint §7.3, ADR-0009; `.claude/rules/credentials.md`). Expected values come from the XOAUTH2 format
//! (`user=…^Aauth=Bearer …^A^A`, base64), RFC 7628 §3.2.2 (error challenge answered with an empty response) and
//! Microsoft's documented refusals ("User is authenticated but not connected", `5.7.139` SMTP AUTH disabled),
//! never from the code.
//!
//! * A valid token logs in, with the initial response (`SASL-IR`) or after the server's `+`.
//! * A refused token is `token_rejected` (refresh once, then reconnect): the `401` challenge is answered with an
//!   empty line; a Microsoft-style bare `NO` is the same refusal.
//! * IMAP switched off for the mailbox → `imap_disabled`; SMTP AUTH switched off → `smtp_auth_disabled` (both a
//!   permission problem for the admin, not a token problem).
//! * No `AUTH=XOAUTH2` / `AUTH XOAUTH2` offered, or a token with a control character: nothing is sent.
//! * `Debug` never prints the token.

mod support;

use provider_core::ProviderErrorKind;
use provider_imap::{
    ImapError, ImapServer, ImapSession, Limits, OAuthBearer, Security, SmtpConfig, SmtpError,
    SmtpServer, SmtpSession,
};
use support::smtp::{SmtpScript, start as start_smtp};
use support::{Script, ServerTls, TestCert, loopback_guard, start, test_cert, xoauth2_b64};

const IMAP_HOST: &str = "imap.example.test";
const SMTP_HOST: &str = "smtp.example.test";
const USER: &str = "alice@example.test";
const TOKEN: &str = "access-token-1";

fn bearer(token: &str) -> OAuthBearer {
    OAuthBearer::new(USER, token)
}

async fn imap(script: Script) -> (support::Server, ImapSession, TestCert) {
    let cert = test_cert(&[IMAP_HOST]);
    let srv = start(script, &cert).await;
    let s = ImapSession::connect(
        &loopback_guard(),
        &ImapServer {
            host: IMAP_HOST.into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        &cert.trust(),
        Limits::default(),
    )
    .await
    .expect("connect");
    (srv, s, cert)
}

fn sasl_lines(srv: &support::Server) -> Vec<String> {
    srv.commands().into_iter().map(|(_, l)| l).collect()
}

#[test]
fn the_initial_response_has_the_xoauth2_shape() {
    // Spelled out from the format, not from the implementation.
    assert_eq!(
        xoauth2_b64(
            "someuser@example.com",
            "ya29.vF9dft4qmTc2Nvb3RlckBhdHRhdmlzdGEuY29tCg"
        ),
        "dXNlcj1zb21ldXNlckBleGFtcGxlLmNvbQFhdXRoPUJlYXJlciB5YTI5LnZGOWRmdDRxbVRjMk52YjNSbGNrQmhkSFJoZG1semRHRXVZMjl0Q2cBAQ=="
    );
    let debug = format!("{:?}", bearer(TOKEN));
    assert!(!debug.contains(TOKEN), "{debug}");
}

#[tokio::test]
async fn imap_xoauth2_with_initial_response() {
    let (srv, mut s, _cert) = imap(Script::new(
        ServerTls::Implicit,
        "IMAP4rev1 SASL-IR AUTH=XOAUTH2 AUTH=PLAIN",
    ))
    .await;
    s.login_xoauth2(&bearer(TOKEN)).await.expect("login");
    assert!(s.is_authenticated());
    let lines = sasl_lines(&srv);
    let expected = xoauth2_b64(USER, TOKEN);
    assert!(
        lines
            .iter()
            .any(|l| l.ends_with(&format!("AUTHENTICATE XOAUTH2 {expected}"))),
        "{lines:?}"
    );
    assert!(srv.commands().iter().all(|(tls, _)| *tls), "TLS only");
}

#[tokio::test]
async fn imap_xoauth2_without_sasl_ir_answers_the_continuation() {
    let (srv, mut s, _cert) =
        imap(Script::new(ServerTls::Implicit, "IMAP4rev1 AUTH=XOAUTH2")).await;
    s.login_xoauth2(&bearer(TOKEN)).await.expect("login");
    assert!(s.is_authenticated());
    let lines = sasl_lines(&srv);
    assert!(
        lines.iter().any(|l| l.ends_with("AUTHENTICATE XOAUTH2")),
        "{lines:?}"
    );
    assert!(
        lines.contains(&format!("<sasl {}>", xoauth2_b64(USER, TOKEN))),
        "{lines:?}"
    );
}

#[tokio::test]
async fn imap_refused_token_answers_the_challenge_and_is_token_rejected() {
    let (srv, mut s, _cert) = imap(Script::new(
        ServerTls::Implicit,
        "IMAP4rev1 SASL-IR AUTH=XOAUTH2",
    ))
    .await;
    let err = s.login_xoauth2(&bearer("expired-token")).await.unwrap_err();
    assert_eq!(err, ImapError::TokenRejected);
    assert_eq!(err.code(), "imap_token_rejected");
    assert_eq!(err.kind(), ProviderErrorKind::Unauthorized);
    assert!(!s.is_authenticated());
    // RFC 7628 §3.2.3: the client answers the error challenge with an empty response.
    assert!(
        sasl_lines(&srv).contains(&"<challenge answer \"\\r\\n\">".to_string()),
        "{:?}",
        sasl_lines(&srv)
    );
}

#[tokio::test]
async fn imap_microsoft_style_bare_no_is_token_rejected() {
    let mut script = Script::new(ServerTls::Implicit, "IMAP4rev1 SASL-IR AUTH=XOAUTH2");
    script.xoauth2_challenge = None;
    script.login_failure = "NO AUTHENTICATE failed.".into();
    let (_srv, mut s, _cert) = imap(script).await;
    let err = s.login_xoauth2(&bearer("expired-token")).await.unwrap_err();
    assert_eq!(err, ImapError::TokenRejected);
}

#[tokio::test]
async fn imap_switched_off_for_the_mailbox_is_imap_disabled() {
    let mut script = Script::new(ServerTls::Implicit, "IMAP4rev1 SASL-IR AUTH=XOAUTH2");
    script.xoauth2_challenge = None;
    script.bearer = "not-this-one".into();
    script.login_failure = "NO User is authenticated but not connected.".into();
    let (_srv, mut s, _cert) = imap(script).await;
    let err = s.login_xoauth2(&bearer(TOKEN)).await.unwrap_err();
    assert_eq!(err, ImapError::ImapDisabled);
    assert_eq!(err.code(), "imap_disabled");
    assert_eq!(err.kind(), ProviderErrorKind::PermissionDenied);
}

#[tokio::test]
async fn imap_without_xoauth2_or_with_a_broken_token_sends_nothing() {
    let (srv, mut s, _cert) = imap(Script::new(ServerTls::Implicit, "IMAP4rev1 AUTH=PLAIN")).await;
    assert_eq!(
        s.login_xoauth2(&bearer(TOKEN)).await.unwrap_err(),
        ImapError::NoLoginMechanism
    );
    assert!(!sasl_lines(&srv).iter().any(|l| l.contains("AUTHENTICATE")));

    let (srv, mut s, _cert) = imap(Script::new(
        ServerTls::Implicit,
        "IMAP4rev1 SASL-IR AUTH=XOAUTH2",
    ))
    .await;
    assert_eq!(
        s.login_xoauth2(&bearer("tok\u{1}auth=Bearer other"))
            .await
            .unwrap_err(),
        ImapError::InvalidRequest
    );
    assert!(!sasl_lines(&srv).iter().any(|l| l.contains("AUTHENTICATE")));
}

const SMTP_EHLO: &[&str] = &["SIZE 100000", "AUTH PLAIN LOGIN XOAUTH2", "PIPELINING"];

async fn smtp(script: SmtpScript) -> (support::smtp::SmtpServerHandle, SmtpSession, TestCert) {
    let cert = test_cert(&[SMTP_HOST]);
    let srv = start_smtp(script, &cert).await;
    let s = SmtpSession::connect(
        &loopback_guard(),
        &SmtpServer {
            host: SMTP_HOST.into(),
            port: srv.port,
            security: Security::ImplicitTls,
        },
        &cert.trust(),
        SmtpConfig::default(),
    )
    .await
    .expect("connect");
    (srv, s, cert)
}

#[tokio::test]
async fn smtp_xoauth2_with_a_valid_token() {
    let (srv, mut s, _cert) = smtp(SmtpScript::new(ServerTls::Implicit, SMTP_EHLO)).await;
    s.login_xoauth2(&bearer(TOKEN)).await.expect("login");
    let expected = format!("AUTH XOAUTH2 {}", xoauth2_b64(USER, TOKEN));
    assert!(srv.lines().contains(&expected), "{:?}", srv.lines());
}

#[tokio::test]
async fn smtp_refused_token_answers_the_challenge_and_is_token_rejected() {
    let (srv, mut s, _cert) = smtp(SmtpScript::new(ServerTls::Implicit, SMTP_EHLO)).await;
    let err = s.login_xoauth2(&bearer("expired-token")).await.unwrap_err();
    assert_eq!(err, SmtpError::TokenRejected);
    assert_eq!(err.code(), "smtp_token_rejected");
    assert_eq!(err.kind(), ProviderErrorKind::Unauthorized);
    let lines = srv.lines();
    let at = lines
        .iter()
        .position(|l| l.starts_with("AUTH XOAUTH2"))
        .expect("auth sent");
    assert_eq!(lines.get(at + 1).map(String::as_str), Some(""), "{lines:?}");
}

#[tokio::test]
async fn smtp_auth_disabled_for_the_tenant_is_its_own_error() {
    let mut script = SmtpScript::new(ServerTls::Implicit, SMTP_EHLO);
    script.xoauth2_challenge = None;
    script.bearer = "not-this-one".into();
    script.xoauth2_failure =
        "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled \
                              for the Tenant."
            .into();
    let (_srv, mut s, _cert) = smtp(script).await;
    let err = s.login_xoauth2(&bearer(TOKEN)).await.unwrap_err();
    assert_eq!(err, SmtpError::SmtpAuthDisabled);
    assert_eq!(err.code(), "smtp_auth_disabled");
    assert_eq!(err.kind(), ProviderErrorKind::PermissionDenied);
}

#[tokio::test]
async fn smtp_microsoft_style_535_is_token_rejected() {
    let mut script = SmtpScript::new(ServerTls::Implicit, SMTP_EHLO);
    script.xoauth2_challenge = None;
    script.xoauth2_failure = "535 5.7.3 Authentication unsuccessful".into();
    let (_srv, mut s, _cert) = smtp(script).await;
    assert_eq!(
        s.login_xoauth2(&bearer("expired-token")).await.unwrap_err(),
        SmtpError::TokenRejected
    );
}

#[tokio::test]
async fn smtp_without_xoauth2_sends_nothing() {
    let (srv, mut s, _cert) =
        smtp(SmtpScript::new(ServerTls::Implicit, &["AUTH PLAIN LOGIN"])).await;
    assert_eq!(
        s.login_xoauth2(&bearer(TOKEN)).await.unwrap_err(),
        SmtpError::NoLoginMechanism
    );
    assert!(!srv.lines().iter().any(|l| l.starts_with("AUTH")));
}
