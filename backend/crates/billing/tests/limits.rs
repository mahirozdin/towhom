// SPDX-License-Identifier: AGPL-3.0-only
//! P15.06 acceptance (E14 managed AI plan, E18 billing limits) on the fake vendor and a throwaway PostgreSQL.
//! Expected behaviour comes from blueprint §2.2 / docs/product/commercial-model.md, ADR-0012 and
//! .claude/rules/billing.md, not from the implementation:
//!
//! * plan access only from verified billing events: trialing grants the plan until the trial ends, active grants
//!   it, past_due keeps it in grace, canceled keeps it until the paid period ends, expired gives the default plan;
//! * the 7-day AI trial (§2.1 proposal) lasts exactly the matrix's days, once per organization, and is not
//!   unlimited inference: its credits are a configured amount ([TBD]; unset = none) in the hard-capped ledger;
//! * top-ups need an explicit verified purchase and credit once per purchase reference;
//! * over-limit mailboxes after a downgrade: the user's pick stays active, the others keep syncing through the
//!   grace period and then pause; nothing is deleted, every mailbox stays listed (disconnect/export stay possible);
//!   an unconfigured grace ([TBD]) never pauses; a soft cap never pauses;
//! * no TBD number is invented: the shipped limits document leaves every one unset.
//!
//! The database tests need PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container.

use billing::entitlements::{EntitlementMatrix, EntitlementSource, Limit, RecordStatus};
use billing::ledger::{self, Balance, LedgerError};
use billing::limits::{
    self, ConnectedMailbox, DAY_MS, LimitsConfig, LimitsError, MailboxSync, SelectionError,
    TopUpError, TopUpPurchase, TrialError, Trials,
};
use billing::subscription::fake::FakeVendor;
use billing::subscription::{SubscriptionRecord, SubscriptionState, Subscriptions};
use domain::id::{OrganizationId, Uuid};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::harness::{self, TestServer};

const SECRET: &[u8] = b"whsec-test-limits-0123456789";
/// 2026-12-12T08:00:00Z.
const T0: u64 = 1_797_062_400_000;
const ORG_A: &str = "01900000-0000-7000-8000-0000001506a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000001506b0";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn config(doc: &str) -> LimitsConfig {
    LimitsConfig::from_json(doc).expect("valid limits document")
}

/// A test configuration: 14-day grace, 500 trial units, two packs (test values, not product numbers).
fn test_config() -> LimitsConfig {
    config(
        r#"{"config_version":3,"provisional":true,"mailbox_grace_days":14,"trial_credit_units":500,
            "top_ups":{"small":1000,"large":5000}}"#,
    )
}

fn record(state: SubscriptionState, plan: &str, period_end_ms: Option<u64>) -> SubscriptionRecord {
    SubscriptionRecord {
        subscription_id: "sub_x".into(),
        organization: org(ORG_A),
        state,
        plan: plan.into(),
        period_end_ms,
        updated_at_ms: T0,
        needs_reconciliation: false,
    }
}

