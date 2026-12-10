// SPDX-License-Identifier: AGPL-3.0-only
//! Credential vault, decrypt side (P5.08; I-10; docs/security/threat-model.md#credential-vault).
//!
//! Decryption exists only in connection-manager (`storage` feature `vault-open`, `arch:check` ARCH-VAULT). These
//! tests prove the credential opens for its own organization and account through the vault role, and that every
//! other decrypt fails:
//!
//! * another organization's scope, another account's row, a row copied across tenants or accounts, a changed
//!   auth method or key version, a tampered byte, a different deployment KEK → refused without detail;
//! * the application's login role cannot open (no vault role, no table privilege);
//! * rotation re-wraps under the current KEK version, after which the old version can be revoked; a revoked
//!   version no longer opens rows still wrapped by it;
//! * disconnect deletes the secret immediately; `Debug` of a credential never prints it.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;

use connection_manager::credentials::{CredentialError, CredentialSource};
use domain::id::{MailboxAccountId, OrganizationId};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{self, TestServer};
use storage::vault::{AuthMethod, FileKek, SecretBytes, VaultError, VaultWriter};
use storage::{APP_ROLE, VAULT_ROLE};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const ROOT_1: &[u8] = b"vault-root-secret-version-1-0123456789";
const ROOT_2: &[u8] = b"vault-root-secret-version-2-9876543210";
const OTHER_DEPLOYMENT: &[u8] = b"another-deployment-root-secret-000000";
const APP_PASSWORD: &str = "abcd efgh ijkl mnop çğış";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

fn kek(roots: &[(u32, &[u8])], current: u32) -> Arc<FileKek> {
    Arc::new(FileKek::from_roots(roots, current).expect("kek"))
}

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

fn vault_err(r: Result<impl std::fmt::Debug, CredentialError>) -> VaultError {
    match r {
        Err(CredentialError::Vault(e)) => e,
        other => panic!("expected a vault refusal, got {other:?}"),
    }
}

/// Copies the stored secret of `from` over the secret row of `to` (as the superuser: an attacker with raw
/// database write access). The target row keeps its own ID, organization and account.
async fn transplant(db: &PgPool, from: &str, to: &str) {
    db.execute(AssertSqlSafe(format!(
        "UPDATE provider_secrets t SET ciphertext = s.ciphertext, nonce = s.nonce, key_version = s.key_version,
                auth_method = s.auth_method
           FROM provider_secrets s WHERE s.mailbox_account_id = '{from}' AND t.mailbox_account_id = '{to}'"
    )))
    .await
    .expect("transplant");
}

