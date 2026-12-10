// SPDX-License-Identifier: AGPL-3.0-only
//! The audit writer and audited operator access (P5.15; blueprint §9.3, §14.3; ADR-0010; I-06, I-09).
//!
//! Expected behaviour comes from blueprint §9.3 / §14.3 and docs/security/threat-model.md#auth-and-access, not
//! from the implementation's output:
//!
//! * an audit event holds the §9.3 fields (actor user / agent / automation / system, action, target reference,
//!   policy version, approval reference, outcome, request ID, timestamp) and nothing else; free text (a subject,
//!   an address, a prompt) is refused by the writer and by SQL checks (I-06);
//! * the event commits or rolls back with the caller's tenant transaction and cannot land in another tenant's
//!   trail (I-09);
//! * `audit_events` is append-only: the application cannot update or delete a row, and even the owner's
//!   `UPDATE` is rejected;
//! * operator (support) access is least-privilege: the operator role reads no table, gets account health only
//!   (never an address, credential or message) and every lookup — allowed or denied — is in the organization's
//!   audit trail; the application role cannot use the operator path. The role lint is shown red once.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{OrganizationId, UserId, Uuid};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::audit::{
    self, AuditActor, AuditError, AuditEvent, AuditOutcome, OPERATOR_ACCOUNT_HEALTH, OPERATOR_ROLE,
    is_action, is_request_id, is_target_kind,
};
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ORG_UNKNOWN: &str = "01900000-0000-7000-8000-0000000000ff";
const ACCT_A1: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const USER: &str = "01900000-0000-7000-8000-0000000000c1";
const OPERATOR: &str = "01900000-0000-7000-8000-0000000000d1";
const SUSPENDED_OPERATOR: &str = "01900000-0000-7000-8000-0000000000d2";
const APPROVAL: &str = "01900000-0000-7000-8000-0000000000e1";
const POLICY: &str = "01900000-0000-7000-8000-0000000000e2";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn user(s: &str) -> UserId {
    s.parse().expect("user")
}

fn uuid(s: &str) -> Uuid {
    s.parse().expect("uuid")
}

#[test]
fn audit_fields_are_codes_ids_and_tokens() {
    for ok in [
        "mailbox.connect",
        "operator.account_health",
        "a",
        "action.archive-v2",
    ] {
        assert!(is_action(ok), "{ok}");
    }
    for bad in [
        "",
        "Mailbox.connect",
        "1abc",
        "subject: invoice overdue",
        "mail.from=ceo@example.com",
        "çağrı",
        &"a".repeat(129),
    ] {
        assert!(!is_action(bad), "{bad:?}");
    }
    assert!(is_target_kind("mailbox_account") && is_target_kind("message"));
    for bad in ["", "Message", "message:x", "msg id", &"a".repeat(65)] {
        assert!(!is_target_kind(bad), "{bad:?}");
    }
    assert!(is_request_id("req-01JF.x:9_Z") && is_request_id(&"r".repeat(128)));
    for bad in ["", "req 1", "req\n1", "ticket#4", "çağrı", &"r".repeat(129)] {
        assert!(!is_request_id(bad), "{bad:?}");
    }
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = format!(
        "INSERT INTO users (id, identity_issuer, identity_subject, status) VALUES
            ('{USER}', 'https://id.example', 'u1', 'active'),
            ('{OPERATOR}', 'https://id.example', 'op1', 'active'),
            ('{SUSPENDED_OPERATOR}', 'https://id.example', 'op2', 'suspended');"
    );
    for (o, accounts) in [(ORG_A, vec![ACCT_A1, ACCT_A2]), (ORG_B, vec![ACCT_B])] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
        );
        for (i, a) in accounts.iter().enumerate() {
            sql += &format!(
                "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                     external_identity_hash, identity_key_version, email_enc, connection_state)
                 VALUES ('{a}', '{o}', 'personal', 'gmail', 'imap', decode(repeat('{i}{i}', 32), 'hex'), 1,
                         decode('01' || repeat('ab', 48), 'hex'), '{}');",
                if i == 0 { "connected" } else { "auth_required" }
            );
        }
    }
    // Account A1: two synced folder scopes and one dead letter.
    sql += &format!(
        "INSERT INTO sync_states (id, organization_id, mailbox_account_id, folder_scope, last_ok_at) VALUES
            ('01900000-0000-7000-8000-000000000101', '{ORG_A}', '{ACCT_A1}', 'INBOX',
             to_timestamp({} / 1000.0)),
            ('01900000-0000-7000-8000-000000000102', '{ORG_A}', '{ACCT_A1}', 'Archive',
             to_timestamp({} / 1000.0));
         INSERT INTO job_dead_letters (id, organization_id, job_id, mailbox_account_id, type, attempts,
                                       error_code, dead_at) VALUES
            ('01900000-0000-7000-8000-000000000201', '{ORG_A}', '01900000-0000-7000-8000-000000000202',
             '{ACCT_A1}', 'sync.delta', 8, 'auth_failed', now());",
        T0 - 60_000,
        T0 - 5_000
    );
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

