// SPDX-License-Identifier: AGPL-3.0-only
//! Remaining §9.4 schema (P5.06; I-06, I-08, I-09, I-10, I-15; docs/quality/testing.md#database-tests).
//!
//! Two company organizations (A, B) each hold a row in every table of `tenancy::SCHEMA_TABLES` (classification,
//! personalization, smart boxes, sync, jobs, scheduling, collaboration, automation, approvals, agent grants,
//! webhooks, audit, billing, consent, deletion). Through the production role `towhom_app` and `tenancy::scoped`:
//!
//! * A never reads, changes, deletes, moves or creates B's rows in any of them; no scope sees nothing (I-09);
//!   shown red once by disabling RLS on one table;
//! * composite keys refuse rows that cross a tenant or a mailbox account, even as superuser; checks refuse
//!   inconsistent rows (override target, snooze target, send-capable automation, undecided approval, …);
//! * `audit_events`, `credit_ledger`, `consent_records` are append-only (trigger + grants), shown red once through
//!   the harness lint; the global `model_registry` is read-only for the application;
//! * the §9.4 index plan exists and there is no backend full-text index (no `tsvector`);
//! * no new table has a body / MIME / snippet / prompt / embedding column (I-06), shown red once;
//! * disconnecting a mailbox account removes its classification, personalization, sync, scheduling, collaboration,
//!   automation and approval rows, and nothing of the other tenant.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.
//! Without either the test fails; it never passes silently.

use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{self, TestServer};
use storage::{APP_ROLE, APPEND_ONLY_TABLES};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ENVELOPE: &str = "decode('01' || repeat('00', 60), 'hex')";

/// Row IDs of one tenant's fixture: `01900000-0000-7000-8000-000000000{tenant}{kind}`.
fn rid(tenant: char, kind: &str) -> String {
    format!("01900000-0000-7000-8000-000000000{tenant}{kind}")
}

fn org_of(tenant: char) -> &'static str {
    if tenant == 'a' { ORG_A } else { ORG_B }
}

