// SPDX-License-Identifier: AGPL-3.0-only
//! P8.22 production connector on PostgreSQL (docs/architecture/sync.md "Sync worker wiring"; I-10).
//!
//! * A password account of a fixed-endpoint preset opens as the IMAP adapter of that preset; its sign-in is the
//!   decrypted login address with the vault credential, read again at every login.
//! * An OAuth account signs in with XOAUTH2 from the token source; a dead grant is `Revoked`; without an OAuth
//!   client the account is unavailable (not revoked).
//! * A deleted vault credential and a deleted account are `Revoked`; a preset whose servers the user names has no
//!   stored servers yet and is `unavailable: unsupported`.
//!
//! No provider is contacted: IMAP connections open on demand (the adapters themselves are covered by the
//! Stalwart contract suites of `provider-imap` and `provider-jmap`).

use std::sync::Arc;

use connection_manager::credentials::CredentialSource;
use connection_manager::oauth::AccessError;
use domain::id::{MailboxAccountId, OrganizationId};
use egress::{EgressGuard, EgressPolicy};
use provider_core::{AccountRef, ProviderErrorKind};
use provider_imap::{Credentials, Login, LoginSource, OAuthBearer};
use provider_presets::PresetId;
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::field::FieldContext;
use storage::harness::{self, TestServer};
use storage::vault::{AuthMethod, FileKek, SecretBytes, VaultWriter};
use storage::{APP_ROLE, VAULT_ROLE};
use worker::adapters::Protocol;
use worker::connector::{ConnectError, Connector};
use worker::keys::FieldRoots;
use worker::production::{NoOAuth, OAuthTokens, PresetServers, ProductionConnector};

const ORG: &str = "01900000-0000-7000-8000-0000000000a0";
const PASSWORD_ACCT: &str = "01900000-0000-7000-8000-0000000000a1";
const OAUTH_ACCT: &str = "01900000-0000-7000-8000-0000000000a2";
const STALWART_ACCT: &str = "01900000-0000-7000-8000-0000000000a3";
const FIELD_ROOT: &[u8] = b"p8.22-test-field-root-secret-0123456789abcdef";
const KEK_ROOT: &[u8] = b"p8.22-test-kek-root-secret-0123456789abcdef!!";
const APP_PASSWORD: &str = "abcd efgh ijkl mnop";

