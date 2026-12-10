// SPDX-License-Identifier: AGPL-3.0-only
//! Leased jobs and the transactional outbox (P5.10; blueprint §8.3, ADR-0007, I-06, I-09).
//!
//! Expected behaviour comes from ADR-0007 / docs/architecture/sync.md, not from the implementation's output:
//!
//! * states `ready / running / retry / done / dead`; a crash before the ack loses nothing: the lease expires, a
//!   second worker takes the job over with a new fencing token, and the first worker's late ack changes nothing;
//! * jittered exponential backoff, never earlier than the provider's `Retry-After` (clamped to a ceiling);
//! * per-account coalescing: one pending job per key; a running job never absorbs a hint;
//! * priority lanes (interactive > catch-up > backfill) and fair share across organizations inside a lane;
//! * dead letters hold IDs and a machine error code only;
//! * enqueue is part of the caller's tenant transaction (rollback drops the job) and RLS keeps every job and dead
//!   letter inside its organization; the application role cannot write a dead letter or lease outside the
//!   scheduler functions.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use sqlx::postgres::{PgConnection, PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};
use storage::jobs::{
    self, Backoff, FailOutcome, Failure, JobError, JobQueue, Lane, LeasedJob, NewJob,
    cancel_account, coalesce_key, enqueue,
};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const MSG: &str = "01900000-0000-7000-8000-0000000000c1";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const SEC: i64 = 1_000;
/// A field-encrypted cursor hint (format byte 0x01, ≥ 45 bytes).
fn hint(fill: u8) -> Vec<u8> {
    let mut v = vec![0x01];
    v.extend(std::iter::repeat_n(fill, 48));
    v
}

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

fn uuid(s: &str) -> Uuid {
    s.parse().expect("uuid")
}

#[test]
fn backoff_is_jittered_exponential_and_respects_retry_after() {
    let b = Backoff {
        base_ms: 1_000,
        cap_ms: 60_000,
        max_retry_after_ms: 3_600_000,
    };
    // Equal jitter: attempt n waits in [ceiling/2, ceiling), ceiling = min(cap, base · 2^(n-1)).
    assert_eq!(b.delay_ms(1, None, 0.0), 500);
    assert!((500..1_000).contains(&b.delay_ms(1, None, 0.999_999)));
    assert_eq!(
        b.delay_ms(0, None, 0.0),
        500,
        "attempt 0 counts as the first"
    );
    assert_eq!(b.delay_ms(3, None, 0.0), 2_000);
    assert!((2_000..4_000).contains(&b.delay_ms(3, None, 0.5)));
    assert_eq!(b.delay_ms(3, None, 0.5), 3_000);
    assert_eq!(b.delay_ms(10, None, 0.0), 30_000, "capped");
    assert!(
        (30_000..60_000).contains(&b.delay_ms(u32::MAX, None, 0.99)),
        "no overflow"
    );
    assert_eq!(
        b.delay_ms(2, None, f64::NAN),
        1_000,
        "bad jitter → no jitter"
    );
    assert_eq!(
        b.delay_ms(2, None, 7.0),
        1_999,
        "jitter clamped below the ceiling"
    );
    // Retry-After is a floor, clamped to the configured ceiling; a short one never shortens the backoff.
    assert_eq!(b.delay_ms(1, Some(120_000), 0.0), 120_000);
    assert_eq!(b.delay_ms(10, Some(1_000), 0.0), 30_000);
    assert_eq!(b.delay_ms(1, Some(u64::MAX), 0.0), 3_600_000);
    // Real randomness spreads the delays.
    let at: std::collections::BTreeSet<i64> = (0..32)
        .map(|_| b.retry_at_ms(T0, 6, None).expect("rand") - T0)
        .collect();
    assert!(at.len() > 1, "jittered: {at:?}");
    assert!(at.iter().all(|d| (16_000..32_000).contains(d)), "{at:?}");
}

