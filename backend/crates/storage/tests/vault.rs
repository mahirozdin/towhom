// SPDX-License-Identifier: AGPL-3.0-only
//! Credential vault, writer side (P5.08; I-10; docs/security/threat-model.md#credential-vault).
//!
//! Expected behaviour comes from the vault contract (ADR-0005, `.claude/rules/credentials.md`), not from the
//! implementation's output:
//!
//! * the KEK configuration refuses short keys, version 0, duplicates, a missing current version and a key file
//!   readable by group or others; `Debug` never prints key material or credentials;
//! * sealing is envelope encryption: the stored bytes never contain the credential, two seals of the same
//!   credential never look alike, the row names the current KEK version;
//! * the single writer stores, replaces and deletes through the vault role in the caller's organization; a login
//!   role that is only a member of the application role can neither use the writer nor read the table; another
//!   organization cannot write a secret for an account it does not own; disconnecting deletes the secret.
//!
//! Decryption is not compiled into this crate's tests (no `vault-open`); the decrypt-side proofs are in
//! `backend/crates/connection-manager/tests/vault.rs`.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::harness::{self, TestServer};
use storage::vault::{
    AuthMethod, FileKek, KeyEncryptionKey, SECRET_FORMAT_V1, SecretBytes, SecretContext,
    VaultError, VaultWriter, seal,
};
use storage::{APP_ROLE, VAULT_ROLE};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const ROOT_1: &[u8] = b"vault-root-secret-version-1-0123456789";
const ROOT_2: &[u8] = b"vault-root-secret-version-2-9876543210";
/// An app password with non-ASCII characters (Turkish letters) and spaces.
const APP_PASSWORD: &str = "abcd efgh ijkl mnop çğış";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

