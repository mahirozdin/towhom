// SPDX-License-Identifier: AGPL-3.0-only
//! P15.02 acceptance: the append-only credit ledger against PostgreSQL. Expected behaviour comes from ADR-0012,
//! docs/product/commercial-model.md#credit-ledger, .claude/rules/billing.md and TODO P15 ("no double charge, no
//! stuck reservation"), not from the implementation's output:
//!
//! * integer units; reserve → settle the actual usage (never more than the hold) and release the rest; the net
//!   effect of a settled reservation is exactly the charge;
//! * hard cap: a reservation above the available balance is refused and the balance never goes below zero;
//! * every row has a unique reference: a reused reservation key is a duplicate, a replayed credit is a no-op,
//!   settling twice answers the first settlement and writes nothing;
//! * concurrent reservations of one organization can never together exceed its balance; concurrent retries of one
//!   key reserve once; concurrent settlements capture once;
//! * a reservation never settled is released whole after the stale age, and a late settlement does not charge;
//! * rows are tenant-bound (RLS) and append-only;
//! * a random sequence of operations keeps the ledger equal to a simple model (property test).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;

use billing::ledger::{
    self, Balance, CreditKind, LedgerError, MAX_REFERENCE_BYTES, STALE_RESERVATION_MS, Settlement,
};
use domain::id::{OrganizationId, Uuid};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000150a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000150b0";
const ORG_C: &str = "01900000-0000-7000-8000-0000000150c0";
const ORG_D: &str = "01900000-0000-7000-8000-0000000150d0";
/// 2026-12-12T08:00:00Z.
const T0: u64 = 1_797_062_400_000;

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn event(n: u128) -> Uuid {
    Uuid::v7(T0, n)
}

async fn setup() -> (TestServer, PgPool, PgPool) {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    for o in [ORG_A, ORG_B, ORG_C, ORG_D] {
        db.execute(AssertSqlSafe(format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu')"
        )))
        .await
        .expect("org");
    }
    let login = harness::login_pool(&db, APP_ROLE).await.expect("login");
    let app = PgPoolOptions::new()
        .max_connections(12)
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
    (server, db, app)
}

/// A transaction bound to `organization` (the shape of `tenancy::scoped`).
async fn scoped(pool: &PgPool, organization: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(organization)
        .execute(&mut *tx)
        .await
        .expect("scope");
    tx
}

async fn credit(app: &PgPool, o: &str, reference: &str, units: u64) -> Result<bool, LedgerError> {
    let mut tx = scoped(app, o).await;
    let r = ledger::credit(
        &mut tx,
        org(o),
        CreditKind::Grant,
        reference,
        event(1),
        units,
        T0,
    )
    .await;
    tx.commit().await.expect("commit");
    r
}

async fn reserve(
    app: &PgPool,
    o: &str,
    key: &str,
    units: u64,
    now: u64,
) -> Result<ledger::Reservation, LedgerError> {
    let mut tx = scoped(app, o).await;
    let r = ledger::reserve(&mut tx, org(o), key, units, now).await;
    tx.commit().await.expect("commit");
    r
}

async fn settle(
    app: &PgPool,
    o: &str,
    id: Uuid,
    used: u64,
    now: u64,
) -> Result<Settlement, LedgerError> {
    let mut tx = scoped(app, o).await;
    let r = ledger::settle(&mut tx, org(o), id, used, now).await;
    tx.commit().await.expect("commit");
    r
}

async fn sweep(app: &PgPool, o: &str, now: u64) -> u64 {
    let mut tx = scoped(app, o).await;
    let n = ledger::release_stale(&mut tx, org(o), now)
        .await
        .expect("sweep");
    tx.commit().await.expect("commit");
    n
}

async fn balance(app: &PgPool, o: &str) -> Balance {
    let mut tx = scoped(app, o).await;
    let b = ledger::balance(&mut tx, org(o)).await.expect("balance");
    tx.commit().await.expect("commit");
    b
}

