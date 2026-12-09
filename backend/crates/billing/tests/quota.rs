// SPDX-License-Identifier: AGPL-3.0-only
//! P5.13 acceptance: one request quota for every surface (I-11). Expected values come from
//! billing::quota's contract (docs/api/rest.md: limits per organization, user, agent and mailbox; 429 with
//! Retry-After), not from the implementation.

use billing::quota::{Exceeded, Limit, Quota, QuotaConfig, Subject};
use domain::id::{MailboxAccountId, OrganizationId, UserId, Uuid};

fn org(n: u128) -> OrganizationId {
    OrganizationId::from_uuid(Uuid::v7(1, n))
}
fn user(n: u128) -> UserId {
    UserId::from_uuid(Uuid::v7(2, n))
}
fn mailbox(n: u128) -> MailboxAccountId {
    MailboxAccountId::from_uuid(Uuid::v7(3, n))
}

const MINUTE: u64 = 60_000;

#[test]
fn unlimited_by_default_no_invented_limit() {
    let q = Quota::new(QuotaConfig::unlimited());
    for i in 0..10_000 {
        assert!(
            q.check(&[Subject::Organization(org(1)), Subject::User(user(1))], i)
                .is_ok()
        );
    }
    assert_eq!(q.tracked(), 0, "nothing is tracked without a limit");
}

#[test]
fn user_limit_refuses_with_retry_after_and_resets() {
    let q = Quota::new(QuotaConfig {
        user: Some(Limit {
            requests: 3,
            window_ms: MINUTE,
        }),
        ..QuotaConfig::default()
    });
    let s = [Subject::User(user(1))];
    for t in [0, 10, 20] {
        assert!(q.check(&s, t).is_ok());
    }
    assert_eq!(
        q.check(&s, 30_500),
        Err(Exceeded {
            subject: "user",
            retry_after_s: 30
        })
    );
    // 59 999 ms after the window start: still refused, at least 1 s to wait.
    assert_eq!(q.check(&s, 59_999).unwrap_err().retry_after_s, 1);
    assert!(q.check(&s, MINUTE).is_ok(), "a new window starts");
    // Another user is independent.
    assert!(q.check(&[Subject::User(user(2))], 30_000).is_ok());
}

#[test]
fn a_refused_request_consumes_nothing_from_the_other_subjects() {
    let q = Quota::new(QuotaConfig {
        organization: Some(Limit {
            requests: 2,
            window_ms: MINUTE,
        }),
        mailbox: Some(Limit {
            requests: 1,
            window_ms: MINUTE,
        }),
        ..QuotaConfig::default()
    });
    let o = Subject::Organization(org(1));
    assert!(q.check(&[o, Subject::Mailbox(mailbox(1))], 0).is_ok());
    // Mailbox 1 is exhausted: the organization must not be charged for the refused call.
    for _ in 0..5 {
        assert_eq!(
            q.check(&[o, Subject::Mailbox(mailbox(1))], 1)
                .unwrap_err()
                .subject,
            "mailbox"
        );
    }
    assert!(q.check(&[o, Subject::Mailbox(mailbox(2))], 2).is_ok());
    assert_eq!(q.check(&[o], 3).unwrap_err().subject, "organization");
}

#[test]
fn tenants_do_not_share_a_budget() {
    let q = Quota::new(QuotaConfig {
        organization: Some(Limit {
            requests: 1,
            window_ms: MINUTE,
        }),
        ..QuotaConfig::default()
    });
    assert!(q.check(&[Subject::Organization(org(1))], 0).is_ok());
    assert!(q.check(&[Subject::Organization(org(1))], 1).is_err());
    assert!(q.check(&[Subject::Organization(org(2))], 1).is_ok());
}

#[test]
fn zero_requests_refuses_everything() {
    let q = Quota::new(QuotaConfig {
        agent: Some(Limit {
            requests: 0,
            window_ms: 1_000,
        }),
        ..QuotaConfig::default()
    });
    assert_eq!(
        q.check(&[Subject::Agent(Uuid::v7(9, 9))], 0),
        Err(Exceeded {
            subject: "agent",
            retry_after_s: 1
        })
    );
}
