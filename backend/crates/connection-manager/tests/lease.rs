// SPDX-License-Identifier: AGPL-3.0-only
//! Two-worker lease test (P8.03; ADR-0007, I-09; `.claude/rules/credentials.md`).
//!
//! Expected behaviour comes from ADR-0007 ("workers own account leases with fencing epochs so two workers never
//! drive the same mailbox") and the credentials rule, not from the implementation's output:
//!
//! * a free account goes to exactly one worker; the other worker gets nothing while the lease is live;
//! * a renewed lease stays with its holder; an expired one is taken over with a higher epoch, after which the
//!   old holder's renew, fence and cursor write are refused;
//! * a fenced write blocks a takeover until its transaction ends (no interleaving);
//! * two workers claiming concurrently never get the same account;
//! * disabled / re-auth accounts are never leased, a disconnected account's lease disappears;
//! * leases stay inside their organization (RLS + explicit check): another tenant's transaction cannot fence or
//!   see them, and the application role cannot write a lease outside the scheduler functions.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeSet;

use connection_manager::lease::{self, AccountLease, LeaseError, LeaseManager};
use domain::id::{MailboxAccountId, OrganizationId};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A1: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_A_OFF: &str = "01900000-0000-7000-8000-0000000000a3";
const ACCT_A_REAUTH: &str = "01900000-0000-7000-8000-0000000000a4";
const ACCT_B1: &str = "01900000-0000-7000-8000-0000000000b1";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const SEC: i64 = 1_000;
const LEASE_MS: u64 = 60_000;

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

/// A field-encrypted cursor (format byte 0x01, ≥ 45 bytes).
fn cursor(fill: u8) -> Vec<u8> {
    let mut v = vec![0x01];
    v.extend(std::iter::repeat_n(fill, 48));
    v
}

fn account_row(o: &str, a: &str, n: usize, state: &str) -> String {
    format!(
        "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
             external_identity_hash, identity_key_version, email_enc, connection_state)
         VALUES ('{a}', '{o}', 'personal', 'gmail', 'imap', decode(lpad(to_hex({n}), 64, '0'), 'hex'), 1,
                 decode('01' || repeat('ab', 48), 'hex'), '{state}');"
    )
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for o in [ORG_A, ORG_B] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
        );
    }
    sql += &account_row(ORG_A, ACCT_A1, 1, "connected");
    sql += &account_row(ORG_A, ACCT_A2, 2, "pending");
    sql += &account_row(ORG_A, ACCT_A_OFF, 3, "disabled");
    sql += &account_row(ORG_A, ACCT_A_REAUTH, 4, "auth_required");
    sql += &account_row(ORG_B, ACCT_B1, 5, "degraded");
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

/// A pool in the production shape: a NOINHERIT login role that is a member of the application role only and acts
/// as it. One per worker, as separate processes would have.
async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(4)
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

fn accounts(leases: &[AccountLease]) -> BTreeSet<String> {
    leases.iter().map(|l| l.account.to_string()).collect()
}

fn find(leases: &[AccountLease], a: &str) -> AccountLease {
    leases
        .iter()
        .find(|l| l.account == acct(a))
        .cloned()
        .unwrap_or_else(|| panic!("no lease for {a} in {leases:?}"))
}

/// `(lease_epoch, cursor fill byte)` of the sync state of `a` / `scope`, read as the database owner.
async fn sync_state(db: &PgPool, a: &str, scope: &str) -> Option<(i64, u8)> {
    sqlx::query(
        "SELECT lease_epoch, get_byte(cursor_enc, 1) FROM sync_states
          WHERE mailbox_account_id = $1::uuid AND folder_scope = $2",
    )
    .bind(a)
    .bind(scope)
    .fetch_optional(db)
    .await
    .expect("sync state")
    .map(|r| (r.get(0), r.get::<i32, _>(1) as u8))
}

fn set(items: &[&str]) -> BTreeSet<String> {
    items.iter().map(|s| s.to_string()).collect()
}