#[test]
fn coalesce_keys_hold_ids_and_codes_only() {
    assert_eq!(
        coalesce_key("sync.delta", Some(acct(ACCT_A)), None),
        format!("sync.delta:{ACCT_A}:")
    );
    assert_eq!(
        coalesce_key("classify", Some(acct(ACCT_A)), Some(uuid(MSG))),
        format!("classify:{ACCT_A}:{MSG}")
    );
    assert_eq!(coalesce_key("rescore", None, None), "rescore::");
    for l in Lane::ALL {
        assert_eq!(Lane::from_priority(l.priority()), Some(l));
    }
    assert_eq!(Lane::from_priority(3), None);
    assert!(Lane::Interactive.priority() > Lane::CatchUp.priority());
    assert!(Lane::CatchUp.priority() > Lane::Backfill.priority());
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

async fn put(pool: &PgPool, job: NewJob, now: i64) -> jobs::Enqueued {
    let mut tx = scoped(pool, &job.organization.to_string()).await;
    let e = enqueue(&mut tx, &job, now).await.expect("enqueue");
    tx.commit().await.expect("commit");
    e
}

fn sync_job(o: &str, a: &str, lane: Lane) -> NewJob {
    NewJob {
        account: Some(acct(a)),
        coalesce: true,
        ..NewJob::new(org(o), "sync.delta", lane)
    }
}

/// `(status, attempts, error_code, next_run_at ms)` of a job, read as the database owner.
async fn state(db: &PgPool, id: Uuid) -> (String, i32, Option<String>, i64) {
    let r = sqlx::query(
        "SELECT status, attempts, error_code, (extract(epoch FROM next_run_at) * 1000)::bigint
           FROM jobs WHERE id = $1::uuid",
    )
    .bind(id.to_string())
    .fetch_one(db)
    .await
    .expect("job");
    (r.get(0), r.get(1), r.get(2), r.get(3))
}

async fn dead_letters(db: &PgPool) -> Vec<(String, String, i32, String)> {
    sqlx::query("SELECT job_id::text, organization_id::text, attempts, error_code FROM job_dead_letters ORDER BY dead_at, job_id")
        .fetch_all(db)
        .await
        .expect("dead letters")
        .into_iter()
        .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
        .collect()
}

const ALL: &[Lane] = &Lane::ALL;

#[tokio::test]
async fn jobs_and_outbox() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    // Production shape: a NOINHERIT login role that is a member of the application role only and acts as it.
    let login = harness::login_pool(&db, APP_ROLE).await.expect("app login");
    let app = PgPoolOptions::new()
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
    let worker_a = JobQueue::new(app.clone(), "worker-a", Backoff::default()).expect("queue");
    let worker_b = JobQueue::new(app.clone(), "worker-b", Backoff::default()).expect("queue");

    domain::log::start_capture();
    transactional_outbox(&db, &app).await;
    crash_before_ack(&db, &app, &worker_a, &worker_b).await;
    lanes_and_fair_share(&db, &app, &worker_a).await;
    coalescing(&db, &app, &worker_a).await;
    retry_and_dead_letters(&db, &app).await;
    cancellation(&db, &app, &worker_a).await;
    tenant_isolation(&db, &app, &worker_a).await;
    let lines = domain::log::finish_capture();

    // Every job log line is schema-valid and carries no hint bytes, payload or free text.
    assert!(
        lines
            .iter()
            .any(|l| l.contains("\"event\":\"job.failed\"") && l.contains("\"outcome\":\"dead\""))
    );
    assert!(
        lines
            .iter()
            .any(|l| l.contains("\"event\":\"job.lease_expired\""))
    );
    let hex: String = hint(0x5a).iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        domain::log::scan_all(&lines, &[&hex[2..34]]),
        Vec::new(),
        "{lines:#?}"
    );

    app.close().await;
}

