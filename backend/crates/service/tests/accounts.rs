// SPDX-License-Identifier: AGPL-3.0-only
//! P8.04 acceptance: connect and disconnect a mailbox account (blueprint §7.2, §9.2, §13.2, §14.3; ADR-0005,
//! ADR-0009, ADR-0010, ADR-0011; I-06, I-09, I-10).
//!
//! Expected behaviour comes from docs/api/rest.md (endpoint map: connect = preset + credential or OAuth start;
//! disconnect = manage + step-up), blueprint §9.2 ("disconnecting a mailbox revokes credentials, cancels jobs,
//! deletes its metadata and classification, and removes related webhook/agent access") and the credential rules
//! (.claude/rules/credentials.md), not from the implementation:
//!
//! * connect with a password / app password stores the credential only in the vault: the address and the secret
//!   appear nowhere in the database in plaintext; the account starts `pending`, the caller gets a `manage` grant,
//!   the connect is audited;
//! * an OAuth-only preset starts `auth_required` with no credential and asks for the OAuth authorization;
//! * the preset table decides protocol and auth method; malformed requests change nothing;
//! * the same idempotency key + payload replays, another payload conflicts; the same address (any case) cannot be
//!   connected twice in one organization;
//! * a failed vault write leaves no account behind;
//! * disconnect needs a manage grant (read-only 403, ungranted/foreign 404) and a recent authentication
//!   (`step_up_required`, audited as denied);
//! * the cascade deletes the credential, every row of the account in every table, cancels its jobs and scheduled
//!   sends, removes the account from agent grants and webhook endpoints (revoking / disabling those left with
//!   none) and leaves other accounts untouched; a repeat is 404;
//! * until the vault holds the credential of a new account no worker can claim it (P20.13);
//! * a refused password is replaced in the same account (P20.13, ADR-0033): mail, corrections, grants and scheduled sends
//!   stay, the state moves to `pending` and is announced; a failing vault changes nothing; a repeated key stores nothing;
//! * every refused or failed renewal of a visible account is audited once, a replay and a `404` never; a read-only grantee's
//!   `403` is audited as denied; the quota bounds the rows (P20.19).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{MailboxAccountId, MessageId, OrganizationId, UserId};
use provider_presets::{ImapServer, JmapServer, ManualSettings, Security, SmtpServer};
use service::accounts::{
    AccountsConfig, ConnectNext, ConnectRequest, CredentialMethod, CredentialVault, VaultFuture,
};
use service::actions::{ActionKind, ActionRequest};
use service::harness::*;
use service::{Caller, Limit, QuotaConfig, Service, ServiceConfig, ServiceError};
use storage::harness;
use storage::vault::{AuthMethod, FileKek, SecretBytes, VaultError, VaultWriter};

const ADDRESS: &str = "Ayşe.Kaya@Example.COM";
const SECRET: &str = "abcd efgh ijkl mnop çğış";

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("fixture id")
}

/// A caller whose session authenticated just now (fresh for step-up).
fn fresh(user: &str, org: Option<&str>) -> Caller {
    Caller {
        user: id::<UserId>(user),
        organization: org.map(id::<OrganizationId>),
        authenticated_at_s: Some(now_s()),
    }
}

fn now_s() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

fn connect(
    preset: &str,
    protocol: &str,
    email: &str,
    method: CredentialMethod,
    secret: Option<&str>,
) -> ConnectRequest {
    ConnectRequest {
        provider_preset: preset.to_owned(),
        protocol: protocol.to_owned(),
        kind: None,
        email: email.to_owned(),
        method,
        secret: secret.map(SecretBytes::copy_from_str),
        servers: None,
    }
}

/// IMAP + submission servers the user names (preset `other`).
fn imap_servers(host: &str) -> ManualSettings {
    ManualSettings {
        imap: Some(ImapServer {
            host: format!("imap.{host}"),
            port: 993,
            security: Security::ImplicitTls,
        }),
        smtp: Some(SmtpServer {
            host: format!("smtp.{host}"),
            port: 587,
            security: Security::StartTls,
        }),
        jmap: None,
    }
}

fn jmap_servers(url: &str) -> ManualSettings {
    ManualSettings {
        imap: None,
        smtp: None,
        jmap: Some(JmapServer::SessionUrl(url.to_owned())),
    }
}

fn with_servers(mut r: ConnectRequest, servers: ManualSettings) -> ConnectRequest {
    r.servers = Some(servers);
    r
}

fn app_password(preset: &str, protocol: &str, email: &str) -> ConnectRequest {
    connect(
        preset,
        protocol,
        email,
        CredentialMethod::AppPassword,
        Some(SECRET),
    )
}

async fn secrets(f: &ApiFixture, account: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM provider_secrets WHERE mailbox_account_id = '{account}'"
    ))
    .await
}

async fn accounts(f: &ApiFixture) -> i64 {
    f.count("SELECT count(*) FROM mailbox_accounts").await
}