#[tokio::test]
async fn two_workers_never_drive_one_mailbox() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool_1 = app_pool(&db).await;
    let pool_2 = app_pool(&db).await;
    let w1 = LeaseManager::new(pool_1.clone(), "worker-1").expect("w1");
    let w2 = LeaseManager::new(pool_2.clone(), "worker-2").expect("w2");

    // Bounds and codes are checked before any SQL runs.
    assert_eq!(
        LeaseManager::new(pool_1.clone(), "Worker 1").err(),
        Some(LeaseError::Invalid)
    );
    assert_eq!(w1.claim(0, LEASE_MS, T0).await, Err(LeaseError::Invalid));
    assert_eq!(w1.claim(10, 0, T0).await, Err(LeaseError::Invalid));
    assert_eq!(
        w1.claim(10, 2 * 3_600_000, T0).await,
        Err(LeaseError::Invalid)
    );

    // 1. Free connectable accounts go to the first worker at epoch 1; disabled and re-auth accounts never do.
    let held_1 = w1.claim(10, LEASE_MS, T0).await.expect("claim");
    assert_eq!(accounts(&held_1), set(&[ACCT_A1, ACCT_A2, ACCT_B1]));
    for l in &held_1 {
        assert_eq!(l.epoch, 1, "{l:?}");
        assert_eq!(l.expires_at_ms, T0 + 60 * SEC);
    }
    assert_eq!(find(&held_1, ACCT_B1).organization, org(ORG_B));
    // 2. The second worker gets nothing while the leases are live.
    assert_eq!(w2.claim(10, LEASE_MS, T0 + SEC).await, Ok(vec![]));

    // P20.07a: accounts the caller still drives are left out even when their lease expired; owner, epoch and expiry stay.
    let driven: Vec<MailboxAccountId> = held_1.iter().map(|l| l.account).collect();
    let mut probe = db.begin().await.expect("begin");
    let before: Vec<(String, i64)> = sqlx::query_as(
        "SELECT mailbox_account_id::text, lease_epoch FROM connection_leases ORDER BY 1",
    )
    .fetch_all(&mut *probe)
    .await
    .expect("leases");
    assert_eq!(
        w1.claim_except(10, LEASE_MS, T0 + 61 * SEC, &driven).await,
        Ok(vec![])
    );
    let after: Vec<(String, i64)> = sqlx::query_as(
        "SELECT mailbox_account_id::text, lease_epoch FROM connection_leases ORDER BY 1",
    )
    .fetch_all(&mut *probe)
    .await
    .expect("leases");
    assert_eq!(after, before);
    drop(probe);

    // 3. The holder renews A1; A2 and B1 are left to expire (a stalled worker).
    let mut a1 = find(&held_1, ACCT_A1);
    w1.renew(&mut a1, LEASE_MS, T0 + 30 * SEC)
        .await
        .expect("renew");
    assert_eq!(a1.expires_at_ms, T0 + 90 * SEC);
    assert_eq!(w2.claim(10, LEASE_MS, T0 + 59 * SEC).await, Ok(vec![]));

    // 4. After expiry the second worker takes A2 and B1 over at epoch 2; the renewed A1 stays with worker 1.
    let held_2 = w2.claim(10, LEASE_MS, T0 + 61 * SEC).await.expect("claim");
    assert_eq!(accounts(&held_2), set(&[ACCT_A2, ACCT_B1]));
    assert!(held_2.iter().all(|l| l.epoch == 2), "{held_2:?}");

    // 5. The old holder is fenced off: renew, fence and cursor write are refused; the new holder writes.
    let mut stale_a2 = find(&held_1, ACCT_A2);
    let new_a2 = find(&held_2, ACCT_A2);
    assert_eq!(
        w1.renew(&mut stale_a2, LEASE_MS, T0 + 62 * SEC).await,
        Err(LeaseError::Lost)
    );
    let mut tx = scoped(&pool_1, ORG_A).await;
    assert_eq!(
        lease::advance_cursor(
            &mut tx,
            "worker-1",
            &stale_a2,
            "INBOX",
            &cursor(0x11),
            T0 + 62 * SEC
        )
        .await,
        Err(LeaseError::Lost)
    );
    drop(tx);
    let mut tx = scoped(&pool_2, ORG_A).await;
    lease::advance_cursor(
        &mut tx,
        "worker-2",
        &new_a2,
        "INBOX",
        &cursor(0x22),
        T0 + 62 * SEC,
    )
    .await
    .expect("new holder writes");
    tx.commit().await.expect("commit");
    assert_eq!(sync_state(&db, ACCT_A2, "INBOX").await, Some((2, 0x22)));
    // Presenting another worker's code with the right epoch does not pass the fence either.
    let mut tx = scoped(&pool_1, ORG_A).await;
    assert_eq!(
        lease::fence(&mut tx, "worker-1", &new_a2, T0 + 62 * SEC).await,
        Err(LeaseError::Lost)
    );
    drop(tx);

    // 6. A released lease is taken at once with the next epoch; the cursor epoch moves forward with it, and the
    //    previous holder (epoch 2) can no longer write.
    assert_eq!(w2.release(&new_a2).await, Ok(true));
    assert_eq!(w2.release(&new_a2).await, Ok(false), "already released");
    let again = w1.claim(10, LEASE_MS, T0 + 63 * SEC).await.expect("claim");
    assert_eq!(accounts(&again), set(&[ACCT_A2]));
    let a2_e3 = find(&again, ACCT_A2);
    assert_eq!(a2_e3.epoch, 3);
    let mut tx = scoped(&pool_2, ORG_A).await;
    assert_eq!(
        lease::advance_cursor(
            &mut tx,
            "worker-2",
            &new_a2,
            "INBOX",
            &cursor(0x23),
            T0 + 63 * SEC
        )
        .await,
        Err(LeaseError::Lost)
    );
    drop(tx);
    let mut tx = scoped(&pool_1, ORG_A).await;
    lease::advance_cursor(
        &mut tx,
        "worker-1",
        &a2_e3,
        "INBOX",
        &cursor(0x33),
        T0 + 64 * SEC,
    )
    .await
    .expect("epoch 3 writes");
    tx.commit().await.expect("commit");
    assert_eq!(sync_state(&db, ACCT_A2, "INBOX").await, Some((3, 0x33)));

    // 7. Tenancy: B1's lease cannot be fenced from organization A's transaction, A's transaction sees only A's
    //    leases, and the application role cannot write a lease outside the scheduler functions.
    let b1 = find(&held_2, ACCT_B1);
    let mut tx = scoped(&pool_2, ORG_A).await;
    assert_eq!(
        lease::fence(&mut tx, "worker-2", &b1, T0 + 62 * SEC).await,
        Err(LeaseError::Lost)
    );
    let visible: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT organization_id::text FROM connection_leases")
            .fetch_all(&mut *tx)
            .await
            .expect("select");
    assert_eq!(visible, vec![ORG_A.to_owned()]);
    drop(tx);
    let mut tx = scoped(&pool_2, ORG_B).await;
    lease::fence(&mut tx, "worker-2", &b1, T0 + 62 * SEC)
        .await
        .expect("own tenant fences");
    drop(tx);
    let unscoped: i64 = sqlx::query_scalar("SELECT count(*) FROM connection_leases")
        .fetch_one(&pool_1)
        .await
        .expect("count");
    assert_eq!(unscoped, 0, "no tenant scope → no rows");
    for sql in [
        format!(
            "UPDATE connection_leases SET lease_owner = 'worker-1', lease_epoch = 99
              WHERE mailbox_account_id = '{ACCT_A1}'"
        ),
        format!(
            "INSERT INTO connection_leases (id, organization_id, mailbox_account_id)
             VALUES (uuidv7(), '{ORG_A}', '{ACCT_A_OFF}')"
        ),
        format!("DELETE FROM connection_leases WHERE mailbox_account_id = '{ACCT_A1}'"),
    ] {
        let mut tx = scoped(&pool_1, ORG_A).await;
        let e = tx
            .execute(AssertSqlSafe(sql.clone()))
            .await
            .expect_err(&sql);
        let code = match &e {
            sqlx::Error::Database(d) => d.code().map(|c| c.into_owned()),
            _ => None,
        };
        assert_eq!(code.as_deref(), Some("42501"), "{sql}: {e}");
    }
    let mut tx = pool_1.begin().await.expect("begin");
    assert!(
        tx.execute("SET LOCAL ROLE towhom_connection_scheduler")
            .await
            .is_err(),
        "the application assumed the scheduler role"
    );
    drop(tx);

    // 8. A fenced write holds off a takeover until its transaction ends, even past the lease's expiry.
    let mut fenced = scoped(&pool_1, ORG_A).await;
    lease::fence(&mut fenced, "worker-1", &a2_e3, T0 + 100 * SEC)
        .await
        .expect("fence while live");
    let during = w2.claim(10, LEASE_MS, T0 + 200 * SEC).await.expect("claim");
    assert!(
        !accounts(&during).contains(ACCT_A2),
        "taken over during a fenced write: {during:?}"
    );
    fenced.commit().await.expect("commit");
    let after = w2.claim(10, LEASE_MS, T0 + 201 * SEC).await.expect("claim");
    assert_eq!(find(&after, ACCT_A2).epoch, 4);

    // 9. Disabled accounts are not taken over after expiry; a disconnected account's lease is gone.
    db.execute(AssertSqlSafe(format!(
        "UPDATE mailbox_accounts SET connection_state = 'disabled', disabled_at = now() WHERE id = '{ACCT_A1}';
         DELETE FROM mailbox_accounts WHERE id = '{ACCT_B1}';"
    )))
    .await
    .expect("disable + disconnect");
    let later = w2
        .claim(10, LEASE_MS, T0 + 1_000 * SEC)
        .await
        .expect("claim");
    assert_eq!(accounts(&later), set(&[ACCT_A2]));
    assert_eq!(w2.release(&b1).await, Ok(false));
    let b1_rows: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM connection_leases WHERE mailbox_account_id = '{ACCT_B1}'"
    )))
    .fetch_one(&db)
    .await
    .expect("count");
    assert_eq!(b1_rows, 0);

    // 10. Two workers racing over many free accounts: every account goes to exactly one of them.
    let mut many = String::new();
    let mut expected = BTreeSet::new();
    for n in 0..60 {
        let o = if n % 2 == 0 { ORG_A } else { ORG_B };
        let a = format!("01900000-0000-7000-8000-0000000c{n:04x}");
        many += &account_row(o, &a, 100 + n, "connected");
        expected.insert(a);
    }
    db.execute(AssertSqlSafe(many)).await.expect("accounts");
    let t = T0 + 2_000 * SEC;
    let (mut got_1, mut got_2) = (Vec::new(), Vec::new());
    for round in 0..8 {
        let (r1, r2) = tokio::join!(
            w1.claim(5, LEASE_MS, t + round),
            w2.claim(5, LEASE_MS, t + round)
        );
        got_1.extend(r1.expect("claim 1"));
        got_2.extend(r2.expect("claim 2"));
    }
    let (s1, s2) = (accounts(&got_1), accounts(&got_2));
    assert_eq!(s1.len(), got_1.len(), "worker 1 got an account twice");
    assert_eq!(s2.len(), got_2.len(), "worker 2 got an account twice");
    assert!(
        s1.is_disjoint(&s2),
        "both workers drive {:?}",
        s1.intersection(&s2).collect::<Vec<_>>()
    );
    let union: BTreeSet<String> = s1.union(&s2).cloned().collect();
    assert!(
        union.is_superset(&expected),
        "missing {:?}",
        expected.difference(&union).collect::<Vec<_>>()
    );
    assert!(
        !s1.is_empty() && !s2.is_empty(),
        "both workers took a share"
    );
    // Fair share: both organizations' accounts are among the claimed ones.
    let fair: Vec<String> = got_1
        .iter()
        .chain(&got_2)
        .filter(|l| expected.contains(&l.account.to_string()))
        .map(|l| l.organization.to_string())
        .collect();
    assert!(fair.contains(&ORG_A.to_owned()) && fair.contains(&ORG_B.to_owned()));
}
