// SPDX-License-Identifier: AGPL-3.0-only
//! Change feed and live channel against PostgreSQL (P5.11; blueprint §8.3, ADR-0006, ADR-0007, I-06, I-09).
//!
//! Expected behaviour comes from ADR-0006 / docs/architecture/sync.md, not from the implementation's output:
//!
//! * per-account `change_seq` is monotonic and handed out in commit order: a second writer waits for the first
//!   one's commit, a reader never sees a position appear below one it has already seen; a rolled-back append
//!   leaves nothing;
//! * duplicate event IDs are stored once (a replayed batch creates no second change);
//! * pages follow `next_seq` with `has_more`; a position below the pruned floor or beyond the head is
//!   `reset_required`; the head never moves back;
//! * payloads are content-free: kind and payload keys are codes, values IDs / counts / flags / codes;
//! * row-level security keeps heads and changes inside their organization: appending to or reading another
//!   tenant's account fails, and an unscoped transaction sees nothing;
//! * the live channel is woken by the commit (never by an uncommitted or rolled-back append), and its access
//!   check needs an active membership and a live grant on the account (member or team).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;
use std::time::Duration;

use domain::id::{MailboxAccountId, OrganizationId, UserId, Uuid};
use events::cursor::{CursorKey, CursorKeyring};
use events::live::{
    AccessError, FeedAccess, LiveHub, LiveSession, PgFeedAccess, ServerFrame, listen,
};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::changes::{
    self, Appended, ChangeError, FeedHead, NewChange, SafePayload, append, changes_after,
    prune_through,
};
use storage::harness::{self, TestServer};
use tenancy::authz::ExplicitCheck;

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const U1: &str = "01900000-0000-7000-8000-000000000001";
const U2: &str = "01900000-0000-7000-8000-000000000002";
const U3: &str = "01900000-0000-7000-8000-000000000003";
const M1: &str = "01900000-0000-7000-8000-000000000c01";
const M2: &str = "01900000-0000-7000-8000-000000000c02";
const M3: &str = "01900000-0000-7000-8000-000000000c03";
const TEAM: &str = "01900000-0000-7000-8000-000000000d01";
const G1: &str = "01900000-0000-7000-8000-000000000f01";
const MSG: &str = "01900000-0000-7000-8000-000000000e01";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

fn user(s: &str) -> UserId {
    s.parse().expect("user")
}

fn uuid(s: &str) -> Uuid {
    s.parse().expect("uuid")
}

/// A fresh UUIDv7-shaped event ID numbered `n`.
fn ev(n: u32) -> Uuid {
    uuid(&format!("01900000-0000-7000-8000-0000{n:08x}"))
}

fn change(o: &str, a: &str, event: Uuid) -> NewChange {
    NewChange {
        organization: org(o),
        account: acct(a),
        event_id: event,
        kind: "message.flags",
        entity_id: uuid(MSG),
        entity_revision: 2,
        payload: SafePayload::new()
            .with("flags", 3u64)
            .with("folder_id", uuid(MSG))
            .with("seen", true)
            .with("origin", "provider"),
    }
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (u, subject) in [(U1, "u1"), (U2, "u2"), (U3, "u3")] {
        sql += &format!(
            "INSERT INTO users (id, identity_issuer, identity_subject) VALUES ('{u}', 'https://id.example.test', '{subject}');"
        );
    }
    for (o, accounts) in [(ORG_A, vec![ACCT_A, ACCT_A2]), (ORG_B, vec![ACCT_B])] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
        );
        for (i, a) in accounts.iter().enumerate() {
            sql += &format!(
                "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                     external_identity_hash, identity_key_version, email_enc)
                 VALUES ('{a}', '{o}', 'shared', 'gmail', 'imap', decode(repeat('{i}{i}', 32), 'hex'), 1,
                         decode('01' || repeat('ab', 48), 'hex'));"
            );
        }
    }
    sql += &format!(
        "INSERT INTO memberships (id, organization_id, user_id, role) VALUES
             ('{M1}', '{ORG_A}', '{U1}', 'owner'), ('{M2}', '{ORG_A}', '{U2}', 'member'),
             ('{M3}', '{ORG_B}', '{U3}', 'owner');
         INSERT INTO teams (id, organization_id, name) VALUES ('{TEAM}', '{ORG_A}', 'Support');
         INSERT INTO team_members (id, organization_id, team_id, membership_id, role)
             VALUES ('01900000-0000-7000-8000-000000000e02', '{ORG_A}', '{TEAM}', '{M2}', 'member');
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     grantee_team_id, scope, granted_by_membership_id) VALUES
             ('{G1}', '{ORG_A}', '{ACCT_A}', 'member', '{M1}', NULL, 'read', '{M1}'),
             ('01900000-0000-7000-8000-000000000f02', '{ORG_A}', '{ACCT_A2}', 'team', NULL, '{TEAM}', 'draft', '{M1}'),
             ('01900000-0000-7000-8000-000000000f03', '{ORG_B}', '{ACCT_B}', 'member', '{M3}', NULL, 'read', '{M3}');"
    );
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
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