async fn audits(f: &ApiFixture, action: &str, outcome: &str, account: &str) -> i64 {
    f.count(&format!(
        "SELECT count(*) FROM audit_events
          WHERE action = '{action}' AND outcome = '{outcome}' AND target_ref = 'mailbox_account:{account}'"
    ))
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_and_disconnect_against_postgres() {
    let f = ApiFixture::start().await.expect("fixture");
    let personal = connect_with_app_password(&f).await;
    connect_oauth_start(&f).await;
    connect_validation(&f).await;
    connect_cross_tenant(&f).await;
    connect_vault_failure_leaves_nothing(&f).await;
    disconnect_access_and_step_up(&f).await;
    disconnect_cascade(&f).await;
    disconnect_connected_account(&f, personal).await;
    unconfigured_service(&f).await;
}

/// Returns the connected account.
async fn connect_with_app_password(f: &ApiFixture) -> MailboxAccountId {
    let me = fresh(U_PERSONAL, None);
    let req = app_password("icloud", "imap", ADDRESS);
    let c = f
        .service
        .connect_account(&me, "key-1", &req, Some("req-connect-1"))
        .await
        .expect("connect");
    assert_eq!(c.next, ConnectNext::None);
    assert_eq!(c.account.connection_state, "pending");
    assert_eq!(c.account.kind, "personal");
    assert_eq!(c.account.protocol, "imap");
    assert_eq!(c.account.provider_preset, "icloud");
    let account = c.account.account;
    let a = account.to_string();
    assert_eq!(
        f.count(&format!(
            "SELECT revision FROM mailbox_accounts WHERE id = '{a}' AND connection_state = 'pending'"
        ))
        .await,
        c.account.revision,
        "the client's row is the stored one"
    );

    // The account lives in the caller's personal organization, the credential in the vault only.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id = '{a}' AND organization_id = '{ORG_P}'"
        ))
        .await,
        1
    );
    assert_eq!(secrets(f, &a).await, 1);
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM provider_secrets WHERE mailbox_account_id = '{a}' AND auth_method = 'app_password'"
        ))
        .await,
        1
    );
    // The caller holds a manage grant: the snapshot is readable.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_grants WHERE mailbox_account_id = '{a}' AND scope = 'manage'
                AND grantee_membership_id = '01900000-0000-7000-8000-00000003c001'"
        ))
        .await,
        1
    );
    f.service
        .snapshot(&me, account, None, None)
        .await
        .expect("snapshot of the new account");
    assert_eq!(audits(f, "mailbox.connect", "succeeded", &a).await, 1);
    // Neither the address (in any normalization) nor the secret is stored in plaintext anywhere (I-06, I-10).
    let hits = f
        .canary_hits(&[
            ADDRESS,
            "ayşe.kaya@example.com",
            "Ayşe.Kaya",
            SECRET,
            "ijkl mnop",
        ])
        .await;
    assert!(hits.is_empty(), "plaintext found: {hits:?}");

    // Same key, same payload: replay, nothing new (the credential is not stored again).
    let before = accounts(f).await;
    let again = f
        .service
        .connect_account(&me, "key-1", &req, Some("req-connect-2"))
        .await
        .expect("replay");
    assert_eq!(again.account.account, account);
    assert_eq!(accounts(f).await, before);
    assert_eq!(secrets(f, &a).await, 1);
    // Same key, other payload: conflict.
    assert_eq!(
        f.service
            .connect_account(
                &me,
                "key-1",
                &app_password("icloud", "imap", "other@example.com"),
                None,
            )
            .await,
        Err(ServiceError::Conflict)
    );
    // The same address in another spelling under a new key: already connected.
    assert_eq!(
        f.service
            .connect_account(
                &me,
                "key-2",
                &app_password("icloud", "imap", "  ayşe.kaya@EXAMPLE.com "),
                None,
            )
            .await,
        Err(ServiceError::AlreadyConnected)
    );
    assert_eq!(accounts(f).await, before);
    account
}

async fn connect_oauth_start(f: &ApiFixture) {
    let me = fresh(U_PERSONAL, None);
    let c = f
        .service
        .connect_account(
            &me,
            "oauth-1",
            &connect(
                "outlook_com",
                "imap",
                "someone@outlook.com",
                CredentialMethod::OAuth2,
                None,
            ),
            None,
        )
        .await
        .expect("oauth start");
    assert_eq!(c.next, ConnectNext::OAuthAuthorization);
    assert_eq!(c.account.connection_state, "auth_required");
    assert_eq!(secrets(f, &c.account.account.to_string()).await, 0);
}

