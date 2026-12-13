// SPDX-License-Identifier: AGPL-3.0-only
//! P15.01 acceptance: the config-driven entitlement matrix and server-side resolution.
//!
//! Expected behaviour comes from blueprint §2.1–§2.2, docs/product/commercial-model.md and ADR-0012 — not from the
//! implementation:
//!
//! * the shipped matrix is the §2.1 proposal (Free: 2 mailboxes, 3 custom boxes, BYOK, no managed credits, low API
//!   limits; Pro: unlimited mailboxes with fair-use soft cap 20, unlimited boxes, medium limits; AI: as Pro plus
//!   managed credits, high limits, 7-day trial) and is marked provisional (M11 not confirmed);
//! * only a live (`active`/`grace`) stored record of a known plan grants that plan; no record, a revoked record or
//!   an unknown plan gives the default plan (never more);
//! * classification is on and identical for every plan; a document cannot switch it off;
//! * the matrix is config: another valid document changes the values; malformed documents are refused.

use billing::entitlements::{
    EntitlementMatrix, EntitlementSource, Limit, MatrixError, PROPOSED_MATRIX, RecordStatus,
    StoredEntitlement,
};

fn stored(plan: &str, status: RecordStatus) -> Option<StoredEntitlement<'_>> {
    Some(StoredEntitlement { plan, status })
}

#[test]
fn the_shipped_matrix_is_the_section_2_1_proposal() {
    let m = EntitlementMatrix::from_json(PROPOSED_MATRIX).expect("shipped matrix is valid");
    assert_eq!(m, EntitlementMatrix::proposed());
    assert_eq!(m.default_plan(), "free");
    assert_eq!(m.plan_ids().collect::<Vec<_>>(), ["ai", "free", "pro"]);

    let free = m.plan("free").unwrap();
    assert_eq!(free.mailboxes, Limit::Max(2));
    assert_eq!(free.custom_smart_boxes, Limit::Max(3));
    assert!(free.byok_ai, "BYOK on every plan (D-21)");
    assert!(!free.managed_ai_credits);
    assert_eq!(free.api_tier, "low");
    assert_eq!(free.ai_trial_days, None);

    let pro = m.plan("pro").unwrap();
    assert_eq!(pro.mailboxes, Limit::Unlimited { soft_cap: Some(20) });
    assert_eq!(pro.custom_smart_boxes, Limit::Unlimited { soft_cap: None });
    assert!(pro.byok_ai && !pro.managed_ai_credits);
    assert_eq!(pro.api_tier, "medium");
    assert_eq!(pro.ai_trial_days, None);

    let ai = m.plan("ai").unwrap();
    assert_eq!(ai.mailboxes, Limit::Unlimited { soft_cap: Some(20) });
    assert_eq!(ai.custom_smart_boxes, Limit::Unlimited { soft_cap: None });
    assert!(ai.byok_ai && ai.managed_ai_credits);
    assert_eq!(ai.api_tier, "high");
    assert_eq!(ai.ai_trial_days, Some(7));

    let e = m.resolve(None);
    assert!(
        e.provisional,
        "proposed values are never presented as final (ADR-0012)"
    );
    assert_eq!(e.config_version, 1);
}

#[test]
fn only_a_live_record_of_a_known_plan_grants_it() {
    let m = EntitlementMatrix::proposed();

    let none = m.resolve(None);
    assert_eq!(
        (none.plan.as_str(), none.source),
        ("free", EntitlementSource::Default)
    );
    assert_eq!(none.status, RecordStatus::Active);

    let ai = m.resolve(stored("ai", RecordStatus::Active));
    assert_eq!(
        (ai.plan.as_str(), ai.source),
        ("ai", EntitlementSource::Subscription)
    );
    assert_eq!(ai.values, *m.plan("ai").unwrap());

    let grace = m.resolve(stored("pro", RecordStatus::Grace));
    assert_eq!(
        (grace.plan.as_str(), grace.status),
        ("pro", RecordStatus::Grace)
    );
    assert_eq!(grace.source, EntitlementSource::Subscription);

    for denied in [
        stored("ai", RecordStatus::Revoked),
        stored("enterprise-unlimited", RecordStatus::Active),
        stored("AI", RecordStatus::Active),
        stored("", RecordStatus::Grace),
    ] {
        let e = m.resolve(denied);
        assert_eq!(e.plan, "free", "{denied:?}");
        assert_eq!(e.source, EntitlementSource::Default, "{denied:?}");
        assert_eq!(e.values, *m.plan("free").unwrap(), "{denied:?}");
    }

    assert_eq!(RecordStatus::parse("active"), Some(RecordStatus::Active));
    assert_eq!(RecordStatus::parse("grace"), Some(RecordStatus::Grace));
    assert_eq!(RecordStatus::parse("revoked"), Some(RecordStatus::Revoked));
    assert_eq!(RecordStatus::parse("ACTIVE"), None);
    assert_eq!(RecordStatus::parse(""), None);
}

#[test]
fn classification_is_identical_on_every_plan_and_cannot_be_configured() {
    let m = EntitlementMatrix::proposed();
    let mut all = vec![m.resolve(None)];
    for id in m.plan_ids() {
        all.push(m.resolve(stored(id, RecordStatus::Active)));
        all.push(m.resolve(stored(id, RecordStatus::Grace)));
    }
    assert!(
        all.iter().all(|e| e.classification),
        "classifier is free on every plan (D-04)"
    );

    let with_switch = PROPOSED_MATRIX.replacen(
        "\"byok_ai\": true,",
        "\"byok_ai\": true, \"classification\": false,",
        1,
    );
    assert_ne!(with_switch, PROPOSED_MATRIX);
    assert_eq!(
        EntitlementMatrix::from_json(&with_switch),
        Err(MatrixError::InvalidDocument)
    );
}