/// Enqueue commits and rolls back with the caller's transaction; invalid input is refused before SQL.
async fn transactional_outbox(db: &PgPool, app: &PgPool) {
    let mut tx = scoped(app, ORG_A).await;
    let rolled = enqueue(
        &mut tx,
        &NewJob::new(org(ORG_A), "classify", Lane::Interactive),
        T0,
    )
    .await
    .expect("enqueue");
    tx.rollback().await.expect("rollback");
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE id = $1::uuid")
        .bind(rolled.id.to_string())
        .fetch_one(db)
        .await
        .expect("count");
    assert_eq!(n, 0, "a rolled-back business transaction leaves no job");

    let e = put(
        app,
        NewJob {
            ref_id: Some(uuid(MSG)),
            account: Some(acct(ACCT_A)),
            ..NewJob::new(org(ORG_A), "classify", Lane::Interactive)
        },
        T0,
    )
    .await;
    assert!(!e.coalesced);
    assert_eq!(e.id.version(), 7, "job IDs are UUIDv7");
    assert_eq!(state(db, e.id).await, ("ready".to_owned(), 0, None, T0));
    // Clean up for the following scenarios.
    db.execute(AssertSqlSafe(format!(
        "DELETE FROM jobs WHERE id = '{}'",
        e.id
    )))
    .await
    .expect("cleanup");

    let mut tx = scoped(app, ORG_A).await;
    for bad in [
        NewJob::new(org(ORG_A), "Classify Message", Lane::Interactive),
        NewJob {
            max_attempts: 0,
            ..NewJob::new(org(ORG_A), "classify", Lane::Interactive)
        },
    ] {
        assert_eq!(enqueue(&mut tx, &bad, T0).await, Err(JobError::Invalid));
    }
    // The SQL check refuses free text too, if anything bypassed the Rust check.
    let raw = sqlx::query(
        "INSERT INTO jobs (id, organization_id, type, error_code) VALUES (gen_random_uuid(), $1::uuid, 'classify',
                 'IMAP said: NO [AUTHENTICATIONFAILED] for alice@example.com')",
    )
    .bind(ORG_A)
    .execute(&mut *tx)
    .await;
    assert!(matches!(raw, Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("23514")));
    drop(tx);
    assert_eq!(
        JobQueue::new(app.clone(), "Worker A", Backoff::default()).err(),
        Some(JobError::Invalid)
    );
}

/// A worker crashes after claiming and before acking: the job runs again, exactly once to `done`.
async fn crash_before_ack(db: &PgPool, app: &PgPool, a: &JobQueue, b: &JobQueue) {
    let e = put(
        app,
        NewJob {
            cursor_hint_enc: Some(hint(0x5a)),
            ..sync_job(ORG_A, ACCT_A, Lane::Interactive)
        },
        T0,
    )
    .await;

    let first = a.claim(ALL, 10, 30_000, T0).await.expect("claim");
    assert_eq!(first.len(), 1);
    let held: &LeasedJob = &first[0];
    assert_eq!(
        (held.id, held.attempt, held.lane),
        (e.id, 1, Lane::Interactive)
    );
    assert_eq!(held.organization, org(ORG_A));
    assert_eq!(held.account, Some(acct(ACCT_A)));
    assert_eq!(held.cursor_hint_enc.as_deref(), Some(&hint(0x5a)[..]));
    assert_eq!(state(db, e.id).await.0, "running");

    // Worker A "crashes" (never acks). While its lease lives nobody else gets the job.
    assert!(
        b.claim(ALL, 10, 30_000, T0 + 10 * SEC)
            .await
            .expect("claim")
            .is_empty()
    );
    // A live worker can extend its lease; here worker A is gone, so the lease runs out at T0 + 30 s.
    let second = b
        .claim(ALL, 10, 30_000, T0 + 31 * SEC)
        .await
        .expect("claim");
    assert_eq!(second.len(), 1, "the expired lease is taken over");
    let taken = &second[0];
    assert_eq!((taken.id, taken.attempt), (e.id, 2));
    assert_ne!(taken.lease_token, held.lease_token, "fresh fencing token");

    // Worker A comes back: its late ack, failure or heartbeat must change nothing.
    assert!(!a.complete(held, T0 + 32 * SEC).await.expect("late ack"));
    assert_eq!(
        a.fail(held, Failure::Permanent { code: "late" }, T0 + 32 * SEC)
            .await,
        Ok(FailOutcome::Stale)
    );
    assert!(
        !a.heartbeat(held, 30_000, T0 + 32 * SEC)
            .await
            .expect("heartbeat")
    );
    assert_eq!(state(db, e.id).await.0, "running", "still held by worker B");

    // Worker B heartbeats past the original expiry, then acks.
    assert!(
        b.heartbeat(taken, 60_000, T0 + 50 * SEC)
            .await
            .expect("heartbeat")
    );
    assert!(
        a.claim(ALL, 10, 30_000, T0 + 70 * SEC)
            .await
            .expect("claim")
            .is_empty(),
        "heartbeat kept the lease"
    );
    assert!(b.complete(taken, T0 + 71 * SEC).await.expect("ack"));
    assert_eq!(state(db, e.id).await.0, "done");
    assert!(
        !b.complete(taken, T0 + 72 * SEC).await.expect("double ack"),
        "a second ack is a no-op"
    );
    assert!(
        a.claim(ALL, 10, 30_000, T0 + 3_600 * SEC)
            .await
            .expect("claim")
            .is_empty(),
        "done is final"
    );
    assert!(dead_letters(db).await.is_empty());
}

