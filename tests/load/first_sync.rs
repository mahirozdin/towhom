// SPDX-License-Identifier: AGPL-3.0-only
//! The first sync of a large mailbox over a slow link (P20.07 acceptance; docs/benchmarks/load-and-chaos.md).
//!
//! A throwaway Stalwart holds one synthetic mailbox; the worker reaches it through an in-test proxy that delays every
//! byte in both directions. One worker process with the default settings (90 s lease, 60 s per IMAP command) takes the
//! account and must reach `Live`:
//!
//! * in one snapshot generation, on one connection, under one lease epoch: no command timed out, no lease was lost;
//! * with every message stored.
//!
//! The default run is small (a K2 smoke). `TOWHOM_FIRST_SYNC_MESSAGES` and `TOWHOM_FIRST_SYNC_DELAY_MS` (one way) set
//! the size of a measurement run. The numbers describe this setup, never a real provider.
//!
//! Needs Docker (Stalwart, and PostgreSQL unless `TOWHOM_TEST_DATABASE_URL` is set).

mod stalwart;

use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use domain::id::MailboxAccountId;
use provider_core::{AccountRef, Progress};
use provider_imap::{AdapterConfig, Credentials, ImapAdapter, ImapServer, TlsTrust};
use provider_sync::pg::{PgSyncStore, SyncLease};
use provider_sync::{NoBodies, Stage, SyncStore};
use serde_json::json;
use service::harness::*;
use stalwart::{BenchLogin, HOST, IMAGE, Pinned, Stalwart, guard};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use worker::connector::{ConnectError, Connector};
use worker::keys::FieldRoots;
use worker::process::{Worker, WorkerConfig};

const OWNER: &str = "first-sync-bench";

fn knob(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

/// Copies `from` to `to`, every chunk `delay` after it was read (latency, not a bandwidth limit).
async fn delayed(
    mut from: impl tokio::io::AsyncRead + Unpin,
    mut to: impl tokio::io::AsyncWrite + Unpin,
    delay: Duration,
) {
    let (tx, mut rx) = mpsc::channel::<(tokio::time::Instant, Vec<u8>)>(256);
    let read = async move {
        let mut buf = vec![0u8; 16 << 10];
        while let Ok(n @ 1..) = from.read(&mut buf).await {
            let due = tokio::time::Instant::now() + delay;
            if tx.send((due, buf[..n].to_vec())).await.is_err() {
                return;
            }
        }
    };
    let write = async move {
        while let Some((due, chunk)) = rx.recv().await {
            tokio::time::sleep_until(due).await;
            if to.write_all(&chunk).await.is_err() {
                return;
            }
        }
        let _ = to.shutdown().await;
    };
    tokio::join!(read, write);
}

/// A TCP proxy to `target` on an ephemeral loopback port.
async fn proxy(target: (IpAddr, u16), delay: Duration) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("proxy");
    let port = listener.local_addr().expect("address").port();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            tokio::spawn(async move {
                let Ok(server) = TcpStream::connect(target).await else {
                    return;
                };
                let (cr, cw) = client.into_split();
                let (sr, sw) = server.into_split();
                tokio::join!(delayed(cr, sw, delay), delayed(sr, cw, delay));
            });
        }
    });
    port
}

/// Opens the account through the proxy and counts the connections made and the commands answered.
struct ProxiedConnector {
    imap: ImapServer,
    trust: TlsTrust,
    creds: Credentials,
    connects: Arc<AtomicU64>,
    answered: Arc<Mutex<Progress>>,
}

impl Connector for ProxiedConnector {
    type Adapter = ImapAdapter<Pinned, BenchLogin>;

