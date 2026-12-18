// SPDX-License-Identifier: AGPL-3.0-only
//! The writer of `account_standing` (P15.10): the audited operator function that verifies an account, removes the
//! verification, puts it on a risk hold and lifts the hold.
//!
//! Expected behaviour comes from blueprint §14.1 (verified account, risk checks), §9.3 / §14.3 (audited
//! least-privilege operator access) and docs/product/commercial-model.md#free-tier-abuse-controls, not from the
//! implementation's output:
//!
//! * the application role never writes `account_standing` and cannot call the writer, so a user cannot verify itself
//!   or lift its own hold; the operator role still reads and writes no table directly;
//! * an active operator verifies / unverifies / holds / releases another user; the change is what the free-tier
//!   abuse controls then read for that user (the caller's own row through the application role);
//! * verifying an already verified account (or holding a held one) keeps the first time;
//! * every call — allowed or denied — is an audit event in the target user's personal organization (actor = the
//!   operator, target `user:<id>`, the support ticket as request ID), never in another organization's trail;
//! * an operator that is not an active user, or that targets its own account, is refused, audited `denied`, and
//!   nothing changes; an unknown or deleted user, a user without a personal organization (no trail to audit into), an unknown change or a malformed ticket is an error with nothing
//!   written.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::UserId;
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::audit::{
    self, AccountStanding, AuditError, OPERATOR_ACCOUNT_UNVERIFY, OPERATOR_ACCOUNT_VERIFY,
    OPERATOR_RISK_HOLD, OPERATOR_RISK_RELEASE, OPERATOR_ROLE, StandingChange,
};
use storage::harness::{self, TestServer};

const ORG_PERSONAL: &str = "01900000-0000-7000-8000-0000000001a0";
const ORG_TEAM: &str = "01900000-0000-7000-8000-0000000001b0";
const ORG_OPERATOR: &str = "01900000-0000-7000-8000-0000000001c0";
const USER: &str = "01900000-0000-7000-8000-0000000001a1";
const OPERATOR: &str = "01900000-0000-7000-8000-0000000001d1";
const SUSPENDED_OPERATOR: &str = "01900000-0000-7000-8000-0000000001d2";
const DELETED_USER: &str = "01900000-0000-7000-8000-0000000001e1";
const NO_PERSONAL_ORG: &str = "01900000-0000-7000-8000-0000000001e2";
const USER2: &str = "01900000-0000-7000-8000-0000000001a2";
const ORG_USER2: &str = "01900000-0000-7000-8000-0000000001a3";
const UNKNOWN_USER: &str = "01900000-0000-7000-8000-0000000001ff";
/// 2026-12-17T08:00:00Z.
const T0: i64 = 1_797_494_400_000;

fn user(s: &str) -> UserId {
    s.parse().expect("user")
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO users (id, identity_issuer, identity_subject, status, deleted_at) VALUES
            ('{USER}', 'https://id.example', 'u1', 'active', NULL),
            ('{OPERATOR}', 'https://id.example', 'op1', 'active', NULL),
            ('{SUSPENDED_OPERATOR}', 'https://id.example', 'op2', 'suspended', NULL),
            ('{DELETED_USER}', 'https://id.example', 'gone', 'deleting', now()),
            ('{NO_PERSONAL_ORG}', 'https://id.example', 'np', 'active', NULL),
            ('{USER2}', 'https://id.example', 'u2', 'active', NULL);
         INSERT INTO organizations (id, kind, name, data_region) VALUES
            ('{ORG_PERSONAL}', 'personal', 'Personal', 'eu'),
            ('{ORG_TEAM}', 'company', 'Team', 'eu'),
            ('{ORG_OPERATOR}', 'personal', 'Operator', 'eu'),
            ('{ORG_USER2}', 'personal', 'User 2', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role) VALUES
            ('01900000-0000-7000-8000-000000000301', '{ORG_PERSONAL}', '{USER}', 'owner'),
            ('01900000-0000-7000-8000-000000000302', '{ORG_TEAM}', '{USER}', 'member'),
            ('01900000-0000-7000-8000-000000000303', '{ORG_OPERATOR}', '{OPERATOR}', 'owner'),
            ('01900000-0000-7000-8000-000000000304', '{ORG_USER2}', '{USER2}', 'owner'),
            ('01900000-0000-7000-8000-000000000305', '{ORG_TEAM}', '{NO_PERSONAL_ORG}', 'member');"
    )))
    .await
    .expect("fixture");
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