/// Interactive before catch-up before backfill; lane filters; due time respected; fair share across tenants.
async fn lanes_and_fair_share(db: &PgPool, app: &PgPool, w: &JobQueue) {
    let t = T0 + 10_000 * SEC;
    let back = put(
        app,
        NewJob::new(org(ORG_A), "rescore", Lane::Backfill),
        t - 30 * SEC,
    )
    .await;
    let catch = put(
        app,
        NewJob::new(org(ORG_A), "classify", Lane::CatchUp),
        t - 20 * SEC,
    )
    .await;
    let inter = put(
        app,
        NewJob::new(org(ORG_A), "classify", Lane::Interactive),
        t - 10 * SEC,
    )
    .await;
    let later = put(
        app,
        NewJob {
            not_before_ms: Some(t + 60 * SEC),
            ..NewJob::new(org(ORG_A), "classify", Lane::Interactive)
        },
        t,
    )
    .await;

    let got = w
        .claim(&[Lane::CatchUp, Lane::Backfill], 10, 30_000, t)
        .await
        .expect("claim");
    assert_eq!(
        got.iter().map(|j| j.id).collect::<Vec<_>>(),
        vec![catch.id, back.id],
        "lane filter and order"
    );
    ack_all(w, &got, t).await;
    let got = w.claim(ALL, 10, 30_000, t).await.expect("claim");
    assert_eq!(
        got.iter().map(|j| j.id).collect::<Vec<_>>(),
        vec![inter.id],
        "not before its due time"
    );
    ack_all(w, &got, t).await;
    let got = w.claim(ALL, 10, 30_000, t + 60 * SEC).await.expect("claim");
    assert_eq!(got.iter().map(|j| j.id).collect::<Vec<_>>(), vec![later.id]);
    ack_all(w, &got, t + 60 * SEC).await;
    assert!(
        w.claim(ALL, 10, 30_000, t + 60 * SEC)
            .await
            .expect("claim")
            .is_empty()
    );

    // Mixed lanes: all interactive first, whatever their age.
    let t2 = t + 1_000 * SEC;
    let old_backfill = put(
        app,
        NewJob::new(org(ORG_A), "rescore", Lane::Backfill),
        t2 - 500 * SEC,
    )
    .await;
    let new_inter = put(
        app,
        NewJob::new(org(ORG_B), "classify", Lane::Interactive),
        t2,
    )
    .await;
    let got = w.claim(ALL, 1, 30_000, t2).await.expect("claim");
    assert_eq!(got[0].id, new_inter.id);
    ack_all(w, &got, t2).await;
    let got = w.claim(ALL, 1, 30_000, t2).await.expect("claim");
    assert_eq!(got[0].id, old_backfill.id);
    ack_all(w, &got, t2).await;

    // Fair share: organization A has five older backfill jobs, B one newer; a claim of two takes one of each.
    let t3 = t2 + 1_000 * SEC;
    for i in 0..5 {
        put(
            app,
            NewJob::new(org(ORG_A), "rescore", Lane::Backfill),
            t3 - (100 - i) * SEC,
        )
        .await;
    }
    let b_job = put(
        app,
        NewJob::new(org(ORG_B), "rescore", Lane::Backfill),
        t3 - 10 * SEC,
    )
    .await;
    let got = w.claim(ALL, 2, 30_000, t3).await.expect("claim");
    let orgs: Vec<OrganizationId> = got.iter().map(|j| j.organization).collect();
    assert_eq!(
        orgs,
        vec![org(ORG_A), org(ORG_B)],
        "one per organization before seconds"
    );
    assert_eq!(got[1].id, b_job.id);
    // Drain and finish everything so the next scenario starts empty.
    let mut rest = got;
    rest.extend(w.claim(ALL, 100, 30_000, t3).await.expect("claim"));
    assert_eq!(rest.len(), 6);
    finish_all(db).await;
}