/// A pool that logs in as a fresh member of `role` and acts as it (production shape).
async fn role_pool(db: &PgPool, role: &str) -> PgPool {
    let login = harness::login_pool(db, role).await.expect("login");
    let role = role.to_owned();
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .after_connect(move |conn, _| {
            let role = role.clone();
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {role}")))
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(login.connect_options().as_ref().clone())
        .await
        .expect("role pool");
    login.close().await;
    pool
}

/// Begins a transaction bound to `organization` (the shape of `tenancy::scoped`).
async fn scoped(pool: &PgPool, organization: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(organization)
        .execute(&mut *tx)
        .await
        .expect("scope");
    tx
}

type AuditRow = (
    String,
    String,
    Option<String>,
    String,
    Option<String>,
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
    i64,
);

/// Every audit row of `organization`, read as the database owner, in time order.
async fn trail(db: &PgPool, organization: &str) -> Vec<AuditRow> {
    sqlx::query(
        "SELECT organization_id::text, actor_type, actor_id::text, action, target_ref, outcome, policy_version,
                approval_ref::text, request_id, (extract(epoch FROM at) * 1000)::bigint
           FROM audit_events WHERE organization_id = $1::uuid ORDER BY at, id",
    )
    .bind(organization)
    .fetch_all(db)
    .await
    .expect("trail")
    .into_iter()
    .map(|r| {
        (
            r.get(0),
            r.get(1),
            r.get(2),
            r.get(3),
            r.get(4),
            r.get(5),
            r.get(6),
            r.get(7),
            r.get(8),
            r.get(9),
        )
    })
    .collect()
}

fn sqlstate(e: &sqlx::Error) -> Option<String> {
    e.as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.into_owned())
}

#[tokio::test]
async fn audit_writer_and_operator_access() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let app = role_pool(&db, APP_ROLE).await;
    let operator = role_pool(&db, OPERATOR_ROLE).await;

    writer_records_the_section_9_3_fields(&db, &app).await;
    writer_is_transactional_and_tenant_bound(&db, &app).await;
    free_text_is_refused(&db, &app).await;
    append_only(&db, &app).await;
    operator_access_is_least_privilege_and_audited(&db, &app, &operator).await;
    role_lint_shown_red_once(&db).await;
}

async fn writer_records_the_section_9_3_fields(db: &PgPool, app: &PgPool) {
    let mut tx = scoped(app, ORG_A).await;
    let full = AuditEvent {
        target: Some(("mailbox_account", uuid(ACCT_A1))),
        policy_version: Some(7),
        approval: Some(uuid(APPROVAL)),
        request_id: Some("req-01"),
        ..AuditEvent::new(
            org(ORG_A),
            AuditActor::User(user(USER)),
            "action.archive",
            AuditOutcome::Succeeded,
            T0,
        )
    };
    let id = audit::record(&mut tx, &full).await.expect("record");
    assert_eq!(id.version(), 7, "UUIDv7 event ID");
    assert_eq!(id.unix_ms(), T0 as u64, "ID time is the event time");
    for (actor, action, outcome, at) in [
        (
            AuditActor::Agent(uuid(POLICY)),
            "agent.draft",
            AuditOutcome::Denied,
            T0 + 1,
        ),
        (
            AuditActor::Automation(uuid(POLICY)),
            "automation.run",
            AuditOutcome::Allowed,
            T0 + 2,
        ),
        (
            AuditActor::System,
            "retention.purge",
            AuditOutcome::Failed,
            T0 + 3,
        ),
    ] {
        audit::record(
            &mut tx,
            &AuditEvent::new(org(ORG_A), actor, action, outcome, at),
        )
        .await
        .expect("record minimal");
    }
    tx.commit().await.expect("commit");

    let s = |v: &str| v.to_owned();
    assert_eq!(
        trail(db, ORG_A).await,
        vec![
            (
                s(ORG_A),
                s("user"),
                Some(s(USER)),
                s("action.archive"),
                Some(format!("mailbox_account:{ACCT_A1}")),
                s("succeeded"),
                Some(7),
                Some(s(APPROVAL)),
                Some(s("req-01")),
                T0,
            ),
            (
                s(ORG_A),
                s("agent"),
                Some(s(POLICY)),
                s("agent.draft"),
                None,
                s("denied"),
                None,
                None,
                None,
                T0 + 1
            ),
            (
                s(ORG_A),
                s("automation"),
                Some(s(POLICY)),
                s("automation.run"),
                None,
                s("allowed"),
                None,
                None,
                None,
                T0 + 2
            ),
            (
                s(ORG_A),
                s("system"),
                None,
                s("retention.purge"),
                None,
                s("failed"),
                None,
                None,
                None,
                T0 + 3
            ),
        ]
    );
}

