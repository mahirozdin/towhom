// SPDX-License-Identifier: AGPL-3.0-only
//! The `WS /v1/live` session protocol (P5.11; ADR-0006, blueprint §8.3 / §13.2, I-09).
//!
//! Expected behaviour comes from docs/architecture/sync.md and docs/api/rest.md ("WS /v1/live — invalidation with
//! reconnect cursor"): the channel carries invalidations only; a client that reconnects with the cursor of the
//! last page it applied learns at once about changes committed while it was away; a pruned or unknown position
//! means `reset_required`; duplicate or stale notifications never produce a second invalidation; another tenant's
//! notifications, cursors and accounts never reach the session, and lost access ends the subscription.
//!
//! Access here is an in-memory fake; the database path (`PgFeedAccess`, NOTIFY on commit) is `change_feed.rs`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use domain::id::{MailboxAccountId, OrganizationId};
use events::cursor::{CursorKey, CursorKeyring};
use events::live::{
    AccessError, FeedAccess, LiveHub, LiveSession, LiveTransport, MAX_SUBSCRIPTIONS, ServerFrame,
    parse_notification, serve,
};
use storage::changes::FeedHead;
use tokio::sync::mpsc;

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

/// Heads the caller may read; a missing account is not found. `delay` slows every check (cancellation test).
#[derive(Clone, Default)]
struct Fake {
    heads: Arc<Mutex<HashMap<MailboxAccountId, FeedHead>>>,
    delay: Arc<Mutex<Option<Duration>>>,
}

impl Fake {
    fn set(&self, a: &str, last_seq: i64, floor_seq: i64) {
        self.heads.lock().unwrap().insert(
            acct(a),
            FeedHead {
                last_seq,
                floor_seq,
            },
        );
    }

    fn revoke(&self, a: &str) {
        self.heads.lock().unwrap().remove(&acct(a));
    }
}

impl FeedAccess for Fake {
    async fn head(&self, account: MailboxAccountId) -> Result<FeedHead, AccessError> {
        let delay = *self.delay.lock().unwrap();
        if let Some(d) = delay {
            tokio::time::sleep(d).await;
        }
        self.heads
            .lock()
            .unwrap()
            .get(&account)
            .copied()
            .ok_or(AccessError::NotFound)
    }
}

struct Setup {
    keys: Arc<CursorKeyring>,
    hub: Arc<LiveHub>,
    fake: Fake,
}

fn setup() -> Setup {
    let fake = Fake::default();
    fake.set(ACCT_A, 10, 0);
    fake.set(ACCT_A2, 3, 0);
    Setup {
        keys: Arc::new(CursorKeyring::new(CursorKey::new(1, [0x11; 32]))),
        hub: LiveHub::new(),
        fake,
    }
}

impl Setup {
    fn session(&self) -> LiveSession<Fake> {
        LiveSession::new(
            org(ORG_A),
            self.keys.clone(),
            self.hub.clone(),
            self.fake.clone(),
        )
    }

    fn sub(&self, a: &str, seq: i64) -> String {
        format!(
            r#"{{"type":"subscribe","account_id":"{a}","cursor":"{}"}}"#,
            self.keys.issue(org(ORG_A), acct(a), seq)
        )
    }
}

fn changed(a: &str) -> ServerFrame {
    ServerFrame::Changed {
        account_id: a.to_owned(),
    }
}

fn err(code: &'static str, a: Option<&str>) -> ServerFrame {
    ServerFrame::Error {
        code,
        account_id: a.map(str::to_owned),
    }
}

/// The next event, or `None` when nothing arrives within `ms`.
async fn event_within(s: &mut LiveSession<Fake>, ms: u64) -> Option<ServerFrame> {
    tokio::time::timeout(Duration::from_millis(ms), s.next_event())
        .await
        .ok()
}

