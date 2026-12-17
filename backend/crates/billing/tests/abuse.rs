// SPDX-License-Identifier: AGPL-3.0-only
//! P15.07 acceptance, part 2: the free-tier abuse controls (blueprint §14.1, "Free-tier abuse / spam: verified
//! account, connection quotas, risk checks, per-user send limits, burst controls").
//!
//! Expected behaviour comes from §14.1, ADR-0012 ("self-hosted instances must have no feature or usage limits";
//! abuse-control amounts **[TBD]**) and .claude/rules/billing.md ("invent numbers" is a Never) — not from the
//! implementation. The numbers below are test values, not proposals:
//!
//! * nothing is limited until the operator configures it (no shipped amount);
//! * the controls apply only to the plans the configuration names (the free tier on the official cloud); a paid
//!   plan is not held back by them;
//! * an unverified account and an account under a risk hold can neither connect a mailbox nor send;
//! * connection attempts per user, sends per user and a short burst window are counted per user; a refused
//!   attempt consumes nothing, the refusal says when to retry, a new window starts afresh, users never share a
//!   budget;
//! * a self-hosted instance refuses an abuse configuration and never limits anybody.

use billing::abuse::{AbuseAction, AbuseConfig, AbuseConfigError, AbuseGuard, Actor, Refusal};
use billing::deployment::Deployment;
use billing::entitlements::{EntitlementMatrix, Entitlements, RecordStatus, StoredEntitlement};
use billing::quota::Limit;
use domain::id::{UserId, Uuid};

const S: u64 = 1_000;

fn user(n: u128) -> UserId {
    UserId::from_uuid(Uuid::v7(1, n))
}

fn verified(n: u128) -> Actor {
    Actor {
        user: user(n),
        verified: true,
        risk_hold: false,
    }
}

fn free() -> Entitlements {
    EntitlementMatrix::proposed().resolve(None)
}

fn pro() -> Entitlements {
    EntitlementMatrix::proposed().resolve(Some(StoredEntitlement {
        plan: "pro",
        status: RecordStatus::Active,
    }))
}

/// Free tier: verified accounts, 2 connection attempts per minute, 5 sends per hour, at most 2 sends per 10 s.
fn config() -> AbuseConfig {
    AbuseConfig {
        plans: vec!["free".to_owned()],
        require_verified_account: true,
        connection_attempts: Some(Limit {
            requests: 2,
            window_ms: 60 * S,
        }),
        sends: Some(Limit {
            requests: 5,
            window_ms: 3_600 * S,
        }),
        send_burst: Some(Limit {
            requests: 2,
            window_ms: 10 * S,
        }),
    }
}

fn official() -> AbuseGuard {
    AbuseGuard::new(Deployment::OfficialCloud, config()).expect("valid config")
}

#[test]
fn nothing_is_limited_until_the_operator_configures_it() {
    let off = AbuseConfig::off();
    assert!(off.is_off());
    assert_eq!(AbuseConfig::default(), off);
    let g = AbuseGuard::new(Deployment::OfficialCloud, off).expect("off");
    let unverified = Actor {
        user: user(1),
        verified: false,
        risk_hold: false,
    };
    for i in 0..1_000 {
        assert_eq!(g.check(&free(), &unverified, AbuseAction::Send, i), Ok(()));
        assert_eq!(
            g.check(&free(), &unverified, AbuseAction::ConnectMailbox, i),
            Ok(())
        );
    }
}

