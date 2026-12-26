// SPDX-License-Identifier: AGPL-3.0-only
//! P17.01 chaos suite of the API process (blueprint §16.2 "circuit breakers isolate provider outages", §5.6
//! stateless API, ADR-0007 PostgreSQL as the only state; docs/benchmarks/load-and-chaos.md). Built as the
//! `chaos_api` integration test of `backend/bin/api` (`[[test]]` there), so it drives the real `towhom-api` binary.
//! Provider outages, worker crashes, lease takeover and stale cursors are the sync chaos suite's
//! (`backend/crates/provider-sync/tests/chaos.rs`, P8.11); decision-model crashes are `decision-engine`'s
//! availability tests (P9.05). This suite adds the process and database failures.
//!
//! Expected behaviour (from the blueprint and the API contract, not from the implementation):
//!
//! * **API crash under load:** the API holds no state of its own, so a SIGKILLed process restarted on the same
//!   address serves again; while it is down clients only fail to connect (never a wrong answer); a cursor issued by
//!   the dead process continues on the new one and delivers every change committed while it was down, once, in
//!   order (nothing lost, nothing resurrected). The restart time is measured.
//! * **Database outage:** while PostgreSQL is unreachable the process stays up; each request answers within a
//!   bounded time with a typed `5xx` error that leaks nothing (no database URL, role or password); `/health`
//!   (liveness, no database) still answers. When the database returns the process recovers without a restart:
//!   requests succeed again and the `LISTEN` session reconnects, so a committed change wakes a live subscriber.
//!   The time to recover is measured.
//!
//! Each test prints one `CHAOS_RECORD {json}` line. Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway
//! `postgres:18.6` container through Docker.

#[path = "../load/process.rs"]
mod process;

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use process::*;
use service::harness::*;