async fn connect_validation(f: &ApiFixture) {
    let me = fresh(U_PERSONAL, None);
    let before = accounts(f).await;
    let long = "x".repeat(4097);
    let cases: Vec<(&str, ConnectRequest)> = vec![
        (
            "unknown preset",
            app_password("hotmail", "imap", "a@example.com"),
        ),
        (
            "protocol not offered",
            app_password("gmail", "jmap", "a@gmail.com"),
        ),
        (
            "unknown protocol",
            app_password("gmail", "pop3", "a@gmail.com"),
        ),
        (
            "gmail takes no password",
            connect(
                "gmail",
                "imap",
                "a@gmail.com",
                CredentialMethod::Password,
                Some("pw"),
            ),
        ),
        (
            "gmail takes no oauth",
            connect(
                "gmail",
                "imap",
                "a@gmail.com",
                CredentialMethod::OAuth2,
                None,
            ),
        ),
        (
            "outlook is oauth only",
            app_password("outlook_com", "imap", "a@outlook.com"),
        ),
        (
            "oauth takes no secret",
            connect(
                "outlook_com",
                "imap",
                "a@outlook.com",
                CredentialMethod::OAuth2,
                Some("x"),
            ),
        ),
        (
            "other has no oauth provider",
            connect(
                "other",
                "imap",
                "a@example.org",
                CredentialMethod::OAuth2,
                None,
            ),
        ),
        (
            "missing secret",
            connect(
                "icloud",
                "imap",
                "a@icloud.com",
                CredentialMethod::AppPassword,
                None,
            ),
        ),
        (
            "empty secret",
            connect(
                "icloud",
                "imap",
                "a@icloud.com",
                CredentialMethod::AppPassword,
                Some(""),
            ),
        ),
        (
            "oversized secret",
            connect(
                "icloud",
                "imap",
                "a@icloud.com",
                CredentialMethod::AppPassword,
                Some(&long),
            ),
        ),
        (
            "fastmail jmap needs an api token",
            app_password("fastmail", "jmap", "a@fastmail.com"),
        ),
        ("no at sign", app_password("icloud", "imap", "icloud.com")),
        ("no domain dot", app_password("icloud", "imap", "a@icloud")),
        (
            "two at signs",
            app_password("icloud", "imap", "a@b@icloud.com"),
        ),
        (
            "display name",
            app_password("icloud", "imap", "A <a@icloud.com>"),
        ),
        ("empty", app_password("icloud", "imap", "")),
        (
            "too long",
            app_password("icloud", "imap", &format!("{}@icloud.com", "a".repeat(250))),
        ),
        ("bad kind", {
            let mut r = app_password("icloud", "imap", "k@icloud.com");
            r.kind = Some("team".to_owned());
            r
        }),
        // P8.25: servers belong to the per-server presets only, must fit the protocol and pass the policy.
        (
            "fixed preset takes no servers",
            with_servers(
                app_password("icloud", "imap", "s@icloud.com"),
                imap_servers("evil.example"),
            ),
        ),
        (
            "other needs servers",
            connect(
                "other",
                "imap",
                "s@mail.example.org",
                CredentialMethod::Password,
                Some("pw"),
            ),
        ),
        (
            "jmap servers for an imap account",
            with_servers(
                connect(
                    "other",
                    "imap",
                    "s@mail.example.org",
                    CredentialMethod::Password,
                    Some("pw"),
                ),
                jmap_servers("https://mail.example.org/jmap"),
            ),
        ),
        (
            "imap servers for a stalwart (jmap) account",
            with_servers(
                connect(
                    "stalwart",
                    "jmap",
                    "s@mail.example.org",
                    CredentialMethod::Password,
                    Some("pw"),
                ),
                imap_servers("mail.example.org"),
            ),
        ),
        ("relay port", {
            let mut servers = imap_servers("mail.example.org");
            servers.smtp.as_mut().unwrap().port = 25;
            with_servers(
                connect(
                    "other",
                    "imap",
                    "s@mail.example.org",
                    CredentialMethod::Password,
                    Some("pw"),
                ),
                servers,
            )
        }),
        (
            "plain http session url",
            with_servers(
                connect(
                    "stalwart",
                    "jmap",
                    "s@mail.example.org",
                    CredentialMethod::Password,
                    Some("pw"),
                ),
                jmap_servers("http://mail.example.org/jmap"),
            ),
        ),
    ];
    for (n, (why, req)) in cases.iter().enumerate() {
        let got = f
            .service
            .connect_account(&me, &format!("bad-{n}"), req, None)
            .await;
        assert!(
            matches!(got, Err(ServiceError::BadRequest(_))),
            "{why}: {got:?}"
        );
    }
    for key in ["", &"k".repeat(256), "a\nb"] {
        assert!(matches!(
            f.service
                .connect_account(
                    &me,
                    key,
                    &app_password("icloud", "imap", "k@icloud.com"),
                    None
                )
                .await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    assert_eq!(
        accounts(f).await,
        before,
        "a refused connect stores nothing"
    );
    // Allowed variants: Fastmail over IMAP with an app password, Other with a password, a shared account.
    let mut shared = app_password("fastmail", "imap", "team@fastmail.com");
    shared.kind = Some("shared".to_owned());
    let c = f
        .service
        .connect_account(&me, "ok-fastmail", &shared, None)
        .await
        .expect("fastmail imap");
    assert_eq!(c.account.kind, "shared");
    let other = with_servers(
        connect(
            "other",
            "imap",
            "me@mail.example.org",
            CredentialMethod::Password,
            Some("pw"),
        ),
        imap_servers("posta-sunucusu.example.org"),
    );
    let c = f
        .service
        .connect_account(&me, "ok-other", &other, None)
        .await
        .expect("other with password and its servers");
    // P8.25: the servers are stored with the account, field-encrypted (no host in plaintext).
    let a = c.account.account.to_string();
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts
              WHERE id = '{a}' AND servers_enc IS NOT NULL
                AND position(convert_to('posta-sunucusu', 'UTF8') in servers_enc) = 0
                AND get_byte(servers_enc, 0) = 1"
        ))
        .await,
        1
    );
    // Same key and payload replays; the same key with other servers is another payload.
    let again = f
        .service
        .connect_account(&me, "ok-other", &other, None)
        .await
        .expect("replay");
    assert_eq!(again.account.account, c.account.account);
    let moved = with_servers(
        connect(
            "other",
            "imap",
            "me@mail.example.org",
            CredentialMethod::Password,
            Some("pw"),
        ),
        imap_servers("another.example.org"),
    );
    assert!(matches!(
        f.service
            .connect_account(&me, "ok-other", &moved, None)
            .await,
        Err(ServiceError::Conflict)
    ));
    // Stalwart: servers optional (well-known on the address domain); with a session URL they are stored.
    let plain = f
        .service
        .connect_account(
            &me,
            "ok-stalwart",
            &connect(
                "stalwart",
                "jmap",
                "me@stalwart.example.org",
                CredentialMethod::Password,
                Some("pw"),
            ),
            None,
        )
        .await
        .expect("stalwart without servers");
    let named = f
        .service
        .connect_account(
            &me,
            "ok-stalwart-named",
            &with_servers(
                connect(
                    "stalwart",
                    "jmap",
                    "you@stalwart.example.org",
                    CredentialMethod::Password,
                    Some("pw"),
                ),
                jmap_servers("https://jmap.stalwart.example.org/jmap/session"),
            ),
            None,
        )
        .await
        .expect("stalwart with a session url");
    for (account, stored) in [(plain, 0), (named, 1)] {
        let a = account.account.account.to_string();
        assert_eq!(
            f.count(&format!(
                "SELECT count(*) FROM mailbox_accounts WHERE id = '{a}' AND servers_enc IS NOT NULL"
            ))
            .await,
            stored
        );
    }
}

