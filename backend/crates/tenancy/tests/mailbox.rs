// SPDX-License-Identifier: AGPL-3.0-only
//! Mailbox and message metadata schema (P5.05; I-06, I-09, I-10, I-15; docs/quality/testing.md#database-tests).
//!
//! Two company organizations (A, B) each have a mailbox account with a grant, a vault row, a folder, a thread, a
//! message, its location, participants and attachment metadata, written with real field encryption and keyed
//! hashes. Through the production roles (`towhom_app`, `towhom_vault`) and `tenancy::scoped`:
//!
//! * A never reads, changes, deletes, moves or creates B's rows; no scope sees nothing (I-09);
//! * the application role cannot touch `provider_secrets`, the vault role cannot touch anything else (I-10);
//!   shown red once by granting across the boundary;
//! * composite keys pin a message, its thread, folders, locations, participants and attachments to one account
//!   and tenant; shape checks refuse plaintext in `*_enc` columns and short hashes;
//! * stored PII decrypts only with the owning tenant's keys and is found by keyed hash across a key rotation;
//! * no table has a body / MIME / snippet / attachment-bytes / prompt / embedding column (I-06), shown red once;
//! * disconnecting (deleting) an account removes its secret, grants and every metadata row.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.
//! Without either the test fails; it never passes silently.

use domain::id::{OrganizationId, Uuid};
use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::field::{FieldContext, FieldKeyring, HashPurpose, KeyedHash};
use storage::harness::{self, TestServer};
use storage::{APP_ROLE, VAULT_ROLE};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ROOT_1: &[u8] = b"test-root-secret-version-1-0123456789";
const ROOT_2: &[u8] = b"test-root-secret-version-2-9876543210";
/// The same correspondent appears in both tenants.
const SHARED_ADDRESS: &str = "Ayse.Yilmaz@Example.com";

/// Row IDs of one tenant's fixture: `01900000-0000-7000-8000-000000000{tenant}{kind}`.
fn rid(tenant: char, kind: &str) -> String {
    format!("01900000-0000-7000-8000-000000000{tenant}{kind}")
}

fn org_of(tenant: char) -> &'static str {
    if tenant == 'a' { ORG_A } else { ORG_B }
}

fn ring(org: &str, versions: &[(u32, &[u8])], current: u32) -> FieldKeyring {
    FieldKeyring::derive(
        org.parse::<OrganizationId>().expect("org"),
        versions,
        current,
    )
    .expect("keyring")
}

fn hex(bytes: &[u8]) -> String {
    let h: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("decode('{h}', 'hex')")
}

fn enc(k: &FieldKeyring, column: &str, row: &str, plain: &str) -> String {
    let ctx = FieldContext::new(column, row.parse::<Uuid>().expect("row"));
    hex(&k.encrypt(&ctx, plain.as_bytes()).expect("encrypt"))
}