type TrailRow = (
    String,
    Option<String>,
    String,
    Option<String>,
    String,
    Option<String>,
    i64,
);

/// Every audit row of `organization`, read as the database owner, in time order.
async fn trail(db: &PgPool, organization: &str) -> Vec<TrailRow> {
    sqlx::query(
        "SELECT actor_type, actor_id::text, action, target_ref, outcome, request_id,
                (extract(epoch FROM at) * 1000)::bigint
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
        )
    })
    .collect()
}

/// The standing row of `who` as the database owner sees it: (verified_at, risk_hold_at) in Unix ms.
async fn stored(db: &PgPool, who: &str) -> Option<(Option<i64>, Option<i64>)> {
    sqlx::query(
        "SELECT (extract(epoch FROM verified_at) * 1000)::bigint, (extract(epoch FROM risk_hold_at) * 1000)::bigint
           FROM account_standing WHERE user_id = $1::uuid",
    )
    .bind(who)
    .fetch_optional(db)
    .await
    .expect("stored")
    .map(|r| (r.get(0), r.get(1)))
}

/// What the free-tier abuse controls read for the signed-in `who` (service::abuse: own row, application role).
async fn signals_seen_by_app(app: &PgPool, who: &str) -> (bool, bool) {
    let mut tx = app.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
        .bind(who)
        .execute(&mut *tx)
        .await
        .expect("user");
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT verified_at IS NOT NULL, risk_hold_at IS NOT NULL FROM account_standing WHERE user_id = $1::uuid",
    )
    .bind(who)
    .fetch_optional(&mut *tx)
    .await
    .expect("signals");
    row.unwrap_or((false, false))
}

fn sqlstate(e: &sqlx::Error) -> Option<String> {
    e.as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.into_owned())
}

fn event(action: &str, outcome: &str, ticket: &str, at: i64) -> TrailRow {
    (
        "user".to_owned(),
        Some(OPERATOR.to_owned()),
        action.to_owned(),
        Some(format!("user:{USER}")),
        outcome.to_owned(),
        Some(ticket.to_owned()),
        at,
    )
}

#[test]
fn standing_changes_have_codes_and_audit_actions() {
    assert_eq!(StandingChange::Verify.code(), "verify");
    assert_eq!(StandingChange::Unverify.code(), "unverify");
    assert_eq!(StandingChange::Hold.code(), "hold");
    assert_eq!(StandingChange::Release.code(), "release");
    assert_eq!(StandingChange::Verify.action(), OPERATOR_ACCOUNT_VERIFY);
    assert_eq!(StandingChange::Unverify.action(), OPERATOR_ACCOUNT_UNVERIFY);
    assert_eq!(StandingChange::Hold.action(), OPERATOR_RISK_HOLD);
    assert_eq!(StandingChange::Release.action(), OPERATOR_RISK_RELEASE);
    for action in [
        OPERATOR_ACCOUNT_VERIFY,
        OPERATOR_ACCOUNT_UNVERIFY,
        OPERATOR_RISK_HOLD,
        OPERATOR_RISK_RELEASE,
    ] {
        assert!(
            audit::is_action(action) && action.starts_with("operator."),
            "{action}"
        );
    }
    for code in ["verify", "unverify", "hold", "release"] {
        assert_eq!(code.parse::<StandingChange>().map(|c| c.code()), Ok(code));
    }
    for bad in ["", "Verify", "approve", "verify ", "doğrula"] {
        assert!(bad.parse::<StandingChange>().is_err(), "{bad:?}");
    }
}