async fn connect_cross_tenant(f: &ApiFixture) {
    let req = app_password("icloud", "imap", "x@icloud.com");
    // No membership anywhere; a foreign organization; an unknown organization.
    for (who, org) in [
        (U_OUTSIDER, None),
        (U_OWNER_B, Some(ORG_A)),
        (U_OWNER_A, Some(ORG_UNKNOWN)),
    ] {
        assert_eq!(
            f.service
                .connect_account(&fresh(who, org), "x-1", &req, None)
                .await
                .map(|c| c.account.account),
            Err(ServiceError::NotFound),
            "{who} in {org:?}"
        );
    }
    // A plain member connects into their organization and manages what they connected.
    let c = f
        .service
        .connect_account(&fresh(U_NOGRANT_A, Some(ORG_A)), "member-1", &req, None)
        .await
        .expect("member connects");
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id = '{}' AND organization_id = '{ORG_A}'",
            c.account.account
        ))
        .await,
        1
    );
    // The same address may be connected in another organization (identity is unique per organization).
    f.service
        .connect_account(&fresh(U_OWNER_B, Some(ORG_B)), "b-1", &req, None)
        .await
        .expect("same address in another organization");
    // Another organization's member cannot replay a key of A's member.
    assert_eq!(
        f.service
            .connect_account(&fresh(U_OWNER_A, Some(ORG_A)), "member-1", &req, None)
            .await
            .map(|c| c.account.account),
        Err(ServiceError::AlreadyConnected),
        "a key is per membership: A's owner does not replay the member's connect"
    );
}

/// A vault that refuses every write.
struct BrokenVault;

impl CredentialVault for BrokenVault {
    fn store<'a>(
        &'a self,
        _: OrganizationId,
        _: MailboxAccountId,
        _: AuthMethod,
        _: &'a SecretBytes,
    ) -> VaultFuture<'a, ()> {
        Box::pin(async { Err(VaultError::Database(Some("57P01".to_owned()))) })
    }

    fn delete(&self, _: OrganizationId, _: MailboxAccountId) -> VaultFuture<'_, bool> {
        Box::pin(async { Err(VaultError::Database(Some("57P01".to_owned()))) })
    }
}

fn service_with(f: &ApiFixture, vault: Box<dyn CredentialVault>) -> Service {
    Service::new(f.app_pool().clone(), keyring(), ServiceConfig::default()).with_accounts(
        AccountsConfig {
            vault,
            field_roots: vec![(1, zeroize::Zeroizing::new(FIELD_ROOT.to_vec()))],
            field_current: 1,
            step_up_max_age_s: 300,
        },
    )
}

async fn connect_vault_failure_leaves_nothing(f: &ApiFixture) {
    let broken = service_with(f, Box::new(BrokenVault));
    let before = accounts(f).await;
    let got = broken
        .connect_account(
            &fresh(U_PERSONAL, None),
            "broken-1",
            &app_password("yahoo", "imap", "v@yahoo.com"),
            Some("req-broken"),
        )
        .await;
    assert_eq!(
        got.map(|c| c.account.account),
        Err(ServiceError::Internal("vault"))
    );
    assert_eq!(
        accounts(f).await,
        before,
        "no account without its credential"
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'mailbox.connect' AND outcome = 'failed'
                AND request_id = 'req-broken'"
        )
        .await,
        1
    );
    // A disconnect whose vault delete fails changes nothing.
    assert_eq!(
        broken
            .disconnect_account(&fresh(U_OWNER_A, Some(ORG_A)), "k", id(ACCT_A2), None)
            .await,
        Err(ServiceError::Internal("vault"))
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id = '{ACCT_A2}'"
        ))
        .await,
        1
    );
}

async fn disconnect_access_and_step_up(f: &ApiFixture) {
    let a: MailboxAccountId = id(ACCT_A);
    let cases = [
        (fresh(U_READER_A, Some(ORG_A)), ServiceError::ScopeRequired),
        (fresh(U_NOGRANT_A, Some(ORG_A)), ServiceError::NotFound),
        (fresh(U_OWNER_B, Some(ORG_A)), ServiceError::NotFound),
        (fresh(U_OWNER_B, Some(ORG_B)), ServiceError::NotFound),
        (fresh(U_OUTSIDER, None), ServiceError::NotFound),
    ];
    for (who, want) in cases {
        assert_eq!(
            f.service.disconnect_account(&who, "d-1", a, None).await,
            Err(want.clone()),
            "{who:?}"
        );
    }
    assert_eq!(
        f.service
            .disconnect_account(
                &fresh(U_OWNER_A, Some(ORG_A)),
                "d-1",
                id(ACCT_UNKNOWN),
                None
            )
            .await,
        Err(ServiceError::NotFound)
    );
    // Only the refusal of somebody who may see the account is recorded (P20.19).
    assert_eq!(audits(f, "mailbox.disconnect", "denied", ACCT_A).await, 1);
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'mailbox.disconnect'")
            .await,
        1
    );
    // A stale authentication (or none known) needs a step-up; the refusal is audited and nothing changes.
    let mut stale = fresh(U_OWNER_A, Some(ORG_A));
    stale.authenticated_at_s = Some(now_s() - 301);
    let mut unknown = stale;
    unknown.authenticated_at_s = None;
    for c in [stale, unknown] {
        assert_eq!(
            f.service
                .disconnect_account(&c, "d-1", a, Some("req-stale"))
                .await,
            Err(ServiceError::StepUpRequired)
        );
    }
    assert_eq!(audits(f, "mailbox.disconnect", "denied", ACCT_A).await, 3);
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id = '{ACCT_A}'"
        ))
        .await,
        1
    );
    // The session the service resolves carries its last authentication: aged in the database, it is stale too.
    f.set_authenticated_ago(U_OWNER_A, 3600).await;
    let (user, at) = f
        .service
        .authenticate_session(&token(U_OWNER_A))
        .await
        .expect("session");
    assert_eq!(user, id::<UserId>(U_OWNER_A));
    assert!(
        now_s() - at >= 3600,
        "authenticated_at comes from the session"
    );
    f.set_authenticated_ago(U_OWNER_A, 0).await;
}