#[test]
fn unverified_accounts_and_risk_holds_are_refused_on_the_free_tier_only() {
    let g = official();
    let unverified = Actor {
        user: user(1),
        verified: false,
        risk_hold: false,
    };
    let held = Actor {
        user: user(2),
        verified: true,
        risk_hold: true,
    };
    for action in [AbuseAction::ConnectMailbox, AbuseAction::Send] {
        assert_eq!(
            g.check(&free(), &unverified, action, 0),
            Err(Refusal::UnverifiedAccount)
        );
        assert_eq!(g.check(&free(), &held, action, 0), Err(Refusal::RiskHold));
        // A paid plan is not a free-tier abuse case.
        assert_eq!(g.check(&pro(), &unverified, action, 0), Ok(()));
        assert_eq!(g.check(&pro(), &held, action, 0), Ok(()));
    }
    assert_eq!(Refusal::UnverifiedAccount.code(), "unverified_account");
    assert_eq!(Refusal::RiskHold.code(), "risk_hold");
    assert_eq!(Refusal::RiskHold.retry_after_s(), None);
    // The refusals consumed nothing: once verified, the user has the full connection budget.
    let a = verified(1);
    assert_eq!(g.check(&free(), &a, AbuseAction::ConnectMailbox, 0), Ok(()));
    assert_eq!(g.check(&free(), &a, AbuseAction::ConnectMailbox, 0), Ok(()));
}

#[test]
fn connection_attempts_are_a_per_user_quota() {
    let g = official();
    let a = verified(1);
    let b = verified(2);
    assert_eq!(g.check(&free(), &a, AbuseAction::ConnectMailbox, 0), Ok(()));
    assert_eq!(
        g.check(&free(), &a, AbuseAction::ConnectMailbox, 5 * S),
        Ok(())
    );
    // Third attempt inside the minute: refused, retry when the window that began at 0 ends.
    assert_eq!(
        g.check(&free(), &a, AbuseAction::ConnectMailbox, 20 * S),
        Err(Refusal::ConnectionQuota { retry_after_s: 40 })
    );
    assert_eq!(
        g.check(&free(), &a, AbuseAction::ConnectMailbox, 59_500),
        Err(Refusal::ConnectionQuota { retry_after_s: 1 })
    );
    // Another user has their own budget; sending is a separate budget.
    assert_eq!(
        g.check(&free(), &b, AbuseAction::ConnectMailbox, 20 * S),
        Ok(())
    );
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, 20 * S), Ok(()));
    // A new window starts afresh.
    assert_eq!(
        g.check(&free(), &a, AbuseAction::ConnectMailbox, 60 * S),
        Ok(())
    );
    // The paid plan is not counted at all.
    for t in 0..10 {
        assert_eq!(g.check(&pro(), &a, AbuseAction::ConnectMailbox, t), Ok(()));
    }
    assert_eq!(
        Refusal::ConnectionQuota { retry_after_s: 3 }.retry_after_s(),
        Some(3)
    );
}

#[test]
fn sends_have_a_per_user_limit_and_a_burst_control() {
    let g = official();
    let a = verified(1);
    // Burst: 2 within 10 s, the third waits for the burst window.
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, 0), Ok(()));
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, S), Ok(()));
    assert_eq!(
        g.check(&free(), &a, AbuseAction::Send, 2 * S),
        Err(Refusal::SendBurst { retry_after_s: 8 })
    );
    // The burst refusal consumed nothing from the hourly limit: three more sends fit (5 in all).
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, 10 * S), Ok(()));
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, 11 * S), Ok(()));
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, 20 * S), Ok(()));
    // The hourly limit is reached: refused until the hour that began at 0 ends, even with burst room.
    assert_eq!(
        g.check(&free(), &a, AbuseAction::Send, 40 * S),
        Err(Refusal::SendLimit {
            retry_after_s: 3_560
        })
    );
    // When both are exhausted the later retry wins.
    let tight = AbuseGuard::new(
        Deployment::OfficialCloud,
        AbuseConfig {
            sends: Some(Limit {
                requests: 2,
                window_ms: 3_600 * S,
            }),
            ..config()
        },
    )
    .expect("valid config");
    assert_eq!(tight.check(&free(), &a, AbuseAction::Send, 0), Ok(()));
    assert_eq!(tight.check(&free(), &a, AbuseAction::Send, 0), Ok(()));
    assert_eq!(
        tight.check(&free(), &a, AbuseAction::Send, S),
        Err(Refusal::SendLimit {
            retry_after_s: 3_599
        })
    );
    // Other users are unaffected; after the hour the user sends again.
    assert_eq!(
        g.check(&free(), &verified(2), AbuseAction::Send, 40 * S),
        Ok(())
    );
    assert_eq!(g.check(&free(), &a, AbuseAction::Send, 3_600 * S), Ok(()));
    assert_eq!(Refusal::SendLimit { retry_after_s: 1 }.code(), "send_limit");
    assert_eq!(Refusal::SendBurst { retry_after_s: 1 }.code(), "send_burst");
    assert_eq!(
        Refusal::ConnectionQuota { retry_after_s: 1 }.code(),
        "connection_quota"
    );
}