#[tokio::test]
async fn operator_writes_account_standing_audited() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let app = role_pool(&db, APP_ROLE).await;
    let operator = role_pool(&db, OPERATOR_ROLE).await;

    the_application_cannot_write_or_call_the_writer(&db, &app).await;
    the_operator_reads_and_writes_no_table_directly(&operator).await;
    allowed_changes_reach_the_abuse_signals(&db, &app, &operator).await;
    refusals_are_audited_and_change_nothing(&db, &operator).await;
    errors_write_nothing(&db, &operator).await;
    result_type_and_role_lint(&db).await;
}

async fn the_application_cannot_write_or_call_the_writer(db: &PgPool, app: &PgPool) {
    // No self-verification: the application role neither inserts, updates nor calls the operator writer.
    let mut tx = app.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
        .bind(USER)
        .execute(&mut *tx)
        .await
        .expect("user");
    let e =
        sqlx::query("INSERT INTO account_standing (user_id, verified_at) VALUES ($1::uuid, now())")
            .bind(USER)
            .execute(&mut *tx)
            .await
            .expect_err("app inserts standing");
    assert_eq!(sqlstate(&e).as_deref(), Some("42501"), "{e}");
    drop(tx);
    let mut conn = app.acquire().await.expect("app conn");
    let e = audit::operator_set_account_standing(
        &mut conn,
        user(USER),
        user(USER),
        StandingChange::Verify,
        "TICKET-1",
        T0,
    )
    .await
    .expect_err("app is not an operator");
    assert_eq!(e, AuditError::PermissionDenied);
    drop(conn);
    assert_eq!(stored(db, USER).await, None);
    assert!(trail(db, ORG_PERSONAL).await.is_empty());
}

async fn the_operator_reads_and_writes_no_table_directly(operator: &PgPool) {
    for sql in [
        "SELECT count(*) FROM account_standing",
        "SELECT count(*) FROM memberships",
        "INSERT INTO account_standing (user_id, verified_at) VALUES ('01900000-0000-7000-8000-0000000001a1', now())",
    ] {
        let e = sqlx::query(sql).execute(operator).await.expect_err(sql);
        assert_eq!(sqlstate(&e).as_deref(), Some("42501"), "{sql}: {e}");
    }
}