async fn writer_is_transactional_and_tenant_bound(db: &PgPool, app: &PgPool) {
    let before_a = trail(db, ORG_A).await.len();
    // Rolled back with the action it records.
    let mut tx = scoped(app, ORG_A).await;
    audit::record(
        &mut tx,
        &AuditEvent::new(
            org(ORG_A),
            AuditActor::System,
            "mailbox.disconnect",
            AuditOutcome::Succeeded,
            T0 + 10,
        ),
    )
    .await
    .expect("record");
    tx.rollback().await.expect("rollback");
    assert_eq!(
        trail(db, ORG_A).await.len(),
        before_a,
        "rollback drops the event"
    );

    // Another tenant's trail is out of reach (RLS WITH CHECK), and the refusal aborts nothing silently.
    let mut tx = scoped(app, ORG_A).await;
    let err = audit::record(
        &mut tx,
        &AuditEvent::new(
            org(ORG_B),
            AuditActor::System,
            "mailbox.connect",
            AuditOutcome::Succeeded,
            T0 + 11,
        ),
    )
    .await
    .expect_err("cross-tenant write");
    assert_eq!(err, AuditError::PermissionDenied);
    tx.rollback().await.expect("rollback");
    // No organization bound: nothing can be written.
    let mut tx = app.begin().await.expect("begin");
    let err = audit::record(
        &mut tx,
        &AuditEvent::new(
            org(ORG_A),
            AuditActor::System,
            "mailbox.connect",
            AuditOutcome::Succeeded,
            T0 + 12,
        ),
    )
    .await
    .expect_err("unscoped write");
    assert_eq!(err, AuditError::PermissionDenied);
    tx.rollback().await.expect("rollback");
    assert!(trail(db, ORG_B).await.is_empty());

    // Reads are tenant-bound too: organization B's transaction sees none of A's events.
    let mut tx = scoped(app, ORG_B).await;
    let visible: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_events")
        .fetch_one(&mut *tx)
        .await
        .expect("count");
    assert_eq!(visible, 0);
    tx.rollback().await.expect("rollback");
}

