// SPDX-License-Identifier: AGPL-3.0-only
//! P15.07 acceptance, part 1: the self-hosted local entitlement provider.
//!
//! Expected behaviour comes from blueprint §2.2 ("Self-hosted builds use a local entitlement provider with
//! everything unlocked and never call the official billing control plane"), §1 ("self-hosting of the full backend
//! with no feature or usage limits"), the §2.1 Self-hosted column, ADR-0012, ADR-0013 / I-12 and
//! .claude/rules/billing.md — not from the implementation:
//!
//! * an instance is self-hosted unless the operator says otherwise (the open-source image run without billing
//!   configuration must never fall back to Free plan limits);
//! * on a self-hosted instance every organization gets the one all-unlocked plan: no mailbox or custom smart box
//!   limit (not even a soft cap), BYOK on, no official managed credits (the operator's own AI provider), the
//!   operator's API limits, no trial; a stored billing record — any plan, any status — changes nothing;
//! * classification stays on (D-04);
//! * a self-hosted instance never reaches a billing vendor: no webhook is verified, no subscription is fetched
//!   or listed, so nothing in the subscription table changes;
//! * a plan matrix belongs to the official cloud; a self-hosted instance refuses one rather than enforcing it.

use std::sync::atomic::{AtomicUsize, Ordering};

use billing::deployment::{BillingDisabled, Deployment, DeploymentError};
use billing::entitlements::{
    EntitlementMatrix, EntitlementSource, Limit, RecordStatus, StoredEntitlement,
};
use billing::subscription::fake::FakeVendor;
use billing::subscription::{
    BillingEvent, BillingVendor, Subscriptions, VendorError, VendorSnapshot, WebhookError,
};
use domain::id::{OrganizationId, Uuid};

/// A vendor that counts every call: a self-hosted instance must leave it at zero.
#[derive(Default)]
struct CountingVendor {
    calls: AtomicUsize,
}

impl BillingVendor for CountingVendor {
    fn verify_webhook(&self, _: &str, _: &[u8], _: u64) -> Result<BillingEvent, WebhookError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(WebhookError::BadSignature)
    }
    fn fetch_subscription(&self, _: &str) -> Result<VendorSnapshot, VendorError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(VendorError::Unavailable)
    }
    fn list_subscriptions(&self) -> Result<Vec<String>, VendorError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(VendorError::Unavailable)
    }
}

fn org(n: u128) -> OrganizationId {
    OrganizationId::from_uuid(Uuid::v7(1, n))
}

#[test]
fn an_instance_is_self_hosted_unless_the_operator_says_official_cloud() {
    assert_eq!(Deployment::parse(None), Ok(Deployment::SelfHosted));
    assert_eq!(Deployment::parse(Some("")), Ok(Deployment::SelfHosted));
    assert_eq!(
        Deployment::parse(Some(" self_hosted ")),
        Ok(Deployment::SelfHosted)
    );
    assert_eq!(
        Deployment::parse(Some("official_cloud")),
        Ok(Deployment::OfficialCloud)
    );
    for bad in ["official", "OFFICIAL_CLOUD", "cloud", "self-hosted", "free"] {
        assert_eq!(
            Deployment::parse(Some(bad)),
            Err(DeploymentError::UnknownDeployment),
            "{bad}"
        );
    }
}

#[test]
fn self_hosted_resolves_every_organization_to_everything_unlocked() {
    let m = Deployment::SelfHosted
        .entitlements(None)
        .expect("local provider");
    assert!(m.is_local());
    assert_eq!(m, EntitlementMatrix::self_hosted());

    let e = m.resolve(None);
    assert_eq!(e.plan, "self_hosted");
    assert_eq!(e.status, RecordStatus::Active);
    assert_eq!(
        e.source,
        EntitlementSource::Default,
        "no subscription involved"
    );
    assert!(!e.provisional, "nothing here is a §2.1 proposal");
    assert!(e.classification, "classification on every plan (D-04)");
    assert_eq!(e.values.mailboxes, Limit::Unlimited { soft_cap: None });
    assert_eq!(
        e.values.custom_smart_boxes,
        Limit::Unlimited { soft_cap: None }
    );
    assert!(e.values.mailboxes.allows_another(u64::from(u32::MAX)));
    assert!(e.values.custom_smart_boxes.allows_another(1_000_000));
    assert!(e.values.byok_ai);
    assert!(
        !e.values.managed_ai_credits,
        "official managed credits never apply; the operator brings its own AI provider"
    );
    assert_eq!(e.values.api_tier, "operator");
    assert_eq!(e.values.ai_trial_days, None, "nothing to trial");

    // A stored record — even a Free plan row, a revoked row or an unknown plan — never limits a self-hosted
    // instance: the local provider does not read billing state at all.
    for (plan, status) in [
        ("free", RecordStatus::Active),
        ("free", RecordStatus::Grace),
        ("ai", RecordStatus::Revoked),
        ("self_hosted", RecordStatus::Revoked),
        ("self_hosted", RecordStatus::Active),
        ("self_hosted", RecordStatus::Grace),
        ("unknown", RecordStatus::Active),
    ] {
        assert_eq!(
            m.resolve(Some(StoredEntitlement { plan, status })),
            e,
            "{plan}/{status:?}"
        );
    }
}

