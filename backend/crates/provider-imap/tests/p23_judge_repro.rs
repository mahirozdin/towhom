// SPDX-License-Identifier: AGPL-3.0-only
//! P23 judge repro, P23-R2-1: two addresses; the first answers TCP late (one lost SYN, ~1 s) and is the valid IMAP server,
//! the second accepts TCP at once with a certificate for another name.
#![cfg(target_os = "linux")]

mod support;

use std::io;
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use egress::{Deployment, EgressGuard, EgressPolicy, Resolve};
use provider_imap::{ImapServer, ImapSession, Limits, Security};
use support::test_cert;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::task::JoinHandle;

const HOST: &str = "imap.example.test";

struct Fixed(Vec<String>);
impl Resolve for Fixed {
    async fn lookup(&self, _: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok(self
            .0
            .iter()
            .map(|ip| SocketAddr::new(ip.parse().unwrap(), port))
            .collect())
    }
}
fn guard(ips: Vec<String>) -> EgressGuard<Fixed> {
    let policy =
        EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]).unwrap();
    EgressGuard::with_resolver(policy, Fixed(ips))
}

/// The queue of waiting connections is full: the kernel drops further SYNs.
fn silent(ip: &str, port: u16) -> (TcpListener, Vec<JoinHandle<io::Result<TcpStream>>>) {
    let s = TcpSocket::new_v4().unwrap();
    s.bind(SocketAddr::new(ip.parse().unwrap(), port)).unwrap();
    let l = s.listen(0).unwrap();
    let addr = l.local_addr().unwrap();
    let w = (0..4)
        .map(|_| tokio::spawn(TcpStream::connect(addr)))
        .collect();
    (l, w)
}

fn serve(l: TcpListener, cert: &support::TestCert) {
    let acceptor = cert.acceptor();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = l.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                if let Ok(mut tls) = acceptor.accept(tcp).await {
                    let _ = tls
                        .write_all(b"* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n")
                        .await;
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
            });
        }
    });
}

async fn imap(g: &EgressGuard<Fixed>, port: u16, cert: &support::TestCert) -> Result<(), String> {
    let server = ImapServer {
        host: HOST.into(),
        port,
        security: Security::ImplicitTls,
    };
    ImapSession::connect(g, &server, &cert.trust(), Limits::default())
        .await
        .map(|_| ())
        .map_err(|e| format!("{e:?}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn r2_1_slow_valid_address_beside_a_fast_one_with_a_wrong_certificate() {
    let good = test_cert(&[HOST]);
    let wrong = test_cert(&["other.example.test"]);
    let (slow, waiting) = silent("127.71.0.1", 0);
    let port = slow.local_addr().unwrap().port();
    serve(
        TcpListener::bind(("127.71.0.2", port)).await.unwrap(),
        &wrong,
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    let g = guard(vec!["127.71.0.1".into(), "127.71.0.2".into()]);
    let started = Instant::now();
    let (r, ()) = tokio::join!(imap(&g, port, &good), async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        waiting.iter().for_each(|w| w.abort());
        serve(slow, &good);
    });
    println!("R2-1: {r:?} after {:?}", started.elapsed());
    r.expect("the first address is a valid server");
}