async fn put(pool: &PgPool, c: &NewChange) -> Appended {
    let mut tx = scoped(pool, &c.organization.to_string()).await;
    let r = append(&mut tx, c).await.expect("append");
    tx.commit().await.expect("commit");
    r
}

async fn page(
    pool: &PgPool,
    o: &str,
    a: &str,
    after: i64,
    limit: u32,
) -> Result<changes::ChangePage, ChangeError> {
    let mut tx = scoped(pool, o).await;
    changes_after(&mut tx, acct(a), after, limit).await
}

#[tokio::test]
async fn change_feed_and_live_channel() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    // Production shape: a NOINHERIT login role that is a member of the application role only and acts as it.
    let login = harness::login_pool(&db, APP_ROLE).await.expect("app login");
    let app = PgPoolOptions::new()
        .max_connections(6)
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

    monotonic_seq_and_dedupe(&app).await;
    commit_order(&app).await;
    pages_prune_and_reset(&app).await;
    content_free_payloads(&app).await;
    tenant_isolation(&app).await;
    access_checks(&db, &app).await;
    live_wakes_on_commit_only(&db, &app).await;
    watched_mark(&db, &app).await;

    app.close().await;
}

/// Sequence numbers start at 1 per account, grow by append, and a duplicate event ID changes nothing.
async fn monotonic_seq_and_dedupe(app: &PgPool) {
    for (n, want) in [(1, 1), (2, 2), (3, 3)] {
        assert_eq!(
            put(app, &change(ORG_A, ACCT_A, ev(n))).await,
            Appended::New { seq: want }
        );
    }
    // Per account: the second account starts at 1.
    assert_eq!(
        put(app, &change(ORG_A, ACCT_A2, ev(100))).await,
        Appended::New { seq: 1 }
    );
    // Replayed event (worker crash after commit, before ack): stored once.
    assert_eq!(
        put(app, &change(ORG_A, ACCT_A, ev(2))).await,
        Appended::Duplicate { seq: Some(2) }
    );
    // A rolled-back append leaves nothing; the next one continues after the last committed position.
    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(
        append(&mut tx, &change(ORG_A, ACCT_A, ev(4))).await,
        Ok(Appended::New { seq: 4 })
    );
    tx.rollback().await.expect("rollback");
    assert_eq!(
        put(app, &change(ORG_A, ACCT_A, ev(5))).await,
        Appended::New { seq: 4 }
    );
    let p = page(app, ORG_A, ACCT_A, 0, 100).await.expect("page");
    let seqs: Vec<i64> = p.changes.iter().map(|c| c.seq).collect();
    assert_eq!(seqs, vec![1, 2, 3, 4]);
    let events: Vec<Uuid> = p.changes.iter().map(|c| c.event_id).collect();
    assert_eq!(events, vec![ev(1), ev(2), ev(3), ev(5)]);
    assert!(!p.has_more);
    assert_eq!(p.next_seq, 4);
}