#[test]
fn the_official_cloud_keeps_the_config_driven_matrix() {
    // No matrix configured: the §2.1 proposal (P15.01), never the local provider.
    let m = Deployment::OfficialCloud
        .entitlements(None)
        .expect("proposal");
    assert!(!m.is_local());
    assert_eq!(m, EntitlementMatrix::proposed());
    assert_eq!(m.resolve(None).plan, "free");
    assert_eq!(
        m.resolve(Some(StoredEntitlement {
            plan: "ai",
            status: RecordStatus::Active
        }))
        .source,
        EntitlementSource::Subscription
    );

    // An operator matrix is used as given.
    let custom = EntitlementMatrix::from_json(
        r#"{"config_version": 2, "provisional": false, "default_plan": "basic",
            "plans": {"basic": {"mailboxes": {"max": 1}, "custom_smart_boxes": {"max": 1},
                                "byok_ai": true, "managed_ai_credits": false, "api_tier": "low"}}}"#,
    )
    .expect("matrix");
    assert_eq!(
        Deployment::OfficialCloud.entitlements(Some(custom.clone())),
        Ok(custom.clone())
    );
    // A self-hosted instance refuses a plan matrix instead of enforcing plan limits.
    assert_eq!(
        Deployment::SelfHosted.entitlements(Some(custom)),
        Err(DeploymentError::MatrixOnSelfHosted)
    );
    // A matrix document can never smuggle in the local switch.
    assert!(
        EntitlementMatrix::from_json(
            r#"{"config_version": 1, "provisional": false, "default_plan": "x", "local": true,
                "plans": {"x": {"mailboxes": {}, "custom_smart_boxes": {}, "byok_ai": true,
                                "managed_ai_credits": false, "api_tier": "low"}}}"#
        )
        .is_err()
    );
}

#[test]
fn a_self_hosted_instance_never_calls_the_billing_vendor() {
    let vendor = CountingVendor::default();
    let subs = Subscriptions::new();

    assert_eq!(
        Deployment::SelfHosted.billing_vendor(&vendor).err(),
        Some(BillingDisabled)
    );
    // Every billing entry point goes through the gate first, so nothing reaches the vendor or the table.
    for _ in 0..3 {
        let gated = Deployment::SelfHosted.billing_vendor(&vendor);
        assert!(gated.is_err());
        if let Ok(v) = gated {
            let _ = subs.handle_webhook(v, "t=1,v1=00", b"{}", 1);
            let _ = subs.reconcile_all(v);
        }
    }
    assert_eq!(vendor.calls.load(Ordering::SeqCst), 0, "no vendor call");
    assert!(subs.for_organization(org(1)).is_empty());
    assert!(subs.needs_reconciliation().is_empty());
    assert_eq!(BillingDisabled.to_string(), "billing_disabled");

    // The official cloud hands the vendor through unchanged (the P15.03 sandbox works as before).
    let fake = FakeVendor::new(b"whsec-test-0123456789abcdef", 300_000);
    let through = Deployment::OfficialCloud
        .billing_vendor(&fake)
        .expect("official cloud bills");
    assert!(std::ptr::eq(through, &fake));
    let (_, d) = fake.start_trial(org(1), "ai", 10_000, Some(10_000 + 7 * 86_400_000));
    subs.handle_webhook(through, &d.signature, &d.body, 10_000)
        .expect("applied");
    assert_eq!(subs.for_organization(org(1)).len(), 1);
}