fn kek() -> FileKek {
    FileKek::from_roots(&[(1, ROOT_1)], 1).expect("kek")
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn kek_configuration_is_validated() {
    let short: &[u8] = b"too-short";
    assert_eq!(
        FileKek::from_roots(&[(1, short)], 1).err(),
        Some(VaultError::InvalidKeys)
    );
    assert_eq!(
        FileKek::from_roots(&[(0, ROOT_1)], 0).err(),
        Some(VaultError::InvalidKeys)
    );
    assert_eq!(
        FileKek::from_roots(&[(1, ROOT_1), (1, ROOT_2)], 1).err(),
        Some(VaultError::InvalidKeys)
    );
    assert_eq!(
        FileKek::from_roots(&[(1, ROOT_1)], 2).err(),
        Some(VaultError::InvalidKeys)
    );
    assert_eq!(FileKek::parse("").err(), Some(VaultError::InvalidKeys));
    assert_eq!(
        FileKek::parse("v1 = zz").err(),
        Some(VaultError::InvalidKeys)
    );
    assert_eq!(
        FileKek::parse("key = 00").err(),
        Some(VaultError::InvalidKeys)
    );
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    let file = format!(
        "# ToWhom vault KEK\n\nv1 = {}\nv2 = {}\n",
        hex(ROOT_1),
        hex(ROOT_2)
    );
    let k = FileKek::parse(&file).expect("parse");
    assert_eq!(k.current_version(), 2, "the highest version is current");
    assert_eq!(k.versions(), vec![1, 2]);
    let dbg = format!("{k:?}");
    assert!(
        !dbg.contains(&hex(ROOT_1)[..16]) && !dbg.contains("vault-root"),
        "{dbg}"
    );
}

#[cfg(unix)]
#[test]
fn key_file_must_be_private() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("towhom-vault-kek-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("dir");
    let path = dir.join("kek");
    let hex: String = ROOT_1.iter().map(|x| format!("{x:02x}")).collect();
    std::fs::write(&path, format!("v1 = {hex}\n")).expect("write");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
    assert_eq!(
        FileKek::load(&path).err(),
        Some(VaultError::InvalidKeys),
        "a world-readable key file is refused"
    );
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    assert_eq!(FileKek::load(&path).expect("load").versions(), vec![1]);
    assert_eq!(
        FileKek::load(&dir.join("missing")).err(),
        Some(VaultError::InvalidKeys)
    );
    std::fs::remove_dir_all(&dir).expect("cleanup");
}

#[test]
fn secret_bytes_are_redacted() {
    let s = SecretBytes::copy_from_str(APP_PASSWORD);
    assert_eq!(s.expose(), APP_PASSWORD.as_bytes());
    assert_eq!(format!("{s:?}"), "SecretBytes(<redacted>)");
}

fn ctx() -> SecretContext {
    SecretContext {
        organization: org(ORG_A),
        account: acct(ACCT_A),
        secret_id: "01900000-0000-7000-8000-0000000000c1"
            .parse::<Uuid>()
            .expect("id"),
        method: AuthMethod::AppPassword,
    }
}

#[tokio::test]
async fn sealing_is_envelope_encryption() {
    let k = FileKek::from_roots(&[(1, ROOT_1), (2, ROOT_2)], 2).expect("kek");
    let secret = SecretBytes::copy_from_str(APP_PASSWORD);
    let a = seal(&k, &ctx(), &secret).await.expect("seal");
    let b = seal(&k, &ctx(), &secret).await.expect("seal");
    assert_eq!(a.ciphertext[0], SECRET_FORMAT_V1);
    assert_eq!(a.key_version, 2, "new writes use the current KEK version");
    assert!(!contains(&a.ciphertext, APP_PASSWORD.as_bytes()));
    assert!(!contains(&a.ciphertext, b"abcd efgh"));
    assert_ne!(a.ciphertext, b.ciphertext, "fresh DEK and nonce per seal");
    assert_ne!(a.nonce, b.nonce);
    // Wrapped DEK (72 bytes for the file KEK) + credential + tag, after the 3-byte header.
    assert_eq!(
        a.ciphertext.len(),
        3 + storage::vault::FILE_WRAPPED_LEN + APP_PASSWORD.len() + storage::vault::TAG_LEN
    );
    assert!(!format!("{a:?}").contains("abcd"));
    assert_eq!(
        seal(&k, &ctx(), &SecretBytes::new(Vec::new())).await.err(),
        Some(VaultError::InvalidSecret),
        "empty credential"
    );
    assert_eq!(
        seal(
            &k,
            &ctx(),
            &SecretBytes::new(vec![b'x'; storage::vault::MAX_SECRET_LEN + 1])
        )
        .await
        .err(),
        Some(VaultError::InvalidSecret),
        "bounded buffers"
    );
}

/// Two organizations with mailbox accounts, inserted as the superuser that owns the test database.
async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (o, accounts) in [(ORG_A, vec![ACCT_A, ACCT_A2]), (ORG_B, vec![ACCT_B])] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
        );
        for (i, a) in accounts.iter().enumerate() {
            sql += &format!(
                "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                     external_identity_hash, identity_key_version, email_enc)
                 VALUES ('{a}', '{o}', 'personal', 'gmail', 'imap', decode(repeat('{i}{i}', 32), 'hex'), 1,
                         decode('01' || repeat('ab', 48), 'hex'));"
            );
        }
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn stored(db: &PgPool) -> Vec<(String, String, Vec<u8>, i32, String, String)> {
    sqlx::query(
        "SELECT organization_id::text, mailbox_account_id::text, ciphertext, key_version, auth_method,
                refresh_status FROM provider_secrets ORDER BY mailbox_account_id",
    )
    .fetch_all(db)
    .await
    .expect("read as owner")
    .into_iter()
    .map(|r| {
        (
            r.get(0),
            r.get(1),
            r.get(2),
            r.get(3),
            r.get(4),
            r.get(5),
        )
    })
    .collect()
}