#[tokio::test]
async fn subscribe_up_to_date_then_invalidated_once_per_commit() {
    let t = setup();
    let mut s = t.session();
    assert_eq!(
        s.handle(&t.sub(ACCT_A, 10)).await,
        ServerFrame::Subscribed {
            account_id: ACCT_A.into()
        }
    );
    assert_eq!(event_within(&mut s, 50).await, None, "nothing new yet");

    t.fake.set(ACCT_A, 11, 0);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 11);
    assert_eq!(event_within(&mut s, 1_000).await, Some(changed(ACCT_A)));
    // Duplicate and stale notifications (at-least-once NOTIFY, reordering) are deduped.
    t.hub.publish(org(ORG_A), acct(ACCT_A), 11);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 9);
    assert_eq!(event_within(&mut s, 50).await, None);
    // A burst coalesces into one invalidation.
    t.fake.set(ACCT_A, 14, 0);
    for seq in [12, 13, 14] {
        t.hub.publish(org(ORG_A), acct(ACCT_A), seq);
    }
    assert_eq!(event_within(&mut s, 1_000).await, Some(changed(ACCT_A)));
    assert_eq!(event_within(&mut s, 50).await, None);
    // Unsubscribed accounts stay quiet.
    assert_eq!(
        s.handle(&format!(
            r#"{{"type":"unsubscribe","account_id":"{ACCT_A}"}}"#
        ))
        .await,
        ServerFrame::Unsubscribed {
            account_id: ACCT_A.into()
        }
    );
    t.hub.publish(org(ORG_A), acct(ACCT_A), 15);
    assert_eq!(event_within(&mut s, 50).await, None);
    assert_eq!(s.handle(r#"{"type":"ping"}"#).await, ServerFrame::Pong);
}

#[tokio::test]
async fn reconnect_cursor_catches_up_and_pruned_or_unknown_positions_reset() {
    let t = setup();
    // The client applied up to 7 and disconnected; 8..10 were committed meanwhile.
    let mut s = t.session();
    assert_eq!(s.handle(&t.sub(ACCT_A, 7)).await, changed(ACCT_A));
    // No second invalidation for the same head.
    t.hub.publish(org(ORG_A), acct(ACCT_A), 10);
    assert_eq!(event_within(&mut s, 50).await, None);
    // Positions below the pruned floor, or beyond the head (another database lineage), need a snapshot.
    t.fake.set(ACCT_A, 10, 5);
    let reset = ServerFrame::ResetRequired {
        account_id: ACCT_A.into(),
    };
    assert_eq!(t.session().handle(&t.sub(ACCT_A, 4)).await, reset);
    assert_eq!(t.session().handle(&t.sub(ACCT_A, 11)).await, reset);
    let mut at_floor = t.session();
    assert_eq!(
        at_floor.handle(&t.sub(ACCT_A, 5)).await,
        changed(ACCT_A),
        "the floor itself is still a valid position"
    );
    // A reset subscription is not kept.
    let mut r = t.session();
    assert_eq!(r.handle(&t.sub(ACCT_A, 4)).await, reset);
    assert_eq!(r.subscriptions(), 0);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 12);
    assert_eq!(event_within(&mut r, 50).await, None);
}