/// One tenant's rows (base tenancy + mailbox rows, then one or more rows per new table), inserted as the
/// superuser that owns the test database (RLS does not apply to it).
fn fixture(t: char) -> String {
    let org = org_of(t);
    let r = |k: &str| rid(t, k);
    let (user, mem, team, user2, mem2) = (r("01"), r("02"), r("03"), r("04"), r("05"));
    let (acct, acct2, thread, thread2, msg, msg2) =
        (r("10"), r("11"), r("50"), r("51"), r("60"), r("61"));
    let h = |b: &str| format!("decode(repeat('{b}', 32), 'hex')");
    format!(
        "INSERT INTO users (id, identity_issuer, identity_subject) VALUES
            ('{user}', 'https://id.test', 'u-{t}'), ('{user2}', 'https://id.test', 'u2-{t}');
         INSERT INTO organizations (id, kind, name, data_region) VALUES ('{org}', 'company', 'Org {t}', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES
            ('{mem}', '{org}', '{user}', 'owner'), ('{mem2}', '{org}', '{user2}', 'member');
         INSERT INTO teams (id, organization_id, name) VALUES ('{team}', '{org}', 'Support');
         INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc) VALUES
            ('{acct}', '{org}', 'shared', 'gmail', 'imap', {h1}, 1, {ENVELOPE}),
            ('{acct2}', '{org}', 'personal', 'fastmail', 'jmap', {h2}, 1, {ENVELOPE});
         INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence) VALUES
            ('{thread}', '{org}', '{acct}', '2026-12-09T08:00:00Z', 'high'),
            ('{thread2}', '{org}', '{acct2}', '2026-12-09T08:00:00Z', 'high');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES ('{msg}', '{org}', '{acct}', 'imap:1:1', '{thread}', '2026-12-09T08:00:00Z', 10),
                ('{msg2}', '{org}', '{acct2}', 'jmap:M1', '{thread2}', '2026-12-09T08:00:00Z', 10);

         INSERT INTO classifications (id, organization_id, mailbox_account_id, message_id, message_revision,
                                      model_version, taxonomy_version, status, task_outputs, confidence) VALUES
            ('{c1}', '{org}', '{acct}', '{msg}', 1, 'm1', 1, 'classified', '{{\"importance\": 0.8}}', 0.8);
         INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, score, decision) VALUES
            ('{c2}', '{org}', '{user}', '{acct}', '{msg}', 0.8, 'important');
         INSERT INTO user_overrides (id, organization_id, user_id, mailbox_account_id, message_id, sender_hash,
                                     sender_key_version, kind) VALUES
            ('{c3}', '{org}', '{user}', NULL, NULL, {hs}, 1, 'vip'),
            ('{c4}', '{org}', '{user}', '{acct}', '{msg}', NULL, NULL, 'message_correction');
         INSERT INTO sender_context (id, organization_id, user_id, mailbox_account_id, sender_lookup_hash,
                                     lookup_key_version, reply_count) VALUES
            ('{c5}', '{org}', '{user}', '{acct}', {hs}, 1, 2);
         INSERT INTO smart_boxes (id, organization_id, owner_scope, membership_id, name, definition) VALUES
            ('{c6}', '{org}', 'user', '{mem}', 'Invoices', '{{\"semantic\": \"invoices\"}}');
         INSERT INTO semantic_box_matches (id, organization_id, box_id, box_version, mailbox_account_id, message_id,
                                           message_revision, score, model_version) VALUES
            ('{c7}', '{org}', '{c6}', 1, '{acct}', '{msg}', 1, 0.7, 'm1');
         INSERT INTO sync_states (id, organization_id, mailbox_account_id, folder_scope, cursor_enc) VALUES
            ('{c8}', '{org}', '{acct}', 'account', {ENVELOPE});
         INSERT INTO change_log (id, organization_id, mailbox_account_id, seq, event_id, kind, entity_id,
                                 entity_revision) VALUES
            ('{c9}', '{org}', '{acct}', 1, '{ca}', 'message.created', '{msg}', 1);
         INSERT INTO jobs (id, organization_id, mailbox_account_id, type, ref_id) VALUES
            ('{cb}', '{org}', '{acct}', 'classify', '{msg}');
         INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest) VALUES
            ('{cc}', '{org}', '{acct}', 'k1', {hd});
         INSERT INTO scheduled_actions (id, organization_id, user_id, mailbox_account_id, provider_draft_ref,
                                        expected_revision, execute_at) VALUES
            ('{cd}', '{org}', '{user}', '{acct}', 'imap:draft:1', 1, '2026-12-10T08:00:00Z');
         INSERT INTO snoozes (id, organization_id, user_id, mailbox_account_id, message_id, due_at) VALUES
            ('{ce}', '{org}', '{user}', '{acct}', '{msg}', '2026-12-10T08:00:00Z');
         INSERT INTO followups (id, organization_id, user_id, mailbox_account_id, thread_id, due_at) VALUES
            ('{cf}', '{org}', '{user}', '{acct}', '{thread}', '2026-12-10T08:00:00Z');
         INSERT INTO assignments (id, organization_id, mailbox_account_id, thread_id, assignee_membership_id,
                                  assigned_by_membership_id) VALUES
            ('{d0}', '{org}', '{acct}', '{thread}', '{mem2}', '{mem}');
         INSERT INTO internal_comments (id, organization_id, mailbox_account_id, thread_id, author_membership_id,
                                        body_enc) VALUES
            ('{d1}', '{org}', '{acct}', '{thread}', '{mem}', {ENVELOPE});
         INSERT INTO automation_policies (id, organization_id, membership_id, mailbox_account_id, definition, triggers,
                                          allowed_actions) VALUES
            ('{d2}', '{org}', '{mem}', '{acct}', '{{}}', '[]', '{{draft}}');
         INSERT INTO automation_runs (id, organization_id, policy_id, policy_revision, trigger_id) VALUES
            ('{d3}', '{org}', '{d2}', 1, '{ca}');
         INSERT INTO approvals (id, organization_id, requester_type, requester_id, action, exact_payload_hash,
                                mailbox_account_id, expires_at) VALUES
            ('{d4}', '{org}', 'agent', '{d5}', 'send', {hd}, '{acct}', '2026-12-10T08:00:00Z');
         INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes) VALUES
            ('{d5}', '{org}', 'user', '{mem}', 'agent-{t}', '{{mail:read}}');
         INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref) VALUES
            ('{d6}', '{org}', '{mem}', {ENVELOPE}, 'secret://wh/{t}');
         INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id) VALUES
            ('{d7}', '{org}', '{d6}', '{ca}');
         INSERT INTO audit_events (id, organization_id, actor_type, actor_id, action, outcome) VALUES
            ('{d8}', '{org}', 'user', '{user}', 'mailbox.connect', 'succeeded');
         INSERT INTO subscriptions (id, organization_id, billing_source, plan, status, config_version) VALUES
            ('{d9}', '{org}', 'manual', 'team', 'active', 1);
         INSERT INTO entitlements (id, organization_id, subscription_id, plan, status, config_version) VALUES
            ('{da}', '{org}', '{d9}', 'team', 'active', 1);
         INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type) VALUES
            ('{db}', '{org}', '{ca}', 'grant:1', 100, 'grant');
         INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status) VALUES
            ('{dc}', '{org}', '{user}', 'telemetry', '1', 'granted');
         INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id) VALUES
            ('{dd}', '{org}', '{user}', 'user', '{user2}');",
        h1 = h(if t == 'a' { "a1" } else { "b1" }),
        h2 = h(if t == 'a' { "a2" } else { "b2" }),
        hs = h("5e"),
        hd = h("d4"),
        c1 = r("c1"), c2 = r("c2"), c3 = r("c3"), c4 = r("c4"), c5 = r("c5"), c6 = r("c6"), c7 = r("c7"),
        c8 = r("c8"), c9 = r("c9"), ca = r("ca"), cb = r("cb"), cc = r("cc"), cd = r("cd"), ce = r("ce"),
        cf = r("cf"), d0 = r("d0"), d1 = r("d1"), d2 = r("d2"), d3 = r("d3"), d4 = r("d4"), d5 = r("d5"),
        d6 = r("d6"), d7 = r("d7"), d8 = r("d8"), d9 = r("d9"), da = r("da"), db = r("db"), dc = r("dc"),
        dd = r("dd"),
    )
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new(),
        "the remaining schema passes the row-convention, tenant, role and append-only lint"
    );
    for t in ['a', 'b'] {
        db.execute(AssertSqlSafe(fixture(t)))
            .await
            .expect("fixture");
    }
    for table in tenancy::SCHEMA_TABLES {
        for org in [ORG_A, ORG_B] {
            let n: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
                "SELECT count(*) FROM {table} WHERE organization_id = '{org}'"
            )))
            .fetch_one(db)
            .await
            .expect("count");
            assert!(n > 0, "fixture covers {table} for {org}");
        }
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