/// One tenant's rows, inserted as the superuser that owns the test database (RLS does not apply to it).
fn fixture(tenant: char) -> String {
    let org = org_of(tenant);
    let k = ring(org, &[(1, ROOT_1)], 1);
    let (user, mem, team, acct, acct2) = (
        rid(tenant, "01"),
        rid(tenant, "02"),
        rid(tenant, "03"),
        rid(tenant, "10"),
        rid(tenant, "11"),
    );
    let (grant, secret, folder, thread, msg, loc, p_from, p_to, att) = (
        rid(tenant, "20"),
        rid(tenant, "30"),
        rid(tenant, "40"),
        rid(tenant, "50"),
        rid(tenant, "60"),
        rid(tenant, "70"),
        rid(tenant, "80"),
        rid(tenant, "81"),
        rid(tenant, "90"),
    );
    let identity = |login: &str| hex(&k.lookup_hash(HashPurpose::ProviderIdentity, login).digest);
    let addr = |a: &str| k.lookup_hash(HashPurpose::Address, a);
    let from = addr(SHARED_ADDRESS);
    let to = addr(&format!("team-{tenant}@example.org"));
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{user}', 'https://id.test', 'u-{tenant}');
         INSERT INTO organizations (id, kind, name, data_region) VALUES ('{org}', 'company', 'Org {tenant}', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES ('{mem}', '{org}', '{user}', 'owner');
         INSERT INTO teams (id, organization_id, name) VALUES ('{team}', '{org}', 'Support');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc) VALUES
            ('{acct}', '{org}', 'shared', 'gmail', 'imap', {id1}, 1, {email1}),
            ('{acct2}', '{org}', 'personal', 'fastmail', 'jmap', {id2}, 1, {email2});
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_team_id, scope,
                                     granted_by_membership_id) VALUES
            ('{grant}', '{org}', '{acct}', 'team', '{team}', 'read', '{mem}');
         INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version,
                                       auth_method) VALUES
            ('{secret}', '{org}', '{acct}', decode(repeat('5e', 48), 'hex'), decode(repeat('0e', 24), 'hex'), 1,
             'app_password');
         INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role, uidvalidity) VALUES
            ('{folder}', '{org}', '{acct}', 'INBOX', 'INBOX', 'inbox', 7);
         INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence) VALUES
            ('{thread}', '{org}', '{acct}', '2026-12-09T08:00:00Z', 'medium');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at,
                               subject_enc, flags, size) VALUES
            ('{msg}', '{org}', '{acct}', 'imap:{folder}:7:42', '{thread}', '2026-12-09T08:00:00Z', {subject}, 3, 4096);
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id, provider_uid)
            VALUES ('{loc}', '{org}', '{acct}', '{msg}', '{folder}', 42);
         INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position, address_enc,
                                   keyed_lookup_hash, lookup_key_version, display_name_enc) VALUES
            ('{p_from}', '{org}', '{acct}', '{msg}', 'from', 0, {from_enc}, {from_hash}, 1, {from_name}),
            ('{p_to}', '{org}', '{acct}', '{msg}', 'bcc', 0, {to_enc}, {to_hash}, 1, NULL);
         INSERT INTO attachment_meta (id, organization_id, mailbox_account_id, message_id, provider_attachment_id,
                                      filename_enc, size, mime_type) VALUES
            ('{att}', '{org}', '{acct}', '{msg}', '2', {fname}, 1000, 'application/pdf');",
        id1 = identity(&format!("support-{tenant}@example.org")),
        email1 = enc(&k, "mailbox_accounts.email_enc", &acct, &format!("support-{tenant}@example.org")),
        id2 = identity(&format!("me-{tenant}@example.org")),
        email2 = enc(&k, "mailbox_accounts.email_enc", &acct2, &format!("me-{tenant}@example.org")),
        subject = enc(&k, "messages.subject_enc", &msg, "Teklif — Çarşamba toplantısı"),
        from_enc = enc(&k, "participants.address_enc", &p_from, SHARED_ADDRESS),
        from_hash = hex(&from.digest),
        from_name = enc(&k, "participants.display_name_enc", &p_from, "Ayşe Yılmaz"),
        to_enc = enc(&k, "participants.address_enc", &p_to, &format!("team-{tenant}@example.org")),
        to_hash = hex(&to.digest),
        fname = enc(&k, "attachment_meta.filename_enc", &att, "teklif.pdf"),
    )
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new(),
        "the mailbox schema passes the row-convention, tenant and role-separation lint"
    );
    for t in ['a', 'b'] {
        db.execute(AssertSqlSafe(fixture(t)))
            .await
            .expect("fixture");
    }
}

/// Runs `sql` as `role` in a transaction scoped to `org` (or unscoped); returns the first column as text, or the
/// error text. Always rolled back.
async fn run_as(
    db: &PgPool,
    role: &str,
    org: Option<&str>,
    sql: &str,
) -> Result<Vec<String>, String> {
    let mut tx = match org {
        Some(o) => tenancy::scoped(db, o.parse().expect("org"), None)
            .await
            .expect("scope"),
        None => db.begin().await.expect("begin"),
    };
    tx.execute(AssertSqlSafe(format!("SET LOCAL ROLE {role}")))
        .await
        .expect("set role");
    let r = sqlx::query_scalar::<_, String>(AssertSqlSafe(sql.to_owned()))
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string());
    tx.rollback().await.expect("rollback");
    r
}

/// The role that is meant to reach `table`.
fn role_for(table: &str) -> &'static str {
    if storage::VAULT_TABLES.contains(&table) {
        VAULT_ROLE
    } else {
        APP_ROLE
    }
}

