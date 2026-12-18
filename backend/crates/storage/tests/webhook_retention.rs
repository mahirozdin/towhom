// SPDX-License-Identifier: AGPL-3.0-only
//! P14.22 acceptance: `webhook_events` stops growing for organizations nobody reads events in, and a retention job
//! bounds the outbox for everyone else (docs/api/webhooks.md "Retention", docs/architecture/data-model.md retention
//! defaults: event replay 7–30 days; owner decision KR43).
//!
//! Expected behaviour comes from the task and the owner decision, not from the implementation:
//!
//! * an event is written only when its organization has an enabled (not deleted) webhook endpoint **or** a live
//!   agent grant (not revoked, not expired) holding `events:read` — the replay (`GET /v1/events`,
//!   `mail.events.list`) keeps working for agents that poll without a webhook;
//! * otherwise nothing is written: no event, no delivery, and `emit` says so (`None`); a disabled or deleted
//!   endpoint, a revoked or expired grant and a grant without `events:read` all count as nothing;
//! * one organization's endpoint or grant never makes another organization's events written (I-09);
//! * the retention job deletes, across tenants, events and finished deliveries (`delivered`, `dead`, `skipped`)
//!   older than 30 days; an event that still has an unfinished delivery (`pending`, `failed`, `delivering`) stays
//!   with that delivery; anything younger than 30 days stays; the application role still cannot delete events
//!   directly.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{OrganizationId, Uuid};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};
use storage::webhook_outbox::{self, NewWebhookEvent, RETENTION_DAYS};

/// Nothing: no endpoint, no grant.
const ORG_EMPTY: &str = "01900000-0000-7000-8000-0000000000a0";
/// Only a disabled endpoint, a deleted endpoint, a revoked and an expired `events:read` grant, and a live grant
/// without `events:read`.
const ORG_DEAD: &str = "01900000-0000-7000-8000-0000000000b0";
/// A live `events:read` grant (no endpoint).
const ORG_GRANT: &str = "01900000-0000-7000-8000-0000000000c0";
/// An enabled endpoint subscribed only to `box.updated` (no grant).
const ORG_HOOK: &str = "01900000-0000-7000-8000-0000000000d0";
/// A live `events:read` grant without expiry (retention fixture).
const ORG_OLD: &str = "01900000-0000-7000-8000-0000000000e0";

const HOOK_LIVE: &str = "01900000-0000-7000-8000-0000000000d1";
const HOOK_OLD: &str = "01900000-0000-7000-8000-0000000000e1";