async fn ack_all(w: &JobQueue, jobs: &[LeasedJob], now: i64) {
    for j in jobs {
        assert!(w.complete(j, now).await.expect("ack"));
    }
}

async fn finish_all(db: &PgPool) {
    db.execute("UPDATE jobs SET status = 'done', lease_owner = NULL, lease_expires_at = NULL, lease_token = NULL
                 WHERE status IN ('ready', 'retry', 'running')")
        .await
        .expect("finish");
}

/// One pending job per key; a running job never absorbs a hint and blocks its key's next job until it ends.
async fn coalescing(db: &PgPool, app: &PgPool, w: &JobQueue) {
    let t = T0 + 20_000 * SEC;
    let first = put(
        app,
        NewJob {
            cursor_hint_enc: Some(hint(0x11)),
            not_before_ms: Some(t + 5 * SEC),
            ..sync_job(ORG_A, ACCT_A, Lane::CatchUp)
        },
        t,
    )
    .await;
    let again = put(
        app,
        NewJob {
            cursor_hint_enc: Some(hint(0x22)),
            ..sync_job(ORG_A, ACCT_A, Lane::Interactive)
        },
        t + SEC,
    )
    .await;
    assert!(again.coalesced);
    assert_eq!(again.id, first.id, "merged into the pending job");
    // Another account, or another type, is its own job.
    let other = put(app, sync_job(ORG_A, ACCT_A2, Lane::CatchUp), t + SEC).await;
    assert!(!other.coalesced);
    let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM jobs WHERE status = 'ready'")
        .fetch_one(db)
        .await
        .expect("count");
    assert_eq!(pending, 2);
    // Higher lane, earlier due time, newer hint.
    let r = sqlx::query("SELECT priority, (extract(epoch FROM next_run_at) * 1000)::bigint, cursor_hint_enc FROM jobs WHERE id = $1::uuid")
        .bind(first.id.to_string())
        .fetch_one(db)
        .await
        .expect("job");
    assert_eq!(r.get::<i16, _>(0), Lane::Interactive.priority());
    assert_eq!(r.get::<i64, _>(1), t + SEC);
    assert_eq!(r.get::<Vec<u8>, _>(2), hint(0x22));

    let held = w
        .claim(&[Lane::Interactive], 10, 30_000, t + 2 * SEC)
        .await
        .expect("claim");
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].id, first.id);
    // A hint while the job runs creates a new pending job (the running one may already be past it) …
    let next = put(
        app,
        NewJob {
            cursor_hint_enc: Some(hint(0x33)),
            ..sync_job(ORG_A, ACCT_A, Lane::Interactive)
        },
        t + 3 * SEC,
    )
    .await;
    assert!(!next.coalesced);
    assert_ne!(next.id, first.id);
    let more = put(app, sync_job(ORG_A, ACCT_A, Lane::Interactive), t + 4 * SEC).await;
    assert_eq!((more.id, more.coalesced), (next.id, true));
    // … which is not claimed while the first runs on its key.
    let got = w
        .claim(&[Lane::Interactive], 10, 30_000, t + 5 * SEC)
        .await
        .expect("claim");
    assert!(got.is_empty(), "{got:?}");
    assert!(w.complete(&held[0], t + 6 * SEC).await.expect("ack"));
    let got = w
        .claim(&[Lane::Interactive], 10, 30_000, t + 7 * SEC)
        .await
        .expect("claim");
    assert_eq!(got.iter().map(|j| j.id).collect::<Vec<_>>(), vec![next.id]);
    assert_eq!(got[0].cursor_hint_enc.as_deref(), Some(&hint(0x33)[..]));

    // A job waiting for its retry keeps its backoff when a hint coalesces into it.
    let failing = JobQueue::new(
        app.clone(),
        "worker-c",
        Backoff {
            base_ms: 60_000,
            cap_ms: 60_000,
            max_retry_after_ms: 3_600_000,
        },
    )
    .expect("queue");
    let out = failing
        .fail(
            &got[0],
            Failure::Retryable {
                code: "provider_unavailable",
                retry_after_ms: Some(600_000),
            },
            t + 8 * SEC,
        )
        .await
        .expect("fail");
    assert_eq!(
        out,
        FailOutcome::Retry {
            at_ms: t + 608 * SEC
        }
    );
    let c = put(app, sync_job(ORG_A, ACCT_A, Lane::Interactive), t + 9 * SEC).await;
    assert_eq!((c.id, c.coalesced), (next.id, true));
    assert_eq!(
        state(db, next.id).await,
        (
            "retry".to_owned(),
            1,
            Some("provider_unavailable".to_owned()),
            t + 608 * SEC
        )
    );
    finish_all(db).await;
}