/// For an append-only table the application role may not update or delete at all; that denial is the expected
/// (stronger) outcome there and a failure anywhere else.
fn denied_or(table: &str, r: &Result<Vec<String>, String>, ok: &str) -> bool {
    match r {
        Ok(v) => v == &vec![ok.to_owned()],
        Err(e) => APPEND_ONLY_TABLES.contains(&table) && e.contains("permission denied"),
    }
}

/// Every way `org` reaches a row of `other` in the remaining tables; empty = isolated.
async fn leaks(db: &PgPool, org: &str, other: &str) -> Vec<String> {
    let mut out = Vec::new();
    for table in tenancy::SCHEMA_TABLES {
        let q = |sql: String| async move { run_as(db, APP_ROLE, Some(org), &sql).await };
        match q(format!("SELECT organization_id::text FROM {table}")).await {
            Ok(rows) if rows.iter().any(|r| r == other) => {
                out.push(format!("{table}: reads {other}"))
            }
            Ok(rows) if rows.is_empty() => out.push(format!("{table}: own rows invisible")),
            Ok(_) => {}
            Err(e) => out.push(format!("{table}: read failed: {e}")),
        }
        let upd = q(format!(
            "WITH u AS (UPDATE {table} SET organization_id = organization_id WHERE organization_id = '{other}'
             RETURNING 1) SELECT count(*)::text FROM u"
        ))
        .await;
        if !denied_or(table, &upd, "0") {
            out.push(format!("{table}: updates {other}: {upd:?}"));
        }
        let del = q(format!(
            "WITH d AS (DELETE FROM {table} WHERE organization_id = '{other}' RETURNING 1) SELECT count(*)::text FROM d"
        ))
        .await;
        if !denied_or(table, &del, "0") {
            out.push(format!("{table}: deletes {other}: {del:?}"));
        }
        match q(format!(
            "WITH u AS (UPDATE {table} SET organization_id = '{other}' WHERE organization_id = '{org}' RETURNING 1)
             SELECT count(*)::text FROM u"
        ))
        .await
        {
            Err(e) if e.contains("row-level security") || e.contains("foreign key") => {}
            Err(e) if APPEND_ONLY_TABLES.contains(table) && e.contains("permission denied") => {}
            r => out.push(format!("{table}: moves a row into {other}: {r:?}")),
        }
        // Creating a row owned by the other tenant: a copy of the other tenant's own row (pointing at its own
        // parents) under a new ID, read here as the superuser.
        let row: String = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT row_to_json(x)::text FROM {table} x WHERE organization_id = '{other}' LIMIT 1"
        )))
        .fetch_one(db)
        .await
        .expect("other's row");
        let ins = q(format!(
            "INSERT INTO {table} SELECT * FROM jsonb_populate_record(NULL::{table},
                 jsonb_set('{}'::jsonb, '{{id}}', to_jsonb(gen_random_uuid())))",
            row.replace('\'', "''")
        ))
        .await;
        match ins {
            Err(e) if e.contains("row-level security") => {}
            r => out.push(format!("{table}: inserts into {other}: {r:?}")),
        }
    }
    out
}