async fn allowed_changes_reach_the_abuse_signals(db: &PgPool, app: &PgPool, operator: &PgPool) {
    assert_eq!(
        signals_seen_by_app(app, USER).await,
        (false, false),
        "no row = unverified, no hold"
    );
    let mut conn = operator.acquire().await.expect("operator conn");
    let op = user(OPERATOR);
    let target = user(USER);

    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        target,
        StandingChange::Verify,
        "TICKET-10",
        T0,
    )
    .await
    .expect("verify");
    assert_eq!(
        s,
        AccountStanding {
            verified_at_ms: Some(T0),
            risk_hold_at_ms: None
        }
    );
    assert_eq!(signals_seen_by_app(app, USER).await, (true, false));

    // Verifying again keeps the first verification time (still audited).
    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        target,
        StandingChange::Verify,
        "TICKET-11",
        T0 + 1_000,
    )
    .await
    .expect("verify again");
    assert_eq!(
        s,
        AccountStanding {
            verified_at_ms: Some(T0),
            risk_hold_at_ms: None
        }
    );

    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        target,
        StandingChange::Hold,
        "TICKET-12",
        T0 + 2_000,
    )
    .await
    .expect("hold");
    assert_eq!(
        s,
        AccountStanding {
            verified_at_ms: Some(T0),
            risk_hold_at_ms: Some(T0 + 2_000)
        }
    );
    assert_eq!(signals_seen_by_app(app, USER).await, (true, true));
    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        target,
        StandingChange::Hold,
        "TICKET-13",
        T0 + 3_000,
    )
    .await
    .expect("hold again");
    assert_eq!(
        s.risk_hold_at_ms,
        Some(T0 + 2_000),
        "a hold keeps its first time"
    );

    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        target,
        StandingChange::Release,
        "TICKET-14",
        T0 + 4_000,
    )
    .await
    .expect("release");
    assert_eq!(
        s,
        AccountStanding {
            verified_at_ms: Some(T0),
            risk_hold_at_ms: None
        }
    );
    assert_eq!(signals_seen_by_app(app, USER).await, (true, false));

    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        target,
        StandingChange::Unverify,
        "TICKET-15",
        T0 + 5_000,
    )
    .await
    .expect("unverify");
    assert_eq!(
        s,
        AccountStanding {
            verified_at_ms: None,
            risk_hold_at_ms: None
        }
    );
    assert_eq!(signals_seen_by_app(app, USER).await, (false, false));
    assert_eq!(stored(db, USER).await, Some((None, None)));

    // A hold on an account that has no row yet creates it unverified.
    let fresh = user(USER2);
    let s = audit::operator_set_account_standing(
        &mut conn,
        op,
        fresh,
        StandingChange::Hold,
        "TICKET-16",
        T0 + 6_000,
    )
    .await
    .expect("hold on a fresh row");
    assert_eq!(
        s,
        AccountStanding {
            verified_at_ms: None,
            risk_hold_at_ms: Some(T0 + 6_000)
        }
    );

    // Every change is in the user's personal organization's trail, none in the team's.
    assert_eq!(
        trail(db, ORG_PERSONAL).await,
        vec![
            event(OPERATOR_ACCOUNT_VERIFY, "allowed", "TICKET-10", T0),
            event(OPERATOR_ACCOUNT_VERIFY, "allowed", "TICKET-11", T0 + 1_000),
            event(OPERATOR_RISK_HOLD, "allowed", "TICKET-12", T0 + 2_000),
            event(OPERATOR_RISK_HOLD, "allowed", "TICKET-13", T0 + 3_000),
            event(OPERATOR_RISK_RELEASE, "allowed", "TICKET-14", T0 + 4_000),
            event(
                OPERATOR_ACCOUNT_UNVERIFY,
                "allowed",
                "TICKET-15",
                T0 + 5_000
            ),
        ]
    );
    assert!(trail(db, ORG_TEAM).await.is_empty());
}

async fn refusals_are_audited_and_change_nothing(db: &PgPool, operator: &PgPool) {
    let before = stored(db, USER).await;
    let before_trail = trail(db, ORG_PERSONAL).await.len();
    let mut conn = operator.acquire().await.expect("operator conn");

    // A suspended operator is refused; the refusal is in the target's trail.
    let e = audit::operator_set_account_standing(
        &mut conn,
        user(SUSPENDED_OPERATOR),
        user(USER),
        StandingChange::Verify,
        "TICKET-20",
        T0 + 10_000,
    )
    .await
    .expect_err("suspended operator");
    assert_eq!(e, AuditError::OperatorDenied);
    // An unknown operator ID is refused the same way.
    let e = audit::operator_set_account_standing(
        &mut conn,
        user(UNKNOWN_USER),
        user(USER),
        StandingChange::Release,
        "TICKET-21",
        T0 + 11_000,
    )
    .await
    .expect_err("unknown operator");
    assert_eq!(e, AuditError::OperatorDenied);
    assert_eq!(stored(db, USER).await, before);
    let t = trail(db, ORG_PERSONAL).await;
    assert_eq!(t.len(), before_trail + 2);
    assert_eq!(
        t[before_trail],
        (
            "user".to_owned(),
            Some(SUSPENDED_OPERATOR.to_owned()),
            OPERATOR_ACCOUNT_VERIFY.to_owned(),
            Some(format!("user:{USER}")),
            "denied".to_owned(),
            Some("TICKET-20".to_owned()),
            T0 + 10_000,
        )
    );
    assert_eq!(t[before_trail + 1].1.as_deref(), Some(UNKNOWN_USER));
    assert_eq!(t[before_trail + 1].4, "denied");

    // An operator cannot verify itself or lift its own hold.
    let e = audit::operator_set_account_standing(
        &mut conn,
        user(OPERATOR),
        user(OPERATOR),
        StandingChange::Verify,
        "TICKET-22",
        T0 + 12_000,
    )
    .await
    .expect_err("self verification");
    assert_eq!(e, AuditError::OperatorDenied);
    assert_eq!(stored(db, OPERATOR).await, None);
    let own = trail(db, ORG_OPERATOR).await;
    assert_eq!(own.len(), 1);
    assert_eq!(
        (
            own[0].1.as_deref(),
            own[0].2.as_str(),
            own[0].3.clone(),
            own[0].4.as_str()
        ),
        (
            Some(OPERATOR),
            OPERATOR_ACCOUNT_VERIFY,
            Some(format!("user:{OPERATOR}")),
            "denied"
        )
    );
}