#[tokio::test]
async fn decrypt_only_for_its_own_context() {
    assert_eq!(
        tenancy::ORGANIZATION_SETTING,
        "towhom.organization_id",
        "the vault scopes RLS with the tenancy setting"
    );
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let k1 = kek(&[(1, ROOT_1)], 1);
    let writer = VaultWriter::new(vault_login.clone(), k1.clone());
    let source = CredentialSource::new(vault_login.clone(), k1.clone());

    writer
        .store(
            org(ORG_A),
            acct(ACCT_A),
            AuthMethod::AppPassword,
            &SecretBytes::copy_from_str(APP_PASSWORD),
        )
        .await
        .expect("store A");
    writer
        .store(
            org(ORG_A),
            acct(ACCT_A2),
            AuthMethod::Password,
            &SecretBytes::copy_from_str("second account"),
        )
        .await
        .expect("store A2");
    writer
        .store(
            org(ORG_B),
            acct(ACCT_B),
            AuthMethod::Password,
            &SecretBytes::copy_from_str("tenant b"),
        )
        .await
        .expect("store B");

    // Own context: opens, in memory, redacted in Debug.
    let c = source
        .credential(org(ORG_A), acct(ACCT_A))
        .await
        .expect("open");
    assert_eq!(c.method, AuthMethod::AppPassword);
    assert_eq!(c.secret.expose(), APP_PASSWORD.as_bytes());
    let dbg = format!("{c:?}");
    assert!(!dbg.contains("abcd") && dbg.contains("redacted"), "{dbg}");
    drop(c);

    // Another organization's scope does not see A's row (RLS): indistinguishable from "no secret".
    assert_eq!(
        vault_err(source.credential(org(ORG_B), acct(ACCT_A)).await),
        VaultError::NotFound
    );
    assert_eq!(
        vault_err(source.credential(org(ORG_A), acct(ACCT_B)).await),
        VaultError::NotFound
    );

    // A different deployment KEK (same version number) cannot unwrap the DEK.
    let foreign = CredentialSource::new(vault_login.clone(), kek(&[(1, OTHER_DEPLOYMENT)], 1));
    assert_eq!(
        vault_err(foreign.credential(org(ORG_A), acct(ACCT_A)).await),
        VaultError::Authentication
    );

    // The application's login role cannot open anything (I-10).
    let app_login = harness::login_pool(&db, APP_ROLE).await.expect("app login");
    let app_source = CredentialSource::new(app_login.clone(), k1.clone());
    assert_eq!(
        vault_err(app_source.credential(org(ORG_A), acct(ACCT_A)).await),
        VaultError::PermissionDenied
    );

    // Tampering (raw database write access): every change of a bound field fails authentication.
    db.execute("CREATE TABLE backup_secrets AS SELECT * FROM provider_secrets")
        .await
        .expect("backup");
    let restore = || async {
        db.execute(
            "UPDATE provider_secrets p SET ciphertext = b.ciphertext, nonce = b.nonce, key_version = b.key_version,
                    auth_method = b.auth_method FROM backup_secrets b WHERE b.id = p.id",
        )
        .await
        .expect("restore");
    };
    let tampers = [
        // Same organization, another account's row.
        ("copy A2 → A", None),
        // Across tenants.
        ("copy B → A", None),
        ("flip a credential byte", Some(format!(
            "UPDATE provider_secrets SET ciphertext = overlay(ciphertext placing
                 decode(lpad(to_hex(get_byte(ciphertext, octet_length(ciphertext) - 20) # 1), 2, '0'), 'hex')
                 from octet_length(ciphertext) - 19 for 1) WHERE mailbox_account_id = '{ACCT_A}'"
        ))),
        ("flip a wrapped-DEK byte", Some(format!(
            "UPDATE provider_secrets SET ciphertext = overlay(ciphertext placing
                 decode(lpad(to_hex(get_byte(ciphertext, 40) # 1), 2, '0'), 'hex') from 41 for 1)
              WHERE mailbox_account_id = '{ACCT_A}'"
        ))),
        ("flip a nonce byte", Some(format!(
            "UPDATE provider_secrets SET nonce = overlay(nonce placing
                 decode(lpad(to_hex(get_byte(nonce, 0) # 1), 2, '0'), 'hex') from 1 for 1)
              WHERE mailbox_account_id = '{ACCT_A}'"
        ))),
        ("change the auth method", Some(format!(
            "UPDATE provider_secrets SET auth_method = 'password' WHERE mailbox_account_id = '{ACCT_A}'"
        ))),
    ];
    for (name, sql) in tampers {
        match (name, sql) {
            ("copy A2 → A", _) => transplant(&db, ACCT_A2, ACCT_A).await,
            ("copy B → A", _) => transplant(&db, ACCT_B, ACCT_A).await,
            (_, Some(sql)) => {
                db.execute(AssertSqlSafe(sql)).await.expect(name);
            }
            _ => unreachable!(),
        }
        assert_eq!(
            vault_err(source.credential(org(ORG_A), acct(ACCT_A)).await),
            VaultError::Authentication,
            "{name}"
        );
        restore().await;
        assert!(
            source.credential(org(ORG_A), acct(ACCT_A)).await.is_ok(),
            "restored after {name}"
        );
    }
    // A key version the KEK does not hold, and a truncated envelope.
    db.execute(AssertSqlSafe(format!(
        "UPDATE provider_secrets SET key_version = 9 WHERE mailbox_account_id = '{ACCT_A}'"
    )))
    .await
    .expect("version");
    assert_eq!(
        vault_err(source.credential(org(ORG_A), acct(ACCT_A)).await),
        VaultError::UnknownKeyVersion(9)
    );
    restore().await;
    db.execute(AssertSqlSafe(format!(
        "UPDATE provider_secrets SET ciphertext = substring(ciphertext from 1 for 40)
          WHERE mailbox_account_id = '{ACCT_A}'"
    )))
    .await
    .expect("truncate");
    assert_eq!(
        vault_err(source.credential(org(ORG_A), acct(ACCT_A)).await),
        VaultError::Malformed
    );
    restore().await;

    // Rotation: KEK v2 becomes current; rows are re-wrapped, then v1 is revoked.
    let k12 = kek(&[(1, ROOT_1), (2, ROOT_2)], 2);
    let rotating = CredentialSource::new(vault_login.clone(), k12);
    assert_eq!(rotating.rotate(org(ORG_A), acct(ACCT_A)).await, Ok(true));
    assert_eq!(
        rotating.rotate(org(ORG_A), acct(ACCT_A)).await,
        Ok(false),
        "already current"
    );
    assert_eq!(
        vault_err(rotating.rotate(org(ORG_B), acct(ACCT_A)).await),
        VaultError::NotFound,
        "rotation is tenant-scoped too"
    );
    let k2 = CredentialSource::new(vault_login.clone(), kek(&[(2, ROOT_2)], 2));
    let c = k2
        .credential(org(ORG_A), acct(ACCT_A))
        .await
        .expect("open after rotation");
    assert_eq!(c.secret.expose(), APP_PASSWORD.as_bytes());
    // Revoked v1: A2 was not rotated and no longer opens; the old KEK no longer opens the rotated row.
    assert_eq!(
        vault_err(k2.credential(org(ORG_A), acct(ACCT_A2)).await),
        VaultError::UnknownKeyVersion(1)
    );
    assert_eq!(
        vault_err(source.credential(org(ORG_A), acct(ACCT_A)).await),
        VaultError::UnknownKeyVersion(2)
    );

    // Disconnect: the secret is gone immediately.
    assert_eq!(writer.delete(org(ORG_A), acct(ACCT_A)).await, Ok(true));
    assert_eq!(
        vault_err(k2.credential(org(ORG_A), acct(ACCT_A)).await),
        VaultError::NotFound
    );
    db.execute(AssertSqlSafe(format!(
        "DELETE FROM mailbox_accounts WHERE id = '{ACCT_B}'"
    )))
    .await
    .expect("disconnect B");
    assert_eq!(
        vault_err(source.credential(org(ORG_B), acct(ACCT_B)).await),
        VaultError::NotFound
    );

    vault_login.close().await;
    app_login.close().await;
}

#[tokio::test]
async fn vault_read_is_bounded_by_a_timeout() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let k = kek(&[(1, ROOT_1)], 1);
    VaultWriter::new(vault_login.clone(), k.clone())
        .store(
            org(ORG_A),
            acct(ACCT_A),
            AuthMethod::Password,
            &SecretBytes::copy_from_str("pw"),
        )
        .await
        .expect("store");
    // Hold a row lock that the rotation's FOR UPDATE must wait for.
    let mut blocker = db.begin().await.expect("begin");
    blocker
        .execute("SELECT 1 FROM provider_secrets FOR UPDATE")
        .await
        .expect("lock");
    let rotating = CredentialSource::new(vault_login.clone(), kek(&[(1, ROOT_1), (2, ROOT_2)], 2))
        .with_timeout(std::time::Duration::from_millis(300));
    assert_eq!(
        rotating.rotate(org(ORG_A), acct(ACCT_A)).await,
        Err(CredentialError::Timeout)
    );
    blocker.rollback().await.expect("release");
    vault_login.close().await;
}
