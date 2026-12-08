// SPDX-License-Identifier: AGPL-3.0-only
//! P2.03 acceptance (JMAP half): the JMAP behaviours ADR-0006 depends on, probed against the Stalwart
//! reference server — session discovery, `Email/changes` (created/updated/destroyed and paging), the
//! `cannotCalculateChanges` fallback signal, `ifInState` optimistic concurrency and EventSource push.
//! Every test works in its own uniquely named mailbox with synthetic drafts (I-15). Account state is shared
//! by tests running in parallel, so assertions look for this test's own ids rather than exact change lists.
//! Run through `npm --prefix spikes/G-05 test`.

use serde_json::{Value, json};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use towhom_spike_g05::{Config, JmapClient, JmapError, JmapSession};

fn unique(label: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("g05-{label}-{nanos}")
}

fn connect() -> (JmapClient, JmapSession) {
    let cfg = Config::from_env();
    let client = JmapClient::new(&cfg.jmap_url, &cfg.user, &cfg.password);
    let session = client.session().expect("JMAP session");
    (client, session)
}

/// Runs one method call and returns `(name, arguments)` of its single response.
fn one(client: &JmapClient, s: &JmapSession, method: &str, args: Value) -> (String, Value) {
    let r = client
        .call(s, json!([[method, args, "0"]]))
        .unwrap_or_else(|e| panic!("{method}: {e:?}"));
    assert_eq!(r.len(), 1, "{method}: {r:?}");
    (
        r[0][0].as_str().unwrap_or_default().to_string(),
        r[0][1].clone(),
    )
}

fn ok(client: &JmapClient, s: &JmapSession, method: &str, args: Value) -> Value {
    let (name, v) = one(client, s, method, args);
    assert_eq!(name, method, "{method} failed: {v}");
    v
}

fn create_mailbox(client: &JmapClient, s: &JmapSession, name: &str) -> String {
    let v = ok(
        client,
        s,
        "Mailbox/set",
        json!({"accountId": s.mail_account_id, "create": {"m": {"name": name}}}),
    );
    v["created"]["m"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("Mailbox/set create: {v}"))
        .to_string()
}

fn draft(mailbox: &str, subject: &str) -> Value {
    json!({
        "mailboxIds": {mailbox: true},
        "keywords": {"$draft": true},
        "from": [{"name": "Alice", "email": "alice@towhom.test"}],
        "to": [{"email": "alice@towhom.test"}],
        "subject": subject,
        "bodyValues": {"b": {"value": "Synthetic G-05 draft — ğüş"}},
        "textBody": [{"partId": "b", "type": "text/plain"}],
    })
}

fn email_state(client: &JmapClient, s: &JmapSession) -> String {
    let v = ok(
        client,
        s,
        "Email/get",
        json!({"accountId": s.mail_account_id, "ids": []}),
    );
    v["state"].as_str().expect("Email/get state").to_string()
}

/// Creates one draft; returns (email id, oldState, newState) of the Email/set.
fn create_draft(
    client: &JmapClient,
    s: &JmapSession,
    mailbox: &str,
    subject: &str,
) -> (String, String, String) {
    let v = ok(
        client,
        s,
        "Email/set",
        json!({"accountId": s.mail_account_id, "create": {"k": draft(mailbox, subject)}}),
    );
    let id = v["created"]["k"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("Email/set create: {v}"))
        .to_string();
    (
        id,
        v["oldState"].as_str().unwrap_or_default().to_string(),
        v["newState"].as_str().unwrap_or_default().to_string(),
    )
}