const DAY_S: i64 = 86_400;

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn member(o: &str) -> String {
    format!("{}f", &o[..o.len() - 1])
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (n, o) in [ORG_EMPTY, ORG_DEAD, ORG_GRANT, ORG_HOOK, ORG_OLD]
        .into_iter()
        .enumerate()
    {
        let m = member(o);
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');
             INSERT INTO users (id, identity_issuer, identity_subject, locale)
             VALUES ('01900000-0000-7000-8000-00000000{n:04}', 'https://id.example.test', 'u{n}', 'en');
             INSERT INTO memberships (id, organization_id, user_id, role, status)
             VALUES ('{m}', '{o}', '01900000-0000-7000-8000-00000000{n:04}', 'owner', 'active');"
        );
    }
    let grant = |id: &str, o: &str, scopes: &str, expires: &str, revoked: &str| {
        format!(
            "INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes,
                                       expires_at, revoked_at)
             VALUES ('{id}', '{o}', 'user', '{m}', 'agent-{id}', '{scopes}', {expires}, {revoked});",
            m = member(o)
        )
    };
    let hook = |id: &str, o: &str, types: &str, enabled: bool, deleted: &str| {
        format!(
            "INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, filters, enabled,
                                            verified_at, deleted_at)
             VALUES ('{id}', '{o}', '{m}', decode('01' || repeat('cd', 48), 'hex'), 'gen:1',
                     '{{\"event_types\": {types}}}', {enabled}, now(), {deleted});",
            m = member(o)
        )
    };
    sql += &hook(
        "01900000-0000-7000-8000-0000000000b1",
        ORG_DEAD,
        r#"["box.updated"]"#,
        false,
        "NULL",
    );
    sql += &hook(
        "01900000-0000-7000-8000-0000000000b2",
        ORG_DEAD,
        r#"["box.updated"]"#,
        true,
        "now()",
    );
    sql += &grant(
        "01900000-0000-7000-8000-0000000000b3",
        ORG_DEAD,
        "{events:read}",
        "NULL",
        "now()",
    );
    sql += &grant(
        "01900000-0000-7000-8000-0000000000b4",
        ORG_DEAD,
        "{events:read}",
        "now() - interval '1 hour'",
        "NULL",
    );
    sql += &grant(
        "01900000-0000-7000-8000-0000000000b5",
        ORG_DEAD,
        "{mail:metadata,sync:read}",
        "NULL",
        "NULL",
    );
    sql += &grant(
        "01900000-0000-7000-8000-0000000000c1",
        ORG_GRANT,
        "{mail:metadata,events:read}",
        "now() + interval '1 day'",
        "NULL",
    );
    sql += &hook(HOOK_LIVE, ORG_HOOK, r#"["box.updated"]"#, true, "NULL");
    sql += &grant(
        "01900000-0000-7000-8000-0000000000e2",
        ORG_OLD,
        "{events:read}",
        "NULL",
        "NULL",
    );
    sql += &hook(HOOK_OLD, ORG_OLD, r#"["grant.revoked"]"#, true, "NULL");
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(2)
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

/// Emits one `grant.revoked` event in `o`'s tenant transaction, as the application role.
async fn emit(app: &PgPool, o: &str) -> Option<Uuid> {
    let mut tx = app.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(o)
        .execute(&mut *tx)
        .await
        .expect("scope");
    let id = webhook_outbox::emit(
        &mut tx,
        &NewWebhookEvent {
            organization: org(o),
            account: None,
            membership: None,
            event_type: "grant.revoked",
            data: "{}",
        },
    )
    .await
    .expect("emit");
    tx.commit().await.expect("commit");
    id
}

async fn count(db: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
        .fetch_one(db)
        .await
        .expect("count")
}

async fn events_of(db: &PgPool, o: &str) -> i64 {
    count(
        db,
        &format!("SELECT count(*) FROM webhook_events WHERE organization_id = '{o}'"),
    )
    .await
}

#[tokio::test]
async fn webhook_events_are_written_only_when_read_and_pruned_after_the_replay_window() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let app = app_pool(&db).await;

    // --- 1. Nobody reads events: nothing is written.
    assert_eq!(emit(&app, ORG_EMPTY).await, None);
    assert_eq!(events_of(&db, ORG_EMPTY).await, 0);
    // A disabled or deleted endpoint, a revoked or expired grant, a grant without events:read: still nothing.
    assert_eq!(emit(&app, ORG_DEAD).await, None);
    assert_eq!(events_of(&db, ORG_DEAD).await, 0);
    assert_eq!(
        count(&db, "SELECT count(*) FROM webhook_deliveries").await,
        0
    );

    // --- 2. A live events:read grant without any endpoint: the event is written (replay), no delivery.
    let replay = emit(&app, ORG_GRANT).await.expect("written for replay");
    assert_eq!(events_of(&db, ORG_GRANT).await, 1);
    assert_eq!(
        count(
            &db,
            &format!("SELECT count(*) FROM webhook_events WHERE id = '{replay}'")
        )
        .await,
        1
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM webhook_deliveries").await,
        0
    );

    // --- 3. An enabled endpoint (even one not subscribed to this type) keeps the organization writing; no delivery
    // for the unsubscribed type.
    assert!(emit(&app, ORG_HOOK).await.is_some());
    assert_eq!(events_of(&db, ORG_HOOK).await, 1);
    assert_eq!(
        count(&db, "SELECT count(*) FROM webhook_deliveries").await,
        0
    );

    // --- 4. Another tenant's endpoints and grants never count (I-09): the empty organization still writes nothing.
    assert_eq!(emit(&app, ORG_EMPTY).await, None);
    assert_eq!(events_of(&db, ORG_EMPTY).await, 0);

    // --- 5. Retention: events and finished deliveries older than the replay window go, across tenants.
    assert_eq!(RETENTION_DAYS, 30);
    // Six events of ORG_OLD, each with one delivery to the subscribed endpoint; then age five of them.
    let mut ids = Vec::new();
    for _ in 0..6 {
        ids.push(emit(&app, ORG_OLD).await.expect("written"));
    }
    assert_eq!(
        count(
            &db,
            &format!("SELECT count(*) FROM webhook_deliveries WHERE endpoint_id = '{HOOK_OLD}'")
        )
        .await,
        6
    );
    // (event index, delivery status, age in days)
    let plan: [(usize, &str, i64); 6] = [
        (0, "delivered", 31),
        (1, "dead", 45),
        (2, "skipped", 31),
        (3, "pending", 40),
        (4, "failed", 31),
        (5, "delivered", 29),
    ];
    let mut age = String::new();
    for (i, status, days) in plan {
        let id = ids[i];
        let s = days * DAY_S;
        age += &format!(
            "UPDATE webhook_events SET created_at = now() - make_interval(secs => {s}),
                                      occurred_at = now() - make_interval(secs => {s}) WHERE id = '{id}';
             UPDATE webhook_deliveries SET status = '{status}', created_at = now() - make_interval(secs => {s})
              WHERE event_id = '{id}';"
        );
    }
    // The ORG_GRANT replay event is 31 days old with no delivery at all: it goes too. ORG_HOOK's stays (young).
    age += &format!(
        "UPDATE webhook_events SET created_at = now() - interval '31 days' WHERE id = '{replay}';"
    );
    db.execute(AssertSqlSafe(age)).await.expect("age");

    // The application role cannot delete events outside the job (the outbox stays append-only for it).
    let mut conn = app.acquire().await.expect("conn");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, false)")
        .bind(ORG_OLD)
        .execute(&mut *conn)
        .await
        .expect("scope");
    assert!(
        sqlx::query("DELETE FROM webhook_events")
            .execute(&mut *conn)
            .await
            .is_err()
    );
    sqlx::query("SELECT set_config('towhom.organization_id', '', false)")
        .execute(&mut *conn)
        .await
        .expect("unscope");
    drop(conn);

    // The job runs as the application role, outside any tenant, in batches.
    let mut total = webhook_outbox::PruneReport::default();
    loop {
        let r = webhook_outbox::prune(&app, 2).await.expect("prune");
        total.events += r.events;
        total.deliveries += r.deliveries;
        if r.events == 0 && r.deliveries == 0 {
            break;
        }
    }
    // Gone: finished deliveries 0, 1, 2 and their events, and the old replay event of ORG_GRANT.
    assert_eq!(total.deliveries, 3);
    assert_eq!(total.events, 4);
    let left: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT e.id::text, d.status FROM webhook_events e
           LEFT JOIN webhook_deliveries d ON d.event_id = e.id
          WHERE e.organization_id = $1::uuid ORDER BY e.sequence",
    )
    .bind(ORG_OLD)
    .fetch_all(&db)
    .await
    .expect("left");
    assert_eq!(
        left,
        vec![
            (ids[3].to_string(), Some("pending".to_owned())),
            (ids[4].to_string(), Some("failed".to_owned())),
            (ids[5].to_string(), Some("delivered".to_owned())),
        ]
    );
    assert_eq!(events_of(&db, ORG_GRANT).await, 0);
    assert_eq!(events_of(&db, ORG_HOOK).await, 1);
    // No delivery is left pointing at a deleted event.
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM webhook_deliveries d
              WHERE NOT EXISTS (SELECT 1 FROM webhook_events e WHERE e.id = d.event_id)"
        )
        .await,
        0
    );
    // Out-of-range batch sizes are refused.
    assert!(webhook_outbox::prune(&app, 0).await.is_err());
    assert!(webhook_outbox::prune(&app, 100_001).await.is_err());

    // --- 6. The database function enforces the window itself (KARAR review r1): the application role may execute
    // it directly, so a cutoff inside the 30-day replay window, a missing cutoff and a missing batch size are all
    // refused and delete nothing — not even another tenant's rows.
    for (sql, case) in [
        (
            "SELECT * FROM towhom_webhook_prune(now() - interval '1 day', 10)",
            "cutoff inside the window",
        ),
        (
            "SELECT * FROM towhom_webhook_prune(now() - interval '29 days 23 hours', 10)",
            "cutoff just inside the window",
        ),
        (
            "SELECT * FROM towhom_webhook_prune(now() + interval '1 day', 10)",
            "cutoff in the future",
        ),
        ("SELECT * FROM towhom_webhook_prune(NULL, 10)", "no cutoff"),
        (
            "SELECT * FROM towhom_webhook_prune(now() - interval '31 days', NULL)",
            "no batch size",
        ),
    ] {
        assert!(
            sqlx::query(AssertSqlSafe(sql.to_owned()))
                .execute(&app)
                .await
                .is_err(),
            "{case}"
        );
    }
    assert_eq!(events_of(&db, ORG_OLD).await, 3);
    assert_eq!(events_of(&db, ORG_HOOK).await, 1);
    assert_eq!(
        count(&db, "SELECT count(*) FROM webhook_deliveries").await,
        3
    );
    // A cutoff at or before the window's start is still accepted.
    sqlx::query("SELECT * FROM towhom_webhook_prune(now() - interval '30 days', 10)")
        .execute(&app)
        .await
        .expect("cutoff at the window start");
}