/// Every way `org` reaches a row of `other` in the mailbox tables; empty = isolated.
async fn leaks(db: &PgPool, org: &str, other: &str) -> Vec<String> {
    let mut out = Vec::new();
    for table in tenancy::MAILBOX_TABLES {
        let role = role_for(table);
        let q = |sql: String| async move { run_as(db, role, Some(org), &sql).await };
        match q(format!("SELECT organization_id::text FROM {table}")).await {
            Ok(rows) if rows.iter().any(|r| r == other) => {
                out.push(format!("{table}: reads {other}"))
            }
            Ok(rows) if rows.is_empty() => out.push(format!("{table}: own rows invisible")),
            Ok(_) => {}
            Err(e) => out.push(format!("{table}: read failed: {e}")),
        }
        let upd = format!(
            "WITH u AS (UPDATE {table} SET organization_id = organization_id WHERE organization_id = '{other}'
             RETURNING 1) SELECT count(*)::text FROM u"
        );
        if q(upd).await != Ok(vec!["0".into()]) {
            out.push(format!("{table}: updates {other}"));
        }
        let del = format!(
            "WITH d AS (DELETE FROM {table} WHERE organization_id = '{other}' RETURNING 1) SELECT count(*)::text FROM d"
        );
        if q(del).await != Ok(vec!["0".into()]) {
            out.push(format!("{table}: deletes {other}"));
        }
        let mv = format!(
            "WITH u AS (UPDATE {table} SET organization_id = '{other}' WHERE organization_id = '{org}' RETURNING 1)
             SELECT count(*)::text FROM u"
        );
        match q(mv).await {
            Err(e) if e.contains("row-level security") || e.contains("foreign key") => {}
            r => out.push(format!("{table}: moves a row into {other}: {r:?}")),
        }
    }
    // Creating rows owned by the other tenant (pointing at the other tenant's own parents).
    let t = if other == ORG_A { 'a' } else { 'b' };
    let inserts = [
        (APP_ROLE, format!(
            "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name)
             VALUES ('01900000-0000-7000-8000-000000000f01', '{other}', '{}', 'Spam', 'Spam') RETURNING id::text",
            rid(t, "10"))),
        (APP_ROLE, format!(
            "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                 scope, granted_by_membership_id)
             VALUES ('01900000-0000-7000-8000-000000000f02', '{other}', '{}', 'member', '{}', 'manage', '{}')
             RETURNING id::text",
            rid(t, "10"), rid(t, "02"), rid(t, "02"))),
        (VAULT_ROLE, format!(
            "INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version,
                 auth_method)
             VALUES ('01900000-0000-7000-8000-000000000f03', '{other}', '{}', decode(repeat('00', 32), 'hex'),
                 decode(repeat('00', 24), 'hex'), 1, 'password') RETURNING id::text",
            rid(t, "11"))),
    ];
    for (role, sql) in inserts {
        match run_as(db, role, Some(org), &sql).await {
            Err(e) if e.contains("row-level security") => {}
            r => out.push(format!("{role} inserts into {other}: {r:?}")),
        }
    }
    out
}

async fn isolation(db: &PgPool) {
    assert_eq!(leaks(db, ORG_A, ORG_B).await, Vec::<String>::new(), "A → B");
    assert_eq!(leaks(db, ORG_B, ORG_A).await, Vec::<String>::new(), "B → A");
    for table in tenancy::MAILBOX_TABLES {
        let sql = format!("SELECT count(*)::text FROM {table}");
        assert_eq!(
            run_as(db, role_for(table), None, &sql).await,
            Ok(vec!["0".into()]),
            "{table} without scope"
        );
    }
}

