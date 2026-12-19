// SPDX-License-Identifier: AGPL-3.0-only
//! P14.26 acceptance: the event replay (`GET /v1/events`, `mail.events.list`: `sequence > cursor ORDER BY
//! sequence`, the cursor then moves to the last sequence returned) never skips an event because two transactions
//! commit out of the order in which they wrote their events (P14 phase review, P14-R0-3).
//!
//! Expected behaviour comes from docs/api/webhooks.md and docs/api/rest.md (replay in ascending sequence after an
//! opaque cursor, gaps allowed), not from the implementation:
//!
//! * transaction A writes an event and stays open; transaction B writes an event later and commits first; a reader
//!   replays (sees B's event) and keeps its cursor; A then commits: the next replay from that cursor returns A's
//!   event. Nothing is skipped for good.
//! * the events one transaction writes keep their order; a rolled-back transaction leaves no event behind.
//! * another organization's writer never makes one organization's writer wait for the commit (I-09 by key).
//! * the application role still cannot change an event's sequence (the outbox stays append-only for it).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::time::Duration;

use domain::id::{OrganizationId, Uuid};
use sqlx::postgres::{PgConnection, PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};
use storage::webhook_outbox::{self, NewWebhookEvent};

const ORG_A: &str = "01900000-0000-7000-8000-0000000001a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000001b0";

fn member(o: &str) -> String {
    format!("{}f", &o[..o.len() - 1])
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (n, o) in [ORG_A, ORG_B].into_iter().enumerate() {
        let m = member(o);
        let g = format!("{}e", &o[..o.len() - 1]);
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');
             INSERT INTO users (id, identity_issuer, identity_subject, locale)
             VALUES ('01900000-0000-7000-8000-00000001{n:04}', 'https://id.example.test', 'u{n}', 'en');
             INSERT INTO memberships (id, organization_id, user_id, role, status)
             VALUES ('{m}', '{o}', '01900000-0000-7000-8000-00000001{n:04}', 'owner', 'active');
             INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes)
             VALUES ('{g}', '{o}', 'user', '{m}', 'agent-{n}', '{{events:read}}');"
        );
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(5)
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

async fn scope(conn: &mut PgConnection, o: &str) {
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(o)
        .execute(&mut *conn)
        .await
        .expect("scope");
}

/// Writes one `grant.revoked` event of `o` on `conn` (inside the caller's tenant transaction).
async fn emit(conn: &mut PgConnection, o: &str) -> Uuid {
    let organization: OrganizationId = o.parse().expect("org");
    webhook_outbox::emit(
        conn,
        &NewWebhookEvent {
            organization,
            account: None,
            membership: None,
            event_type: "grant.revoked",
            data: "{}",
        },
    )
    .await
    .expect("emit")
    .expect("written: the organization has an events:read grant")
}

/// One replay page as the application role in `o`'s tenant: the IDs after `cursor` in ascending sequence, and
/// the new cursor (the last sequence returned, else the old one) — the replay contract of `GET /v1/events`.
async fn replay(app: &PgPool, o: &str, cursor: i64) -> (Vec<Uuid>, i64) {
    let mut tx = app.begin().await.expect("begin");
    scope(&mut tx, o).await;
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT id::text, sequence FROM webhook_events WHERE sequence > $1 ORDER BY sequence LIMIT 100",
    )
    .bind(cursor)
    .fetch_all(&mut *tx)
    .await
    .expect("replay");
    tx.commit().await.expect("commit");
    let next = rows.last().map_or(cursor, |r| r.1);
    (
        rows.into_iter().map(|r| r.0.parse().expect("id")).collect(),
        next,
    )
}

#[tokio::test]
async fn replay_never_skips_an_event_committed_out_of_sequence_order() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let app = app_pool(&db).await;

    // --- 1. Two transactions: A writes first and stays open, B writes later and commits first.
    let mut a = app.begin().await.expect("begin a");
    scope(&mut a, ORG_A).await;
    let first = emit(&mut a, ORG_A).await;
    let mut b = app.begin().await.expect("begin b");
    scope(&mut b, ORG_A).await;
    let second = emit(&mut b, ORG_A).await;
    tokio::time::timeout(Duration::from_secs(10), b.commit())
        .await
        .expect("B commits while A is still open")
        .expect("commit b");

    // The reader sees B's event and moves its cursor.
    let (seen, cursor) = replay(&app, ORG_A, 0).await;
    assert_eq!(seen, vec![second]);

    // A commits; the next replay from that cursor returns A's event: nothing was skipped.
    a.commit().await.expect("commit a");
    let (seen, cursor) = replay(&app, ORG_A, cursor).await;
    assert_eq!(
        seen,
        vec![first],
        "the event of the later commit is replayed"
    );
    assert_eq!(replay(&app, ORG_A, cursor).await.0, Vec::<Uuid>::new());

    // --- 2. Events of one transaction keep their order; a rolled-back transaction leaves nothing.
    let mut c = app.begin().await.expect("begin c");
    scope(&mut c, ORG_A).await;
    let c1 = emit(&mut c, ORG_A).await;
    let c2 = emit(&mut c, ORG_A).await;
    let c3 = emit(&mut c, ORG_A).await;
    let mut r = app.begin().await.expect("begin r");
    scope(&mut r, ORG_A).await;
    emit(&mut r, ORG_A).await;
    r.rollback().await.expect("rollback");
    c.commit().await.expect("commit c");
    let (seen, cursor) = replay(&app, ORG_A, cursor).await;
    assert_eq!(seen, vec![c1, c2, c3]);

    // --- 3. Another organization's open writer never holds this one's commit (I-09: per-organization ordering).
    let mut other = app.begin().await.expect("begin other");
    scope(&mut other, ORG_B).await;
    let foreign = emit(&mut other, ORG_B).await;
    let mut d = app.begin().await.expect("begin d");
    scope(&mut d, ORG_A).await;
    let own = emit(&mut d, ORG_A).await;
    tokio::time::timeout(Duration::from_secs(10), d.commit())
        .await
        .expect("an open writer of another organization does not block")
        .expect("commit d");
    assert_eq!(replay(&app, ORG_A, cursor).await.0, vec![own]);
    other.commit().await.expect("commit other");
    assert_eq!(replay(&app, ORG_B, 0).await.0, vec![foreign]);
    assert_eq!(
        replay(&app, ORG_A, 0).await.0,
        vec![second, first, c1, c2, c3, own],
        "ascending sequence is commit order"
    );

    // --- 4. The application role cannot rewrite an event's sequence.
    let mut t = app.begin().await.expect("begin t");
    scope(&mut t, ORG_A).await;
    assert!(
        sqlx::query("UPDATE webhook_events SET sequence = DEFAULT")
            .execute(&mut *t)
            .await
            .is_err()
    );
    drop(t);
}