async fn disconnect_cascade(f: &ApiFixture) {
    let owner = fresh(U_OWNER_A, Some(ORG_A));
    // Work tied to ACCT_A: a queued job (an action), a scheduled send, a change, a credential, agent grants and
    // webhook endpoints scoped to it.
    f.service
        .submit_action(
            &owner,
            "act-1",
            &ActionRequest {
                account: id(ACCT_A),
                kind: ActionKind::SetRead,
                messages: vec![id::<MessageId>(MSG_A[0])],
                value: Some(true),
                target_folder: None,
                also_folders: Vec::new(),
                from_folder: None,
            },
        )
        .await
        .expect("action");
    f.append_change(ORG_A, ACCT_A, MSG_A[1]).await;
    let url_enc = "decode('01' || repeat('cd', 48), 'hex')";
    f.exec(&format!(
        "INSERT INTO scheduled_actions (id, organization_id, user_id, mailbox_account_id, provider_draft_ref,
                                        expected_revision, execute_at)
         VALUES ('01900000-0000-7000-8000-0000000fa001', '{ORG_A}', '{U_OWNER_A}', '{ACCT_A}', 'draft-1', 1,
                 now() + interval '1 hour');
         INSERT INTO agent_grants (id, organization_id, grant_scope, principal_id, scopes, allowed_accounts) VALUES
            ('01900000-0000-7000-8000-0000000fb001', '{ORG_A}', 'organization', 'agent-only-a', '{{mail:read}}',
             ARRAY['{ACCT_A}']::uuid[]),
            ('01900000-0000-7000-8000-0000000fb002', '{ORG_A}', 'organization', 'agent-both', '{{mail:read}}',
             ARRAY['{ACCT_A}', '{ACCT_A2}']::uuid[]),
            ('01900000-0000-7000-8000-0000000fb003', '{ORG_A}', 'organization', 'agent-a2', '{{mail:read}}',
             ARRAY['{ACCT_A2}']::uuid[]);
         INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, filters) VALUES
            ('01900000-0000-7000-8000-0000000fc001', '{ORG_A}', '01900000-0000-7000-8000-00000003a001', {url_enc},
             'whsec-1', '{{\"account_ids\": [\"{ACCT_A}\"]}}'),
            ('01900000-0000-7000-8000-0000000fc002', '{ORG_A}', '01900000-0000-7000-8000-00000003a001', {url_enc},
             'whsec-2', '{{\"account_ids\": [\"{ACCT_A}\", \"{ACCT_A2}\"]}}'),
            ('01900000-0000-7000-8000-0000000fc003', '{ORG_A}', '01900000-0000-7000-8000-00000003a001', {url_enc},
             'whsec-3', '{{}}');
         INSERT INTO provider_drafts (id, organization_id, mailbox_account_id, created_by_membership_id, provider_key)
         VALUES ('01900000-0000-7000-8000-0000000fd001', '{ORG_A}', '{ACCT_A}', '01900000-0000-7000-8000-00000003a001',
                 'draft-key-1'),
                ('01900000-0000-7000-8000-0000000fd002', '{ORG_A}', '{ACCT_A}', '01900000-0000-7000-8000-00000003a001',
                 'draft-key-2');
         INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                                       requested_by_membership_id, draft_id, provider_ref, send_state, due_at,
                                       scheduled_for) VALUES
            ('01900000-0000-7000-8000-0000000fe001', '{ORG_A}', '{ACCT_A}', 'send-sched-live',
             decode(repeat('e1', 32), 'hex'), 'send', '01900000-0000-7000-8000-00000003a001',
             '01900000-0000-7000-8000-0000000fd001', 'draft-key-1', 'scheduled', now() + interval '1 hour',
             now() + interval '1 hour'),
            ('01900000-0000-7000-8000-0000000fe002', '{ORG_A}', '{ACCT_A}', 'send-sched-cancelled',
             decode(repeat('e2', 32), 'hex'), 'send', '01900000-0000-7000-8000-00000003a001',
             '01900000-0000-7000-8000-0000000fd002', 'draft-key-2', 'cancelled', NULL,
             now() + interval '2 hours');"
    ))
    .await;
    let vault_login = harness::login_pool(f.admin_pool(), storage::VAULT_ROLE)
        .await
        .expect("vault login");
    let writer = VaultWriter::new(
        vault_login,
        FileKek::from_roots(&[(1, VAULT_ROOT)], 1).expect("kek"),
    );
    writer
        .store(
            id(ORG_A),
            id(ACCT_A),
            AuthMethod::Password,
            &SecretBytes::copy_from_str("hunter2"),
        )
        .await
        .expect("seed credential");
    writer
        .store(
            id(ORG_A),
            id(ACCT_A2),
            AuthMethod::Password,
            &SecretBytes::copy_from_str("hunter3"),
        )
        .await
        .expect("seed credential 2");

    let d = f
        .service
        .disconnect_account(&owner, "d-2", id(ACCT_A), Some("req-disconnect"))
        .await
        .expect("disconnect");
    assert_eq!(d.account, id(ACCT_A));
    assert!(d.credential_deleted);
    assert_eq!(
        d.jobs_cancelled, 3,
        "one queued job, one scheduled action and one scheduled send (the already cancelled send is not counted)"
    );
    assert_eq!(d.agent_grants_changed, 2);
    assert_eq!(d.webhook_endpoints_changed, 2);

    // No row of any table references the account any more (metadata, classification, feed, jobs, grants, …).
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT c.table_name::text FROM information_schema.columns c
           JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.table_schema = 'public' AND c.column_name = 'mailbox_account_id' AND t.table_type = 'BASE TABLE'",
    )
    .fetch_all(f.admin_pool())
    .await
    .expect("tables");
    assert!(
        tables.len() >= 20,
        "scan found the account-scoped tables: {tables:?}"
    );
    for t in &tables {
        assert_eq!(
            f.count(&format!(
                "SELECT count(*) FROM {t} WHERE mailbox_account_id = '{ACCT_A}'"
            ))
            .await,
            0,
            "{t} still holds rows of the disconnected account"
        );
    }
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id = '{ACCT_A}'"
        ))
        .await,
        0
    );
    // Agent grants: the only-A grant is revoked; the shared one keeps A2 and stays live; A2's grant is untouched.
    assert_eq!(
        f.count(
            "SELECT count(*) FROM agent_grants WHERE principal_id = 'agent-only-a' AND revoked_at IS NOT NULL
                AND cardinality(allowed_accounts) = 0"
        )
        .await,
        1
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM agent_grants WHERE principal_id = 'agent-both' AND revoked_at IS NULL
                AND allowed_accounts = ARRAY['{ACCT_A2}']::uuid[]"
        ))
        .await,
        1
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM agent_grants WHERE principal_id = 'agent-a2' AND revoked_at IS NULL AND revision = 1"
        )
        .await,
        1
    );
    // Webhooks: only-A disabled, shared keeps A2 enabled, the unfiltered one untouched.
    assert_eq!(
        f.count(
            "SELECT count(*) FROM webhook_endpoints WHERE secret_ref = 'whsec-1' AND NOT enabled
                AND filters -> 'account_ids' = '[]'::jsonb"
        )
        .await,
        1
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM webhook_endpoints WHERE secret_ref = 'whsec-2' AND enabled
                AND filters -> 'account_ids' = '[\"{ACCT_A2}\"]'::jsonb"
        ))
        .await,
        1
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM webhook_endpoints WHERE secret_ref = 'whsec-3' AND enabled AND revision = 1"
        )
        .await,
        1
    );
    // The other account of the organization keeps its credential, grant and rows.
    assert_eq!(secrets(f, ACCT_A2).await, 1);
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_grants WHERE mailbox_account_id = '{ACCT_A2}'"
        ))
        .await,
        1
    );
    assert_eq!(
        audits(f, "mailbox.disconnect", "succeeded", ACCT_A).await,
        1
    );
    // Afterwards the account is gone for everyone; a repeat is 404.
    assert_eq!(
        f.service
            .snapshot(&owner, id(ACCT_A), None, None)
            .await
            .map(|s| s.cursor),
        Err(ServiceError::NotFound)
    );
    assert_eq!(
        f.service
            .disconnect_account(&owner, "d-2", id(ACCT_A), None)
            .await,
        Err(ServiceError::NotFound)
    );
    // Another organization's data was not touched.
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM messages WHERE mailbox_account_id = '{ACCT_B}'"
        ))
        .await,
        1
    );
}