fn ids(v: &Value, key: &str) -> Vec<String> {
    v[key]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Email/changes from `since`, following `hasMoreChanges` to the end; returns (created, updated, destroyed, pages).
fn all_changes(
    client: &JmapClient,
    s: &JmapSession,
    since: &str,
    max: Option<u32>,
) -> (Vec<String>, Vec<String>, Vec<String>, usize) {
    let (mut c, mut u, mut d, mut pages) = (vec![], vec![], vec![], 0);
    let mut state = since.to_string();
    loop {
        let mut args = json!({"accountId": s.mail_account_id, "sinceState": state});
        if let Some(m) = max {
            args["maxChanges"] = json!(m);
        }
        let v = ok(client, s, "Email/changes", args);
        pages += 1;
        c.extend(ids(&v, "created"));
        u.extend(ids(&v, "updated"));
        d.extend(ids(&v, "destroyed"));
        let next = v["newState"].as_str().expect("newState").to_string();
        assert_eq!(
            v["oldState"].as_str(),
            Some(state.as_str()),
            "oldState echoes sinceState: {v}"
        );
        if !v["hasMoreChanges"].as_bool().unwrap_or(false) {
            return (c, u, d, pages);
        }
        assert_ne!(next, state, "hasMoreChanges must advance the state");
        state = next;
        assert!(pages < 1000, "paging does not terminate");
    }
}

#[test]
fn discovery_session_advertises_mail_push_and_limits() {
    let (_, s) = connect();
    // RFC 8620 §2.2: /.well-known/jmap → session (the client follows the redirect with credentials, P2.01).
    for cap in [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
        "urn:ietf:params:jmap:submission",
    ] {
        assert!(
            s.capabilities.iter().any(|c| c == cap),
            "{cap}: {:?}",
            s.capabilities
        );
    }
    for var in ["{types}", "{closeafter}", "{ping}"] {
        assert!(
            s.event_source_url.contains(var),
            "eventSourceUrl template: {}",
            s.event_source_url
        );
    }
    assert!(!s.state.is_empty(), "session state");
    let core = &s.raw["capabilities"]["urn:ietf:params:jmap:core"];
    for limit in [
        "maxConcurrentRequests",
        "maxCallsInRequest",
        "maxObjectsInGet",
        "maxObjectsInSet",
    ] {
        assert!(core[limit].as_u64().unwrap_or(0) > 0, "{limit} in {core}");
    }
    println!(
        "G05 discovery: core limits {core}; websocket {}; eventSourceUrl {}",
        s.raw["capabilities"]["urn:ietf:params:jmap:websocket"], s.event_source_url
    );
}

#[test]
fn email_changes_reports_created_updated_destroyed_and_pages() {
    let (client, s) = connect();
    let mb = create_mailbox(&client, &s, &unique("changes"));
    let start = email_state(&client, &s);

    let (a, _, _) = create_draft(&client, &s, &mb, "changes a");
    let (b, _, _) = create_draft(&client, &s, &mb, "changes b");
    let (c, _, _) = create_draft(&client, &s, &mb, "changes c");
    let (created, _, _, _) = all_changes(&client, &s, &start, None);
    for id in [&a, &b, &c] {
        assert!(
            created.contains(id),
            "{id} created since {start}: {created:?}"
        );
    }

    // Paging: maxChanges 1 must still reach every created id across several pages.
    let (paged, _, _, pages) = all_changes(&client, &s, &start, Some(1));
    for id in [&a, &b, &c] {
        assert!(paged.contains(id), "{id} reached by paging: {paged:?}");
    }
    assert!(
        pages >= 3,
        "maxChanges 1 over ≥ 3 changes needs ≥ 3 pages, got {pages}"
    );

    let mid = email_state(&client, &s);
    let v = ok(
        &client,
        &s,
        "Email/set",
        json!({"accountId": s.mail_account_id,
               "update": {&a: {"keywords/$seen": true}},
               "destroy": [&b]}),
    );
    assert!(v["updated"].get(&a).is_some(), "update: {v}");
    assert_eq!(ids(&v, "destroyed"), vec![b.clone()], "destroy: {v}");
    let (created2, updated2, destroyed2, _) = all_changes(&client, &s, &mid, None);
    assert!(
        updated2.contains(&a),
        "flag change shows as updated: {updated2:?}"
    );
    assert!(destroyed2.contains(&b), "destroyed: {destroyed2:?}");
    assert!(
        !created2.contains(&a) && !created2.contains(&c),
        "nothing of ours re-created: {created2:?}"
    );

    // Created and destroyed inside one window: RFC 8620 §5.2 lets the server omit it or report it as
    // destroyed; it must never come back as a live "created" id only.
    let (created_all, _, destroyed_all, _) = all_changes(&client, &s, &start, None);
    assert!(
        destroyed_all.contains(&b) || !created_all.contains(&b),
        "created-then-destroyed b: created {created_all:?} destroyed {destroyed_all:?}"
    );
    println!(
        "G05 Email/changes: {pages} pages with maxChanges 1; created-then-destroyed id in created={} destroyed={}",
        created_all.contains(&b),
        destroyed_all.contains(&b)
    );
}

#[test]
fn unknown_or_malformed_state_is_a_resync_signal() {
    let (client, s) = connect();
    let current = email_state(&client, &s);
    // A well-formed state the server never issued (far ahead of the current change id).
    let (name, v) = one(
        &client,
        &s,
        "Email/changes",
        json!({"accountId": s.mail_account_id, "sinceState": "szzzzzzz"}),
    );
    assert_eq!(name, "error", "{v}");
    assert_eq!(v["type"], "cannotCalculateChanges", "{v}");

    // A string that is not a Stalwart state at all is `invalidArguments`, not `cannotCalculateChanges`:
    // the engine must treat both (and any other error on */changes) as "full resync of this type".
    for bad in ["bogus", "s0", ""] {
        let (name, v) = one(
            &client,
            &s,
            "Email/changes",
            json!({"accountId": s.mail_account_id, "sinceState": bad}),
        );
        assert_eq!(name, "error", "{bad:?}: {v}");
        assert!(
            v["type"] == "invalidArguments" || v["type"] == "cannotCalculateChanges",
            "{bad:?}: {v}"
        );
    }

    // The current state is never an error, and the same holds for Mailbox/changes and Thread/changes.
    let v = ok(
        &client,
        &s,
        "Email/changes",
        json!({"accountId": s.mail_account_id, "sinceState": current}),
    );
    assert_eq!(v["oldState"], json!(current));
    for ty in ["Mailbox", "Thread"] {
        let (name, v) = one(
            &client,
            &s,
            &format!("{ty}/changes"),
            json!({"accountId": s.mail_account_id, "sinceState": "szzzzzzz"}),
        );
        assert_eq!(
            (name.as_str(), &v["type"]),
            ("error", &json!("cannotCalculateChanges")),
            "{ty}: {v}"
        );
    }
}

#[test]
fn if_in_state_rejects_a_stale_write_and_applies_a_current_one() {
    let (client, s) = connect();
    let mb = create_mailbox(&client, &s, &unique("ifinstate"));
    let (_, old, _) = create_draft(&client, &s, &mb, "advance the state");
    // `old` is the state before that write, so it is stale now.
    let subject = unique("stale");
    let (name, v) = one(
        &client,
        &s,
        "Email/set",
        json!({"accountId": s.mail_account_id, "ifInState": old,
               "create": {"k": draft(&mb, &subject)}}),
    );
    assert_eq!(
        name, "error",
        "stale ifInState must fail the whole call: {v}"
    );
    assert_eq!(v["type"], "stateMismatch", "{v}");
    let q = ok(
        &client,
        &s,
        "Email/query",
        json!({"accountId": s.mail_account_id, "filter": {"inMailbox": mb}}),
    );
    assert_eq!(
        ids(&q, "ids").len(),
        1,
        "the rejected create left nothing behind: {q}"
    );

    // With the current state the write applies. Parallel tests move the shared account state, so a
    // stateMismatch here is retried with a fresh state (that is exactly the engine's retry path).
    let mut applied = None;
    for _ in 0..10 {
        let cur = email_state(&client, &s);
        let (name, v) = one(
            &client,
            &s,
            "Email/set",
            json!({"accountId": s.mail_account_id, "ifInState": cur,
                   "create": {"k": draft(&mb, "current")}}),
        );
        if name == "Email/set" {
            assert_eq!(v["oldState"], json!(cur), "{v}");
            applied = Some(v);
            break;
        }
        assert_eq!(v["type"], "stateMismatch", "{v}");
    }
    assert!(applied.is_some(), "a write with the current state applies");
}

#[test]
fn event_source_pushes_state_change_after_a_write() {
    let (client, s) = connect();
    let mb = create_mailbox(&client, &s, &unique("push"));
    let before = email_state(&client, &s);
    let mut es = client
        .event_source(&s, "Email", "no", 0)
        .expect("open EventSource");
    let t0 = Instant::now();
    let (id, _, _) = create_draft(&client, &s, &mb, "push");
    let deadline = t0 + Duration::from_secs(10);
    let mut pushed = None;
    while Instant::now() < deadline {
        let Some(ev) = es
            .next_event(deadline.saturating_duration_since(Instant::now()))
            .expect("stream stays open")
        else {
            break;
        };
        assert_eq!(ev.event, "state", "{ev:?}");
        assert_eq!(ev.data["@type"], "StateChange", "{ev:?}");
        if let Some(st) = ev.data["changed"][&s.mail_account_id]["Email"].as_str()
            && st != before
        {
            pushed = Some((st.to_string(), t0.elapsed()));
            break;
        }
    }
    let (state, latency) = pushed.expect("an Email StateChange within 10 s of the write");
    // The pushed state is a real cursor: changes from `before` up to it include the new draft.
    let (created, _, _, _) = all_changes(&client, &s, &before, None);
    assert!(
        created.contains(&id),
        "{id} in changes up to {state}: {created:?}"
    );
    println!(
        "G05 EventSource: StateChange {latency:?} after Email/set (eventSourceThrottle default 1 s)"
    );
}

#[test]
fn event_source_closeafter_state_ends_the_stream() {
    let (client, s) = connect();
    let mb = create_mailbox(&client, &s, &unique("closeafter"));
    let mut es = client
        .event_source(&s, "Email", "state", 0)
        .expect("open EventSource");
    create_draft(&client, &s, &mb, "closeafter");
    let ev = es
        .next_event(Duration::from_secs(10))
        .expect("stream")
        .expect("one state event");
    assert_eq!(ev.event, "state");
    match es.next_event(Duration::from_secs(5)) {
        Err(JmapError::Closed) => {}
        other => panic!("closeafter=state must end the stream after one event, got {other:?}"),
    }
}

#[test]
fn event_source_ping_interval_is_clamped_by_the_server() {
    let (client, s) = connect();
    // Ask for a 1 s ping; the server reports the interval it actually uses in the ping data.
    let mut es = client
        .event_source(&s, "Email", "no", 1)
        .expect("open EventSource");
    let t0 = Instant::now();
    let deadline = t0 + Duration::from_secs(45);
    loop {
        let ev = es
            .next_event(deadline.saturating_duration_since(Instant::now()))
            .expect("stream stays open")
            .expect("a ping within 45 s");
        if ev.event == "ping" {
            let interval = ev.data["interval"].as_u64().expect("ping interval");
            assert!(interval >= 1, "{ev:?}");
            println!(
                "G05 EventSource ping: requested 1 s, server interval {interval} s, first ping after {:?}",
                t0.elapsed()
            );
            break;
        }
    }
}