    async fn connect(&self, account: &AccountRef) -> Result<Self::Adapter, ConnectError> {
        self.connects.fetch_add(1, Ordering::SeqCst);
        let mut config = AdapterConfig::new(self.imap.clone(), None);
        config.trust = self.trust.clone();
        let adapter = ImapAdapter::new(
            *account,
            Arc::new(guard(IpAddr::V4(Ipv4Addr::LOCALHOST))),
            config,
            BenchLogin(self.creds.clone()),
        );
        *self.answered.lock().unwrap() = adapter.progress();
        Ok(adapter)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_mailbox_reaches_live_in_one_generation_over_a_slow_link() {
    let messages = knob("TOWHOM_FIRST_SYNC_MESSAGES", 1_200);
    let delay = Duration::from_millis(knob("TOWHOM_FIRST_SYNC_DELAY_MS", 10));
    let server = Stalwart::start(&["alice"]).await;
    let filling = Instant::now();
    server.fill("alice", messages).await;
    println!("filled {messages} messages in {:?}", filling.elapsed());

    let port = proxy((server.ip, 993), delay).await;
    let (connects, answered) = (Arc::new(AtomicU64::new(0)), Arc::default());
    let connector = ProxiedConnector {
        imap: ImapServer {
            host: HOST.into(),
            port,
            ..server.imaps()
        },
        trust: server.imap_trust(),
        creds: server.creds("alice"),
        connects: connects.clone(),
        answered: Arc::clone(&answered),
    };
    let f = ApiFixture::start_durable().await.expect("fixture");
    let config = WorkerConfig::default();
    let worker = Arc::new(
        Worker::new(
            f.app_pool().clone(),
            OWNER,
            connector,
            NoBodies,
            FieldRoots::new(vec![(1, FIELD_ROOT.to_vec())], 1).expect("field roots"),
            config,
            Arc::new(storage::jobs::now_ms),
        )
        .expect("worker"),
    );
    // Only the bench account is driven; the fixture's other leases simply expire.
    let account: MailboxAccountId = ACCT_A2.parse().unwrap();
    let lease = worker
        .claim()
        .await
        .expect("claim")
        .into_iter()
        .find(|l| l.account == account)
        .expect("ACCT_A2 lease");
    let (organization, epoch) = (lease.organization, lease.epoch);
    let store = PgSyncStore::new(
        f.app_pool().clone(),
        FieldRoots::new(vec![(1, FIELD_ROOT.to_vec())], 1)
            .and_then(|r| r.keyring(organization))
            .expect("keyring"),
        SyncLease {
            organization,
            account,
            owner: OWNER.into(),
            epoch,
        },
    );
    let (stop, rx) = watch::channel(false);
    let started = Instant::now();
    let w = worker.clone();
    let task = tokio::spawn(async move { w.drive(lease, rx).await });

    let count = format!(
        "SELECT count(*) FROM messages WHERE mailbox_account_id = '{ACCT_A2}' AND deleted_at IS NULL"
    );
    let mut first_rows = None;
    let checkpoint = loop {
        assert!(
            !task.is_finished(),
            "the account task ended before Live: {:?}",
            task.await
        );
        assert!(
            started.elapsed() < Duration::from_secs(1_800),
            "not Live in time"
        );
        if first_rows.is_none() && f.count(&count).await > 0 {
            first_rows = Some(started.elapsed());
        }
        let stored = store
            .checkpoint(&AccountRef::new(organization, account))
            .await
            .expect("checkpoint");
        if let Some(c) = stored.filter(|c| matches!(c.stage, Stage::Live { .. })) {
            break c;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let live = started.elapsed();
    let commands = answered.lock().unwrap().count();
    let held = f
        .texts(&format!(
            "SELECT lease_owner || ' ' || lease_epoch FROM connection_leases WHERE mailbox_account_id = '{ACCT_A2}'"
        ))
        .await;
    println!(
        "FIRST_SYNC_RECORD {}",
        json!({
            "suite": "load_first_sync", "server": IMAGE, "messages": messages,
            "one_way_delay_ms": delay.as_millis() as u64, "lease_ms": config.lease_ms,
            "first_rows_s": first_rows.map(|d| d.as_secs_f64()), "live_s": live.as_secs_f64(),
            "imap_commands": commands, "generation": checkpoint.generation,
            "connects": connects.load(Ordering::SeqCst),
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        })
    );
    assert_eq!(f.count(&count).await as u64, messages);
    assert_eq!(checkpoint.generation, 1, "one snapshot generation");
    assert_eq!(
        connects.load(Ordering::SeqCst),
        1,
        "no failed attempt: no command timed out"
    );
    assert_eq!(
        held,
        [format!("{OWNER} {epoch}")],
        "the lease was never lost"
    );
    stop.send(true).ok();
    let _ = tokio::time::timeout(Duration::from_secs(60), task).await;
}