/// Retry with backoff and Retry-After; dead letters on permanent failure, exhausted attempts and lease expiry.
async fn retry_and_dead_letters(db: &PgPool, app: &PgPool) {
    let t = T0 + 30_000 * SEC;
    let w = JobQueue::new(
        app.clone(),
        "worker-r",
        Backoff {
            base_ms: 10_000,
            cap_ms: 10_000,
            max_retry_after_ms: 3_600_000,
        },
    )
    .expect("queue");
    let e = put(
        app,
        NewJob {
            max_attempts: 3,
            ref_id: Some(uuid(MSG)),
            account: Some(acct(ACCT_A)),
            ..NewJob::new(org(ORG_A), "classify", Lane::Interactive)
        },
        t,
    )
    .await;

    // Attempt 1: retryable, provider asks for 120 s → due exactly then, not before.
    let j = w.claim(ALL, 1, 30_000, t).await.expect("claim").remove(0);
    assert_eq!(
        w.fail(
            &j,
            Failure::Retryable {
                code: "rate_limited",
                retry_after_ms: Some(120_000)
            },
            t + SEC
        )
        .await,
        Ok(FailOutcome::Retry {
            at_ms: t + 121 * SEC
        })
    );
    assert_eq!(
        state(db, e.id).await,
        (
            "retry".to_owned(),
            1,
            Some("rate_limited".to_owned()),
            t + 121 * SEC
        )
    );
    assert!(
        w.claim(ALL, 1, 30_000, t + 120 * SEC)
            .await
            .expect("claim")
            .is_empty()
    );
    // Attempt 2: retryable without Retry-After → backoff in [5 s, 10 s).
    let j = w
        .claim(ALL, 1, 30_000, t + 121 * SEC)
        .await
        .expect("claim")
        .remove(0);
    assert_eq!(j.attempt, 2);
    let FailOutcome::Retry { at_ms } = w
        .fail(
            &j,
            Failure::Retryable {
                code: "provider_timeout",
                retry_after_ms: None,
            },
            t + 122 * SEC,
        )
        .await
        .expect("fail")
    else {
        panic!("expected a retry");
    };
    assert!((t + 127 * SEC..t + 132 * SEC).contains(&at_ms), "{at_ms}");
    // Attempt 3 is the last: a retryable failure now dies.
    let j = w
        .claim(ALL, 1, 30_000, at_ms)
        .await
        .expect("claim")
        .remove(0);
    assert_eq!(j.attempt, 3);
    assert_eq!(
        w.fail(
            &j,
            Failure::Retryable {
                code: "provider_timeout",
                retry_after_ms: None
            },
            at_ms + SEC
        )
        .await,
        Ok(FailOutcome::Dead)
    );
    assert_eq!(state(db, e.id).await.0, "dead");
    assert!(
        w.claim(ALL, 1, 30_000, at_ms + 3_600 * SEC)
            .await
            .expect("claim")
            .is_empty(),
        "dead is final"
    );

    // Permanent failure dies at once; free text as an error code is refused.
    let p = put(
        app,
        NewJob::new(org(ORG_B), "classify", Lane::Interactive),
        t,
    )
    .await;
    let j = w
        .claim(ALL, 1, 30_000, at_ms + 2 * SEC)
        .await
        .expect("claim")
        .remove(0);
    assert_eq!(j.id, p.id);
    assert_eq!(
        w.fail(
            &j,
            Failure::Permanent {
                code: "Mailbox alice@example.com not found"
            },
            at_ms + 3 * SEC
        )
        .await,
        Err(JobError::Invalid)
    );
    assert_eq!(
        w.fail(
            &j,
            Failure::Permanent {
                code: "mime_unparseable"
            },
            at_ms + 3 * SEC
        )
        .await,
        Ok(FailOutcome::Dead)
    );

    // Lease expiry with the attempts used up dies with `lease_expired`.
    let l = put(
        app,
        NewJob {
            max_attempts: 1,
            ..NewJob::new(org(ORG_A), "classify", Lane::CatchUp)
        },
        t,
    )
    .await;
    let j = w
        .claim(ALL, 1, 30_000, at_ms + 4 * SEC)
        .await
        .expect("claim")
        .remove(0);
    assert_eq!(j.id, l.id);
    assert!(
        w.claim(ALL, 1, 30_000, at_ms + 40 * SEC)
            .await
            .expect("claim")
            .is_empty()
    );
    assert_eq!(state(db, l.id).await.0, "dead");

    let letters = dead_letters(db).await;
    assert_eq!(
        letters,
        vec![
            (
                e.id.to_string(),
                ORG_A.to_owned(),
                3,
                "provider_timeout".to_owned()
            ),
            (
                p.id.to_string(),
                ORG_B.to_owned(),
                1,
                "mime_unparseable".to_owned()
            ),
            (
                l.id.to_string(),
                ORG_A.to_owned(),
                1,
                "lease_expired".to_owned()
            ),
        ]
    );
    // Dead letters hold IDs, counts, codes and times only.
    let cols: Vec<(String, String)> = sqlx::query_as(
        "SELECT column_name::text, data_type::text FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'job_dead_letters' ORDER BY ordinal_position",
    )
    .fetch_all(db)
    .await
    .expect("columns");
    let names: Vec<&str> = cols.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(
        names,
        [
            "id",
            "organization_id",
            "job_id",
            "mailbox_account_id",
            "type",
            "ref_id",
            "attempts",
            "error_code",
            "dead_at",
            "created_at"
        ]
    );
    assert!(
        cols.iter().all(|(_, t)| t != "bytea" && t != "jsonb"),
        "{cols:?}"
    );
}

