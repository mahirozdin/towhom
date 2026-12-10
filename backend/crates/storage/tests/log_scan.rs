// SPDX-License-Identifier: AGPL-3.0-only
//! Log allowlist scan over the credential vault (P5.09; I-10, I-15; docs/operations/observability.md#log-and-telemetry-schema).
//!
//! Drives every writer path — store, replace, cross-organization refusal, empty credential, a login role without
//! vault access, delete — with planted canary credentials and KEK roots, captures what the vault logs and scans
//! it: every line must be the allowlisted schema, no canary may appear in any encoding. A deliberately logged
//! secret appended to the same capture must fail the scan (red proof that the scan is not vacuous).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{MailboxAccountId, OrganizationId};
use domain::log::{self, Violation, scan_all};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{self, TestServer};
use storage::vault::{AuthMethod, FileKek, SecretBytes, VaultError, VaultWriter};
use storage::{APP_ROLE, VAULT_ROLE};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ROOT: &str = "log-scan-kek-root-canary-0123456789";
const APP_PASSWORD: &str = "wxyz qrst uvwx abcd çğış";
const OAUTH: &str =
    "{\"refresh_token\":\"1//0refresh-canary-token\",\"access_token\":\"ya29.access-canary\"}";
const HIJACK: &str = "hijack-password-canary";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (o, a) in [(ORG_A, Some(ACCT_A)), (ORG_B, None)] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
        );
        if let Some(a) = a {
            sql += &format!(
                "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                     external_identity_hash, identity_key_version, email_enc)
                 VALUES ('{a}', '{o}', 'personal', 'gmail', 'imap', decode(repeat('11', 32), 'hex'), 1,
                         decode('01' || repeat('ab', 48), 'hex'));"
            );
        }
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

#[tokio::test]
async fn vault_logs_pass_the_allowlist_scan() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let kek = || FileKek::from_roots(&[(1, ROOT.as_bytes())], 1).expect("kek");
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let app_login = harness::login_pool(&db, APP_ROLE).await.expect("app login");
    let writer = VaultWriter::new(vault_login.clone(), kek());
    let app_writer = VaultWriter::new(app_login.clone(), kek());

    // Current-thread runtime: every vault call below runs on this thread, so the capture sees its lines.
    log::start_capture();
    let s = |v: &str| SecretBytes::copy_from_str(v);
    writer
        .store(
            org(ORG_A),
            acct(ACCT_A),
            AuthMethod::AppPassword,
            &s(APP_PASSWORD),
        )
        .await
        .expect("store");
    writer
        .store(org(ORG_A), acct(ACCT_A), AuthMethod::OAuth2, &s(OAUTH))
        .await
        .expect("replace");
    let refusals = [
        writer
            .store(org(ORG_B), acct(ACCT_A), AuthMethod::Password, &s(HIJACK))
            .await
            .err(),
        writer
            .store(org(ORG_A), acct(ACCT_A), AuthMethod::Password, &s(""))
            .await
            .err(),
        app_writer
            .store(org(ORG_A), acct(ACCT_A), AuthMethod::Password, &s(HIJACK))
            .await
            .err(),
    ];
    let deleted = writer.delete(org(ORG_A), acct(ACCT_A)).await;
    let mut lines = log::finish_capture();
    assert_eq!(
        refusals,
        [
            Some(VaultError::UnknownAccount),
            Some(VaultError::InvalidSecret),
            Some(VaultError::PermissionDenied)
        ]
    );
    assert_eq!(deleted, Ok(true));

    let root_hex: String = ROOT.bytes().map(|b| format!("{b:02x}")).collect();
    let canaries = [
        APP_PASSWORD,
        OAUTH,
        "1//0refresh-canary-token",
        "ya29.access-canary",
        HIJACK,
        ROOT,
        root_hex.as_str(),
    ];
    assert_eq!(lines.len(), 6, "one line per vault operation: {lines:#?}");
    assert_eq!(scan_all(&lines, &canaries), vec![], "{lines:#?}");
    for (line, outcome) in lines
        .iter()
        .zip(["ok", "ok", "error", "error", "error", "ok"])
    {
        assert!(
            line.contains(&format!("\"outcome\":\"{outcome}\"")),
            "{line}"
        );
        assert!(line.contains(ORG_A) || line.contains(ORG_B), "{line}");
    }
    assert!(
        lines[2].contains("\"error_code\":\"unknown_account\""),
        "{}",
        lines[2]
    );
    assert!(
        lines[4].contains("\"error_code\":\"permission_denied\""),
        "{}",
        lines[4]
    );

    // Red proof: a secret logged by hand, as a careless `eprintln!` would, fails the same scan.
    log::start_capture();
    log::write_raw(&format!(
        "vault: store failed for {ORG_A}: credential {APP_PASSWORD}"
    ));
    lines.extend(log::finish_capture());
    let found = scan_all(&lines, &canaries);
    assert!(found.contains(&(6, Violation::Canary(0))), "{found:?}");
    assert!(found.contains(&(6, Violation::NotSchema)), "{found:?}");

    vault_login.close().await;
    app_login.close().await;
}