fn org() -> OrganizationId {
    ORG.parse().unwrap()
}
fn acct(id: &str) -> MailboxAccountId {
    id.parse().unwrap()
}
fn account(id: &str) -> AccountRef {
    AccountRef::new(org(), acct(id))
}
fn roots() -> FieldRoots {
    FieldRoots::new(vec![(1, FIELD_ROOT.to_vec())], 1).unwrap()
}
fn kek() -> FileKek {
    FileKek::from_roots(&[(1, KEK_ROOT)], 1).unwrap()
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let keyring = roots().keyring(org()).unwrap();
    let mut sql = format!(
        "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{ORG}', 'company', 'Org', 'eu');"
    );
    for (n, (id, preset, protocol, address)) in [
        (PASSWORD_ACCT, "gmail", "imap", "ana@gmail.com"),
        (OAUTH_ACCT, "outlook_com", "imap", "ana@outlook.com"),
        (STALWART_ACCT, "stalwart", "jmap", "ana@mail.example.test"),
    ]
    .into_iter()
    .enumerate()
    {
        let enc = keyring
            .encrypt(
                &FieldContext::new("mailbox_accounts.email_enc", acct(id).uuid()),
                address.as_bytes(),
            )
            .unwrap();
        let hex: String = enc.iter().map(|b| format!("{b:02x}")).collect();
        sql.push_str(&format!(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc, connection_state)
             VALUES ('{id}', '{ORG}', 'personal', '{preset}', '{protocol}',
                 decode(lpad(to_hex({}), 64, '0'), 'hex'), 1, decode('{hex}', 'hex'), 'connected');",
            n + 1
        ));
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .after_connect(|conn, _| {
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {APP_ROLE}")))
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(login.connect_options().as_ref().clone())
        .await
        .expect("app pool");
    login.close().await;
    pool
}

/// A token source with a fixed answer.
struct Tokens(Result<&'static str, AccessError>);

impl OAuthTokens for Tokens {
    async fn access_token(
        &self,
        _: OrganizationId,
        _: MailboxAccountId,
    ) -> Result<zeroize::Zeroizing<String>, AccessError> {
        self.0
            .clone()
            .map(|t| zeroize::Zeroizing::new(t.to_owned()))
    }
}

fn unavailable(kind: ProviderErrorKind) -> impl Fn(&ConnectError) -> bool {
    move |e| matches!(e, ConnectError::Unavailable(p) if p.kind() == kind)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_production_connector_opens_accounts_from_their_row_preset_and_vault_credential() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let app = app_pool(&db).await;
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let writer = VaultWriter::new(vault_login.clone(), kek());
    writer
        .store(
            org(),
            acct(PASSWORD_ACCT),
            AuthMethod::AppPassword,
            &SecretBytes::copy_from_str(APP_PASSWORD),
        )
        .await
        .expect("store password");
    writer
        .store(
            org(),
            acct(OAUTH_ACCT),
            AuthMethod::OAuth2,
            &SecretBytes::copy_from_str(r#"{"opaque":"token set"}"#),
        )
        .await
        .expect("store oauth");
    let connector = |tokens: Tokens| {
        ProductionConnector::new(
            app.clone(),
            CredentialSource::new(vault_login.clone(), kek()),
            tokens,
            PresetServers,
            Arc::new(roots()),
            EgressGuard::new(EgressPolicy::official_cloud()),
        )
    };
    let c = connector(Tokens(Ok("access-token-1")));

    // Password account: the Gmail preset's IMAP adapter; sign-in = decrypted address + vault credential.
    let adapter = c.connect(&account(PASSWORD_ACCT)).await.expect("connect");
    assert_eq!(adapter.preset, Some(PresetId::Gmail));
    assert!(matches!(adapter.inner, Protocol::Imap(_)));
    let (preset, _, login) = c.login_for(&account(PASSWORD_ACCT)).await.unwrap();
    assert_eq!(preset, PresetId::Gmail);
    let Ok(Login::Password(creds)) = login.login().await else {
        panic!("password login")
    };
    assert_eq!(creds, Credentials::password("ana@gmail.com", APP_PASSWORD));

    // OAuth account: XOAUTH2 with the token source's access token.
    let (_, _, login) = c.login_for(&account(OAUTH_ACCT)).await.unwrap();
    let Ok(Login::XOAuth2(bearer)) = login.login().await else {
        panic!("oauth login")
    };
    assert_eq!(
        bearer,
        OAuthBearer::new("ana@outlook.com", "access-token-1")
    );
    assert!(matches!(
        c.connect(&account(OAUTH_ACCT)).await.map(|a| a.preset),
        Ok(Some(PresetId::OutlookCom))
    ));
    // A dead grant is revoked; no OAuth client is an operator setting, not a revocation.
    let dead = connector(Tokens(Err(AccessError::ReconnectRequired)));
    assert_eq!(
        dead.connect(&account(OAUTH_ACCT)).await.unwrap_err(),
        ConnectError::Revoked
    );
    let no_client = ProductionConnector::new(
        app.clone(),
        CredentialSource::new(vault_login.clone(), kek()),
        NoOAuth,
        PresetServers,
        Arc::new(roots()),
        EgressGuard::new(EgressPolicy::official_cloud()),
    );
    let e = no_client.connect(&account(OAUTH_ACCT)).await.unwrap_err();
    assert!(unavailable(ProviderErrorKind::Permanent)(&e), "{e:?}");

    // Servers the user names are not stored yet.
    let e = c.connect(&account(STALWART_ACCT)).await.unwrap_err();
    assert!(unavailable(ProviderErrorKind::Unsupported)(&e), "{e:?}");

    // The vault credential deleted (disconnect, step 1) → revoked; an account that is gone → revoked.
    writer
        .delete(org(), acct(PASSWORD_ACCT))
        .await
        .expect("delete secret");
    assert_eq!(
        c.connect(&account(PASSWORD_ACCT)).await.unwrap_err(),
        ConnectError::Revoked
    );
    let gone = account("01900000-0000-7000-8000-0000000000a9");
    assert_eq!(c.connect(&gone).await.unwrap_err(), ConnectError::Revoked);
    // Another organization's account does not exist for this one (RLS).
    let other_org = AccountRef::new(
        "01900000-0000-7000-8000-0000000000b0".parse().unwrap(),
        acct(OAUTH_ACCT),
    );
    assert_eq!(
        c.connect(&other_org).await.unwrap_err(),
        ConnectError::Revoked
    );
}

/// P8 review r1: the shipped worker signs an OAuth mailbox in. `towhom-worker` built its connector with `NoOAuth`,
/// so a Microsoft 365 mailbox with a valid token set in the vault never reached login; and the refresher was asked
/// with the time in milliseconds against an expiry in seconds, so every login would have refreshed. The connector
/// the process builds from its configuration ([`production_connector`]) now uses the configured client: a token
/// set that is not near expiry signs in with XOAUTH2 without contacting the token endpoint (here unreachable).
#[tokio::test(flavor = "multi_thread")]
async fn the_process_connector_signs_an_oauth_mailbox_in_with_the_configured_client() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let app = app_pool(&db).await;
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let now_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let token_set = format!(
        r#"{{"v":1,"access_token":"ms-access-token-1","refresh_token":"ms-refresh-token-1","expires_at":{}}}"#,
        now_s + 3600
    );
    VaultWriter::new(vault_login.clone(), kek())
        .store(
            org(),
            acct(OAUTH_ACCT),
            AuthMethod::OAuth2,
            &SecretBytes::copy_from_str(&token_set),
        )
        .await
        .expect("store token set");

    let dir = std::env::var_os("TMPDIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(format!("towhom-worker-oauth-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = |name: &str, text: &str| {
        let p = dir.join(name);
        std::fs::write(&p, text).unwrap();
        p.to_string_lossy().into_owned()
    };
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    let files = [
        (
            "TOWHOM_VAULT_DATABASE_URL_FILE",
            file("vault", "postgres://unused@db/towhom"),
        ),
        (
            "TOWHOM_KEK_FILE",
            file("kek", &format!("v1 = {}", hex(KEK_ROOT))),
        ),
        (
            "TOWHOM_FIELD_ROOTS_FILE",
            file("roots", &format!("v1 = {}", hex(FIELD_ROOT))),
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_SECRET_FILE",
            file("ms_secret", "ms-client-secret\n"),
        ),
    ];
    let mut env: std::collections::BTreeMap<String, String> = [
        ("DATABASE_URL", "postgres://unused@db/towhom"),
        ("TOWHOM_WORKER_ID", "w1"),
        ("TOWHOM_MAILBOX_OAUTH_MICROSOFT_CLIENT_ID", "towhom-mail"),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_ISSUER",
            "https://login.microsoftonline.test/{tenantid}/v2.0",
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_AUTHORIZATION_ENDPOINT",
            "https://login.microsoftonline.test/common/oauth2/v2.0/authorize",
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_TOKEN_ENDPOINT",
            "https://login.microsoftonline.test/common/oauth2/v2.0/token",
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_JWKS_URI",
            "https://login.microsoftonline.test/common/discovery/v2.0/keys",
        ),
        (
            "TOWHOM_MAILBOX_OAUTH_MICROSOFT_REDIRECT_URI",
            "https://api.towhom.test/v1/accounts/oauth/callback",
        ),
    ]
    .iter()
    .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
    .collect();
    for (k, v) in &files {
        env.insert((*k).to_owned(), v.clone());
    }
    let config = worker::config::ProcessConfig::from_env(|k| env.get(k).cloned()).expect("config");
    assert!(
        config.mailbox_oauth.is_some(),
        "the OAuth client is configured"
    );
    let shown = format!("{config:?}");
    assert!(!shown.contains("ms-client-secret"), "{shown}");
    let c = worker::production::production_connector(&config, app.clone(), vault_login.clone())
        .expect("connector");
    std::fs::remove_dir_all(&dir).ok();

    let (preset, _, login) = c.login_for(&account(OAUTH_ACCT)).await.expect("row");
    assert_eq!(preset, PresetId::OutlookCom);
    let signed_in = login.login().await;
    let Ok(Login::XOAuth2(bearer)) = signed_in else {
        panic!(
            "XOAUTH2 login from the vault token set, got error {:?}",
            signed_in.err()
        )
    };
    assert_eq!(
        bearer,
        OAuthBearer::new("ana@outlook.com", "ms-access-token-1")
    );
    assert!(matches!(
        c.connect(&account(OAUTH_ACCT)).await.map(|a| a.preset),
        Ok(Some(PresetId::OutlookCom))
    ));
}