/// Disconnect / downgrade cancels pending and running jobs; the holder can no longer ack.
async fn cancellation(db: &PgPool, app: &PgPool, w: &JobQueue) {
    let t = T0 + 40_000 * SEC;
    let run = put(app, sync_job(ORG_A, ACCT_A2, Lane::Interactive), t).await;
    let held = w.claim(ALL, 1, 30_000, t).await.expect("claim").remove(0);
    assert_eq!(held.id, run.id);
    let pend = put(
        app,
        NewJob {
            account: Some(acct(ACCT_A2)),
            ..NewJob::new(org(ORG_A), "classify", Lane::CatchUp)
        },
        t,
    )
    .await;
    let keep = put(
        app,
        NewJob {
            account: Some(acct(ACCT_A)),
            ..NewJob::new(org(ORG_A), "classify", Lane::CatchUp)
        },
        t,
    )
    .await;

    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(cancel_account(&mut tx, acct(ACCT_A2), t + SEC).await, Ok(2));
    tx.commit().await.expect("commit");
    assert_eq!(state(db, run.id).await.0, "cancelled");
    assert_eq!(state(db, pend.id).await.0, "cancelled");
    assert_eq!(state(db, keep.id).await.0, "ready");
    assert!(
        !w.complete(&held, t + 2 * SEC).await.expect("ack"),
        "cancelled under the worker"
    );
    finish_all(db).await;
}