async fn free_text_is_refused(db: &PgPool, app: &PgPool) {
    let before = trail(db, ORG_A).await.len();
    let mut tx = scoped(app, ORG_A).await;
    let base = AuditEvent::new(
        org(ORG_A),
        AuditActor::User(user(USER)),
        "action.move",
        AuditOutcome::Succeeded,
        T0,
    );
    let bad = [
        AuditEvent {
            action: "Subject: Q3 board deck",
            ..base.clone()
        },
        AuditEvent {
            target: Some(("from ceo@example.com", uuid(ACCT_A1))),
            ..base.clone()
        },
        AuditEvent {
            request_id: Some("prompt: summarise this thread"),
            ..base.clone()
        },
        AuditEvent {
            policy_version: Some(0),
            ..base.clone()
        },
        AuditEvent {
            policy_version: Some(u64::MAX),
            ..base.clone()
        },
    ];
    for e in &bad {
        assert_eq!(
            audit::record(&mut tx, e).await,
            Err(AuditError::Invalid),
            "{e:?}"
        );
    }
    tx.rollback().await.expect("rollback");

    // The SQL checks hold for any other writer that skips the Rust validation.
    for (case, column, value) in [
        ("action", "action", "Subject: Q3 board deck"),
        ("target", "target_ref", "message:hello world"),
        ("request ID", "request_id", "req with spaces"),
    ] {
        let mut tx = scoped(app, ORG_A).await;
        let (action, target, request) = match column {
            "action" => (value, None, None),
            "target_ref" => ("action.move", Some(value), None),
            _ => ("action.move", None, Some(value)),
        };
        let e = sqlx::query(
            "INSERT INTO audit_events (id, organization_id, actor_type, action, target_ref, outcome, request_id)
             VALUES (uuidv7(), $1::uuid, 'system', $2, $3, 'succeeded', $4)",
        )
        .bind(ORG_A)
        .bind(action)
        .bind(target)
        .bind(request)
        .execute(&mut *tx)
        .await
        .expect_err(case);
        assert_eq!(sqlstate(&e).as_deref(), Some("23514"), "{case}: {e}");
        tx.rollback().await.expect("rollback");
    }
    assert_eq!(trail(db, ORG_A).await.len(), before);
}

async fn append_only(db: &PgPool, app: &PgPool) {
    let before = trail(db, ORG_A).await;
    for (case, sql) in [
        ("update", "UPDATE audit_events SET outcome = 'denied'"),
        ("delete", "DELETE FROM audit_events"),
        ("truncate", "TRUNCATE audit_events"),
    ] {
        let mut tx = scoped(app, ORG_A).await;
        let e = tx.execute(sql).await.expect_err(case);
        assert_eq!(sqlstate(&e).as_deref(), Some("42501"), "{case}: {e}");
        tx.rollback().await.expect("rollback");
    }
    // Even the owner cannot rewrite history (the trigger, not only the grants).
    let e = db
        .execute("UPDATE audit_events SET action = 'tampered'")
        .await
        .expect_err("owner update");
    assert_eq!(sqlstate(&e).as_deref(), Some("23514"), "{e}");
    assert!(e.to_string().contains("append-only"), "{e}");
    assert_eq!(trail(db, ORG_A).await, before);
}

