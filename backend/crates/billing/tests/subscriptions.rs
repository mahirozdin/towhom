// SPDX-License-Identifier: AGPL-3.0-only
//! P15.03 acceptance: the subscription state machine (`trialing / active / past_due / canceled / expired`) is
//! driven only by verified, deduplicated billing events plus reconciliation (docs/product/commercial-model.md
//! "Billing events and subscription state", ADR-0012, .claude/rules/billing.md). Expected values come from that
//! contract — signature verification, unique event ID, redelivery tolerance, order reconciliation — not from the
//! implementation. The fake vendor is the billing sandbox.

use std::sync::Arc;

use billing::subscription::fake::{Delivery, FakeVendor};
use billing::subscription::{
    Applied, BillingEventKind, BillingVendor, SubscriptionState, Subscriptions, VendorError,
    VendorSnapshot, WebhookError, transition,
};
use domain::id::{OrganizationId, Uuid};

const SECRET: &[u8] = b"whsec-test-0123456789abcdef";
const TOLERANCE_MS: u64 = 300_000;
const DAY: u64 = 86_400_000;

fn org(n: u128) -> OrganizationId {
    OrganizationId::from_uuid(Uuid::v7(1, n))
}

fn vendor() -> FakeVendor {
    FakeVendor::new(SECRET, TOLERANCE_MS)
}

fn deliver(subs: &Subscriptions, v: &FakeVendor, d: &Delivery, now_ms: u64) -> Applied {
    subs.handle_webhook(v, &d.signature, &d.body, now_ms)
        .expect("a correctly signed delivery verifies")
}

fn state_of(subs: &Subscriptions, id: &str) -> Option<SubscriptionState> {
    subs.get(id).map(|r| r.state)
}

/// The vendor's own truth for `id`.
fn truth(v: &FakeVendor, id: &str) -> VendorSnapshot {
    v.fetch_subscription(id)
        .expect("vendor knows the subscription")
}

#[test]
fn state_machine_table_matches_the_contract() {
    use BillingEventKind as K;
    use SubscriptionState::*;
    let kinds = [
        K::TrialStarted,
        K::Activated,
        K::PaymentFailed,
        K::Canceled,
        K::Expired,
    ];
    // Expected next state per (from, event); `None` = not a valid transition (a missed or reordered event:
    // the subscription is reconciled against the vendor instead of guessing).
    let table: [(Option<SubscriptionState>, [Option<SubscriptionState>; 5]); 6] = [
        (None, [Some(Trialing), Some(Active), None, None, None]),
        (
            Some(Trialing),
            [
                None,
                Some(Active),
                Some(PastDue),
                Some(Canceled),
                Some(Expired),
            ],
        ),
        (
            Some(Active),
            [
                None,
                Some(Active),
                Some(PastDue),
                Some(Canceled),
                Some(Expired),
            ],
        ),
        (
            Some(PastDue),
            [
                None,
                Some(Active),
                Some(PastDue),
                Some(Canceled),
                Some(Expired),
            ],
        ),
        (
            Some(Canceled),
            [None, Some(Active), None, Some(Canceled), Some(Expired)],
        ),
        (
            Some(Expired),
            [None, Some(Active), None, None, Some(Expired)],
        ),
    ];
    for (from, expected) in table {
        for (kind, want) in kinds.iter().zip(expected) {
            assert_eq!(transition(from, *kind), want, "{from:?} + {kind:?}");
        }
    }
    assert_eq!(Trialing.as_str(), "trialing");
    assert_eq!(Active.as_str(), "active");
    assert_eq!(PastDue.as_str(), "past_due");
    assert_eq!(Canceled.as_str(), "canceled");
    assert_eq!(Expired.as_str(), "expired");
}

