// SPDX-License-Identifier: AGPL-3.0-only
//! P23.06 (P23 review r1): how long a silently cut network may stay unnoticed. The worker process with its production
//! settings and adapters watches one mailbox over IMAP and one over JMAP on a throwaway Stalwart, nothing waits to be
//! sent and nobody has the app open. Then the server's answers are lost without a reset: both accounts must say
//! `degraded`, which is what the app shows, within the minute the acceptance allows.
//!
//! Needs Docker (Stalwart, and PostgreSQL unless `TOWHOM_TEST_DATABASE_URL` is set): without it the test fails.

#[path = "../../../../tests/load/stalwart.rs"]
mod stalwart;

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use egress::{Deployment, EgressGuard, EgressPolicy, Resolve};
use provider_core::{AccountRef, ProviderError, ProviderErrorKind};
use provider_imap::{AdapterConfig, Credentials, ImapAdapter, ImapServer};
use provider_jmap::{JmapAdapter, JmapAuth, JmapClient, JmapServer};
use provider_sync::NoBodies;
use service::harness::*;
use sqlx::postgres::PgPool;
use stalwart::{BenchLogin, HOST, Stalwart};
use tokio::sync::watch;
use worker::adapters::{AnyAdapter, Protocol};
use worker::connector::{ConnectError, Connector};
use worker::keys::FieldRoots;
use worker::process::{Worker, WorkerConfig};

/// The outage of the acceptance (step 7) lasts one minute; the app names the provider within it.
const NAMED_WITHIN: Duration = Duration::from_secs(60);

/// Resolves every name to the server's addresses.
struct Addresses([IpAddr; 2]);

impl Resolve for Addresses {
    async fn lookup(&self, _name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok(self.0.iter().map(|ip| SocketAddr::new(*ip, port)).collect())
    }
}

fn guard(ips: [IpAddr; 2]) -> EgressGuard<Addresses> {
    let open = ips.map(|ip| format!("{ip}/32"));
    let open: Vec<&str> = open.iter().map(String::as_str).collect();
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &open).expect("policy");
    EgressGuard::with_resolver(policy, Addresses(ips))
}

/// Opens [`ACCT_A2`] at the server over one protocol; the fixture's other accounts have no provider.
struct Direct {
    ips: [IpAddr; 2],
    imap: Option<ImapServer>,
    imap_trust: provider_imap::TlsTrust,
    jmap_trust: provider_jmap::TlsTrust,
    creds: Credentials,
    auth: JmapAuth,
}

impl Connector for Direct {
    type Adapter = AnyAdapter<Addresses, BenchLogin>;

    async fn connect(&self, account: &AccountRef) -> Result<Self::Adapter, ConnectError> {
        if account.account().to_string() != ACCT_A2 {
            let none = ProviderError::new(ProviderErrorKind::Unsupported);
            return Err(ConnectError::Unavailable(none));
        }
        let inner = if let Some(imap) = &self.imap {
            let mut config = AdapterConfig::new(imap.clone(), None);
            config.trust = self.imap_trust.clone();
            Protocol::Imap(Box::new(ImapAdapter::new(
                *account,
                Arc::new(guard(self.ips)),
                config,
                BenchLogin(self.creds.clone()),
            )))
        } else {
            let client = JmapClient::connect(
                guard(self.ips),
                self.jmap_trust.clone(),
                &JmapServer::WellKnown {
                    host: HOST.into(),
                    port: None,
                },
                &self.auth,
                provider_jmap::Limits::default(),
            )
            .await
            .map_err(|e| ConnectError::Unavailable(e.into()))?;
            Protocol::Jmap(Box::new(JmapAdapter::new(*account, client)))
        };
        Ok(AnyAdapter {
            inner,
            preset: None,
        })
    }
}

/// How long after `since` the account says `to`; `None` when it does not within `max`.
async fn says(db: &PgPool, to: &str, since: Instant, max: Duration) -> Option<Duration> {
    while since.elapsed() < max {
        let state: String =
            sqlx::query_scalar("SELECT connection_state FROM mailbox_accounts WHERE id = $1::uuid")
                .bind(ACCT_A2)
                .fetch_one(db)
                .await
                .expect("state");
        if state == to {
            return Some(since.elapsed());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

#[tokio::test(flavor = "multi_thread")]
async fn a_silently_cut_network_is_named_within_a_minute() {
    let server = Stalwart::start(&["alice", "bob"]).await;
    drop(server.session("alice").await); // the listeners are up with the new certificate
    let ips = [server.bridge_ip(), server.twin_ip()];
    let mut runs = Vec::new();
    for (name, user, imap) in [
        ("IMAP", "alice", Some(server.imaps())),
        ("JMAP", "bob", None),
    ] {
        let f = ApiFixture::start().await.expect("fixture");
        sqlx::query("UPDATE mailbox_accounts SET connection_state = 'pending'")
            .execute(f.admin_pool())
            .await
            .expect("pending");
        let connector = Direct {
            ips,
            imap,
            imap_trust: server.imap_trust(),
            jmap_trust: server.jmap_trust(),
            creds: server.creds(user),
            auth: JmapAuth::basic(Stalwart::address(user), server.password.clone()),
        };
        let worker = Worker::new(
            f.app_pool().clone(),
            "outage",
            connector,
            NoBodies,
            FieldRoots::new(vec![(1, FIELD_ROOT.to_vec())], 1).expect("field roots"),
            WorkerConfig::default(),
            Arc::new(storage::jobs::now_ms),
        )
        .expect("worker");
        let (stop, stopped) = watch::channel(false);
        let task = tokio::spawn(async move { worker.run(stopped).await });
        runs.push((name, f, stop, task));
    }
    for (name, f, ..) in &runs {
        let up = says(
            f.admin_pool(),
            "connected",
            Instant::now(),
            Duration::from_secs(60),
        );
        assert!(up.await.is_some(), "{name}: the first sync");
    }
    // The connection that waits for notices opens, one more sync runs, and the long wait has just begun: the worst moment.
    tokio::time::sleep(Duration::from_secs(3)).await;
    server.cut_network();
    let cut = Instant::now();
    let look = |n: usize| says(runs[n].1.admin_pool(), "degraded", cut, NAMED_WITHIN * 2);
    let (imap, jmap) = tokio::join!(look(0), look(1));
    let named = [imap, jmap];
    for ((name, ..), after) in runs.iter().zip(&named) {
        println!("{name}: `degraded` {after:?} after the cut");
    }
    for ((name, _, stop, task), after) in runs.into_iter().zip(named) {
        assert!(
            after.is_some_and(|t| t < NAMED_WITHIN),
            "{name}: `degraded` {after:?} after the cut"
        );
        stop.send(true).ok();
        task.abort();
    }
}