/// Cross-boundary access between the application and the vault role; empty = separated.
async fn role_breaches(db: &PgPool) -> Vec<String> {
    let mut out = Vec::new();
    for sql in [
        "SELECT id::text FROM provider_secrets",
        "SELECT ciphertext::text FROM provider_secrets",
    ] {
        match run_as(db, APP_ROLE, Some(ORG_A), sql).await {
            Err(e) if e.contains("permission denied") => {}
            r => out.push(format!("{APP_ROLE} reads provider_secrets: {r:?}")),
        }
    }
    match run_as(
        db,
        APP_ROLE,
        Some(ORG_A),
        "WITH d AS (DELETE FROM provider_secrets RETURNING 1) SELECT count(*)::text FROM d",
    )
    .await
    {
        Err(e) if e.contains("permission denied") => {}
        r => out.push(format!("{APP_ROLE} deletes provider_secrets: {r:?}")),
    }
    for table in tenancy::MAILBOX_TABLES
        .iter()
        .chain(tenancy::TENANT_TABLES)
        .chain(&["organizations", "users"])
    {
        if storage::VAULT_TABLES.contains(table) {
            continue;
        }
        match run_as(
            db,
            VAULT_ROLE,
            Some(ORG_A),
            &format!("SELECT count(*)::text FROM {table}"),
        )
        .await
        {
            Err(e) if e.contains("permission denied") => {}
            r => out.push(format!("{VAULT_ROLE} reads {table}: {r:?}")),
        }
    }
    out
}

async fn role_separation(db: &PgPool) {
    assert_eq!(role_breaches(db).await, Vec::<String>::new());
    // The vault role, scoped to A, sees exactly A's secret.
    assert_eq!(
        run_as(
            db,
            VAULT_ROLE,
            Some(ORG_A),
            "SELECT id::text FROM provider_secrets"
        )
        .await,
        Ok(vec![rid('a', "30")])
    );
    // Red once: a grant across the boundary is caught by the probe and by the lint.
    db.execute(AssertSqlSafe(format!(
        "GRANT SELECT ON provider_secrets TO {APP_ROLE}; GRANT SELECT ON messages TO {VAULT_ROLE}"
    )))
    .await
    .expect("grant across");
    let found = role_breaches(db).await;
    assert!(
        found
            .iter()
            .any(|l| l.starts_with(&format!("{APP_ROLE} reads provider_secrets")))
            && found
                .iter()
                .any(|l| l.starts_with(&format!("{VAULT_ROLE} reads messages"))),
        "{found:#?}"
    );
    let lint = harness::convention_violations(db).await.expect("lint");
    assert!(
        lint.iter().any(|l| l == &format!(
            "provider_secrets: {APP_ROLE} holds SELECT: only {VAULT_ROLE} reaches the vault table (I-10)"
        )) && lint.iter().any(|l| l == &format!(
            "messages: {VAULT_ROLE} holds SELECT: the vault role reaches only the vault table (I-10)"
        )),
        "{lint:#?}"
    );
    db.execute(AssertSqlSafe(format!(
        "REVOKE SELECT ON provider_secrets FROM {APP_ROLE}; REVOKE SELECT ON messages FROM {VAULT_ROLE}"
    )))
    .await
    .expect("revoke");
    assert_eq!(role_breaches(db).await, Vec::<String>::new());
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new()
    );
}