#[test]
fn full_lifecycle_follows_verified_events() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, d) = v.start_trial(org(1), "ai", 1_000, Some(7 * DAY));
    assert_eq!(
        deliver(&subs, &v, &d, 1_000),
        Applied::Applied(SubscriptionState::Trialing)
    );
    let rec = subs.get(&id).unwrap();
    assert_eq!(rec.organization, org(1));
    assert_eq!(rec.plan, "ai");
    assert_eq!(rec.period_end_ms, Some(7 * DAY));
    assert!(!rec.needs_reconciliation);

    // Each vendor change is delivered before the next one happens.
    type Step = Box<dyn Fn(&FakeVendor) -> Delivery>;
    let steps: Vec<(Step, SubscriptionState)> = vec![
        (
            Box::new(|v| v.activate("sub_1", "ai", 2_000, Some(37 * DAY))),
            SubscriptionState::Active,
        ),
        (
            Box::new(|v| v.fail_payment("sub_1", 3_000)),
            SubscriptionState::PastDue,
        ),
        (
            Box::new(|v| v.activate("sub_1", "pro", 4_000, Some(67 * DAY))),
            SubscriptionState::Active,
        ),
        (
            Box::new(|v| v.cancel("sub_1", 5_000)),
            SubscriptionState::Canceled,
        ),
        (
            Box::new(|v| v.expire("sub_1", 6_000)),
            SubscriptionState::Expired,
        ),
    ];
    assert_eq!(id, "sub_1");
    for (step, want) in steps {
        let d = step(&v);
        assert_eq!(deliver(&subs, &v, &d, 6_000), Applied::Applied(want));
        let rec = subs.get(&id).unwrap();
        let t = truth(&v, &id);
        assert_eq!((rec.state, rec.plan.as_str()), (t.state, t.plan.as_str()));
    }
    assert_eq!(
        subs.get(&id).unwrap().plan,
        "pro",
        "a plan change applies from the event"
    );
    assert_eq!(subs.for_organization(org(1)).len(), 1);
    assert!(subs.for_organization(org(2)).is_empty());
}

#[test]
fn unverified_deliveries_never_change_state() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, d) = v.start_trial(org(1), "ai", 10_000, None);

    let mut tampered = d.body.clone();
    let pos = tampered.windows(2).position(|w| w == b"ai").unwrap();
    tampered[pos] = b'x';
    assert_eq!(
        subs.handle_webhook(&v, &d.signature, &tampered, 10_000),
        Err(WebhookError::BadSignature)
    );

    let other = FakeVendor::new(b"another-secret", TOLERANCE_MS);
    let forged = other.sign(&d.body, 10_000);
    assert_eq!(
        subs.handle_webhook(&v, &forged, &d.body, 10_000),
        Err(WebhookError::BadSignature)
    );

    for bad in [
        "",
        "garbage",
        "t=10000",
        "v1=00",
        "t=abc,v1=00",
        "t=10000,v1=zz",
    ] {
        assert_eq!(
            subs.handle_webhook(&v, bad, &d.body, 10_000),
            Err(WebhookError::MalformedSignature),
            "{bad:?}"
        );
    }

    // A replay outside the tolerance window is refused even with a valid signature (both directions).
    assert_eq!(
        subs.handle_webhook(&v, &d.signature, &d.body, 10_000 + TOLERANCE_MS + 1),
        Err(WebhookError::OutsideTolerance)
    );
    let early = v.sign(&d.body, 10_000 + TOLERANCE_MS + 1);
    assert_eq!(
        subs.handle_webhook(&v, &early, &d.body, 0),
        Err(WebhookError::OutsideTolerance)
    );

    // Verified but not a billing event.
    let junk = br#"{"id":"evt_x","type":"subscription.paused"}"#;
    assert_eq!(
        subs.handle_webhook(&v, &v.sign(junk, 10_000), junk, 10_000),
        Err(WebhookError::MalformedPayload)
    );
    let huge = vec![b' '; 70 * 1024];
    assert_eq!(
        subs.handle_webhook(&v, &v.sign(&huge, 10_000), &huge, 10_000),
        Err(WebhookError::PayloadTooLarge)
    );

    assert_eq!(
        state_of(&subs, &id),
        None,
        "nothing applied from an unverified delivery"
    );

    // The genuine delivery still applies afterwards.
    assert_eq!(
        deliver(&subs, &v, &d, 10_000),
        Applied::Applied(SubscriptionState::Trialing)
    );
}

#[test]
fn rotated_secret_verifies_both_signatures() {
    let v = vendor();
    let rotated = FakeVendor::new(b"new-secret", TOLERANCE_MS).with_previous_secret(SECRET);
    let subs = Subscriptions::new();
    let (id, d) = v.start_trial(org(1), "pro", 1_000, None);
    assert_eq!(
        subs.handle_webhook(&rotated, &d.signature, &d.body, 1_000),
        Ok(Applied::Applied(SubscriptionState::Trialing))
    );
    assert_eq!(state_of(&subs, &id), Some(SubscriptionState::Trialing));
}