async fn operator_access_is_least_privilege_and_audited(
    db: &PgPool,
    app: &PgPool,
    operator: &PgPool,
) {
    let before_a = trail(db, ORG_A).await.len();
    let before_b = trail(db, ORG_B).await;

    // The operator role reads no table directly — no mail metadata, no audit trail, no secret.
    for table in [
        "mailbox_accounts",
        "messages",
        "audit_events",
        "provider_secrets",
        "users",
        "sync_states",
    ] {
        let e = sqlx::query(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
            .fetch_one(operator)
            .await
            .expect_err(table);
        assert_eq!(sqlstate(&e).as_deref(), Some("42501"), "{table}: {e}");
    }
    // The application cannot take the operator path.
    let mut conn = app.acquire().await.expect("app conn");
    let e = audit::operator_account_health(&mut conn, user(OPERATOR), org(ORG_A), "TICKET-1", T0)
        .await
        .expect_err("app is not an operator");
    assert_eq!(e, AuditError::PermissionDenied);
    drop(conn);
    assert_eq!(trail(db, ORG_A).await.len(), before_a);

    // Allowed: account health only, and the lookup is in organization A's own trail.
    let mut conn = operator.acquire().await.expect("operator conn");
    let health = audit::operator_account_health(
        &mut conn,
        user(OPERATOR),
        org(ORG_A),
        "TICKET-42",
        T0 + 100,
    )
    .await
    .expect("health");
    assert_eq!(
        health,
        vec![
            audit::AccountHealth {
                account: uuid(ACCT_A1),
                provider_preset: "gmail".into(),
                protocol: "imap".into(),
                connection_state: "connected".into(),
                disabled_at_ms: None,
                last_ok_at_ms: Some(T0 - 5_000),
                dead_letters: 1,
            },
            audit::AccountHealth {
                account: uuid(ACCT_A2),
                provider_preset: "gmail".into(),
                protocol: "imap".into(),
                connection_state: "auth_required".into(),
                disabled_at_ms: None,
                last_ok_at_ms: None,
                dead_letters: 0,
            },
        ],
        "organization A's accounts only, never B's"
    );
    let a = trail(db, ORG_A).await;
    assert_eq!(a.len(), before_a + 1);
    assert_eq!(
        a.last().expect("event"),
        &(
            ORG_A.to_owned(),
            "user".to_owned(),
            Some(OPERATOR.to_owned()),
            OPERATOR_ACCOUNT_HEALTH.to_owned(),
            Some(format!("organization:{ORG_A}")),
            "allowed".to_owned(),
            None,
            None,
            Some("TICKET-42".to_owned()),
            T0 + 100,
        )
    );

    // Denied: a suspended operator gets nothing, and the refusal is audited.
    let e = audit::operator_account_health(
        &mut conn,
        user(SUSPENDED_OPERATOR),
        org(ORG_A),
        "TICKET-43",
        T0 + 200,
    )
    .await
    .expect_err("suspended operator");
    assert_eq!(e, AuditError::OperatorDenied);
    let a = trail(db, ORG_A).await;
    assert_eq!(a.len(), before_a + 2);
    let last = a.last().expect("event");
    assert_eq!(
        (
            last.1.as_str(),
            last.2.as_deref(),
            last.5.as_str(),
            last.8.as_deref()
        ),
        (
            "user",
            Some(SUSPENDED_OPERATOR),
            "denied",
            Some("TICKET-43")
        )
    );
    // An unknown operator ID is refused the same way.
    let e = audit::operator_account_health(
        &mut conn,
        user(ORG_UNKNOWN),
        org(ORG_A),
        "TICKET-44",
        T0 + 300,
    )
    .await
    .expect_err("unknown operator");
    assert_eq!(e, AuditError::OperatorDenied);
    assert_eq!(trail(db, ORG_A).await.len(), before_a + 3);

    // Unknown organization or malformed ticket: an error, nothing written anywhere.
    let e = audit::operator_account_health(
        &mut conn,
        user(OPERATOR),
        org(ORG_UNKNOWN),
        "TICKET-45",
        T0,
    )
    .await
    .expect_err("unknown organization");
    assert_eq!(e, AuditError::UnknownOrganization);
    for ticket in ["", "TICKET 46", "see mail from ceo@example.com"] {
        let e = audit::operator_account_health(&mut conn, user(OPERATOR), org(ORG_A), ticket, T0)
            .await
            .expect_err(ticket);
        assert_eq!(e, AuditError::Invalid, "{ticket:?}");
    }
    // The SQL side refuses a malformed ticket as well (a caller that skips the Rust check).
    let e = sqlx::query(
        "SELECT * FROM towhom_operator_account_health($1::uuid, $2::uuid, 'TICKET 47', now())",
    )
    .bind(OPERATOR)
    .bind(ORG_A)
    .fetch_all(&mut *conn)
    .await
    .expect_err("sql ticket check");
    assert_eq!(sqlstate(&e).as_deref(), Some("23514"), "{e}");
    drop(conn);
    assert_eq!(trail(db, ORG_A).await.len(), before_a + 3);
    assert_eq!(trail(db, ORG_B).await, before_b, "organization B untouched");

    // The function's result type has no address, capability, cursor, credential or content column.
    let result: String = sqlx::query_scalar(
        "SELECT pg_get_function_result('towhom_operator_account_health(uuid, uuid, text, timestamptz)'::regprocedure)",
    )
    .fetch_one(db)
    .await
    .expect("result type");
    for forbidden in [
        "email",
        "_enc",
        "capabilit",
        "cursor",
        "secret",
        "subject",
        "body",
        "snippet",
    ] {
        assert!(!result.contains(forbidden), "{forbidden} in {result}");
    }
}

async fn role_lint_shown_red_once(db: &PgPool) {
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new()
    );
    db.execute(AssertSqlSafe(format!(
        "GRANT SELECT ON mailbox_accounts TO {OPERATOR_ROLE}"
    )))
    .await
    .expect("break");
    let lint = harness::convention_violations(db).await.expect("lint");
    assert!(
        lint.contains(&format!(
            "mailbox_accounts: {OPERATOR_ROLE} holds SELECT: the operator role reaches data only through audited functions"
        )),
        "{lint:#?}"
    );
    db.execute(AssertSqlSafe(format!(
        "REVOKE SELECT ON mailbox_accounts FROM {OPERATOR_ROLE}"
    )))
    .await
    .expect("restore");
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new()
    );
}