/// All change `seq`s from `cursor` to the end of the feed (following `next_cursor`), and the final cursor.
fn drain_changes(addr: &str, cursor: &str) -> (Vec<i64>, String) {
    let mut seqs = Vec::new();
    let mut cursor = cursor.to_owned();
    loop {
        let r = get(
            addr,
            &format!("/v1/accounts/{ACCT_A}/changes?cursor={cursor}&limit=100"),
            U_OWNER_A,
        )
        .expect("changes");
        assert_eq!(r.status, 200, "{}", r.raw);
        for c in r.body["changes"].as_array().expect("changes") {
            seqs.push(c["seq"].as_i64().expect("seq"));
        }
        cursor = r.body["next_cursor"]
            .as_str()
            .expect("next_cursor")
            .to_owned();
        if r.body["has_more"] != true {
            return (seqs, cursor);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crashed_api_restarts_and_its_cursors_lose_no_change() {
    let f = ApiFixture::start_durable().await.expect("fixture");
    let db_login = login(&f, "chaos_restart", None).await;
    let files = ApiFiles::write("restart", &db_login.url);
    let addr = format!("127.0.0.1:{}", free_port());
    let api = Api::start(&files, &addr, 4);

    let start = keyring().issue(ORG_A.parse().unwrap(), ACCT_A.parse().unwrap(), 0);
    let mut committed = Vec::new();
    for _ in 0..20 {
        committed.push(f.append_change(ORG_A, ACCT_A, MSG_A[0]).await);
    }
    let (before, cursor) = drain_changes(&addr, &start);
    assert_eq!(before, committed, "the feed before the crash");

    // Clients keep working through the crash: every answer they get is a correct one.
    let stop = Arc::new(AtomicBool::new(false));
    let (ok, refused, wrong) = (
        Arc::new(AtomicU64::new(0)),
        Arc::new(AtomicU64::new(0)),
        Arc::new(AtomicU64::new(0)),
    );
    let paths = metadata_paths(&start);
    let load: Vec<_> = (0..4)
        .map(|c| {
            let (stop, ok, refused, wrong, paths, addr) = (
                stop.clone(),
                ok.clone(),
                refused.clone(),
                wrong.clone(),
                paths.clone(),
                addr.clone(),
            );
            std::thread::spawn(move || {
                let mut i = c;
                let mut wrong_seen = Vec::new();
                while !stop.load(Ordering::SeqCst) {
                    match get(&addr, &paths[i % paths.len()].1, U_OWNER_A) {
                        Some(r) if r.status == 200 => {
                            ok.fetch_add(1, Ordering::SeqCst);
                        }
                        Some(r) => {
                            wrong.fetch_add(1, Ordering::SeqCst);
                            wrong_seen.push(format!("{} {}", r.status, r.body));
                        }
                        None => {
                            refused.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    }
                    i += 1;
                }
                wrong_seen
            })
        })
        .collect();

    std::thread::sleep(Duration::from_millis(300));
    let ok_before_crash = ok.load(Ordering::SeqCst);
    let crashed_at = Instant::now();
    api.crash();
    // Changes keep committing while no API process runs (the worker writes the feed, not the API).
    let mut during = Vec::new();
    for _ in 0..10 {
        during.push(f.append_change(ORG_A, ACCT_A, MSG_A[0]).await);
    }
    let restart_at = Instant::now();
    let api = Api::start(&files, &addr, 4);
    let restart = restart_at.elapsed();
    let down = crashed_at.elapsed();
    std::thread::sleep(Duration::from_millis(300));
    stop.store(true, Ordering::SeqCst);
    let wrong_seen: Vec<String> = load.into_iter().flat_map(|h| h.join().unwrap()).collect();

    // The cursor of the dead process continues on the new one: exactly the changes committed meanwhile.
    let (after, _) = drain_changes(&addr, &cursor);
    let (from_start, _) = drain_changes(&addr, &start);
    let record = serde_json::json!({
        "suite": "chaos_api.restart",
        "requests_ok": ok.load(Ordering::SeqCst), "requests_ok_before_crash": ok_before_crash,
        "connect_failures_while_down": refused.load(Ordering::SeqCst),
        "wrong_answers": wrong.load(Ordering::SeqCst),
        "restart_to_healthy_ms": ms(restart), "down_ms": ms(down),
    });
    println!("CHAOS_RECORD {record}");
    drop(api);

    assert!(
        wrong_seen.is_empty(),
        "answers other than 200: {wrong_seen:?}"
    );
    assert!(ok_before_crash > 0, "no load before the crash");
    assert!(
        ok.load(Ordering::SeqCst) > ok_before_crash,
        "clients never got an answer from the restarted process"
    );
    assert_eq!(after, during, "changes committed while the API was down");
    let unique: BTreeSet<_> = from_start.iter().collect();
    assert_eq!(unique.len(), from_start.len(), "a change delivered twice");
    assert_eq!(
        from_start,
        committed.iter().chain(&during).copied().collect::<Vec<_>>(),
        "the whole feed, in order"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_database_outage_fails_requests_cleanly_and_the_api_recovers_without_restart() {
    let f = ApiFixture::start_durable().await.expect("fixture");
    let proxy = Proxy::start(db_addr(&f)).await;
    let db_login = login(&f, "chaos_db", Some(proxy.port)).await;
    let files = ApiFiles::write("db", &db_login.url);
    let addr = format!("127.0.0.1:{}", free_port());
    let mut api = Api::start(&files, &addr, 4);
    let start = keyring().issue(ORG_A.parse().unwrap(), ACCT_A.parse().unwrap(), 0);
    let me = get(&addr, "/v1/me", U_OWNER_A).expect("me");
    assert_eq!(me.status, 200, "{}", me.raw);

    // A live subscriber, proven woken before the outage.
    let mut ws = subscribe(&addr, &start).await;
    let mut woken = false;
    for _ in 0..10 {
        f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
        if next_frame(&mut ws, Duration::from_secs(2)).await.is_some() {
            woken = true;
            break;
        }
    }
    assert!(
        woken,
        "the live listener never woke the subscriber before the outage"
    );

    proxy.cut();
    // The proxy drops its forwarded connections within one 20 ms poll.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut outage = Vec::new();
    for (_, path) in metadata_paths(&start) {
        let t = Instant::now();
        let r = tokio::task::spawn_blocking({
            let (addr, path) = (addr.clone(), path.clone());
            move || get(&addr, &path, U_OWNER_A)
        })
        .await
        .unwrap()
        .expect("an answer while the database is down");
        outage.push((path, r.status, t.elapsed(), r.body.clone()));
        let raw = r.raw.to_ascii_lowercase();
        for secret in [
            db_login.password.to_ascii_lowercase(),
            "postgres://".into(),
            "chaos_db".into(),
        ] {
            assert!(
                !raw.contains(&secret),
                "the error leaks {secret:?}: {}",
                r.raw
            );
        }
    }
    let health = http(&addr, "GET", "/health", &[]).expect("health during the outage");
    assert!(
        api.alive(),
        "the API process exited during the database outage"
    );

    proxy.restore();
    let restored_at = Instant::now();
    let mut recovered = None;
    while restored_at.elapsed() < Duration::from_secs(30) {
        if let Some(r) = tokio::task::spawn_blocking({
            let addr = addr.clone();
            move || get(&addr, "/v1/me", U_OWNER_A)
        })
        .await
        .unwrap()
            && r.status == 200
        {
            recovered = Some(restored_at.elapsed());
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // The LISTEN session reconnects (backoff): a change committed after the outage wakes the subscriber.
    let mut rewoken = None;
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(60) && rewoken.is_none() {
        f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
        if let Some(frame) = next_frame(&mut ws, Duration::from_secs(2)).await
            && frame["type"] == "changed"
        {
            rewoken = Some(t.elapsed());
        }
    }
    let record = serde_json::json!({
        "suite": "chaos_api.db_outage",
        "outage_answers": outage.iter().map(|(p, s, d, b)| serde_json::json!({
            "path": p.split('?').next(), "status": s, "ms": ms(*d), "code": b["error"]["code"],
        })).collect::<Vec<_>>(),
        "health_status_during_outage": health.status,
        "api_recovered_ms": recovered.map(ms), "live_rewoken_ms": rewoken.map(ms),
    });
    println!("CHAOS_RECORD {record}");
    let alive = api.alive();
    drop(api);

    for (path, status, took, body) in &outage {
        assert!(
            (500..600).contains(status),
            "{path} during the outage: {status} {body}"
        );
        assert!(
            body["error"]["code"].is_string(),
            "{path}: an untyped error during the outage: {body}"
        );
        assert!(
            *took < Duration::from_secs(15),
            "{path} took {took:?} during the outage (unbounded wait)"
        );
    }
    assert_eq!(health.status, 200, "liveness needs no database");
    assert!(alive, "the API process exited after the outage");
    assert!(
        recovered.is_some(),
        "the API did not recover within 30 s of the database's return"
    );
    assert!(
        rewoken.is_some(),
        "the live listener did not reconnect within 60 s"
    );
}