async fn errors_write_nothing(db: &PgPool, operator: &PgPool) {
    let before = (trail(db, ORG_PERSONAL).await.len(), stored(db, USER).await);
    let mut conn = operator.acquire().await.expect("operator conn");
    for target in [UNKNOWN_USER, DELETED_USER, NO_PERSONAL_ORG] {
        let e = audit::operator_set_account_standing(
            &mut conn,
            user(OPERATOR),
            user(target),
            StandingChange::Verify,
            "TICKET-30",
            T0 + 20_000,
        )
        .await
        .expect_err(target);
        assert_eq!(e, AuditError::UnknownUser, "{target}");
        assert_eq!(stored(db, target).await, None, "{target}");
    }
    for ticket in ["", "TICKET 31", "bilet#ç", &"r".repeat(129)] {
        let e = audit::operator_set_account_standing(
            &mut conn,
            user(OPERATOR),
            user(USER),
            StandingChange::Verify,
            ticket,
            T0 + 21_000,
        )
        .await
        .expect_err(ticket);
        assert_eq!(e, AuditError::Invalid, "{ticket:?}");
    }
    // The SQL function refuses an unknown change code and a malformed ticket on its own too.
    for (change, ticket) in [("approve", "TICKET-32"), ("verify", "TICKET 33")] {
        let e = sqlx::query(
            "SELECT * FROM towhom_operator_set_account_standing($1::uuid, $2::uuid, $3, $4, now())",
        )
        .bind(OPERATOR)
        .bind(USER)
        .bind(change)
        .bind(ticket)
        .fetch_all(&mut *conn)
        .await
        .expect_err(change);
        assert!(
            matches!(sqlstate(&e).as_deref(), Some("22023") | Some("23514")),
            "{change}/{ticket}: {e}"
        );
    }
    drop(conn);
    assert_eq!(
        (trail(db, ORG_PERSONAL).await.len(), stored(db, USER).await),
        before
    );
}

async fn result_type_and_role_lint(db: &PgPool) {
    let result: String = sqlx::query_scalar(
        "SELECT pg_get_function_result(
             'towhom_operator_set_account_standing(uuid, uuid, text, text, timestamptz)'::regprocedure)",
    )
    .fetch_one(db)
    .await
    .expect("result type");
    for forbidden in [
        "email", "_enc", "identity", "secret", "subject", "body", "locale",
    ] {
        assert!(!result.contains(forbidden), "{forbidden} in {result}");
    }
    assert_eq!(
        harness::convention_violations(db).await.expect("lint"),
        Vec::<String>::new()
    );
}