async fn isolation(db: &PgPool) {
    assert_eq!(leaks(db, ORG_A, ORG_B).await, Vec::<String>::new(), "A → B");
    assert_eq!(leaks(db, ORG_B, ORG_A).await, Vec::<String>::new(), "B → A");
    for table in tenancy::SCHEMA_TABLES {
        assert_eq!(
            run_as(
                db,
                APP_ROLE,
                None,
                &format!("SELECT count(*)::text FROM {table}")
            )
            .await,
            Ok(vec!["0".into()]),
            "{table} without scope"
        );
    }
    // Red once: without RLS on one table the probe and the tenant lint both see it.
    db.execute("ALTER TABLE sender_context NO FORCE ROW LEVEL SECURITY; ALTER TABLE sender_context DISABLE ROW LEVEL SECURITY")
        .await
        .expect("disable rls");
    let found = leaks(db, ORG_A, ORG_B).await;
    assert!(
        found.contains(&format!("sender_context: reads {ORG_B}")),
        "{found:#?}"
    );
    let lint = harness::convention_violations(db).await.expect("lint");
    assert!(
        lint.iter().any(|l| l
            .starts_with("sender_context has organization_id but no forced row-level security")),
        "{lint:#?}"
    );
    db.execute("ALTER TABLE sender_context ENABLE ROW LEVEL SECURITY; ALTER TABLE sender_context FORCE ROW LEVEL SECURITY")
        .await
        .expect("restore rls");
    assert_eq!(
        leaks(db, ORG_A, ORG_B).await,
        Vec::<String>::new(),
        "restored"
    );
}