#[tokio::test]
async fn foreign_tenants_cursors_and_accounts_never_reach_the_session() {
    let t = setup();
    let mut s = t.session();
    assert_eq!(
        s.handle(&t.sub(ACCT_A, 10)).await,
        ServerFrame::Subscribed {
            account_id: ACCT_A.into()
        }
    );
    // Another organization's commit on the same account ID wakes nobody here.
    t.fake.set(ACCT_A, 11, 0);
    t.hub.publish(org(ORG_B), acct(ACCT_A), 11);
    assert_eq!(event_within(&mut s, 50).await, None);

    // A cursor issued to organization B (stolen) or for another account is refused like an expired one.
    let stolen = t.keys.issue(org(ORG_B), acct(ACCT_A), 10);
    let mut other = t.session();
    let frame = format!(r#"{{"type":"subscribe","account_id":"{ACCT_A}","cursor":"{stolen}"}}"#);
    assert_eq!(
        other.handle(&frame).await,
        err("cursor_expired", Some(ACCT_A))
    );
    let wrong_acct = t.keys.issue(org(ORG_A), acct(ACCT_A2), 3);
    let frame =
        format!(r#"{{"type":"subscribe","account_id":"{ACCT_A}","cursor":"{wrong_acct}"}}"#);
    assert_eq!(
        other.handle(&frame).await,
        err("cursor_expired", Some(ACCT_A))
    );
    // An account the caller may not read (B's, or ungranted) is not found, never "forbidden".
    assert_eq!(
        other.handle(&t.sub(ACCT_B, 0)).await,
        err("not_found", Some(ACCT_B))
    );
    assert_eq!(other.subscriptions(), 0);
    assert_eq!(
        other
            .handle(r#"{"type":"subscribe","account_id":"not-a-uuid","cursor":"x"}"#)
            .await,
        err("not_found", Some("not-a-uuid"))
    );
}

#[tokio::test]
async fn lost_access_ends_the_subscription() {
    let t = setup();
    let mut s = t.session();
    assert_eq!(
        s.handle(&t.sub(ACCT_A, 10)).await,
        ServerFrame::Subscribed {
            account_id: ACCT_A.into()
        }
    );
    t.fake.revoke(ACCT_A);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 11);
    assert_eq!(
        event_within(&mut s, 1_000).await,
        Some(err("not_found", Some(ACCT_A)))
    );
    assert_eq!(s.subscriptions(), 0);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 12);
    assert_eq!(event_within(&mut s, 50).await, None);
}

#[tokio::test]
async fn bad_frames_and_subscription_limit() {
    let t = setup();
    let mut s = t.session();
    for bad in [
        "",
        "not json",
        r#"{"type":"subscribe"}"#,
        r#"{"type":"send","to":"x@example.com"}"#,
        r#"{"type":"ping","extra":1}"#,
        &format!(r#"{{"type":"ping","pad":"{}"}}"#, "x".repeat(5_000)),
    ] {
        assert_eq!(s.handle(bad).await, err("bad_frame", None), "{bad:?}");
    }
    // Up to MAX_SUBSCRIPTIONS accounts; one more is refused.
    for i in 0..MAX_SUBSCRIPTIONS {
        let a = format!("01900000-0000-7000-8000-{:012x}", 0x1000 + i);
        t.fake.set(&a, 0, 0);
        assert_eq!(
            s.handle(&t.sub(&a, 0)).await,
            ServerFrame::Subscribed { account_id: a }
        );
    }
    assert_eq!(
        s.handle(&t.sub(ACCT_A, 10)).await,
        err("too_many_subscriptions", Some(ACCT_A))
    );
    // Dropped sessions leave no hub entries behind.
    drop(s);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 1);
    assert_eq!(t.hub.watched_keys(), 0);
}

#[tokio::test]
async fn a_cancelled_wait_loses_no_invalidation() {
    let t = setup();
    let mut s = t.session();
    s.handle(&t.sub(ACCT_A, 10)).await;
    t.fake.set(ACCT_A, 11, 0);
    *t.fake.delay.lock().unwrap() = Some(Duration::from_millis(200));
    t.hub.publish(org(ORG_A), acct(ACCT_A), 11);
    // Cancel while the access re-check is in flight (as `serve` does when a client frame arrives).
    assert_eq!(event_within(&mut s, 20).await, None);
    *t.fake.delay.lock().unwrap() = None;
    assert_eq!(event_within(&mut s, 1_000).await, Some(changed(ACCT_A)));
}

#[test]
fn notification_payloads_parse_strictly() {
    let ok = format!("{ORG_A}:{ACCT_A}:42");
    assert_eq!(
        parse_notification(&ok),
        Some((org(ORG_A), acct(ACCT_A), 42))
    );
    for bad in [
        "".to_owned(),
        format!("{ORG_A}:{ACCT_A}"),
        format!("{ORG_A}:{ACCT_A}:0"),
        format!("{ORG_A}:{ACCT_A}:-1"),
        format!("{ORG_A}:{ACCT_A}:1:extra"),
        format!("{ORG_A}:alice@example.com:1"),
    ] {
        assert_eq!(parse_notification(&bad), None, "{bad}");
    }
    let hub = LiveHub::new();
    assert!(hub.publish_notification(&ok));
    assert!(!hub.publish_notification("garbage"));
}

async fn recv(rx: &mut mpsc::Receiver<String>) -> String {
    tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("frame in time")
        .expect("open")
}

/// In-memory text transport.
struct Pipe {
    rx: mpsc::Receiver<String>,
    tx: mpsc::Sender<String>,
}

impl LiveTransport for Pipe {
    async fn recv(&mut self) -> Option<String> {
        self.rx.recv().await
    }

    async fn send(&mut self, text: String) -> Result<(), ()> {
        self.tx.send(text).await.map_err(|_| ())
    }
}

#[tokio::test]
async fn serve_drives_a_connection_end_to_end() {
    let t = setup();
    let (client_tx, server_rx) = mpsc::channel(8);
    let (server_tx, mut client_rx) = mpsc::channel(8);
    let task = tokio::spawn(serve(
        t.session(),
        Pipe {
            rx: server_rx,
            tx: server_tx,
        },
    ));
    client_tx.send(t.sub(ACCT_A, 10)).await.unwrap();
    assert_eq!(
        recv(&mut client_rx).await,
        format!(r#"{{"type":"subscribed","account_id":"{ACCT_A}"}}"#)
    );
    t.fake.set(ACCT_A, 11, 0);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 11);
    assert_eq!(
        recv(&mut client_rx).await,
        format!(r#"{{"type":"changed","account_id":"{ACCT_A}"}}"#)
    );
    client_tx.send(r#"{"type":"ping"}"#.into()).await.unwrap();
    assert_eq!(recv(&mut client_rx).await, r#"{"type":"pong"}"#);
    client_tx.send("{".into()).await.unwrap();
    assert_eq!(
        recv(&mut client_rx).await,
        r#"{"type":"error","code":"bad_frame"}"#
    );
    // Client closes: the session ends.
    drop(client_tx);
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("session ends")
        .expect("no panic");
}

/// P21.17: an account counts as watched exactly while a session that is heard from has a subscription in force.
#[tokio::test]
async fn an_account_is_watched_while_a_subscription_is_in_force() {
    let t = setup();
    let long = Duration::from_secs(60);
    let watched = || {
        let mut w = t.hub.watched(long);
        w.sort();
        w
    };
    let (a, a2) = ((org(ORG_A), acct(ACCT_A)), (org(ORG_A), acct(ACCT_A2)));
    let mut one = t.session();
    let mut two = t.session();
    assert!(watched().is_empty(), "a session alone watches nothing");

    // Refused subscriptions are none: an unknown account, a position beyond the head.
    let foreign = "01900000-0000-7000-8000-0000000000f9";
    assert_eq!(
        one.handle(&t.sub(foreign, 0)).await,
        err("not_found", Some(foreign))
    );
    one.handle(&t.sub(ACCT_A, 99)).await;
    assert!(watched().is_empty());

    // Up to date or behind, both are in force; subscribing again is still one.
    one.handle(&t.sub(ACCT_A, 10)).await;
    one.handle(&t.sub(ACCT_A, 4)).await;
    one.handle(&t.sub(ACCT_A2, 1)).await;
    two.handle(&t.sub(ACCT_A, 10)).await;
    assert_eq!(watched(), [a, a2]);

    one.handle(&format!(
        r#"{{"type":"unsubscribe","account_id":"{ACCT_A}"}}"#
    ))
    .await;
    assert_eq!(watched(), [a, a2], "the other session still watches");
    // The grant ends: the next invalidation ends the subscription and the watch.
    t.fake.revoke(ACCT_A);
    t.hub.publish(org(ORG_A), acct(ACCT_A), 11);
    assert_eq!(
        event_within(&mut two, 2_000).await,
        Some(err("not_found", Some(ACCT_A)))
    );
    assert_eq!(watched(), [a2]);

    // A silent client is no reader, any frame of it brings it back.
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(t.hub.watched(Duration::from_millis(50)).is_empty());
    one.handle(r#"{"type":"ping"}"#).await;
    assert_eq!(t.hub.watched(Duration::from_millis(50)), [a2]);
    drop(one);
    assert!(watched().is_empty());
}