async fn count(db: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
        .fetch_one(db)
        .await
        .expect("count")
}

fn b(available: u64, reserved: u64) -> Balance {
    Balance {
        available,
        reserved,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn credit_ledger_against_postgres() {
    let (_server, db, app) = setup().await;
    reserve_settle_release_and_hard_cap(&db, &app).await;
    stale_reservations_are_released(&db, &app).await;
    tenant_bound_and_append_only(&db, &app).await;
    concurrent_reservations_never_overdraw(&db, &app).await;
    random_operations_match_the_model(&app).await;
}

async fn reserve_settle_release_and_hard_cap(db: &PgPool, app: &PgPool) {
    // Nothing invented: an organization without credits has none.
    assert_eq!(balance(app, ORG_A).await, b(0, 0));
    assert_eq!(
        reserve(app, ORG_A, "k-0", 1, T0).await,
        Err(LedgerError::Insufficient)
    );

    assert_eq!(credit(app, ORG_A, "plan-2026-12", 100).await, Ok(true));
    // A replayed billing event changes nothing.
    assert_eq!(credit(app, ORG_A, "plan-2026-12", 100).await, Ok(false));
    assert_eq!(balance(app, ORG_A).await, b(100, 0));

    let r = reserve(app, ORG_A, "k-1", 30, T0).await.expect("reserve");
    assert_eq!(
        (r.units, r.key.as_str(), r.organization),
        (30, "k-1", org(ORG_A))
    );
    assert_eq!(balance(app, ORG_A).await, b(70, 30));
    // The same key again (a retried request) never reserves twice, also after settlement.
    assert_eq!(
        reserve(app, ORG_A, "k-1", 30, T0).await,
        Err(LedgerError::Duplicate)
    );

    let s = settle(app, ORG_A, r.id, 12, T0 + 1).await.expect("settle");
    assert_eq!(
        s,
        Settlement {
            captured: 12,
            released: 18
        }
    );
    assert_eq!(balance(app, ORG_A).await, b(88, 0));
    // Settling again answers the first settlement and writes nothing.
    let rows = count(db, "SELECT count(*) FROM credit_ledger").await;
    assert_eq!(
        settle(app, ORG_A, r.id, 30, T0 + 2).await,
        Ok(Settlement {
            captured: 12,
            released: 18
        })
    );
    assert_eq!(count(db, "SELECT count(*) FROM credit_ledger").await, rows);
    assert_eq!(
        reserve(app, ORG_A, "k-1", 1, T0).await,
        Err(LedgerError::Duplicate)
    );

    // Hard cap: never more than the available balance; usage above the hold is charged at the hold.
    assert_eq!(
        reserve(app, ORG_A, "k-2", 89, T0).await,
        Err(LedgerError::Insufficient)
    );
    let r2 = reserve(app, ORG_A, "k-2", 88, T0).await.expect("all of it");
    assert_eq!(balance(app, ORG_A).await, b(0, 88));
    assert_eq!(
        reserve(app, ORG_A, "k-3", 1, T0).await,
        Err(LedgerError::Insufficient)
    );
    assert_eq!(
        settle(app, ORG_A, r2.id, 1_000_000, T0).await,
        Ok(Settlement {
            captured: 88,
            released: 0
        })
    );
    assert_eq!(balance(app, ORG_A).await, b(0, 0));
    // A zero hold (a managed model priced at zero) is allowed with no balance.
    let z = reserve(app, ORG_A, "k-zero", 0, T0).await.expect("zero");
    assert_eq!(
        settle(app, ORG_A, z.id, 5, T0).await,
        Ok(Settlement {
            captured: 0,
            released: 0
        })
    );

    // Every row has a unique reference; the net of each settled reservation is exactly its charge.
    assert_eq!(
        count(
            db,
            &format!(
                "SELECT count(*) - count(DISTINCT idempotency_ref) FROM credit_ledger WHERE organization_id = '{ORG_A}'"
            )
        )
        .await,
        0
    );
    assert_eq!(
        count(
            db,
            &format!(
                "SELECT COALESCE(SUM(amount_units), 0)::bigint FROM credit_ledger
                  WHERE organization_id = '{ORG_A}' AND reservation_id = '{}'",
                r.id
            )
        )
        .await,
        -12
    );
    assert_eq!(
        count(
            db,
            &format!(
                "SELECT count(*) FROM credit_ledger WHERE reservation_id = '{}' AND type IN ('capture', 'release')",
                r.id
            )
        )
        .await,
        2
    );

    // Malformed input is refused before anything is written.
    let long = "k".repeat(MAX_REFERENCE_BYTES + 1);
    assert_eq!(
        credit(app, ORG_A, "zero", 0).await,
        Err(LedgerError::Invalid)
    );
    assert_eq!(credit(app, ORG_A, "", 5).await, Err(LedgerError::Invalid));
    assert_eq!(
        reserve(app, ORG_A, "", 1, T0).await,
        Err(LedgerError::Invalid)
    );
    assert_eq!(
        reserve(app, ORG_A, &long, 1, T0).await,
        Err(LedgerError::Invalid)
    );
    assert_eq!(
        reserve(app, ORG_A, "a\nb", 1, T0).await,
        Err(LedgerError::Invalid)
    );
    assert_eq!(
        reserve(app, ORG_A, "huge", u64::MAX, T0).await,
        Err(LedgerError::Invalid)
    );
    assert_eq!(
        settle(app, ORG_A, event(99), 1, T0).await,
        Err(LedgerError::UnknownReservation)
    );
    // A credit is booked by kind: a purchase reference does not collide with a grant reference.
    let mut tx = scoped(app, ORG_A).await;
    assert_eq!(
        ledger::credit(
            &mut tx,
            org(ORG_A),
            CreditKind::Purchase,
            "plan-2026-12",
            event(2),
            7,
            T0
        )
        .await,
        Ok(true)
    );
    tx.commit().await.expect("commit");
    assert_eq!(balance(app, ORG_A).await, b(7, 0));
}

async fn stale_reservations_are_released(db: &PgPool, app: &PgPool) {
    credit(app, ORG_B, "plan", 50).await.expect("credit");
    let r = reserve(app, ORG_B, "s-1", 30, T0).await.expect("reserve");
    let live = reserve(app, ORG_B, "s-2", 5, T0 + STALE_RESERVATION_MS)
        .await
        .expect("reserve");
    assert_eq!(balance(app, ORG_B).await, b(15, 35));
    // Not yet stale: a live attempt is never swept.
    assert_eq!(sweep(app, ORG_B, T0 + STALE_RESERVATION_MS - 1).await, 0);
    assert_eq!(balance(app, ORG_B).await, b(15, 35));
    // Past the stale age: released whole, nothing charged; the younger hold stays.
    assert_eq!(sweep(app, ORG_B, T0 + STALE_RESERVATION_MS + 1).await, 1);
    assert_eq!(balance(app, ORG_B).await, b(45, 5));
    assert_eq!(sweep(app, ORG_B, T0 + STALE_RESERVATION_MS + 2).await, 0);
    // A late settlement answers the release: no charge after the fact, no second release.
    assert_eq!(
        settle(app, ORG_B, r.id, 20, T0 + STALE_RESERVATION_MS + 3).await,
        Ok(Settlement {
            captured: 0,
            released: 30
        })
    );
    assert_eq!(balance(app, ORG_B).await, b(45, 5));
    assert_eq!(
        settle(app, ORG_B, live.id, 4, T0 + STALE_RESERVATION_MS + 4).await,
        Ok(Settlement {
            captured: 4,
            released: 1
        })
    );
    assert_eq!(balance(app, ORG_B).await, b(46, 0));
    assert_eq!(
        count(
            db,
            &format!("SELECT COALESCE(SUM(amount_units), 0)::bigint FROM credit_ledger WHERE organization_id = '{ORG_B}'")
        )
        .await,
        46
    );
}

async fn tenant_bound_and_append_only(db: &PgPool, app: &PgPool) {
    // From B's scope, A's ledger is invisible and unwritable.
    let mut tx = scoped(app, ORG_B).await;
    assert_eq!(ledger::balance(&mut tx, org(ORG_A)).await, Ok(b(0, 0)));
    assert_eq!(
        ledger::reserve(&mut tx, org(ORG_A), "x-1", 0, T0).await,
        Err(LedgerError::PermissionDenied)
    );
    drop(tx);
    let mut tx = scoped(app, ORG_B).await;
    assert_eq!(
        ledger::credit(
            &mut tx,
            org(ORG_A),
            CreditKind::Grant,
            "steal",
            event(3),
            5,
            T0
        )
        .await,
        Err(LedgerError::PermissionDenied)
    );
    drop(tx);
    // Without a tenant scope nothing is readable or writable (fail closed).
    let mut tx = app.begin().await.expect("begin");
    assert_eq!(ledger::balance(&mut tx, org(ORG_A)).await, Ok(b(0, 0)));
    drop(tx);
    assert_eq!(balance(app, ORG_A).await, b(7, 0));

    // Append-only: the application can neither change nor delete a row; even the owner's UPDATE is refused.
    let mut tx = scoped(app, ORG_A).await;
    let e = sqlx::query("UPDATE credit_ledger SET amount_units = 1000000")
        .execute(&mut *tx)
        .await
        .expect_err("update");
    assert!(e.as_database_error().is_some(), "{e}");
    drop(tx);
    let mut tx = scoped(app, ORG_A).await;
    sqlx::query("DELETE FROM credit_ledger")
        .execute(&mut *tx)
        .await
        .expect_err("delete");
    drop(tx);
    sqlx::query("UPDATE credit_ledger SET amount_units = 1000000")
        .execute(db)
        .await
        .expect_err("owner update");
    assert_eq!(balance(app, ORG_A).await, b(7, 0));
}

async fn concurrent_reservations_never_overdraw(db: &PgPool, app: &PgPool) {
    credit(app, ORG_C, "plan", 100).await.expect("credit");

    // 25 different requests of 10 units against 100: exactly 10 succeed, whatever the interleaving.
    let app = Arc::new(app.clone());
    let mut tasks = Vec::new();
    for i in 0..25 {
        let app = app.clone();
        tasks.push(tokio::spawn(async move {
            reserve(&app, ORG_C, &format!("c-{i}"), 10, T0).await
        }));
    }
    let mut ok = Vec::new();
    for t in tasks {
        match t.await.expect("task") {
            Ok(r) => ok.push(r),
            Err(e) => assert_eq!(e, LedgerError::Insufficient),
        }
    }
    assert_eq!(ok.len(), 10);
    assert_eq!(balance(&app, ORG_C).await, b(0, 100));

    // Concurrent settlements of one reservation capture once and all answer the same.
    let target = ok[0].id;
    let mut tasks = Vec::new();
    for used in 0..8u64 {
        let app = app.clone();
        tasks.push(tokio::spawn(async move {
            settle(&app, ORG_C, target, used + 1, T0).await
        }));
    }
    let mut results = Vec::new();
    for t in tasks {
        results.push(t.await.expect("task").expect("settle"));
    }
    assert!(results.windows(2).all(|w| w[0] == w[1]), "{results:?}");
    assert_eq!(results[0].captured + results[0].released, 10);
    assert_eq!(
        count(
            db,
            &format!("SELECT count(*) FROM credit_ledger WHERE reservation_id = '{target}' AND type = 'capture'")
        )
        .await,
        1
    );
    for r in &ok[1..] {
        settle(&app, ORG_C, r.id, 10, T0).await.expect("settle");
    }
    assert_eq!(balance(&app, ORG_C).await, b(10 - results[0].captured, 0));

    // Concurrent retries of one key reserve once; concurrent replays of one credit apply once.
    credit(&app, ORG_D, "plan", 1000).await.expect("credit");
    let mut tasks = Vec::new();
    for _ in 0..10 {
        let app = app.clone();
        tasks.push(tokio::spawn(async move {
            (
                reserve(&app, ORG_D, "same-key", 10, T0).await,
                credit(&app, ORG_D, "top-up-1", 5).await,
            )
        }));
    }
    let (mut reserved, mut duplicates, mut applied) = (0, 0, 0);
    for t in tasks {
        let (r, c) = t.await.expect("task");
        match r {
            Ok(_) => reserved += 1,
            Err(LedgerError::Duplicate) => duplicates += 1,
            Err(e) => panic!("{e}"),
        }
        if c.expect("credit") {
            applied += 1;
        }
    }
    assert_eq!((reserved, duplicates, applied), (1, 9, 1));
    assert_eq!(balance(&app, ORG_D).await, b(995, 10));
}

/// A small deterministic PRNG (SplitMix64) so the property test needs no extra crate and replays exactly.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// The model: credits in, holds of open reservations, charges. available = credits − charges − holds ≥ 0.
async fn random_operations_match_the_model(app: &PgPool) {
    let pool = app;
    let o = ORG_D;
    let start = balance(pool, o).await;
    let mut credits = start.available + start.reserved;
    let mut charged = 0u64;
    let mut open: Vec<(Uuid, u64)> = Vec::new();
    let mut settled: Vec<(Uuid, Settlement)> = Vec::new();
    let mut key = 0u32;
    let mut rng = Rng(0x7015_0002);
    // The existing hold counts as an open reservation of unknown ID; release it through the stale sweep.
    assert_eq!(sweep(pool, o, T0 + STALE_RESERVATION_MS + 1).await, 1);
    let now = T0 + STALE_RESERVATION_MS + 10;
    for step in 0..250 {
        match rng.below(10) {
            0 | 1 => {
                let units = 1 + rng.below(50);
                key += 1;
                assert_eq!(credit(pool, o, &format!("p-{key}"), units).await, Ok(true));
                credits += units;
            }
            2..=5 => {
                let units = rng.below(120);
                key += 1;
                let held: u64 = open.iter().map(|(_, u)| u).sum();
                let available = credits - charged - held;
                let r = reserve(pool, o, &format!("r-{key}"), units, now).await;
                if units <= available {
                    open.push((r.expect("covered").id, units));
                } else {
                    assert_eq!(r, Err(LedgerError::Insufficient), "step {step}");
                }
            }
            6..=8 if !open.is_empty() => {
                let i = rng.below(open.len() as u64) as usize;
                let (id, units) = open.swap_remove(i);
                let used = rng.below(units * 2 + 1);
                let s = settle(pool, o, id, used, now).await.expect("settle");
                let want = Settlement {
                    captured: used.min(units),
                    released: units - used.min(units),
                };
                assert_eq!(s, want, "step {step}");
                charged += want.captured;
                settled.push((id, want));
            }
            _ if !settled.is_empty() => {
                // Replaying a settlement never charges again.
                let (id, want) = settled[rng.below(settled.len() as u64) as usize];
                assert_eq!(
                    settle(pool, o, id, 1_000_000, now).await,
                    Ok(want),
                    "step {step}"
                );
            }
            _ => {}
        }
        let held: u64 = open.iter().map(|(_, u)| u).sum();
        assert_eq!(
            balance(pool, o).await,
            b(credits - charged - held, held),
            "step {step}"
        );
    }
}