#[test]
fn redelivery_is_applied_exactly_once() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, trial) = v.start_trial(org(1), "ai", 1_000, None);
    let active = v.activate(&id, "ai", 2_000, None);
    let failed = v.fail_payment(&id, 3_000);
    assert_eq!(
        deliver(&subs, &v, &trial, 3_000),
        Applied::Applied(SubscriptionState::Trialing)
    );
    assert_eq!(
        deliver(&subs, &v, &active, 3_000),
        Applied::Applied(SubscriptionState::Active)
    );
    assert_eq!(
        deliver(&subs, &v, &failed, 3_000),
        Applied::Applied(SubscriptionState::PastDue)
    );
    // The vendor redelivers everything (e.g. after a timeout on our side): no state moves backwards or twice.
    for d in [&trial, &active, &failed, &active, &trial] {
        assert_eq!(deliver(&subs, &v, d, 3_500), Applied::Duplicate);
    }
    assert_eq!(state_of(&subs, &id), Some(SubscriptionState::PastDue));
}

#[test]
fn older_events_arriving_late_never_regress_state() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, trial) = v.start_trial(org(1), "ai", 1_000, None);
    let active = v.activate(&id, "ai", 2_000, None);
    assert_eq!(
        deliver(&subs, &v, &active, 2_000),
        Applied::Applied(SubscriptionState::Active)
    );
    assert_eq!(deliver(&subs, &v, &trial, 2_000), Applied::Stale);
    assert_eq!(state_of(&subs, &id), Some(SubscriptionState::Active));
    assert!(!subs.get(&id).unwrap().needs_reconciliation);
    // A stale event is still recorded as processed.
    assert_eq!(deliver(&subs, &v, &trial, 2_000), Applied::Duplicate);
}

#[test]
fn an_impossible_transition_defers_to_reconciliation() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, trial) = v.start_trial(org(1), "ai", 1_000, None);
    let active = v.activate(&id, "ai", 2_000, None);
    let expired = v.expire(&id, 3_000);
    // The newest event arrives first and cannot follow "no subscription": nothing is guessed.
    assert_eq!(deliver(&subs, &v, &expired, 3_000), Applied::Deferred);
    assert_eq!(subs.get(&id), None, "no state is guessed");
    assert_eq!(subs.needs_reconciliation(), vec![id.clone()]);
    // Older events after it cannot move the state either.
    assert_eq!(deliver(&subs, &v, &trial, 3_000), Applied::Stale);
    assert_eq!(deliver(&subs, &v, &active, 3_000), Applied::Stale);
    assert_eq!(subs.get(&id), None);
    assert_eq!(subs.needs_reconciliation(), vec![id.clone()]);

    // Reconciliation takes the vendor's truth.
    let rec = subs.reconcile(&v, &id).expect("reconciled");
    assert_eq!(rec.state, SubscriptionState::Expired);
    assert!(!rec.needs_reconciliation);
    assert!(subs.needs_reconciliation().is_empty());
}

#[test]
fn reconciliation_recovers_missed_webhooks() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (a, d) = v.start_trial(org(1), "ai", 1_000, None);
    assert_eq!(
        deliver(&subs, &v, &d, 1_000),
        Applied::Applied(SubscriptionState::Trialing)
    );
    // These deliveries are lost.
    let _ = v.activate(&a, "ai", 2_000, None);
    let _ = v.fail_payment(&a, 3_000);
    let (b, _) = v.start_trial(org(2), "pro", 2_500, None);
    let _ = v.activate(&b, "pro", 2_600, None);
    let _ = v.cancel(&b, 2_700);

    assert_eq!(state_of(&subs, &a), Some(SubscriptionState::Trialing));
    assert_eq!(state_of(&subs, &b), None);
    assert_eq!(subs.reconcile_all(&v), Ok(2));
    assert_eq!(state_of(&subs, &a), Some(SubscriptionState::PastDue));
    let rb = subs.get(&b).unwrap();
    assert_eq!(
        (rb.state, rb.organization, rb.plan.as_str()),
        (SubscriptionState::Canceled, org(2), "pro")
    );

    // A late delivery of an event the snapshot already covered is stale (the vendor redelivers the lost
    // activation; signing it does not change the vendor's truth).
    let old = v.event_at(&a, BillingEventKind::Activated, "ai", 2_000);
    assert_eq!(deliver(&subs, &v, &old, 3_000), Applied::Stale);
    assert_eq!(state_of(&subs, &a), Some(SubscriptionState::PastDue));
}