async fn disconnect_connected_account(f: &ApiFixture, account: MailboxAccountId) {
    let a = account.to_string();
    assert_eq!(secrets(f, &a).await, 1);
    let d = f
        .service
        .disconnect_account(&fresh(U_PERSONAL, None), "d-3", account, Some("req-d3"))
        .await
        .expect("disconnect the connected account");
    assert!(d.credential_deleted);
    assert_eq!(d.jobs_cancelled, 0);
    assert_eq!(secrets(f, &a).await, 0);
    // Reconnecting the same address works again after the disconnect.
    f.service
        .connect_account(
            &fresh(U_PERSONAL, None),
            "key-3",
            &app_password("icloud", "imap", ADDRESS),
            None,
        )
        .await
        .expect("reconnect");
}

async fn unconfigured_service(f: &ApiFixture) {
    let bare = Service::new(f.app_pool().clone(), keyring(), ServiceConfig::default());
    assert_eq!(
        bare.connect_account(
            &fresh(U_PERSONAL, None),
            "u-1",
            &app_password("icloud", "imap", "u@icloud.com"),
            None
        )
        .await
        .map(|c| c.account.account),
        Err(ServiceError::Unavailable)
    );
    assert_eq!(
        bare.disconnect_account(&fresh(U_OWNER_A, Some(ORG_A)), "u-1", id(ACCT_A2), None)
            .await,
        Err(ServiceError::Unavailable)
    );
}

/// A vault that records, at every write, whether a worker could claim the account at that moment.
struct WatchingVault {
    pool: sqlx::PgPool,
    claimable: std::sync::Arc<std::sync::Mutex<Vec<bool>>>,
    stored: std::sync::Arc<std::sync::Mutex<Vec<Vec<u8>>>>,
}

impl CredentialVault for WatchingVault {
    fn store<'a>(
        &'a self,
        _: OrganizationId,
        account: MailboxAccountId,
        _: AuthMethod,
        secret: &'a SecretBytes,
    ) -> VaultFuture<'a, ()> {
        Box::pin(async move {
            let claimable: bool = sqlx::query_scalar(
                "SELECT connection_state IN ('pending', 'connected', 'degraded') FROM mailbox_accounts
                  WHERE id = $1::uuid",
            )
            .bind(account.to_string())
            .fetch_one(&self.pool)
            .await
            .expect("committed account");
            self.claimable.lock().unwrap().push(claimable);
            self.stored.lock().unwrap().push(secret.expose().to_vec());
            Ok(())
        })
    }

    fn delete(&self, _: OrganizationId, _: MailboxAccountId) -> VaultFuture<'_, bool> {
        Box::pin(async { Ok(true) })
    }
}

/// `(connection_state, revision)` of an account.
async fn state_of(f: &ApiFixture, account: &str) -> String {
    f.texts(&format!(
        "SELECT connection_state FROM mailbox_accounts WHERE id = '{account}'"
    ))
    .await
    .remove(0)
}

/// The rows of `account` in every account-scoped table.
async fn rows_of(f: &ApiFixture, account: &str) -> std::collections::BTreeMap<String, i64> {
    let tables: Vec<String> = f
        .texts(
            "SELECT c.table_name::text FROM information_schema.columns c
               JOIN information_schema.tables t USING (table_schema, table_name)
              WHERE c.table_schema = 'public' AND c.column_name = 'mailbox_account_id'
                AND t.table_type = 'BASE TABLE'",
        )
        .await;
    let mut out = std::collections::BTreeMap::new();
    for t in tables {
        let n = f
            .count(&format!(
                "SELECT count(*) FROM {t} WHERE mailbox_account_id = '{account}'"
            ))
            .await;
        out.insert(t, n);
    }
    out
}