async fn as_app_count(conn: &mut PgConnection, table: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
        .fetch_one(conn)
        .await
        .expect("count")
}

/// RLS keeps jobs and dead letters inside their organization; only the scheduler functions cross tenants.
async fn tenant_isolation(db: &PgPool, app: &PgPool, w: &JobQueue) {
    let total_a: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM jobs WHERE organization_id = '{ORG_A}'"
    )))
    .fetch_one(db)
    .await
    .expect("count");
    assert!(total_a > 0);

    // Organization B sees only its own jobs and dead letters.
    let mut tx = scoped(app, ORG_B).await;
    let visible_orgs: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT organization_id::text FROM jobs")
            .fetch_all(&mut *tx)
            .await
            .expect("jobs");
    assert_eq!(visible_orgs, vec![ORG_B.to_owned()]);
    let letters: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT organization_id::text FROM job_dead_letters")
            .fetch_all(&mut *tx)
            .await
            .expect("dead letters");
    assert_eq!(letters, vec![ORG_B.to_owned()]);
    // … cannot enqueue for organization A, nor for A's account under its own organization …
    assert_eq!(
        enqueue(
            &mut tx,
            &NewJob::new(org(ORG_A), "classify", Lane::Interactive),
            T0
        )
        .await,
        Err(JobError::PermissionDenied)
    );
    drop(tx);
    let mut tx = scoped(app, ORG_B).await;
    assert_eq!(
        enqueue(
            &mut tx,
            &NewJob {
                account: Some(acct(ACCT_A)),
                ..NewJob::new(org(ORG_B), "classify", Lane::Interactive)
            },
            T0
        )
        .await,
        Err(JobError::UnknownAccount)
    );
    drop(tx);
    // … cannot cancel A's jobs …
    let a_job = put(
        app,
        NewJob {
            account: Some(acct(ACCT_A)),
            ..NewJob::new(org(ORG_A), "classify", Lane::Backfill)
        },
        T0,
    )
    .await;
    let mut tx = scoped(app, ORG_B).await;
    assert_eq!(cancel_account(&mut tx, acct(ACCT_A), T0).await, Ok(0));
    // … cannot write a dead letter directly (only the scheduler functions do), nor change a job's lease by hand.
    let forged = sqlx::query(
        "INSERT INTO job_dead_letters (id, organization_id, job_id, type, attempts, error_code, dead_at)
         VALUES (gen_random_uuid(), $1::uuid, gen_random_uuid(), 'classify', 1, 'x', now())",
    )
    .bind(ORG_B)
    .execute(&mut *tx)
    .await;
    assert!(
        matches!(forged, Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("42501"))
    );
    drop(tx);
    assert_eq!(state(db, a_job.id).await.0, "ready");

    // Without a tenant scope the application sees nothing.
    let mut conn = app.acquire().await.expect("conn");
    assert_eq!(as_app_count(&mut conn, "jobs").await, 0);
    assert_eq!(as_app_count(&mut conn, "job_dead_letters").await, 0);
    drop(conn);

    // The application login role is not a member of the scheduler role and cannot assume it.
    let mut tx = app.begin().await.expect("begin");
    let assume = tx
        .execute(AssertSqlSafe(format!(
            "SET LOCAL ROLE {}",
            storage::JOB_SCHEDULER_ROLE
        )))
        .await;
    assert!(
        assume.is_err(),
        "the application assumed the scheduler role"
    );
    drop(tx);

    // The scheduler functions do cross tenants: a worker leases A's job from an unscoped connection.
    let got = w
        .claim(&[Lane::Backfill], 10, 30_000, T0 + 50_000 * SEC)
        .await
        .expect("claim");
    assert_eq!(
        got.iter()
            .map(|j| (j.id, j.organization))
            .collect::<Vec<_>>(),
        vec![(a_job.id, org(ORG_A))]
    );
    assert!(w.complete(&got[0], T0 + 50_001 * SEC).await.expect("ack"));
}