/// A second writer of the same account waits for the first one's commit; readers only see committed positions.
async fn commit_order(app: &PgPool) {
    let mut first = scoped(app, ORG_A).await;
    assert_eq!(
        append(&mut first, &change(ORG_A, ACCT_A, ev(6))).await,
        Ok(Appended::New { seq: 5 })
    );
    let app2 = app.clone();
    let second = tokio::spawn(async move {
        let mut tx = scoped(&app2, ORG_A).await;
        let r = append(&mut tx, &change(ORG_A, ACCT_A, ev(7))).await;
        tx.commit().await.expect("commit second");
        r
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !second.is_finished(),
        "the second append waits for the first one's commit"
    );
    // Another account is not blocked.
    assert_eq!(
        put(app, &change(ORG_A, ACCT_A2, ev(101))).await,
        Appended::New { seq: 2 }
    );
    // A reader sees neither uncommitted position.
    assert_eq!(
        page(app, ORG_A, ACCT_A, 4, 100)
            .await
            .expect("page")
            .changes,
        vec![]
    );
    first.commit().await.expect("commit first");
    assert_eq!(
        second.await.expect("join"),
        Ok(Appended::New { seq: 6 }),
        "commit order = sequence order"
    );
    let p = page(app, ORG_A, ACCT_A, 4, 100).await.expect("page");
    assert_eq!(
        p.changes.iter().map(|c| c.seq).collect::<Vec<_>>(),
        vec![5, 6]
    );
    // Concurrent writers of one account: every append succeeds and the positions are exactly 3..=42, no
    // position handed out twice.
    let writers: Vec<_> = (0..8u32)
        .map(|w| {
            let app = app.clone();
            tokio::spawn(async move {
                let mut got = Vec::new();
                for i in 0..5u32 {
                    let mut tx = scoped(&app, ORG_A).await;
                    let r = append(&mut tx, &change(ORG_A, ACCT_A2, ev(1_000 + w * 10 + i))).await;
                    tx.commit().await.expect("commit");
                    got.push(r);
                }
                got
            })
        })
        .collect();
    let mut seqs = Vec::new();
    for w in writers {
        for r in w.await.expect("join") {
            match r {
                Ok(Appended::New { seq }) => seqs.push(seq),
                other => panic!("concurrent append failed: {other:?}"),
            }
        }
    }
    seqs.sort_unstable();
    assert_eq!(seqs, (3..=42).collect::<Vec<i64>>());
}

/// Paging with `next_seq` / `has_more`, pruning raises the floor, out-of-range positions need a reset.
async fn pages_prune_and_reset(app: &PgPool) {
    let mut after = 0;
    let mut seen = Vec::new();
    loop {
        let p = page(app, ORG_A, ACCT_A, after, 4).await.expect("page");
        assert!(p.changes.len() <= 4);
        seen.extend(p.changes.iter().map(|c| c.seq));
        after = p.next_seq;
        if !p.has_more {
            break;
        }
    }
    assert_eq!(seen, vec![1, 2, 3, 4, 5, 6]);
    assert_eq!(after, 6);
    // Empty page at the head keeps the position.
    let p = page(app, ORG_A, ACCT_A, 6, 10).await.expect("page");
    assert_eq!((p.changes.len(), p.next_seq, p.has_more), (0, 6, false));

    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(prune_through(&mut tx, acct(ACCT_A), 2).await, Ok(2));
    tx.commit().await.expect("commit");
    assert_eq!(
        page(app, ORG_A, ACCT_A, 1, 10).await,
        Err(ChangeError::ResetRequired)
    );
    let p = page(app, ORG_A, ACCT_A, 2, 10).await.expect("at floor");
    assert_eq!(p.changes.first().map(|c| c.seq), Some(3));
    assert_eq!(
        page(app, ORG_A, ACCT_A, 7, 10).await,
        Err(ChangeError::ResetRequired),
        "a position beyond the head (another lineage) resets"
    );
    for bad in [0, MAX_PAGE_PLUS_ONE] {
        assert_eq!(
            page(app, ORG_A, ACCT_A, 2, bad).await,
            Err(ChangeError::Invalid)
        );
    }
    assert_eq!(
        page(app, ORG_A, ACCT_A, -1, 10).await,
        Err(ChangeError::Invalid)
    );
    // Pruning past the head stops at the head, and the head never moves back.
    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(prune_through(&mut tx, acct(ACCT_A), 1_000).await, Ok(4));
    assert_eq!(
        changes::head(&mut tx, acct(ACCT_A)).await,
        Ok(FeedHead {
            last_seq: 6,
            floor_seq: 6
        })
    );
    tx.commit().await.expect("commit");
    assert_eq!(
        put(app, &change(ORG_A, ACCT_A, ev(8))).await,
        Appended::New { seq: 7 }
    );
    let p = page(app, ORG_A, ACCT_A, 6, 10).await.expect("page");
    assert_eq!(p.changes.iter().map(|c| c.seq).collect::<Vec<_>>(), vec![7]);
}

const MAX_PAGE_PLUS_ONE: u32 = changes::MAX_PAGE + 1;

/// Kind and payload are codes and typed values only; free text is refused before SQL.
async fn content_free_payloads(app: &PgPool) {
    let p = page(app, ORG_A, ACCT_A, 6, 10).await.expect("page");
    let c = &p.changes[0];
    assert_eq!(c.kind, "message.flags");
    assert_eq!(c.entity_id, uuid(MSG));
    assert_eq!(c.entity_revision, 2);
    let json: serde_json::Value = serde_json::from_str(&c.payload_json).expect("json");
    assert_eq!(
        json,
        serde_json::json!({"flags": 3, "folder_id": MSG, "seen": true, "origin": "provider"})
    );

    let mut tx = scoped(app, ORG_A).await;
    let base = change(ORG_A, ACCT_A, ev(9));
    for bad in [
        NewChange {
            kind: "Message Created",
            ..base.clone()
        },
        NewChange {
            entity_revision: 0,
            ..base.clone()
        },
        NewChange {
            payload: SafePayload::new().with("subject", "Re: salary review"),
            ..base.clone()
        },
        NewChange {
            payload: SafePayload::new().with("From Address", 1u64),
            ..base.clone()
        },
        NewChange {
            payload: (0..17).fold(SafePayload::new(), |p, i| {
                p.with(
                    [
                        "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o",
                        "p", "q",
                    ][i],
                    1u64,
                )
            }),
            ..base.clone()
        },
    ] {
        assert_eq!(append(&mut tx, &bad).await, Err(ChangeError::Invalid));
    }
    drop(tx);
}

/// RLS keeps heads and changes inside their organization (I-09).
async fn tenant_isolation(app: &PgPool) {
    assert_eq!(
        put(app, &change(ORG_B, ACCT_B, ev(200))).await,
        Appended::New { seq: 1 }
    );
    // Organization A appending to B's account (claiming its own organization): the composite key refuses it.
    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(
        append(&mut tx, &change(ORG_A, ACCT_B, ev(201))).await,
        Err(ChangeError::UnknownAccount)
    );
    drop(tx);
    // Organization A writing a row of organization B: the policy refuses it.
    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(
        append(&mut tx, &change(ORG_B, ACCT_B, ev(202))).await,
        Err(ChangeError::PermissionDenied)
    );
    drop(tx);
    // Reading another tenant's feed or head: unknown, never "forbidden".
    assert_eq!(
        page(app, ORG_A, ACCT_B, 0, 10).await,
        Err(ChangeError::UnknownAccount)
    );
    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(
        changes::head(&mut tx, acct(ACCT_B)).await,
        Err(ChangeError::UnknownAccount)
    );
    assert_eq!(
        prune_through(&mut tx, acct(ACCT_B), 1).await,
        Err(ChangeError::UnknownAccount)
    );
    // A duplicate of another tenant's event ID is refused without revealing its position.
    assert_eq!(
        append(&mut tx, &change(ORG_A, ACCT_A, ev(200))).await,
        Ok(Appended::Duplicate { seq: None })
    );
    let visible: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT organization_id::text FROM change_log")
            .fetch_all(&mut *tx)
            .await
            .expect("rows");
    assert_eq!(visible, vec![ORG_A.to_owned()]);
    let heads: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT organization_id::text FROM change_feed_heads")
            .fetch_all(&mut *tx)
            .await
            .expect("heads");
    assert_eq!(heads, vec![ORG_A.to_owned()]);
    drop(tx);
    // B still sees its own single change; A's prune did not touch it.
    let p = page(app, ORG_B, ACCT_B, 0, 10).await.expect("b page");
    assert_eq!(p.changes.iter().map(|c| c.seq).collect::<Vec<_>>(), vec![1]);
    // An unscoped transaction sees nothing and writes nothing (fail closed).
    let mut tx = app.begin().await.expect("begin");
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM change_log")
        .fetch_one(&mut *tx)
        .await
        .expect("count");
    assert_eq!(n, 0);
    assert!(
        append(&mut tx, &change(ORG_A, ACCT_A, ev(203)))
            .await
            .is_err()
    );
}

/// The live channel's access check: active membership plus a live grant (member or team), else not found.
async fn access_checks(db: &PgPool, app: &PgPool) {
    let access = |o: &str, u: &str| PgFeedAccess::new(app.clone(), ExplicitCheck, org(o), user(u));
    assert_eq!(
        access(ORG_A, U1).head(acct(ACCT_A)).await,
        Ok(FeedHead {
            last_seq: 7,
            floor_seq: 6
        })
    );
    // Team grant.
    assert_eq!(
        access(ORG_A, U2)
            .head(acct(ACCT_A2))
            .await
            .map(|h| h.last_seq),
        Ok(42)
    );
    // No grant on the account, another tenant's account, not a member of the organization.
    assert_eq!(
        access(ORG_A, U2).head(acct(ACCT_A)).await,
        Err(AccessError::NotFound)
    );
    assert_eq!(
        access(ORG_A, U1).head(acct(ACCT_B)).await,
        Err(AccessError::NotFound)
    );
    assert_eq!(
        access(ORG_A, U3).head(acct(ACCT_A)).await,
        Err(AccessError::NotFound)
    );
    assert_eq!(
        access(ORG_B, U1).head(acct(ACCT_B)).await,
        Err(AccessError::NotFound)
    );
    // Expired grant.
    db.execute(AssertSqlSafe(format!(
        "UPDATE mailbox_grants SET expires_at = now() - interval '1 minute' WHERE id = '{G1}'"
    )))
    .await
    .expect("expire");
    assert_eq!(
        access(ORG_A, U1).head(acct(ACCT_A)).await,
        Err(AccessError::NotFound)
    );
    db.execute(AssertSqlSafe(format!(
        "UPDATE mailbox_grants SET expires_at = NULL WHERE id = '{G1}'"
    )))
    .await
    .expect("unexpire");
}

/// Appends wake `WS /v1/live` sessions through NOTIFY on commit only; a revoked grant ends the subscription.
async fn live_wakes_on_commit_only(db: &PgPool, app: &PgPool) {
    let hub = LiveHub::new();
    let listener = tokio::spawn({
        let (app, hub) = (app.clone(), hub.clone());
        async move { listen(&app, hub).await }
    });
    let keys = Arc::new(CursorKeyring::new(CursorKey::new(1, [0x33; 32])));
    let mut session = LiveSession::new(
        org(ORG_A),
        keys.clone(),
        hub.clone(),
        PgFeedAccess::new(app.clone(), ExplicitCheck, org(ORG_A), user(U1)),
    );
    let frame = format!(
        r#"{{"type":"subscribe","account_id":"{ACCT_A}","cursor":"{}"}}"#,
        keys.issue(org(ORG_A), acct(ACCT_A), 7)
    );
    assert_eq!(
        session.handle(&frame).await,
        ServerFrame::Subscribed {
            account_id: ACCT_A.into()
        }
    );
    // Give the listener time to LISTEN before the first append.
    tokio::time::sleep(Duration::from_millis(300)).await;

    let wait = |ms| Duration::from_millis(ms);
    // Uncommitted, then rolled back: no wake-up.
    let mut tx = scoped(app, ORG_A).await;
    append(&mut tx, &change(ORG_A, ACCT_A, ev(10)))
        .await
        .expect("append");
    assert!(
        tokio::time::timeout(wait(300), session.next_event())
            .await
            .is_err(),
        "an uncommitted append wakes nobody"
    );
    tx.rollback().await.expect("rollback");
    assert!(
        tokio::time::timeout(wait(300), session.next_event())
            .await
            .is_err(),
        "a rolled-back append wakes nobody"
    );
    // Another tenant's commit wakes nobody here.
    put(app, &change(ORG_B, ACCT_B, ev(204))).await;
    assert!(
        tokio::time::timeout(wait(300), session.next_event())
            .await
            .is_err()
    );
    // Commit: one invalidation.
    put(app, &change(ORG_A, ACCT_A, ev(11))).await;
    assert_eq!(
        tokio::time::timeout(wait(5_000), session.next_event())
            .await
            .expect("woken on commit"),
        ServerFrame::Changed {
            account_id: ACCT_A.into()
        }
    );
    // The reconnect cursor of a client that applied up to 7 now catches up at once.
    let mut reconnect = LiveSession::new(
        org(ORG_A),
        keys.clone(),
        hub.clone(),
        PgFeedAccess::new(app.clone(), ExplicitCheck, org(ORG_A), user(U1)),
    );
    assert_eq!(
        reconnect.handle(&frame).await,
        ServerFrame::Changed {
            account_id: ACCT_A.into()
        }
    );
    // Grant revoked: the next change ends the subscription with not_found.
    db.execute(AssertSqlSafe(format!(
        "UPDATE mailbox_grants SET revoked_at = now() WHERE id = '{G1}'"
    )))
    .await
    .expect("revoke");
    put(app, &change(ORG_A, ACCT_A, ev(12))).await;
    assert_eq!(
        tokio::time::timeout(wait(5_000), session.next_event())
            .await
            .expect("woken"),
        ServerFrame::Error {
            code: "not_found",
            account_id: Some(ACCT_A.into())
        }
    );
    assert_eq!(session.subscriptions(), 0);
    listener.abort();
}

/// P21.17: the mark of a watched account ends by itself, is never shortened, leaves the feed position alone and stays
/// inside its organization.
async fn watched_mark(db: &PgPool, app: &PgPool) {
    let is_watched = async |o: &str, a: &str| {
        let mut tx = scoped(app, o).await;
        changes::watched(&mut tx, acct(a)).await.expect("watched")
    };
    let mark = async |o: &str, a: &str, lifetime| {
        let mut tx = scoped(app, o).await;
        changes::watch(&mut tx, org(o), acct(a), lifetime).await?;
        tx.commit().await?;
        Ok::<(), ChangeError>(())
    };
    let head = async || {
        let mut tx = scoped(app, ORG_A).await;
        changes::head(&mut tx, acct(ACCT_A)).await.expect("head")
    };
    let before = head().await;
    assert!(!is_watched(ORG_A, ACCT_A).await);
    let long = Duration::from_secs(60);
    mark(ORG_A, ACCT_A, long).await.expect("mark");
    mark(ORG_A, ACCT_A, Duration::ZERO).await.expect("shorter");
    assert!(is_watched(ORG_A, ACCT_A).await, "never shortened");
    assert_eq!(head().await, before);

    // Another tenant neither sees nor sets it.
    assert!(!is_watched(ORG_B, ACCT_A).await);
    mark(ORG_B, ACCT_A, long)
        .await
        .expect_err("foreign account");
    let mut tx = scoped(app, ORG_B).await;
    changes::watch(&mut tx, org(ORG_A), acct(ACCT_A), long)
        .await
        .expect_err("foreign organization");
    drop(tx);

    db.execute("UPDATE change_feed_heads SET watched_until = now() - interval '1 second'")
        .await
        .expect("expire");
    assert!(!is_watched(ORG_A, ACCT_A).await);
}