fn mailboxes(n: u64) -> Vec<ConnectedMailbox> {
    (0..n)
        .map(|i| ConnectedMailbox {
            id: format!("mbx-{i}"),
            // Connected in reverse ID order so "earliest connected" is not the same as "smallest ID".
            connected_at_ms: T0 - (i + 1) * DAY_MS,
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------------------------
// Configuration: no invented numbers
// ---------------------------------------------------------------------------------------------------------------

#[test]
fn shipped_limits_leave_every_tbd_value_unset() {
    let c = LimitsConfig::unset();
    assert!(c.provisional);
    assert_eq!(c.mailbox_grace_days, None, "grace period is [TBD]");
    assert_eq!(c.trial_credit_units, None, "trial credits are [TBD]");
    assert!(c.top_ups.is_empty(), "top-up sizes are [TBD]");
    assert_eq!(LimitsConfig::default(), c);
}

#[test]
fn malformed_limits_documents_are_refused() {
    let base = |grace: &str, trial: &str, tops: &str| {
        format!(
            r#"{{"config_version":1,"provisional":false,"mailbox_grace_days":{grace},"trial_credit_units":{trial},"top_ups":{tops}}}"#
        )
    };
    assert_eq!(
        LimitsConfig::from_json(&base("0", "null", "{}")),
        Err(LimitsError::InvalidValue)
    );
    assert_eq!(
        LimitsConfig::from_json(&base("null", "0", "{}")),
        Err(LimitsError::InvalidValue)
    );
    assert_eq!(
        LimitsConfig::from_json(&base("null", "null", r#"{"p":0}"#)),
        Err(LimitsError::InvalidValue)
    );
    assert_eq!(
        LimitsConfig::from_json(&base("null", "null", r#"{"p":9223372036854775808}"#)),
        Err(LimitsError::InvalidValue),
        "a pack larger than one ledger row"
    );
    assert_eq!(
        LimitsConfig::from_json(&base("null", "null", r#"{"Big Pack":10}"#)),
        Err(LimitsError::InvalidTopUp)
    );
    assert_eq!(
        LimitsConfig::from_json(&base("null", "null", r#"{"":10}"#)),
        Err(LimitsError::InvalidTopUp)
    );
    assert_eq!(
        LimitsConfig::from_json(
            r#"{"config_version":0,"provisional":true,"mailbox_grace_days":null,"trial_credit_units":null,"top_ups":{}}"#
        ),
        Err(LimitsError::InvalidVersion)
    );
    // An unlimited-credit or auto-top-up switch is not a field.
    assert_eq!(
        LimitsConfig::from_json(
            r#"{"config_version":1,"provisional":true,"mailbox_grace_days":null,"trial_credit_units":null,"top_ups":{},"auto_top_up":true}"#
        ),
        Err(LimitsError::InvalidDocument)
    );
    assert_eq!(
        LimitsConfig::from_json("not json"),
        Err(LimitsError::InvalidDocument)
    );
    assert_eq!(test_config().mailbox_grace_ms(), Some(14 * DAY_MS));
}

// ---------------------------------------------------------------------------------------------------------------
// E18: subscription state → entitlements (upgrade, downgrade, grace)
// ---------------------------------------------------------------------------------------------------------------

#[test]
fn each_subscription_state_grants_what_the_contract_says() {
    use SubscriptionState::*;
    let end = T0 + 30 * DAY_MS;
    let g = |state, period_end| limits::subscription_grant(&record(state, "pro", period_end), T0);

    let t = g(Trialing, Some(T0 + 7 * DAY_MS)).expect("trial in force");
    assert_eq!(
        (t.status, t.trial, t.until_ms),
        (RecordStatus::Active, true, Some(T0 + 7 * DAY_MS))
    );
    assert_eq!(
        g(Trialing, Some(T0)),
        None,
        "a trial ends at its period end"
    );
    assert_eq!(
        g(Trialing, None),
        None,
        "a trial without an end is not unlimited"
    );

    let a = g(Active, Some(end)).expect("active");
    assert_eq!(
        (a.status, a.trial, a.until_ms),
        (RecordStatus::Active, false, None)
    );
    assert_eq!(
        g(Active, None).map(|x| x.status),
        Some(RecordStatus::Active)
    );

    assert_eq!(
        g(PastDue, Some(end)).map(|x| x.status),
        Some(RecordStatus::Grace)
    );

    let c = g(Canceled, Some(end)).expect("canceled until the paid period ends");
    assert_eq!((c.status, c.until_ms), (RecordStatus::Active, Some(end)));
    assert_eq!(g(Canceled, Some(T0)), None, "the paid period is over");
    assert_eq!(g(Canceled, None), None, "unknown end: fail closed");

    assert_eq!(g(Expired, Some(end)), None);
}

#[test]
fn upgrade_downgrade_and_grace_follow_verified_events_on_the_fake_vendor() {
    let matrix = EntitlementMatrix::proposed();
    let vendor = FakeVendor::new(SECRET, 300_000);
    let subs = Subscriptions::new();
    let a = org(ORG_A);
    let apply = |d: &billing::subscription::fake::Delivery, now| {
        subs.handle_webhook(&vendor, &d.signature, &d.body, now)
            .expect("verified")
    };
    let now_plan = |now| {
        let e = limits::resolve(&matrix, &subs.for_organization(a), None, now);
        (e.plan, e.status, e.source)
    };

    assert_eq!(
        now_plan(T0),
        (
            "free".into(),
            RecordStatus::Active,
            EntitlementSource::Default
        )
    );

    // Upgrade: a successful payment on Pro.
    let (id, d) = vendor.start_trial(a, "pro", T0, Some(T0 + 7 * DAY_MS));
    apply(&d, T0);
    let d = vendor.activate(&id, "pro", T0 + DAY_MS, Some(T0 + 31 * DAY_MS));
    apply(&d, T0 + DAY_MS);
    assert_eq!(
        now_plan(T0 + DAY_MS),
        (
            "pro".into(),
            RecordStatus::Active,
            EntitlementSource::Subscription
        )
    );

    // Plan change to AI.
    let d = vendor.activate(&id, "ai", T0 + 2 * DAY_MS, Some(T0 + 32 * DAY_MS));
    apply(&d, T0 + 2 * DAY_MS);
    assert_eq!(now_plan(T0 + 2 * DAY_MS).0, "ai");

    // Failed renewal: still AI, in grace.
    let d = vendor.fail_payment(&id, T0 + 32 * DAY_MS);
    apply(&d, T0 + 32 * DAY_MS);
    assert_eq!(
        now_plan(T0 + 32 * DAY_MS),
        (
            "ai".into(),
            RecordStatus::Grace,
            EntitlementSource::Subscription
        )
    );

    // Recovery, then cancellation: AI until the paid period ends, then the default plan.
    let d = vendor.activate(&id, "ai", T0 + 33 * DAY_MS, Some(T0 + 63 * DAY_MS));
    apply(&d, T0 + 33 * DAY_MS);
    let d = vendor.cancel(&id, T0 + 40 * DAY_MS);
    apply(&d, T0 + 40 * DAY_MS);
    assert_eq!(now_plan(T0 + 62 * DAY_MS).0, "ai");
    assert_eq!(
        now_plan(T0 + 63 * DAY_MS),
        (
            "free".into(),
            RecordStatus::Active,
            EntitlementSource::Default
        )
    );

    // Expiry: the default plan.
    let d = vendor.expire(&id, T0 + 64 * DAY_MS);
    apply(&d, T0 + 64 * DAY_MS);
    assert_eq!(now_plan(T0 + 64 * DAY_MS).0, "free");
    // Classification never depends on the plan.
    assert!(
        limits::resolve(&matrix, &subs.for_organization(a), None, T0 + 64 * DAY_MS).classification
    );
}

#[test]
fn a_paid_grant_wins_over_grace_and_trial_and_unknown_plans_give_the_default() {
    let matrix = EntitlementMatrix::proposed();
    let past_due = SubscriptionRecord {
        subscription_id: "sub_1".into(),
        ..record(SubscriptionState::PastDue, "pro", None)
    };
    let active = SubscriptionRecord {
        subscription_id: "sub_2".into(),
        ..record(SubscriptionState::Active, "ai", None)
    };
    let e = limits::resolve(&matrix, &[past_due.clone(), active], None, T0);
    assert_eq!((e.plan.as_str(), e.status), ("ai", RecordStatus::Active));
    let e = limits::resolve(&matrix, &[past_due], None, T0);
    assert_eq!((e.plan.as_str(), e.status), ("pro", RecordStatus::Grace));
    let unknown = record(SubscriptionState::Active, "enterprise-gold", None);
    let e = limits::resolve(&matrix, &[unknown], None, T0);
    assert_eq!(
        (e.plan.as_str(), e.source),
        ("free", EntitlementSource::Default)
    );
}

// ---------------------------------------------------------------------------------------------------------------
// E14: the 7-day AI trial
// ---------------------------------------------------------------------------------------------------------------

#[test]
fn the_ai_trial_lasts_the_matrix_days_once_per_organization() {
    let matrix = EntitlementMatrix::proposed();
    let trials = Trials::new();
    let a = org(ORG_A);
    let free = matrix.resolve(None);

    assert_eq!(
        trials.start(a, "pro", &matrix, &free, T0),
        Err(TrialError::NoTrial),
        "Pro has no trial"
    );
    assert_eq!(
        trials.start(a, "nope", &matrix, &free, T0),
        Err(TrialError::NoTrial)
    );

    let t = trials.start(a, "ai", &matrix, &free, T0).expect("trial");
    assert_eq!(
        t.ends_at_ms - t.started_at_ms,
        7 * DAY_MS,
        "7-day trial (§2.1)"
    );
    assert_eq!(trials.get(a), Some(t.clone()));

    let during = limits::resolve(&matrix, &[], Some(&t), T0 + 7 * DAY_MS - 1);
    assert_eq!(during.plan, "ai");
    assert!(during.values.managed_ai_credits);
    let after = limits::resolve(&matrix, &[], Some(&t), T0 + 7 * DAY_MS);
    assert_eq!(
        (after.plan.as_str(), after.source),
        ("free", EntitlementSource::Default)
    );

    // Once per organization, also after it ended.
    match trials.start(a, "ai", &matrix, &free, T0 + 30 * DAY_MS) {
        Err(TrialError::AlreadyUsed(first)) => assert_eq!(first, t),
        other => panic!("second trial: {other:?}"),
    }
    // Another organization has its own.
    let b = org(ORG_B);
    let on_ai = matrix.resolve(Some(billing::entitlements::StoredEntitlement {
        plan: "ai",
        status: RecordStatus::Active,
    }));
    assert_eq!(
        trials.start(b, "ai", &matrix, &on_ai, T0),
        Err(TrialError::AlreadyOnPlan),
        "a paying AI organization gets no trial"
    );
    assert!(trials.start(b, "ai", &matrix, &free, T0).is_ok());
}

// ---------------------------------------------------------------------------------------------------------------
// E18: top-up offers
// ---------------------------------------------------------------------------------------------------------------

#[test]
fn top_ups_are_offered_only_on_a_managed_credit_plan_and_only_if_configured() {
    let matrix = EntitlementMatrix::proposed();
    let free = matrix.resolve(None);
    let ai = matrix.resolve(Some(billing::entitlements::StoredEntitlement {
        plan: "ai",
        status: RecordStatus::Active,
    }));
    assert!(limits::top_up_offers(&free, &test_config()).is_empty());
    assert!(
        limits::top_up_offers(&ai, &LimitsConfig::unset()).is_empty(),
        "no pack configured: none offered"
    );
    let offers = limits::top_up_offers(&ai, &test_config());
    let got: Vec<(&str, u64)> = offers.iter().map(|o| (o.id.as_str(), o.units)).collect();
    assert_eq!(got, vec![("large", 5000), ("small", 1000)]);
}

// ---------------------------------------------------------------------------------------------------------------
// E18: over-limit mailboxes after a downgrade (no data loss)
// ---------------------------------------------------------------------------------------------------------------

fn syncs(plan: &limits::MailboxPlan) -> Vec<(&str, MailboxSync)> {
    plan.mailboxes
        .iter()
        .map(|(id, s)| (id.as_str(), *s))
        .collect()
}

#[test]
fn within_the_limit_or_under_a_soft_cap_every_mailbox_syncs() {
    let c = test_config();
    let p = limits::mailbox_sync(&Limit::Max(2), &mailboxes(2), None, None, &c, T0).unwrap();
    assert!(!p.over_limit);
    assert!(p.mailboxes.iter().all(|(_, s)| *s == MailboxSync::Active));
    let soft = Limit::Unlimited { soft_cap: Some(20) };
    let p = limits::mailbox_sync(&soft, &mailboxes(25), None, None, &c, T0).unwrap();
    assert!(!p.over_limit, "a soft cap never blocks");
    assert_eq!(p.mailboxes.len(), 25);
    assert!(p.mailboxes.iter().all(|(_, s)| s.syncs()));
}

#[test]
fn over_the_limit_the_pick_stays_active_and_the_rest_pause_after_grace_without_being_removed() {
    let c = test_config();
    let boxes = mailboxes(4);
    let since = T0;
    let grace_end = T0 + 14 * DAY_MS;
    let pick = vec!["mbx-3".to_string(), "mbx-0".to_string()];

    let p = limits::mailbox_sync(
        &Limit::Max(2),
        &boxes,
        Some(&pick),
        Some(since),
        &c,
        T0 + DAY_MS,
    )
    .unwrap();
    assert!(p.over_limit && p.picked);
    let in_grace = MailboxSync::Grace {
        until_ms: Some(grace_end),
    };
    assert_eq!(
        syncs(&p),
        vec![
            ("mbx-0", MailboxSync::Active),
            ("mbx-1", in_grace),
            ("mbx-2", in_grace),
            ("mbx-3", MailboxSync::Active),
        ]
    );
    assert!(
        p.mailboxes.iter().all(|(_, s)| s.syncs()),
        "all sync during grace"
    );

    let p = limits::mailbox_sync(
        &Limit::Max(2),
        &boxes,
        Some(&pick),
        Some(since),
        &c,
        grace_end,
    )
    .unwrap();
    assert_eq!(
        syncs(&p),
        vec![
            ("mbx-0", MailboxSync::Active),
            ("mbx-1", MailboxSync::Paused),
            ("mbx-2", MailboxSync::Paused),
            ("mbx-3", MailboxSync::Active),
        ],
        "after grace the others pause but stay listed (disconnect / export still possible)"
    );
    assert_eq!(p.mailboxes.len(), boxes.len(), "nothing is removed");
}

#[test]
fn without_a_pick_the_earliest_connected_stay_active_and_unconfigured_grace_never_pauses() {
    let boxes = mailboxes(3); // mbx-2 is the earliest connected, then mbx-1.
    let p = limits::mailbox_sync(
        &Limit::Max(2),
        &boxes,
        None,
        Some(T0),
        &test_config(),
        T0 + 100 * DAY_MS,
    )
    .unwrap();
    assert!(!p.picked);
    assert_eq!(
        syncs(&p),
        vec![
            ("mbx-0", MailboxSync::Paused),
            ("mbx-1", MailboxSync::Active),
            ("mbx-2", MailboxSync::Active),
        ]
    );
    let unset = LimitsConfig::unset();
    let p = limits::mailbox_sync(
        &Limit::Max(2),
        &boxes,
        None,
        Some(T0),
        &unset,
        T0 + 1000 * DAY_MS,
    )
    .unwrap();
    assert_eq!(
        p.mailboxes[0],
        ("mbx-0".into(), MailboxSync::Grace { until_ms: None }),
        "grace period [TBD]: nothing stops syncing"
    );
    // Grace starts now when no start was recorded.
    let p = limits::mailbox_sync(&Limit::Max(2), &boxes, None, None, &test_config(), T0).unwrap();
    assert_eq!(
        p.mailboxes[0].1,
        MailboxSync::Grace {
            until_ms: Some(T0 + 14 * DAY_MS)
        }
    );
}

#[test]
fn an_invalid_pick_is_refused() {
    let c = test_config();
    let boxes = mailboxes(3);
    let run = |pick: &[&str]| {
        let pick: Vec<String> = pick.iter().map(|s| s.to_string()).collect();
        limits::mailbox_sync(&Limit::Max(2), &boxes, Some(&pick), None, &c, T0).map(|_| ())
    };
    assert_eq!(
        run(&["mbx-0", "mbx-9"]),
        Err(SelectionError::UnknownMailbox)
    );
    assert_eq!(run(&["mbx-0", "mbx-0"]), Err(SelectionError::Duplicate));
    assert_eq!(
        run(&["mbx-0", "mbx-1", "mbx-2"]),
        Err(SelectionError::TooMany)
    );
    assert_eq!(
        run(&["mbx-1"]),
        Ok(()),
        "picking fewer than the limit is allowed"
    );
    assert_eq!(run(&[]), Ok(()));
}

// ---------------------------------------------------------------------------------------------------------------
// E14 on PostgreSQL: trial credits, reserve/settle, top-up, cancellation
// ---------------------------------------------------------------------------------------------------------------

async fn setup() -> (TestServer, PgPool) {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    for o in [ORG_A, ORG_B] {
        db.execute(AssertSqlSafe(format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu')"
        )))
        .await
        .expect("org");
    }
    let login = harness::login_pool(&db, APP_ROLE).await.expect("login");
    let app = PgPoolOptions::new()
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
    (server, app)
}

async fn scoped(pool: &PgPool, organization: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(organization)
        .execute(&mut *tx)
        .await
        .expect("scope");
    tx
}

async fn balance(pool: &PgPool, organization: &str) -> Balance {
    let mut tx = scoped(pool, organization).await;
    let b = ledger::balance(&mut tx, org(organization))
        .await
        .expect("balance");
    tx.commit().await.expect("commit");
    b
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_ai_plan_trial_reserve_settle_top_up_and_cancellation() {
    let (_server, app) = setup().await;
    let matrix = EntitlementMatrix::proposed();
    let c = test_config();
    let trials = Trials::new();
    let a = org(ORG_A);

    // Trial: the configured credits, once.
    let trial = trials
        .start(a, "ai", &matrix, &matrix.resolve(None), T0)
        .unwrap();
    let mut tx = scoped(&app, ORG_A).await;
    assert_eq!(
        limits::grant_trial_credits(&mut tx, &trial, &c, T0).await,
        Ok(500)
    );
    assert_eq!(
        limits::grant_trial_credits(&mut tx, &trial, &c, T0 + 1).await,
        Ok(0),
        "a replay credits nothing"
    );
    tx.commit().await.unwrap();
    assert_eq!(
        balance(&app, ORG_A).await,
        Balance {
            available: 500,
            reserved: 0
        }
    );

    // The trial is not unlimited: the hard cap holds.
    let mut tx = scoped(&app, ORG_A).await;
    assert_eq!(
        ledger::reserve(&mut tx, a, "req-big", 501, T0 + 2)
            .await
            .err(),
        Some(LedgerError::Insufficient)
    );
    tx.rollback().await.unwrap();

    // Reserve → settle: charged once, the rest released.
    let mut tx = scoped(&app, ORG_A).await;
    let r = ledger::reserve(&mut tx, a, "req-1", 200, T0 + 3)
        .await
        .unwrap();
    let s = ledger::settle(&mut tx, a, r.id, 120, T0 + 4).await.unwrap();
    assert_eq!((s.captured, s.released), (120, 80));
    tx.commit().await.unwrap();
    assert_eq!(
        balance(&app, ORG_A).await,
        Balance {
            available: 380,
            reserved: 0
        }
    );

    // Top-up: only an explicit verified purchase; a redelivery credits once; an unknown pack is refused.
    let purchase = TopUpPurchase {
        organization: a,
        top_up: "small",
        reference: "pi_123",
        event: Uuid::v7(T0, 77),
    };
    let mut tx = scoped(&app, ORG_A).await;
    assert_eq!(
        limits::apply_top_up(&mut tx, &c, purchase, T0 + 5).await,
        Ok(1000)
    );
    assert_eq!(
        limits::apply_top_up(&mut tx, &c, purchase, T0 + 6).await,
        Ok(0)
    );
    assert_eq!(
        limits::apply_top_up(
            &mut tx,
            &c,
            TopUpPurchase {
                top_up: "huge",
                reference: "pi_124",
                ..purchase
            },
            T0 + 7
        )
        .await,
        Err(TopUpError::UnknownTopUp)
    );
    tx.commit().await.unwrap();
    assert_eq!(
        balance(&app, ORG_A).await,
        Balance {
            available: 1380,
            reserved: 0
        }
    );

    // A purchase cannot be booked into another organization's ledger (RLS).
    let mut tx = scoped(&app, ORG_B).await;
    assert!(matches!(
        limits::apply_top_up(
            &mut tx,
            &c,
            TopUpPurchase {
                reference: "pi_999",
                ..purchase
            },
            T0 + 8
        )
        .await,
        Err(TopUpError::Ledger(_))
    ));
    tx.rollback().await.unwrap();
    assert_eq!(
        balance(&app, ORG_B).await,
        Balance {
            available: 0,
            reserved: 0
        }
    );

    // Trial ends: the plan returns to the default; credits are kept, nothing is deleted.
    let after = limits::resolve(&matrix, &[], Some(&trial), trial.ends_at_ms);
    assert_eq!(after.plan, "free");
    assert_eq!(balance(&app, ORG_A).await.available, 1380);
    // Credits for an ended trial are not granted late.
    let mut tx = scoped(&app, ORG_A).await;
    assert_eq!(
        limits::grant_trial_credits(&mut tx, &trial, &c, trial.ends_at_ms).await,
        Ok(0)
    );
    tx.rollback().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn unset_trial_credits_grant_nothing() {
    let (_server, app) = setup().await;
    let matrix = EntitlementMatrix::proposed();
    let trials = Trials::new();
    let trial = trials
        .start(org(ORG_B), "ai", &matrix, &matrix.resolve(None), T0)
        .unwrap();
    let mut tx = scoped(&app, ORG_B).await;
    assert_eq!(
        limits::grant_trial_credits(&mut tx, &trial, &LimitsConfig::unset(), T0).await,
        Ok(0)
    );
    tx.commit().await.unwrap();
    assert_eq!(
        balance(&app, ORG_B).await,
        Balance {
            available: 0,
            reserved: 0
        }
    );
}
