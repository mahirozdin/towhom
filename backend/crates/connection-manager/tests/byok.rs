// SPDX-License-Identifier: AGPL-3.0-only
//! BYOK keys in the vault, decrypt side (P13.04, E13; I-10; docs/architecture/ai-gateway.md).
//!
//! The member's own key opens for exactly its organization, user and provider through the vault role, in memory
//! and redacted in `Debug`; every other decrypt fails:
//!
//! * another member, another provider, another organization's scope → not found (RLS, explicit filter);
//! * a row copied to another member or provider, a changed custom URL (redirecting the key), a flipped byte,
//!   another deployment's KEK → authentication refused, without detail;
//! * the application's login role cannot read the table at all;
//! * replacing a key yields only the new one; revoke deletes it at once; removing the membership deletes it too;
//! * the writer's listing carries metadata only, and the vault's log lines never carry key, provider or URL.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;

use connection_manager::byok::ByokKeySource;
use connection_manager::credentials::CredentialError;
use domain::id::{OrganizationId, UserId};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{self, TestServer};
use storage::vault::byok::{ByokWriter, NewByokKey};
use storage::vault::{FileKek, SecretBytes, VaultError};
use storage::{APP_ROLE, VAULT_ROLE};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const USER_A: &str = "01900000-0000-7000-8000-0000000001a1";
const USER_A2: &str = "01900000-0000-7000-8000-0000000001a2";
const USER_B: &str = "01900000-0000-7000-8000-0000000001b1";
const ROOT_1: &[u8] = b"vault-root-secret-version-1-0123456789";
const OTHER_DEPLOYMENT: &[u8] = b"another-deployment-root-secret-000000";
const KEY_A: &str = "own-key-ABCDEF0123456789-ğüşiöç";
const URL_A: &str = "https://models.example.com/v1";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn user(s: &str) -> UserId {
    s.parse().expect("user")
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (i, (o, users)) in [(ORG_A, vec![USER_A, USER_A2]), (ORG_B, vec![USER_B])]
        .into_iter()
        .enumerate()
    {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
        );
        for (j, u) in users.iter().enumerate() {
            sql += &format!(
                "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{u}', 'https://id.test', 's{i}{j}');
                 INSERT INTO memberships (id, organization_id, user_id, role)
                 VALUES ('01900000-0000-7000-8000-0000000002{i}{j}', '{o}', '{u}', 'member');"
            );
        }
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

fn new_key<'a>(provider: &'a str, url: Option<&'a str>, key: &'a SecretBytes) -> NewByokKey<'a> {
    NewByokKey {
        provider,
        base_url: url,
        consent_version: "byok-consent-2026-12",
        key,
    }
}

fn refused(r: Result<impl std::fmt::Debug, CredentialError>) -> VaultError {
    match r {
        Err(CredentialError::Vault(e)) => e,
        other => panic!("expected a vault refusal, got {other:?}"),
    }
}