#[test]
fn a_self_hosted_instance_has_no_abuse_limits() {
    assert_eq!(
        AbuseGuard::new(Deployment::SelfHosted, config()).err(),
        Some(AbuseConfigError::SelfHostedLimits)
    );
    let g = AbuseGuard::new(Deployment::SelfHosted, AbuseConfig::off()).expect("off");
    let local = EntitlementMatrix::self_hosted().resolve(None);
    let anyone = Actor {
        user: user(1),
        verified: false,
        risk_hold: true,
    };
    for t in 0..100 {
        assert_eq!(g.check(&local, &anyone, AbuseAction::Send, t), Ok(()));
        assert_eq!(
            g.check(&local, &anyone, AbuseAction::ConnectMailbox, t),
            Ok(())
        );
    }
}

#[test]
fn abuse_configuration_is_a_validated_document() {
    let doc = r#"{"plans": ["free"], "require_verified_account": true,
                  "connection_attempts": {"count": 2, "window_s": 60},
                  "sends": {"count": 5, "window_s": 3600},
                  "send_burst": {"count": 2, "window_s": 10}}"#;
    assert_eq!(AbuseConfig::from_json(doc), Ok(config()));
    // Every control is optional; an empty document is the "off" configuration.
    assert_eq!(AbuseConfig::from_json("{}"), Ok(AbuseConfig::off()));
    for bad in [
        "not json",
        r#"{"unknown": 1}"#,
        r#"{"plans": ["free"], "sends": {"count": 5}}"#,
        r#"{"plans": ["free"], "sends": {"count": 5, "window_s": 0}}"#,
        r#"{"plans": ["free"], "sends": {"count": 0, "window_s": 60}}"#,
        r#"{"plans": ["Free!"]}"#,
        r#"{"plans": [""]}"#,
        // Controls without a plan to apply them to would silently do nothing.
        r#"{"require_verified_account": true}"#,
        r#"{"plans": [], "sends": {"count": 5, "window_s": 60}}"#,
    ] {
        assert_eq!(
            AbuseConfig::from_json(bad),
            Err(AbuseConfigError::InvalidDocument),
            "{bad}"
        );
    }
    assert_eq!(
        AbuseConfigError::SelfHostedLimits.to_string(),
        "self_hosted_limits"
    );
}

/// P15.08: the service reads the verification and risk signals only when the guard binds the organization's plan.
#[test]
fn the_guard_says_when_it_binds_a_plan() {
    let off = AbuseGuard::off();
    assert!(off.is_off());
    assert!(!off.applies_to("free"));
    let unverified = Actor {
        user: user(7),
        verified: false,
        risk_hold: true,
    };
    for _ in 0..5 {
        assert_eq!(
            off.check(&free(), &unverified, AbuseAction::Send, 0),
            Ok(())
        );
    }
    let g = official();
    assert!(!g.is_off());
    assert!(g.applies_to("free"));
    assert!(!g.applies_to("pro"));
    assert!(!g.applies_to(""));
    assert!(!g.applies_to("FREE"));
}