/// ACCT_A as an IMAP account whose app password the provider refused, with a correction and a scheduled send.
async fn refused_account(f: &ApiFixture) {
    f.exec(&format!(
        "UPDATE mailbox_accounts SET provider_preset = 'icloud', protocol = 'imap', connection_state = 'auth_required'
          WHERE id = '{ACCT_A}';
         INSERT INTO provider_drafts (id, organization_id, mailbox_account_id, created_by_membership_id, provider_key)
         VALUES ('01900000-0000-7000-8000-0000000fd001', '{ORG_A}', '{ACCT_A}',
                 '01900000-0000-7000-8000-00000003a001', 'draft-key-1');
         INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                                       requested_by_membership_id, draft_id, provider_ref, send_state, due_at,
                                       scheduled_for)
         VALUES ('01900000-0000-7000-8000-0000000fe001', '{ORG_A}', '{ACCT_A}', 'send-sched',
                 decode(repeat('e1', 32), 'hex'), 'send', '01900000-0000-7000-8000-00000003a001',
                 '01900000-0000-7000-8000-0000000fd001', 'draft-key-1', 'scheduled', now() + interval '1 hour',
                 now() + interval '1 hour');"
    ))
    .await;
    f.service
        .change_override(
            &fresh(U_OWNER_A, Some(ORG_A)),
            id(MSG_A[0]),
            "correction-1",
            &service::overrides::OverrideRequest {
                kind: "message_correction".to_owned(),
                clear: false,
                importance: Some("important".to_owned()),
                categories: None,
                tasks: None,
            },
        )
        .await
        .expect("correction");
}