#[test]
fn an_event_cannot_move_a_subscription_to_another_organization() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, d) = v.start_trial(org(1), "ai", 1_000, None);
    deliver(&subs, &v, &d, 1_000);
    let body = format!(
        r#"{{"id":"evt_forged","type":"subscription.activated","subscription":"{id}","organization":"{}","plan":"ai","occurred_at_ms":2000}}"#,
        org(2)
    );
    let sig = v.sign(body.as_bytes(), 2_000);
    assert_eq!(
        subs.handle_webhook(&v, &sig, body.as_bytes(), 2_000),
        Err(WebhookError::OrganizationMismatch)
    );
    let rec = subs.get(&id).unwrap();
    assert_eq!(
        (rec.organization, rec.state),
        (org(1), SubscriptionState::Trialing)
    );
    assert!(subs.for_organization(org(2)).is_empty());
}

/// A vendor whose snapshot lags behind the events already applied.
struct LaggingVendor {
    inner: FakeVendor,
    snapshot: VendorSnapshot,
}

impl BillingVendor for LaggingVendor {
    fn verify_webhook(
        &self,
        signature: &str,
        body: &[u8],
        now_ms: u64,
    ) -> Result<billing::subscription::BillingEvent, WebhookError> {
        self.inner.verify_webhook(signature, body, now_ms)
    }
    fn fetch_subscription(&self, id: &str) -> Result<VendorSnapshot, VendorError> {
        if id == self.snapshot.subscription_id {
            Ok(self.snapshot.clone())
        } else {
            Err(VendorError::NotFound)
        }
    }
    fn list_subscriptions(&self) -> Result<Vec<String>, VendorError> {
        Ok(vec![self.snapshot.subscription_id.clone()])
    }
}

#[test]
fn a_snapshot_older_than_applied_events_is_not_applied() {
    let v = vendor();
    let subs = Subscriptions::new();
    let (id, trial) = v.start_trial(org(1), "ai", 1_000, None);
    let old_snapshot = truth(&v, &id);
    let active = v.activate(&id, "ai", 2_000, None);
    deliver(&subs, &v, &trial, 2_000);
    deliver(&subs, &v, &active, 2_000);
    let lagging = LaggingVendor {
        inner: vendor(),
        snapshot: old_snapshot,
    };
    assert_eq!(
        subs.reconcile(&lagging, &id),
        Err(VendorError::StaleSnapshot)
    );
    assert_eq!(state_of(&subs, &id), Some(SubscriptionState::Active));
    assert_eq!(
        subs.reconcile(&v, "sub_unknown"),
        Err(VendorError::NotFound)
    );
}

#[test]
fn concurrent_redelivery_in_any_order_converges_to_the_vendor() {
    let v = Arc::new(vendor());
    let subs = Arc::new(Subscriptions::new());
    let mut deliveries = Vec::new();
    let mut ids = Vec::new();
    for n in 0..8u128 {
        let t = 1_000 * (n as u64 + 1);
        let (id, d) = v.start_trial(org(n), "ai", t, None);
        deliveries.push(d);
        deliveries.push(v.activate(&id, "ai", t + 1, None));
        if n % 2 == 0 {
            deliveries.push(v.fail_payment(&id, t + 2));
        }
        if n % 3 == 0 {
            deliveries.push(v.cancel(&id, t + 3));
            deliveries.push(v.expire(&id, t + 4));
        }
        ids.push(id);
    }
    let deliveries = Arc::new(deliveries);
    let handles: Vec<_> = (0..6)
        .map(|w| {
            let (v, subs, deliveries) = (v.clone(), subs.clone(), deliveries.clone());
            std::thread::spawn(move || {
                let n = deliveries.len();
                let mut applied = Vec::new();
                for i in 0..n * 3 {
                    // Each worker walks the deliveries in its own order, repeating each three times.
                    let d = &deliveries[(i * (2 * w + 1) + w) % n];
                    if let Applied::Applied(_) = deliver(&subs, &v, d, 20_000) {
                        applied.push(d.event_id.clone());
                    }
                }
                applied
            })
        })
        .collect();
    let mut applied: Vec<String> = handles
        .into_iter()
        .flat_map(|h| h.join().unwrap())
        .collect();
    let total = applied.len();
    applied.sort();
    applied.dedup();
    assert_eq!(applied.len(), total, "no event is applied twice");

    subs.reconcile_all(v.as_ref()).unwrap();
    for id in &ids {
        let rec = subs.get(id).unwrap();
        let t = truth(&v, id);
        assert_eq!(
            (rec.state, rec.organization),
            (t.state, t.organization),
            "{id}"
        );
        assert!(!rec.needs_reconciliation);
    }
}
