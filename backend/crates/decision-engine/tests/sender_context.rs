// SPDX-License-Identifier: AGPL-3.0-only
//! P9.01 acceptance: decayed `sender_context` (docs/architecture/decision-engine.md "Personalization without
//! rules"). Counters decay exponentially with a fixed half-life; facts reach the model as coarse buckets, never as
//! boosts. Opening a message is not an input at all.

use decision_engine::{
    DecayedCounters, LastContact, Level, REPLY_HALF_LIFE_DAYS, RepliesTotal, SenderContext,
};

const NOW: i64 = 1_796_814_000;
const DAY: i64 = 86_400;

#[test]
fn a_reply_halves_after_one_half_life() {
    let mut c = SenderContext::default();
    c.observe_reply(NOW);
    let later = NOW + (REPLY_HALF_LIFE_DAYS * DAY as f64) as i64;
    assert!((c.counters.replies_at(later) - 0.5).abs() < 1e-9);
    assert!((c.counters.replies_at(NOW) - 1.0).abs() < 1e-12);
}

#[test]
fn observation_order_does_not_change_the_counters() {
    let times = [NOW - 50 * DAY, NOW - 3 * DAY, NOW - 20 * DAY, NOW - DAY];
    let mut a = SenderContext::default();
    for t in times {
        a.observe_reply(t);
    }
    let mut b = SenderContext::default();
    let mut sorted = times;
    sorted.sort_unstable();
    for t in sorted {
        b.observe_reply(t);
    }
    assert!((a.counters.replies_at(NOW) - b.counters.replies_at(NOW)).abs() < 1e-9);
    assert_eq!(a.reply_count, 4);
    assert_eq!(a.last_contact_at, Some(NOW - DAY));
    assert_eq!(a.facts(NOW), b.facts(NOW));
}

#[test]
fn received_mail_is_not_contact_by_the_user() {
    let mut c = SenderContext::default();
    c.observe_received(NOW - DAY);
    let f = c.facts(NOW);
    assert_eq!(f.last_contact, LastContact::Never);
    assert!(!f.replied_before);
    assert_eq!(f.recent_received, Level::Low);
    assert_eq!(f.recent_replies, Level::None);
}

#[test]
fn buckets_follow_the_documented_boundaries() {
    // replies_total: 0 | 1 | 2-5 | 6-20 | 21+
    for (n, want) in [
        (0, RepliesTotal::Zero),
        (1, RepliesTotal::One),
        (2, RepliesTotal::Few),
        (5, RepliesTotal::Few),
        (6, RepliesTotal::Many),
        (20, RepliesTotal::Many),
        (21, RepliesTotal::Lots),
    ] {
        assert_eq!(RepliesTotal::of(n), want, "{n}");
    }
    // Decayed level: none < 0.25 ≤ low < 1.5 ≤ medium < 5 ≤ high.
    for (v, want) in [
        (0.0, Level::None),
        (0.249, Level::None),
        (0.25, Level::Low),
        (1.499, Level::Low),
        (1.5, Level::Medium),
        (4.999, Level::Medium),
        (5.0, Level::High),
    ] {
        assert_eq!(Level::of(v), want, "{v}");
    }
    // last_contact: day < 1 d ≤ week < 7 d ≤ month < 30 d ≤ quarter < 90 d ≤ year < 365 d ≤ older.
    for (age, want) in [
        (0, LastContact::Day),
        (DAY - 1, LastContact::Day),
        (DAY, LastContact::Week),
        (7 * DAY, LastContact::Month),
        (30 * DAY, LastContact::Quarter),
        (90 * DAY, LastContact::Year),
        (365 * DAY, LastContact::Older),
    ] {
        assert_eq!(LastContact::since(Some(NOW - age), NOW), want, "{age}");
    }
    assert_eq!(LastContact::since(None, NOW), LastContact::Never);
    // A contact time after `now` (clock skew) counts as the most recent bucket, never as negative age.
    assert_eq!(LastContact::since(Some(NOW + DAY), NOW), LastContact::Day);
}

#[test]
fn malformed_stored_counters_are_rejected_not_guessed() {
    for bad in [
        "{}",
        r#"{"v":1,"as_of":1,"replies":-1.0,"received":0.0}"#,
        r#"{"v":2,"as_of":1,"replies":0.0,"received":0.0}"#,
        "not json",
    ] {
        assert!(DecayedCounters::from_json(bad).is_none(), "{bad}");
    }
}

#[test]
fn reset_clears_every_personal_statistic() {
    let mut c = SenderContext::default();
    c.observe_reply(NOW);
    c.observe_received(NOW);
    c.reset();
    assert_eq!(c, SenderContext::default());
}