#[test]
fn the_matrix_is_configuration() {
    let doc = r#"{
      "config_version": 4, "provisional": false, "default_plan": "basic",
      "plans": {
        "basic": {"mailboxes": {"max": 5}, "custom_smart_boxes": {"max": 0}, "byok_ai": false,
                  "managed_ai_credits": false, "api_tier": "t1"},
        "plus":  {"mailboxes": {}, "custom_smart_boxes": {"soft_cap": 50}, "byok_ai": true,
                  "managed_ai_credits": true, "api_tier": "t2", "ai_trial_days": 14}
      }
    }"#;
    let m = EntitlementMatrix::from_json(doc).expect("valid");
    assert_eq!(m.config_version(), 4);
    let basic = m.resolve(None);
    assert_eq!(basic.plan, "basic");
    assert!(!basic.provisional);
    assert_eq!(basic.values.mailboxes, Limit::Max(5));
    assert!(
        !basic.values.custom_smart_boxes.allows_another(0),
        "a zero limit allows none"
    );
    let plus = m.resolve(stored("plus", RecordStatus::Active));
    assert_eq!(plus.values.mailboxes, Limit::Unlimited { soft_cap: None });
    assert_eq!(
        plus.values.custom_smart_boxes,
        Limit::Unlimited { soft_cap: Some(50) }
    );
    assert_eq!(plus.values.ai_trial_days, Some(14));
    assert!(m.resolve(stored("free", RecordStatus::Active)).source == EntitlementSource::Default);
}

#[test]
fn limits_block_only_at_a_hard_maximum() {
    assert!(Limit::Max(3).allows_another(0));
    assert!(Limit::Max(3).allows_another(2));
    assert!(!Limit::Max(3).allows_another(3));
    assert!(!Limit::Max(3).allows_another(250));
    assert!(
        Limit::Unlimited { soft_cap: Some(20) }.allows_another(20),
        "a soft cap never blocks"
    );
    assert!(Limit::Unlimited { soft_cap: None }.allows_another(u64::MAX - 1));
}

#[test]
fn malformed_documents_are_refused() {
    let plan = r#"{"mailboxes": {"max": 2}, "custom_smart_boxes": {"max": 3}, "byok_ai": true,
                   "managed_ai_credits": false, "api_tier": "low"}"#;
    let doc = |version: &str, default: &str, plans: &str| {
        format!(
            r#"{{"config_version": {version}, "provisional": true, "default_plan": "{default}", "plans": {plans}}}"#
        )
    };
    let ok = doc("1", "free", &format!(r#"{{"free": {plan}}}"#));
    assert!(EntitlementMatrix::from_json(&ok).is_ok());

    let cases: Vec<(String, MatrixError)> = vec![
        ("not json".into(), MatrixError::InvalidDocument),
        ("{}".into(), MatrixError::InvalidDocument),
        (
            doc("-1", "free", &format!(r#"{{"free": {plan}}}"#)),
            MatrixError::InvalidDocument,
        ),
        (
            doc("0", "free", &format!(r#"{{"free": {plan}}}"#)),
            MatrixError::InvalidVersion,
        ),
        (doc("1", "free", "{}"), MatrixError::InvalidPlan),
        (
            doc("1", "Free", &format!(r#"{{"Free": {plan}}}"#)),
            MatrixError::InvalidPlan,
        ),
        (
            doc("1", "", &format!(r#"{{"": {plan}}}"#)),
            MatrixError::InvalidPlan,
        ),
        (
            doc("1", "planı", &format!(r#"{{"planı": {plan}}}"#)),
            MatrixError::InvalidPlan,
        ),
        (
            doc("1", "pro", &format!(r#"{{"free": {plan}}}"#)),
            MatrixError::UnknownDefault,
        ),
        (
            doc(
                "1",
                "free",
                &format!(
                    r#"{{"free": {}}}"#,
                    plan.replace(r#"{"max": 2}"#, r#"{"max": 2, "soft_cap": 5}"#)
                ),
            ),
            MatrixError::InvalidLimit,
        ),
        (
            doc(
                "1",
                "free",
                &format!(
                    r#"{{"free": {}}}"#,
                    plan.replace(r#"{"max": 3}"#, r#"{"soft_cap": 0}"#)
                ),
            ),
            MatrixError::InvalidLimit,
        ),
        (
            doc(
                "1",
                "free",
                &format!(r#"{{"free": {}}}"#, plan.replace(r#""low""#, r#""  ""#)),
            ),
            MatrixError::InvalidValue,
        ),
        (
            doc(
                "1",
                "free",
                &format!(
                    r#"{{"free": {}}}"#,
                    plan.replace(r#""low""#, r#""low", "ai_trial_days": 0"#)
                ),
            ),
            MatrixError::InvalidValue,
        ),
        (
            doc(
                "1",
                "free",
                &format!(r#"{{"free": {}}}"#, plan.replace(r#""byok_ai": true,"#, "")),
            ),
            MatrixError::InvalidDocument,
        ),
        (
            doc(
                "1",
                "free",
                &format!(
                    r#"{{"free": {}}}"#,
                    plan.replace(r#""low""#, r#""low", "credits": 1000000"#)
                ),
            ),
            MatrixError::InvalidDocument,
        ),
    ];
    for (d, want) in cases {
        assert_eq!(EntitlementMatrix::from_json(&d), Err(want.clone()), "{d}");
    }
}