#[tokio::test]
async fn single_writer_through_the_vault_role() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;

    // Production shape: a login role that is a member of the vault role only.
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let writer = VaultWriter::new(vault_login.clone(), kek());

    let id = writer
        .store(
            org(ORG_A),
            acct(ACCT_A),
            AuthMethod::AppPassword,
            &SecretBytes::copy_from_str(APP_PASSWORD),
        )
        .await
        .expect("store");
    assert_eq!(id.version(), 7, "row IDs are UUIDv7");
    writer
        .store(
            org(ORG_A),
            acct(ACCT_A2),
            AuthMethod::OAuth2,
            &SecretBytes::copy_from_str("{\"refresh_token\":\"r-1\"}"),
        )
        .await
        .expect("store oauth");
    let rows = stored(&db).await;
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (
            rows[0].0.as_str(),
            rows[0].1.as_str(),
            rows[0].3,
            rows[0].4.as_str(),
            rows[0].5.as_str()
        ),
        (ORG_A, ACCT_A, 1, "app_password", "not_applicable")
    );
    assert_eq!((rows[1].4.as_str(), rows[1].5.as_str()), ("oauth2", "ok"));
    assert!(
        !contains(&rows[0].2, APP_PASSWORD.as_bytes()),
        "no plaintext at rest"
    );
    assert!(!contains(&rows[1].2, b"r-1\""), "no plaintext at rest");

    // Reconnect replaces the credential: still one row per account, new ID, new ciphertext.
    let id2 = writer
        .store(
            org(ORG_A),
            acct(ACCT_A),
            AuthMethod::Password,
            &SecretBytes::copy_from_str("new password"),
        )
        .await
        .expect("replace");
    assert_ne!(id, id2);
    let rows2 = stored(&db).await;
    assert_eq!(rows2.len(), 2);
    assert_eq!(rows2[0].4, "password");
    assert_ne!(rows2[0].2, rows[0].2);

    // Another organization cannot write a secret for an account it does not own, and the answer is the same
    // whether the account has a secret (A), has none (A2 after delete below) or does not exist at all.
    assert_eq!(
        writer
            .store(
                org(ORG_B),
                "01900000-0000-7000-8000-0000000000ff".parse().expect("id"),
                AuthMethod::Password,
                &SecretBytes::copy_from_str("x"),
            )
            .await
            .err(),
        Some(VaultError::UnknownAccount)
    );
    assert_eq!(
        writer
            .store(
                org(ORG_B),
                acct(ACCT_A),
                AuthMethod::Password,
                &SecretBytes::copy_from_str("hijack"),
            )
            .await
            .err(),
        Some(VaultError::UnknownAccount)
    );
    // … nor delete one: RLS hides org A's row from org B's scope.
    assert_eq!(writer.delete(org(ORG_B), acct(ACCT_A)).await, Ok(false));
    assert_eq!(stored(&db).await.len(), 2);

    // The application's login role reaches neither the vault role nor the table (I-10).
    let app_login = harness::login_pool(&db, APP_ROLE).await.expect("app login");
    let app_writer = VaultWriter::new(app_login.clone(), kek());
    assert_eq!(
        app_writer
            .store(
                org(ORG_A),
                acct(ACCT_A),
                AuthMethod::Password,
                &SecretBytes::copy_from_str("x"),
            )
            .await
            .err(),
        Some(VaultError::PermissionDenied)
    );
    assert_eq!(
        app_writer.delete(org(ORG_A), acct(ACCT_A)).await.err(),
        Some(VaultError::PermissionDenied)
    );
    let mut tx = app_login.begin().await.expect("begin");
    tx.execute(AssertSqlSafe(format!("SET LOCAL ROLE {APP_ROLE}")))
        .await
        .expect("app role");
    let direct = sqlx::query("SELECT ciphertext FROM provider_secrets")
        .fetch_all(&mut *tx)
        .await;
    match direct {
        Err(sqlx::Error::Database(e)) => assert_eq!(e.code().as_deref(), Some("42501")),
        other => panic!("the application role read the vault table: {other:?}"),
    }
    drop(tx);

    // Explicit delete (revoke) and disconnect (account delete cascades) remove secrets immediately.
    assert_eq!(writer.delete(org(ORG_A), acct(ACCT_A2)).await, Ok(true));
    assert_eq!(writer.delete(org(ORG_A), acct(ACCT_A2)).await, Ok(false));
    db.execute(AssertSqlSafe(format!(
        "DELETE FROM mailbox_accounts WHERE id = '{ACCT_A}'"
    )))
    .await
    .expect("disconnect");
    assert!(stored(&db).await.is_empty());

    vault_login.close().await;
    app_login.close().await;
}