async fn composite_keys_and_checks(db: &PgPool) {
    let (a_acct, a_acct2, a_msg, a_thread, a_mem) = (
        rid('a', "10"),
        rid('a', "11"),
        rid('a', "60"),
        rid('a', "50"),
        rid('a', "02"),
    );
    let b_team = rid('b', "03");
    let ct = "decode('01' || repeat('00', 60), 'hex')";
    let h = "decode(repeat('ab', 32), 'hex')";
    // Even as the superuser (no RLS) the schema refuses rows that cross an account or a tenant.
    let fk_cases = [
        ("message in account 2 with a thread of account 1", format!(
            "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
             VALUES ('01900000-0000-7000-8000-000000000e01', '{ORG_A}', '{a_acct2}', 'jmap:x', '{a_thread}', now(), 1)")),
        ("location: message of account 1 in a folder of account 2", format!(
            "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name)
             VALUES ('01900000-0000-7000-8000-000000000e02', '{ORG_A}', '{a_acct2}', 'f', 'f');
             INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
             VALUES ('01900000-0000-7000-8000-000000000e03', '{ORG_A}', '{a_acct}', '{a_msg}',
                     '01900000-0000-7000-8000-000000000e02')")),
        ("participant of A's message under account 2", format!(
            "INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position,
                 address_enc, keyed_lookup_hash, lookup_key_version)
             VALUES ('01900000-0000-7000-8000-000000000e04', '{ORG_A}', '{a_acct2}', '{a_msg}', 'cc', 1, {ct}, {h}, 1)")),
        ("grant of A's account to B's team", format!(
            "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_team_id, scope,
                 granted_by_membership_id)
             VALUES ('01900000-0000-7000-8000-000000000e05', '{ORG_A}', '{a_acct}', 'team', '{b_team}', 'read', '{a_mem}')")),
        ("B's secret for A's account", format!(
            "INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version,
                 auth_method)
             VALUES ('01900000-0000-7000-8000-000000000e06', '{ORG_B}', '{a_acct2}', decode(repeat('00', 32), 'hex'),
                 decode(repeat('00', 24), 'hex'), 1, 'password')")),
        ("attachment of A's message in tenant B", format!(
            "INSERT INTO attachment_meta (id, organization_id, mailbox_account_id, message_id, provider_attachment_id,
                 size, mime_type)
             VALUES ('01900000-0000-7000-8000-000000000e07', '{ORG_B}', '{a_acct}', '{a_msg}', '9', 1, 'text/plain')")),
    ];
    for (case, sql) in fk_cases {
        let err = db.execute(AssertSqlSafe(sql)).await.expect_err(case);
        assert!(err.to_string().contains("foreign key"), "{case}: {err}");
    }
    let check_cases = [
        ("plaintext address", format!(
            "UPDATE participants SET address_enc = convert_to('ayse@example.com is plain text, not an envelope!', 'UTF8')
             WHERE id = '{}'", rid('a', "80"))),
        ("empty subject envelope", format!("UPDATE messages SET subject_enc = '\\x' WHERE id = '{a_msg}'")),
        ("short lookup hash", format!(
            "UPDATE participants SET keyed_lookup_hash = decode('ab', 'hex') WHERE id = '{}'", rid('a', "80"))),
        ("second account with the same provider identity in one organization", format!(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                 identity_key_version, email_enc)
             SELECT '01900000-0000-7000-8000-000000000e10', organization_id, 'shared', 'gmail', protocol,
                    external_identity_hash, 1, email_enc FROM mailbox_accounts WHERE id = '{a_acct}'")),
        ("grant naming both a member and a team", format!(
            "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                 grantee_team_id, scope, granted_by_membership_id)
             VALUES ('01900000-0000-7000-8000-000000000e11', '{ORG_A}', '{a_acct}', 'team', '{a_mem}', '{}', 'read',
                     '{a_mem}')", rid('a', "03"))),
        ("unknown grant scope", format!(
            "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                 scope, granted_by_membership_id)
             VALUES ('01900000-0000-7000-8000-000000000e12', '{ORG_A}', '{a_acct}', 'member', '{a_mem}', 'delete',
                     '{a_mem}')")),
        ("duplicate live grant", format!(
            "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_team_id, scope,
                 granted_by_membership_id)
             VALUES ('01900000-0000-7000-8000-000000000e13', '{ORG_A}', '{a_acct}', 'team', '{}', 'read', '{a_mem}')",
            rid('a', "03"))),
        ("unknown flag bit", format!("UPDATE messages SET flags = 16 WHERE id = '{a_msg}'")),
        ("UIDVALIDITY zero", format!("UPDATE folders SET uidvalidity = 0 WHERE id = '{}'", rid('a', "40"))),
        ("second secret for one account", format!(
            "INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version,
                 auth_method)
             VALUES ('01900000-0000-7000-8000-000000000e14', '{ORG_A}', '{a_acct}', decode(repeat('00', 32), 'hex'),
                 decode(repeat('00', 24), 'hex'), 1, 'password')")),
    ];
    for (case, sql) in check_cases {
        db.execute(AssertSqlSafe(sql)).await.expect_err(case);
    }
    // A revoked grant frees the slot; the same provider identity bytes in another organization are allowed.
    db.execute(AssertSqlSafe(format!(
        "UPDATE mailbox_grants SET revoked_at = now() WHERE id = '{}';
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_team_id, scope,
             granted_by_membership_id)
         VALUES ('01900000-0000-7000-8000-000000000e15', '{ORG_A}', '{a_acct}', 'team', '{}', 'read', '{a_mem}');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
             identity_key_version, email_enc)
         SELECT '01900000-0000-7000-8000-000000000e16', '{ORG_B}', 'shared', 'gmail', protocol, external_identity_hash,
                1, email_enc FROM mailbox_accounts WHERE id = '{a_acct}';",
        rid('a', "20"),
        rid('a', "03")
    )))
    .await
    .expect("regrant after revoke, same identity bytes in another tenant");
}

async fn stored_pii(db: &PgPool) {
    let a = ring(ORG_A, &[(1, ROOT_1)], 1);
    let b = ring(ORG_B, &[(1, ROOT_1)], 1);
    let p_from = rid('a', "80");
    let row = sqlx::query("SELECT address_enc, display_name_enc, keyed_lookup_hash FROM participants WHERE id = $1::uuid")
        .bind(&p_from)
        .fetch_one(db)
        .await
        .expect("participant");
    let (address, name, stored_hash): (Vec<u8>, Vec<u8>, Vec<u8>) =
        (row.get(0), row.get(1), row.get(2));
    let ctx = FieldContext::new("participants.address_enc", p_from.parse().expect("row"));
    assert_eq!(
        a.decrypt(&ctx, &address).expect("own tenant").as_slice(),
        SHARED_ADDRESS.as_bytes()
    );
    assert!(
        b.decrypt(&ctx, &address).is_err(),
        "another tenant's keys do not decrypt"
    );
    let name_ctx = FieldContext::new(
        "participants.display_name_enc",
        p_from.parse().expect("row"),
    );
    assert_eq!(
        a.decrypt(&name_ctx, &name).expect("name").as_slice(),
        "Ayşe Yılmaz".as_bytes()
    );
    assert!(
        a.decrypt(&ctx, &name).is_err(),
        "a value moved to another column does not decrypt"
    );
    // Nothing readable is stored: no encrypted column's raw bytes contain the plaintext.
    let blobs: Vec<Vec<u8>> = sqlx::query_scalar(
        "SELECT b FROM (SELECT address_enc FROM participants UNION ALL SELECT display_name_enc FROM participants
             UNION ALL SELECT subject_enc FROM messages UNION ALL SELECT filename_enc FROM attachment_meta
             UNION ALL SELECT email_enc FROM mailbox_accounts) u (b) WHERE b IS NOT NULL",
    )
    .fetch_all(db)
    .await
    .expect("blobs");
    assert!(blobs.len() >= 10, "{}", blobs.len());
    for blob in blobs {
        let text = String::from_utf8_lossy(&blob).to_lowercase();
        for needle in ["ayse", "ayşe", "example", "teklif", "toplant", "support-"] {
            assert!(!text.contains(needle), "plaintext {needle:?} stored");
        }
    }

    // Keyed lookup: the same correspondent hashes differently per tenant; each tenant finds only its own row.
    let find = |org: &'static str, h: KeyedHash| async move {
        run_as(
            db,
            APP_ROLE,
            Some(org),
            &format!(
                "SELECT id::text FROM participants WHERE lookup_key_version = {} AND keyed_lookup_hash = {}",
                h.key_version,
                hex(&h.digest)
            ),
        )
        .await
    };
    let ha = a.lookup_hash(HashPurpose::Address, "  ayse.yilmaz@example.COM ");
    assert_eq!(ha.digest.to_vec(), stored_hash);
    let hb = b.lookup_hash(HashPurpose::Address, SHARED_ADDRESS);
    assert_ne!(ha.digest, hb.digest);
    assert_eq!(find(ORG_A, ha).await, Ok(vec![p_from.clone()]));
    assert_eq!(find(ORG_B, hb).await, Ok(vec![rid('b', "80")]));
    assert_eq!(
        find(ORG_B, ha).await,
        Ok(vec![]),
        "A's hash finds nothing in B"
    );

    // After a rotation the v1 row is still found through the candidate list.
    let rotated = ring(ORG_A, &[(1, ROOT_1), (2, ROOT_2)], 2);
    let mut found = Vec::new();
    for h in rotated.lookup_candidates(HashPurpose::Address, SHARED_ADDRESS) {
        found.extend(find(ORG_A, h).await.expect("lookup"));
    }
    assert_eq!(found, vec![p_from]);
}

/// Columns that would persist mail content (I-06): name fragments of body, MIME, snippet, attachment bytes,
/// prompts and embeddings. The full schema + canary gate is P5.14; this guards the P5.05 tables.
async fn body_columns(db: &PgPool) -> Vec<String> {
    const FORBIDDEN: &[&str] = &[
        "body",
        "mime",
        "raw",
        "snippet",
        "preview",
        "content",
        "bytes",
        "blob",
        "prompt",
        "embedding",
        "vector",
        "html",
        "text_",
    ];
    let cols: Vec<(String, String)> = sqlx::query_as(
        "SELECT table_name::text, column_name::text FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1, 2",
    )
    .bind(tenancy::MAILBOX_TABLES)
    .fetch_all(db)
    .await
    .expect("columns");
    cols.into_iter()
        // The attachment's media type is metadata, not MIME content.
        .filter(|(t, c)| !(t == "attachment_meta" && c == "mime_type"))
        .filter(|(_, c)| FORBIDDEN.iter().any(|f| c.contains(f)))
        .map(|(t, c)| format!("{t}.{c}"))
        .collect()
}

async fn no_body(db: &PgPool) {
    assert_eq!(body_columns(db).await, Vec::<String>::new());
    let mut tx = db.begin().await.expect("begin");
    tx.execute("ALTER TABLE messages ADD COLUMN body_text text; ALTER TABLE attachment_meta ADD COLUMN content bytea")
        .await
        .expect("planted columns");
    tx.commit().await.expect("commit");
    assert_eq!(
        body_columns(db).await,
        vec![
            "attachment_meta.content".to_owned(),
            "messages.body_text".to_owned()
        ]
    );
    db.execute("ALTER TABLE messages DROP COLUMN body_text; ALTER TABLE attachment_meta DROP COLUMN content")
        .await
        .expect("drop planted");
    assert_eq!(body_columns(db).await, Vec::<String>::new());
}

async fn disconnect_cascade(db: &PgPool) {
    let acct = rid('a', "10");
    let acct = acct.as_str();
    let count = |table: &'static str, org: &'static str| async move {
        sqlx::query_scalar::<_, i64>(AssertSqlSafe(format!(
            "SELECT count(*) FROM {table} WHERE organization_id = '{org}' AND {}",
            if table == "mailbox_accounts" {
                format!("id = '{acct}'")
            } else {
                format!("mailbox_account_id = '{acct}'")
            }
        )))
        .fetch_one(db)
        .await
        .expect("count")
    };
    for table in tenancy::MAILBOX_TABLES {
        assert!(
            count(table, ORG_A).await > 0,
            "{table} has rows of the account before disconnect"
        );
    }
    let before_b: i64 =
        sqlx::query_scalar("SELECT count(*) FROM messages WHERE organization_id = $1::uuid")
            .bind(ORG_B)
            .fetch_one(db)
            .await
            .expect("b");
    // The application deletes the account in its own scope; the secret goes with it although the application role
    // cannot read the vault table.
    let mut tx = tenancy::scoped(db, ORG_A.parse().expect("org"), None)
        .await
        .expect("scope");
    tx.execute(AssertSqlSafe(format!("SET LOCAL ROLE {APP_ROLE}")))
        .await
        .expect("role");
    let n = sqlx::query(AssertSqlSafe(format!(
        "DELETE FROM mailbox_accounts WHERE id = '{acct}'"
    )))
    .execute(&mut *tx)
    .await
    .expect("disconnect")
    .rows_affected();
    tx.commit().await.expect("commit");
    assert_eq!(n, 1);
    for table in tenancy::MAILBOX_TABLES {
        assert_eq!(
            count(table, ORG_A).await,
            0,
            "{table} still holds rows of the disconnected account"
        );
    }
    let after_b: i64 =
        sqlx::query_scalar("SELECT count(*) FROM messages WHERE organization_id = $1::uuid")
            .bind(ORG_B)
            .fetch_one(db)
            .await
            .expect("b");
    assert_eq!(before_b, after_b, "another tenant is untouched");
}

#[tokio::test(flavor = "multi_thread")]
async fn mailbox_metadata_schema_isolation_vault_and_field_encryption() {
    let server = TestServer::start()
        .await
        .unwrap_or_else(|e| panic!("database tests need PostgreSQL: {e}"));
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    isolation(&db).await;
    role_separation(&db).await;
    stored_pii(&db).await;
    composite_keys_and_checks(&db).await;
    no_body(&db).await;
    disconnect_cascade(&db).await;
}