async fn composite_keys_and_checks(db: &PgPool) {
    let a = |k: &str| rid('a', k);
    let b = |k: &str| rid('b', k);
    let e = |n: u8| format!("01900000-0000-7000-8000-000000000e{n:02x}");
    let h = "decode(repeat('ab', 32), 'hex')";
    // Even as the superuser (no RLS) the schema refuses rows that cross a tenant or an account.
    let fk_cases = [
        ("priority of A's user on B's message", format!(
            "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision)
             VALUES ('{}', '{ORG_A}', '{}', '{}', '{}', 'pending')", e(1), a("01"), b("10"), b("60"))),
        ("priority in A for a user who is not A's member", format!(
            "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision)
             VALUES ('{}', '{ORG_A}', '{}', '{}', '{}', 'pending')", e(2), b("01"), a("10"), a("60"))),
        ("classification of a message under the wrong account", format!(
            "INSERT INTO classifications (id, organization_id, mailbox_account_id, message_id, message_revision,
                 model_version, taxonomy_version, status)
             VALUES ('{}', '{ORG_A}', '{}', '{}', 1, 'm', 1, 'pending')", e(3), a("10"), a("61"))),
        ("snooze of account 1 on a thread of account 2", format!(
            "INSERT INTO snoozes (id, organization_id, user_id, mailbox_account_id, thread_id, due_at)
             VALUES ('{}', '{ORG_A}', '{}', '{}', '{}', now())", e(4), a("01"), a("10"), a("51"))),
        ("A's match for B's smart box", format!(
            "INSERT INTO semantic_box_matches (id, organization_id, box_id, box_version, mailbox_account_id, message_id,
                 message_revision, score, model_version)
             VALUES ('{}', '{ORG_A}', '{}', 1, '{}', '{}', 2, 0.5, 'm')", e(5), b("c6"), a("10"), a("60"))),
        ("A's delivery to B's webhook endpoint", format!(
            "INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id)
             VALUES ('{}', '{ORG_A}', '{}', '{}')", e(6), b("d6"), e(7))),
        ("A's entitlement from B's subscription", format!(
            "INSERT INTO entitlements (id, organization_id, subscription_id, plan, status, config_version)
             VALUES ('{}', '{ORG_A}', '{}', 'x', 'revoked', 1)", e(8), b("d9"))),
        ("A's assignment to B's member", format!(
            "INSERT INTO assignments (id, organization_id, mailbox_account_id, thread_id, assignee_membership_id,
                 assigned_by_membership_id)
             VALUES ('{}', '{ORG_A}', '{}', '{}', '{}', '{}')", e(9), a("11"), a("51"), b("02"), a("02"))),
        ("A's run of B's automation policy", format!(
            "INSERT INTO automation_runs (id, organization_id, policy_id, policy_revision, trigger_id)
             VALUES ('{}', '{ORG_A}', '{}', 1, '{}')", e(10), b("d2"), e(11))),
    ];
    for (case, sql) in fk_cases {
        let err = db.execute(AssertSqlSafe(sql)).await.expect_err(case);
        assert!(err.to_string().contains("foreign key"), "{case}: {err}");
    }
    let check_cases = [
        ("vip override without a sender", format!(
            "INSERT INTO user_overrides (id, organization_id, user_id, kind) VALUES ('{}', '{ORG_A}', '{}', 'vip')",
            e(20), a("01"))),
        ("message correction naming a sender", format!(
            "INSERT INTO user_overrides (id, organization_id, user_id, mailbox_account_id, message_id, sender_hash,
                 sender_key_version, kind)
             VALUES ('{}', '{ORG_A}', '{}', '{}', '{}', {h}, 1, 'message_correction')",
            e(21), a("01"), a("10"), a("60"))),
        ("unknown override kind", format!(
            "UPDATE user_overrides SET kind = 'always_delete' WHERE id = '{}'", a("c3"))),
        ("snooze on both a message and a thread", format!(
            "UPDATE snoozes SET thread_id = '{}' WHERE id = '{}'", a("50"), a("ce"))),
        ("automation allowed to send", format!(
            "UPDATE automation_policies SET allowed_actions = '{{draft,send}}' WHERE id = '{}'", a("d2"))),
        ("approval approved without a decider", format!(
            "UPDATE approvals SET decision = 'approved' WHERE id = '{}'", a("d4"))),
        ("running job without a lease", format!("UPDATE jobs SET status = 'running' WHERE id = '{}'", a("cb"))),
        ("plaintext internal comment", format!(
            "UPDATE internal_comments SET body_enc = convert_to('a plain comment that is long enough to pass length', 'UTF8')
             WHERE id = '{}'", a("d1"))),
        ("plaintext sync cursor", format!(
            "UPDATE sync_states SET cursor_enc = convert_to('modseq=42 uidnext=100 and some more padding text', 'UTF8')
             WHERE id = '{}'", a("c8"))),
        ("system actor with an actor ID", format!(
            "INSERT INTO audit_events (id, organization_id, actor_type, actor_id, action, outcome)
             VALUES ('{}', '{ORG_A}', 'system', '{}', 'x', 'succeeded')", e(22), a("01"))),
        ("duplicate change sequence in one account", format!(
            "INSERT INTO change_log (id, organization_id, mailbox_account_id, seq, event_id, kind, entity_id,
                 entity_revision) VALUES ('{}', '{ORG_A}', '{}', 1, '{}', 'x', '{}', 1)",
            e(23), a("10"), e(24), a("60"))),
        ("second live entitlement", format!(
            "INSERT INTO entitlements (id, organization_id, plan, status, config_version)
             VALUES ('{}', '{ORG_A}', 'free', 'active', 1)", e(25))),
        ("replayed credit event", format!(
            "INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type)
             VALUES ('{}', '{ORG_A}', '{}', 'grant:1', 100, 'grant')", e(26), e(27))),
        ("duplicate operation key", format!(
            "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest)
             VALUES ('{}', '{ORG_A}', '{}', 'k1', {h})", e(28), a("10"))),
        ("second priority of one user for one message", format!(
            "INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, decision)
             VALUES ('{}', '{ORG_A}', '{}', '{}', '{}', 'pending')", e(29), a("01"), a("10"), a("60"))),
        ("organization agent grant naming a member", format!(
            "UPDATE agent_grants SET grant_scope = 'organization' WHERE id = '{}'", a("d5"))),
        ("smart box owned by a team and a member", format!(
            "UPDATE smart_boxes SET team_id = '{}' WHERE id = '{}'", a("03"), a("c6"))),
    ];
    for (case, sql) in check_cases {
        let err = db.execute(AssertSqlSafe(sql)).await.expect_err(case);
        assert!(err.to_string().contains("violates"), "{case}: {err}");
    }
    // The same operation key and credit reference in another tenant are independent.
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type)
         VALUES ('{}', '{ORG_B}', '{}', 'grant:2', 5, 'grant')",
        e(30),
        e(31)
    )))
    .await
    .expect("another reference");
}

async fn append_only(db: &PgPool) {
    for table in APPEND_ONLY_TABLES {
        // Even the owner cannot rewrite history.
        let err = db
            .execute(AssertSqlSafe(format!(
                "UPDATE {table} SET organization_id = organization_id WHERE organization_id = '{ORG_A}'"
            )))
            .await
            .expect_err("append-only");
        assert!(err.to_string().contains("append-only"), "{table}: {err}");
        for sql in [
            format!(
                "WITH u AS (UPDATE {table} SET id = id RETURNING 1) SELECT count(*)::text FROM u"
            ),
            format!("WITH d AS (DELETE FROM {table} RETURNING 1) SELECT count(*)::text FROM d"),
        ] {
            match run_as(db, APP_ROLE, Some(ORG_A), &sql).await {
                Err(e) if e.contains("permission denied") => {}
                r => panic!("{table}: application changes an append-only row: {r:?}"),
            }
        }
    }
    // The application appends in its own tenant.
    let mut tx = tenancy::scoped(db, ORG_A.parse().expect("org"), None)
        .await
        .expect("scope");
    tx.execute(AssertSqlSafe(format!(
        "SET LOCAL ROLE {APP_ROLE};
         INSERT INTO audit_events (id, organization_id, actor_type, action, outcome)
         VALUES ('01900000-0000-7000-8000-000000000f01', '{ORG_A}', 'system', 'retention.purge', 'succeeded');"
    )))
    .await
    .expect("append audit");
    tx.rollback().await.expect("rollback");
    // The global model registry: readable, never written by the application.
    assert_eq!(
        run_as(
            db,
            APP_ROLE,
            None,
            "SELECT count(*)::text FROM model_registry"
        )
        .await,
        Ok(vec!["0".into()])
    );
    match run_as(
        db,
        APP_ROLE,
        None,
        "INSERT INTO model_registry (id, model_id, provider, model_revision, cost_config_version)
         VALUES ('01900000-0000-7000-8000-000000000f02', 'x', 'y', '1', 1) RETURNING id::text",
    )
    .await
    {
        Err(e) if e.contains("permission denied") => {}
        r => panic!("application writes model_registry: {r:?}"),
    }
    // Red once: dropping the guard and granting UPDATE is caught by the lint.
    db.execute(AssertSqlSafe(format!(
        "DROP TRIGGER towhom_append_only ON audit_events; GRANT UPDATE ON credit_ledger TO {APP_ROLE}"
    )))
    .await
    .expect("break append-only");
    let lint = harness::convention_violations(db).await.expect("lint");
    assert!(
        lint.contains(
            &"audit_events: append-only table has no towhom_append_only BEFORE UPDATE trigger"
                .to_owned()
        ) && lint.contains(&format!(
            "credit_ledger: {APP_ROLE} holds UPDATE: append-only tables are SELECT, INSERT only"
        )),
        "{lint:#?}"
    );
    db.execute(AssertSqlSafe(format!(
        "CREATE TRIGGER towhom_append_only BEFORE UPDATE ON audit_events
             FOR EACH ROW EXECUTE FUNCTION towhom_append_only();
         REVOKE UPDATE ON credit_ledger FROM {APP_ROLE}"
    )))
    .await
    .expect("restore");
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new()
    );
}

async fn index_plan(db: &PgPool) {
    let defs: Vec<String> =
        sqlx::query_scalar("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'")
            .fetch_all(db)
            .await
            .expect("indexes");
    // Blueprint §9.4 index plan.
    for planned in [
        "ON public.messages USING btree (mailbox_account_id, received_at DESC, id)",
        "ON public.messages USING btree (mailbox_account_id, thread_id, received_at)",
        "ON public.message_locations USING btree (folder_id, message_id)",
        "ON public.priorities USING btree (user_id, decision, score)",
        "ON public.change_log USING btree (mailbox_account_id, seq)",
    ] {
        assert!(
            defs.iter().any(|d| d.contains(planned)),
            "missing index {planned}: {defs:#?}"
        );
    }
    assert!(
        defs.iter()
            .any(|d| d.contains("ON public.jobs USING btree") && d.contains(" WHERE ")),
        "partial index on active jobs: {defs:#?}"
    );
    // No plaintext full-text index on the backend.
    assert!(
        !defs
            .iter()
            .any(|d| d.contains("tsvector") || d.contains("gin (")),
        "{defs:#?}"
    );
    let fts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace = 'public'::regnamespace AND a.atttypid = 'tsvector'::regtype AND NOT a.attisdropped",
    )
    .fetch_one(db)
    .await
    .expect("tsvector");
    assert_eq!(fts, 0);
}

/// Columns of the new tables that would persist mail content (I-06). `internal_comments.body_enc` is a team
/// member's own encrypted comment, not mail content (blueprint §9.4). The full-schema gate is P5.14.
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
        "response",
        "embedding",
        "vector",
        "html",
        "text_",
        "subject",
    ];
    let mut tables: Vec<&str> = tenancy::SCHEMA_TABLES.to_vec();
    tables.push("model_registry");
    let cols: Vec<(String, String)> = sqlx::query_as(
        "SELECT table_name::text, column_name::text FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1, 2",
    )
    .bind(&tables)
    .fetch_all(db)
    .await
    .expect("columns");
    cols.into_iter()
        .filter(|(t, c)| !(t == "internal_comments" && c == "body_enc"))
        .filter(|(_, c)| FORBIDDEN.iter().any(|f| c.contains(f)))
        .map(|(t, c)| format!("{t}.{c}"))
        .collect()
}

async fn no_body(db: &PgPool) {
    assert_eq!(body_columns(db).await, Vec::<String>::new());
    db.execute("ALTER TABLE jobs ADD COLUMN payload_body text; ALTER TABLE classifications ADD COLUMN prompt text")
        .await
        .expect("planted");
    assert_eq!(
        body_columns(db).await,
        vec![
            "classifications.prompt".to_owned(),
            "jobs.payload_body".to_owned()
        ]
    );
    db.execute(
        "ALTER TABLE jobs DROP COLUMN payload_body; ALTER TABLE classifications DROP COLUMN prompt",
    )
    .await
    .expect("drop planted");
    assert_eq!(body_columns(db).await, Vec::<String>::new());
}

async fn disconnect_cascade(db: &PgPool) {
    let acct = rid('a', "10");
    let account_tables: Vec<String> = sqlx::query_scalar(
        "SELECT table_name::text FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'mailbox_account_id' AND table_name = ANY($1) ORDER BY 1",
    )
    .bind(tenancy::SCHEMA_TABLES)
    .fetch_all(db)
    .await
    .expect("account tables");
    assert!(account_tables.len() >= 15, "{account_tables:?}");
    let count = |sql: String| async move {
        sqlx::query_scalar::<_, i64>(AssertSqlSafe(sql))
            .fetch_one(db)
            .await
            .expect("count")
    };
    for table in &account_tables {
        assert!(
            count(format!(
                "SELECT count(*) FROM {table} WHERE mailbox_account_id = '{acct}'"
            ))
            .await
                > 0,
            "{table} has rows of the account before disconnect"
        );
    }
    let b_before = count(format!(
        "SELECT (SELECT count(*) FROM classifications WHERE organization_id = '{ORG_B}')
              + (SELECT count(*) FROM automation_runs WHERE organization_id = '{ORG_B}')"
    ))
    .await;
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
    for table in &account_tables {
        assert_eq!(
            count(format!(
                "SELECT count(*) FROM {table} WHERE mailbox_account_id = '{acct}'"
            ))
            .await,
            0,
            "{table} still holds rows of the disconnected account"
        );
    }
    // Runs of the account's automation policy go with it; tenant-level history stays.
    assert_eq!(
        count(format!(
            "SELECT count(*) FROM automation_runs WHERE organization_id = '{ORG_A}'"
        ))
        .await,
        0
    );
    for table in [
        "audit_events",
        "credit_ledger",
        "consent_records",
        "smart_boxes",
        "subscriptions",
    ] {
        assert!(
            count(format!(
                "SELECT count(*) FROM {table} WHERE organization_id = '{ORG_A}'"
            ))
            .await
                > 0,
            "{table} is not account data"
        );
    }
    let b_after = count(format!(
        "SELECT (SELECT count(*) FROM classifications WHERE organization_id = '{ORG_B}')
              + (SELECT count(*) FROM automation_runs WHERE organization_id = '{ORG_B}')"
    ))
    .await;
    assert_eq!(b_before, b_after, "another tenant is untouched");
}

#[tokio::test(flavor = "multi_thread")]
async fn remaining_schema_isolation_keys_append_only_index_plan_and_cascade() {
    let server = TestServer::start()
        .await
        .unwrap_or_else(|e| panic!("database tests need PostgreSQL: {e}"));
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    isolation(&db).await;
    composite_keys_and_checks(&db).await;
    append_only(&db).await;
    index_plan(&db).await;
    no_body(&db).await;
    disconnect_cascade(&db).await;
}