#[tokio::test]
async fn byok_key_opens_only_for_its_member_and_provider() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let kek = Arc::new(FileKek::from_roots(&[(1, ROOT_1)], 1).expect("kek"));
    let writer = ByokWriter::new(vault_login.clone(), kek.clone());
    let source = ByokKeySource::new(vault_login.clone(), kek.clone());

    domain::log::start_capture();
    let k = SecretBytes::copy_from_str(KEY_A);
    let stored = writer
        .store(
            org(ORG_A),
            user(USER_A),
            &new_key("openai", Some(URL_A), &k),
        )
        .await
        .expect("store A");
    let k2 = SecretBytes::copy_from_str("sk-second-member-key");
    writer
        .store(org(ORG_A), user(USER_A2), &new_key("openai", None, &k2))
        .await
        .expect("store A2");
    let kb = SecretBytes::copy_from_str("sk-tenant-b-key");
    writer
        .store(org(ORG_B), user(USER_B), &new_key("openai", None, &kb))
        .await
        .expect("store B");
    source
        .key(org(ORG_A), user(USER_A), "openai")
        .await
        .expect("open while capturing");
    assert_eq!(stored.provider, "openai");
    assert_eq!(stored.base_url.as_deref(), Some(URL_A));
    assert_eq!(stored.consent_version, "byok-consent-2026-12");
    assert!(stored.consented_at_ms > 0);
    let log_text = domain::log::finish_capture().join("\n");
    assert!(
        log_text.contains("vault.byok_store") && log_text.contains("vault.byok_open"),
        "{log_text}"
    );
    for leak in ["own-key", "openai", "models.example.com", "ABCDEF"] {
        assert!(
            !log_text.contains(leak),
            "vault log leaks {leak}: {log_text}"
        );
    }

    // Own context: opens in memory, URL bound, redacted in Debug.
    let k = source
        .key(org(ORG_A), user(USER_A), "openai")
        .await
        .expect("open");
    assert_eq!(k.key.expose(), KEY_A.as_bytes());
    assert_eq!(k.base_url.as_deref(), Some(URL_A));
    let dbg = format!("{k:?} {stored:?}");
    assert!(
        !dbg.contains("own-key") && dbg.contains("redacted"),
        "{dbg}"
    );
    drop(k);

    // Another provider, another organization's scope: not found.
    assert_eq!(
        refused(source.key(org(ORG_A), user(USER_A), "anthropic").await),
        VaultError::NotFound
    );
    assert_eq!(
        refused(source.key(org(ORG_B), user(USER_A), "openai").await),
        VaultError::NotFound
    );
    assert_eq!(
        refused(source.key(org(ORG_A), user(USER_B), "openai").await),
        VaultError::NotFound
    );

    // A different deployment KEK cannot unwrap; the application role cannot read the table.
    let foreign = ByokKeySource::new(
        vault_login.clone(),
        Arc::new(FileKek::from_roots(&[(1, OTHER_DEPLOYMENT)], 1).expect("kek")),
    );
    assert_eq!(
        refused(foreign.key(org(ORG_A), user(USER_A), "openai").await),
        VaultError::Authentication
    );
    let app_login = harness::login_pool(&db, APP_ROLE).await.expect("app login");
    let app_source = ByokKeySource::new(app_login.clone(), kek.clone());
    assert_eq!(
        refused(app_source.key(org(ORG_A), user(USER_A), "openai").await),
        VaultError::PermissionDenied
    );
    assert!(
        sqlx::query("SELECT 1 FROM byok_secrets")
            .fetch_all(&app_login)
            .await
            .is_err(),
        "the application role has no privilege on byok_secrets"
    );

    // Tampering with raw database write access: every bound field fails authentication.
    db.execute("CREATE TABLE backup_byok AS SELECT * FROM byok_secrets")
        .await
        .expect("backup");
    let tampers = [
        (
            "redirect the key to another URL",
            format!("UPDATE byok_secrets SET base_url = 'https://attacker.example.net/v1' WHERE user_id = '{USER_A}'"),
        ),
        (
            "redirect the key to a same-length URL",
            format!("UPDATE byok_secrets SET base_url = 'https://models.example.org/v1' WHERE user_id = '{USER_A}'"),
        ),
        (
            "drop the custom URL",
            format!("UPDATE byok_secrets SET base_url = NULL WHERE user_id = '{USER_A}'"),
        ),
        (
            "copy A2's key onto A's row",
            format!(
                "UPDATE byok_secrets t SET ciphertext = s.ciphertext, nonce = s.nonce
                   FROM backup_byok s WHERE s.user_id = '{USER_A2}' AND t.user_id = '{USER_A}'"
            ),
        ),
        (
            "move A's row to another provider",
            format!("UPDATE byok_secrets SET provider = 'mistral' WHERE user_id = '{USER_A}'"),
        ),
        (
            "flip a key byte",
            format!(
                "UPDATE byok_secrets SET ciphertext = overlay(ciphertext placing
                     decode(lpad(to_hex(get_byte(ciphertext, octet_length(ciphertext) - 20) # 1), 2, '0'), 'hex')
                     from octet_length(ciphertext) - 19 for 1) WHERE user_id = '{USER_A}'"
            ),
        ),
    ];
    for (what, sql) in tampers {
        db.execute(AssertSqlSafe(sql)).await.expect(what);
        let provider = if what.contains("another provider") {
            "mistral"
        } else {
            "openai"
        };
        assert_eq!(
            refused(source.key(org(ORG_A), user(USER_A), provider).await),
            VaultError::Authentication,
            "{what}"
        );
        db.execute(
            "DELETE FROM byok_secrets b USING backup_byok k WHERE b.id = k.id;
             INSERT INTO byok_secrets SELECT * FROM backup_byok",
        )
        .await
        .expect("restore");
        source
            .key(org(ORG_A), user(USER_A), "openai")
            .await
            .unwrap_or_else(|e| panic!("restored after {what}: {e:?}"));
    }
    // Moving the row to another member of the same organization does not open as theirs.
    db.execute(AssertSqlSafe(format!(
        "DELETE FROM byok_secrets WHERE user_id = '{USER_A2}';
         UPDATE byok_secrets SET user_id = '{USER_A2}' WHERE user_id = '{USER_A}'"
    )))
    .await
    .expect("move");
    assert_eq!(
        refused(source.key(org(ORG_A), user(USER_A2), "openai").await),
        VaultError::Authentication
    );
    db.execute(
        "DELETE FROM byok_secrets b USING backup_byok k WHERE b.id = k.id;
         INSERT INTO byok_secrets SELECT * FROM backup_byok",
    )
    .await
    .expect("restore");

    // Replace: the old key is gone, the new one opens; listing has metadata only.
    let k = SecretBytes::copy_from_str("sk-rotated-by-the-user");
    let replaced = writer
        .store(org(ORG_A), user(USER_A), &new_key("openai", None, &k))
        .await
        .expect("replace");
    assert_ne!(replaced.id, stored.id);
    let opened = source
        .key(org(ORG_A), user(USER_A), "openai")
        .await
        .expect("open new");
    assert_eq!(opened.key.expose(), b"sk-rotated-by-the-user");
    assert_eq!(opened.base_url, None);
    let listed = writer.list(org(ORG_A), user(USER_A)).await.expect("list");
    assert_eq!(listed, vec![replaced.clone()]);
    assert!(
        writer
            .list(org(ORG_B), user(USER_A))
            .await
            .expect("list")
            .is_empty()
    );

    // Revoke: deleted at once, a second revoke changes nothing.
    assert!(
        writer
            .delete(org(ORG_A), user(USER_A), "openai")
            .await
            .expect("revoke")
    );
    assert!(
        !writer
            .delete(org(ORG_A), user(USER_A), "openai")
            .await
            .expect("again")
    );
    assert_eq!(
        refused(source.key(org(ORG_A), user(USER_A), "openai").await),
        VaultError::NotFound
    );
    // Another organization's scope cannot revoke B's key.
    assert!(
        !writer
            .delete(org(ORG_A), user(USER_B), "openai")
            .await
            .expect("foreign")
    );
    source
        .key(org(ORG_B), user(USER_B), "openai")
        .await
        .expect("B still there");

    // Not a member of the organization: refused, nothing stored.
    let k = SecretBytes::copy_from_str("sk-outsider");
    assert_eq!(
        writer
            .store(org(ORG_A), user(USER_B), &new_key("openai", None, &k))
            .await
            .err(),
        Some(VaultError::UnknownAccount)
    );
    // Invalid shapes never reach the table.
    for (provider, url, consent) in [
        ("Open AI", None, "v1"),
        ("openai", Some("http://plain.example.com"), "v1"),
        ("openai", None, ""),
        ("openai", None, "consent text with spaces"),
    ] {
        let k = SecretBytes::copy_from_str("sk-valid-key");
        let nk = NewByokKey {
            provider,
            base_url: url,
            consent_version: consent,
            key: &k,
        };
        assert_eq!(
            writer.store(org(ORG_A), user(USER_A), &nk).await.err(),
            Some(VaultError::InvalidSecret),
            "{provider} {url:?} {consent}"
        );
    }

    // Removing the membership removes the member's keys with it.
    db.execute(AssertSqlSafe(format!(
        "DELETE FROM memberships WHERE user_id = '{USER_A2}'"
    )))
    .await
    .expect("remove member");
    assert_eq!(
        refused(source.key(org(ORG_A), user(USER_A2), "openai").await),
        VaultError::NotFound
    );
}