#[tokio::test(flavor = "multi_thread")]
async fn no_worker_can_claim_an_account_whose_credential_is_not_stored_yet() {
    let f = ApiFixture::start().await.expect("fixture");
    let claimable = std::sync::Arc::default();
    let service = service_with(
        &f,
        Box::new(WatchingVault {
            pool: f.admin_pool().clone(),
            claimable: std::sync::Arc::clone(&claimable),
            stored: std::sync::Arc::default(),
        }),
    );
    let c = service
        .connect_account(
            &fresh(U_PERSONAL, None),
            "race-1",
            &app_password("icloud", "imap", "race@icloud.com"),
            None,
        )
        .await
        .expect("connect");
    assert_eq!(*claimable.lock().unwrap(), [false]);
    assert_eq!(
        state_of(&f, &c.account.account.to_string()).await,
        "pending"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_password_is_replaced_in_the_same_account() {
    let f = ApiFixture::start().await.expect("fixture");
    refused_account(&f).await;
    let owner = fresh(U_OWNER_A, Some(ORG_A));
    let account: MailboxAccountId = id(ACCT_A);
    let method = CredentialMethod::AppPassword;
    let secret = |s: &str| SecretBytes::copy_from_str(s);
    let stored = std::sync::Arc::<std::sync::Mutex<Vec<Vec<u8>>>>::default();
    let service = service_with(
        &f,
        Box::new(WatchingVault {
            pool: f.admin_pool().clone(),
            claimable: std::sync::Arc::default(),
            stored: std::sync::Arc::clone(&stored),
        }),
    );
    let before = rows_of(&f, ACCT_A).await;
    assert!(
        before["user_overrides"] >= 1 && before["messages"] >= 3,
        "{before:?}"
    );

    // The vault fails: the account still waits for its credential, and the same key may be tried again.
    let broken = service_with(&f, Box::new(BrokenVault));
    assert_eq!(
        broken
            .renew_credential(
                &owner,
                "r-1",
                account,
                method,
                &secret(SECRET),
                Some("req-r0")
            )
            .await,
        Err(ServiceError::Internal("vault"))
    );
    assert_eq!(state_of(&f, ACCT_A).await, "auth_required");
    assert_eq!(audits(&f, "mailbox.credential", "failed", ACCT_A).await, 1);

    // Stored once; the same key replays, also with another password, which therefore needs a new key.
    for s in [SECRET, SECRET, "another password"] {
        service
            .renew_credential(&owner, "r-1", account, method, &secret(s), Some("req-r1"))
            .await
            .expect("renewed or replayed");
    }
    assert_eq!(*stored.lock().unwrap(), [SECRET.as_bytes().to_vec()]);
    assert_eq!(state_of(&f, ACCT_A).await, "pending");
    assert_eq!(
        audits(&f, "mailbox.credential", "succeeded", ACCT_A).await,
        1
    );
    assert_eq!(
        f.texts(
            "SELECT safe_payload::text FROM change_log WHERE kind = 'account.updated' ORDER BY seq"
        )
        .await,
        ["{\"connection_state\": \"pending\"}"]
    );

    // Everything of the account is still there; only the announcement and the key record were added.
    let mut after = rows_of(&f, ACCT_A).await;
    for (table, added) in [("change_log", 1), ("operation_dedupe", 1)] {
        *after.get_mut(table).unwrap() -= added;
    }
    let mut before = before;
    before.remove("change_feed_heads");
    after.remove("change_feed_heads");
    assert_eq!(after, before);
    assert_eq!(
        f.count("SELECT count(*) FROM operation_dedupe WHERE send_state = 'scheduled'")
            .await,
        1
    );

    // A key used for another method is a conflict; a renewed account needs no other password.
    assert_eq!(
        service
            .renew_credential(
                &owner,
                "r-1",
                account,
                CredentialMethod::Password,
                &secret(SECRET),
                None
            )
            .await,
        Err(ServiceError::Conflict)
    );
    assert_eq!(audits(&f, "mailbox.credential", "failed", ACCT_A).await, 2);
    for state in ["pending", "connected", "degraded"] {
        f.exec(&format!(
            "UPDATE mailbox_accounts SET connection_state = '{state}' WHERE id = '{ACCT_A}'"
        ))
        .await;
        assert_eq!(
            service
                .renew_credential(&owner, "r-2", account, method, &secret(SECRET), None)
                .await,
            Err(ServiceError::CredentialNotRefused),
            "{state}"
        );
    }
    assert_eq!(stored.lock().unwrap().len(), 1);
    assert_eq!(audits(&f, "mailbox.credential", "failed", ACCT_A).await, 5);

    // Refused again: a new key stores the corrected password. Two at once store one.
    f.exec(&format!(
        "UPDATE mailbox_accounts SET connection_state = 'auth_required' WHERE id = '{ACCT_A}'"
    ))
    .await;
    let (one, two) = (secret("one"), secret("two"));
    let (a, b) = tokio::join!(
        service.renew_credential(&owner, "r-3", account, method, &one, None),
        service.renew_credential(&owner, "r-4", account, method, &two, None),
    );
    let refused = if a.is_ok() { b } else { a };
    assert_eq!(refused, Err(ServiceError::CredentialNotRefused));
    assert_eq!(stored.lock().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renewal_follows_the_preset() {
    let f = ApiFixture::start().await.expect("fixture");
    refused_account(&f).await;
    let owner = fresh(U_OWNER_A, Some(ORG_A));
    let renew = |key: &'static str, method, secret: String| {
        let secret = SecretBytes::new(secret.into_bytes());
        let (service, owner) = (f.service.clone(), owner);
        async move {
            service
                .renew_credential(&owner, key, id(ACCT_A), method, &secret, None)
                .await
        }
    };
    // iCloud takes app passwords only.
    for (key, method, secret) in [
        ("p-1", CredentialMethod::Password, "x".to_owned()),
        ("p-2", CredentialMethod::OAuth2, "x".to_owned()),
        ("p-3", CredentialMethod::AppPassword, String::new()),
        ("p-4", CredentialMethod::AppPassword, "x".repeat(4097)),
    ] {
        assert!(
            matches!(
                renew(key, method, secret).await,
                Err(ServiceError::BadRequest(_))
            ),
            "{key}"
        );
    }
    f.exec(&format!(
        "UPDATE mailbox_accounts SET provider_preset = 'outlook_com' WHERE id = '{ACCT_A}'"
    ))
    .await;
    let e = renew("p-5", CredentialMethod::AppPassword, "x".to_owned())
        .await
        .unwrap_err();
    assert_eq!(e, ServiceError::SignsInWithOAuth);
    assert!(e.message().contains("/oauth/authorize"));
    assert_eq!(audits(&f, "mailbox.credential", "failed", ACCT_A).await, 5);
    assert_eq!(state_of(&f, ACCT_A).await, "auth_required");
    assert_eq!(secrets(&f, ACCT_A).await, 0);
}

/// P20.19: the vault holds the new password, then the database refuses the state change.
#[tokio::test(flavor = "multi_thread")]
async fn a_failure_after_the_vault_write_is_audited_and_can_be_retried() {
    let f = ApiFixture::start().await.expect("fixture");
    refused_account(&f).await;
    let owner = fresh(U_OWNER_A, Some(ORG_A));
    let secret = SecretBytes::copy_from_str(SECRET);
    let renew = || {
        f.service.renew_credential(
            &owner,
            "late-1",
            id(ACCT_A),
            CredentialMethod::AppPassword,
            &secret,
            Some("req-late"),
        )
    };
    f.exec(
        "CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$;
         CREATE TRIGGER test_refuse BEFORE INSERT ON change_log FOR EACH ROW EXECUTE FUNCTION test_refuse();",
    )
    .await;
    assert!(matches!(renew().await, Err(ServiceError::Internal(_))));
    assert_eq!(secrets(&f, ACCT_A).await, 1, "the vault write came first");
    assert_eq!(state_of(&f, ACCT_A).await, "auth_required");
    let rows = || {
        f.texts(
            "SELECT outcome || ' ' || request_id FROM audit_events
              WHERE action = 'mailbox.credential' ORDER BY id",
        )
    };
    assert_eq!(rows().await, ["failed req-late"]);

    f.exec("DROP TRIGGER test_refuse ON change_log").await;
    renew().await.expect("the same key succeeds");
    assert_eq!(state_of(&f, ACCT_A).await, "pending");
    assert_eq!(rows().await, ["failed req-late", "succeeded req-late"]);
    let hits = f.canary_hits(&[SECRET]).await;
    assert!(hits.is_empty(), "plaintext found: {hits:?}");
}

/// P20.19: a caller who is refused over and over cannot fill the audit trail.
#[tokio::test(flavor = "multi_thread")]
async fn the_quota_bounds_the_audited_refusals() {
    let f = ApiFixture::start_with(ServiceConfig {
        quota: QuotaConfig {
            user: Some(Limit {
                requests: 3,
                window_ms: 600_000,
            }),
            ..QuotaConfig::default()
        },
    })
    .await
    .expect("fixture");
    let secret = SecretBytes::copy_from_str(SECRET);
    let mut stale = fresh(U_OWNER_A, Some(ORG_A));
    stale.authenticated_at_s = Some(now_s() - 301);
    for (who, want) in [
        (fresh(U_READER_A, Some(ORG_A)), ServiceError::ScopeRequired),
        (stale, ServiceError::StepUpRequired),
    ] {
        for n in 0..6 {
            let got = f
                .service
                .renew_credential(
                    &who,
                    "q-1",
                    id(ACCT_A),
                    CredentialMethod::AppPassword,
                    &secret,
                    None,
                )
                .await;
            if n < 3 {
                assert_eq!(got, Err(want.clone()), "{n}");
            } else {
                assert!(
                    matches!(got, Err(ServiceError::RateLimited { .. })),
                    "{n} {got:?}"
                );
            }
        }
    }
    assert_eq!(audits(&f, "mailbox.credential", "denied", ACCT_A).await, 6);
}
