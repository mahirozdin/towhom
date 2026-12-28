// SPDX-License-Identifier: AGPL-3.0-only
//! P8.20 acceptance: the production image proxy / one-click fetch (`service::remote_http::GuardedFetch`) against
//! loopback HTTP and HTTPS servers.
//!
//! Expected behaviour from docs/product/ux.md (P8.20 scope) and ADR-0003, not from the implementation: the proxy
//! goes through the P7.04 egress guard (a private, loopback or metadata target is refused unless the self-host
//! operator opened that network; every redirect hop re-checked, bounded, never https → http), forwards no cookie,
//! referrer, authorization or client user agent, and enforces size and time limits; the RFC 8058 POST is HTTPS
//! only, carries `List-Unsubscribe=One-Click`, and does not follow a redirect.

use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use egress::{Deployment, EgressGuard, EgressPolicy, Resolve};
use events::webhooks::{WebhookRequest, WebhookTransport};
use rustls::ServerConfig;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use service::remote::{FetchError, ONE_CLICK_BODY, RemoteFetch, RemoteLimits};
use service::remote_http::GuardedFetch;
use service::webhook_http::GuardedWebhookTransport;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRtest";

/// `*.test` names resolve to loopback; `meta.test` to the cloud metadata address.
#[derive(Default)]
struct Names;

impl Resolve for Names {
    async fn lookup(&self, name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok(vec![if name == "meta.test" {
            SocketAddr::from(([169, 254, 169, 254], port))
        } else {
            SocketAddr::from(([127, 0, 0, 1], port))
        }])
    }
}

/// A self-hosted guard whose operator opened loopback only.
fn loopback_guard() -> EgressGuard<Names> {
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"])
        .expect("policy");
    EgressGuard::with_resolver(policy, Names)
}

fn limits() -> RemoteLimits {
    RemoteLimits {
        timeout: Duration::from_secs(5),
        ..RemoteLimits::default()
    }
}

/// One canned answer per request path; records every request (head + body) it receives.
#[derive(Clone, Default)]
struct Server {
    requests: Arc<Mutex<Vec<String>>>,
}

type Answer = fn(&str, u16) -> Option<Vec<u8>>;

async fn read_request<S: AsyncRead + Unpin>(s: &mut S) -> Option<String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = s.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..end]).to_string();
            let len = head
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                })
                .unwrap_or(0);
            while buf.len() < end + 4 + len {
                let n = s.read(&mut chunk).await.ok()?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            return Some(String::from_utf8_lossy(&buf).to_string());
        }
    }
}

async fn serve_one<S: AsyncRead + AsyncWrite + Unpin>(
    mut s: S,
    server: Server,
    port: u16,
    answer: Answer,
) {
    let Some(req) = read_request(&mut s).await else {
        return;
    };
    let path = req.split_whitespace().nth(1).unwrap_or("").to_owned();
    server.requests.lock().unwrap().push(req);
    if let Some(bytes) = answer(&path, port) {
        let _ = s.write_all(&bytes).await;
        let _ = s.shutdown().await;
    } else {
        // Never answers.
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

impl Server {
    async fn http(answer: Answer) -> (Self, u16) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = Server::default();
        let s = server.clone();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                tokio::spawn(serve_one(tcp, s.clone(), port, answer));
            }
        });
        (server, port)
    }

    async fn https(answer: Answer, acceptor: TlsAcceptor) -> (Self, u16) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = Server::default();
        let s = server.clone();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let s = s.clone();
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(tls) = acceptor.accept(tcp).await {
                        serve_one(tls, s, port, answer).await;
                    }
                });
            }
        });
        (server, port)
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

fn reply(status: &str, headers: &[(&str, String)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\nConnection: close\r\n");
    for (k, v) in headers {
        out += &format!("{k}: {v}\r\n");
    }
    out += "\r\n";
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

fn image_answers(path: &str, port: u16) -> Option<Vec<u8>> {
    let len = |b: &[u8]| ("Content-Length", b.len().to_string());
    Some(match path {
        "/a.png" => reply(
            "200 OK",
            &[
                ("Content-Type", "text/html".to_owned()),
                ("Set-Cookie", "t=1".to_owned()),
                len(PNG),
            ],
            PNG,
        ),
        "/r1" => reply(
            "302 Found",
            &[("Location", "/r2".to_owned()), len(b"")],
            b"",
        ),
        "/r2" => reply(
            "301 Moved",
            &[
                ("Location", format!("http://img.test:{port}/a.png")),
                len(b""),
            ],
            b"",
        ),
        "/loop" => reply(
            "302 Found",
            &[("Location", "/loop".to_owned()), len(b"")],
            b"",
        ),
        "/meta" => reply(
            "302 Found",
            &[
                ("Location", format!("http://meta.test:{port}/latest")),
                len(b""),
            ],
            b"",
        ),
        "/private" => reply(
            "302 Found",
            &[
                ("Location", format!("http://10.0.0.5:{port}/x.png")),
                len(b""),
            ],
            b"",
        ),
        "/big" => reply(
            "200 OK",
            &[("Content-Length", "5000000".to_owned())],
            &[0u8; 16],
        ),
        // No length: the body runs until the connection closes, over the limit.
        "/stream" => reply("200 OK", &[], &vec![0x89u8; 2 * 1024 * 1024]),
        "/gone" => reply("404 Not Found", &[len(b"")], b""),
        "/silent" => return None,
        _ => reply("500 Oops", &[len(b"")], b""),
    })
}

#[tokio::test]
async fn proxies_an_image_without_forwarding_anything_of_the_client() {
    let (server, port) = Server::http(image_answers).await;
    let fetch = GuardedFetch::with_guard(loopback_guard());
    let got = fetch
        .fetch_image(&format!("http://img.test:{port}/a.png"), &limits())
        .await
        .expect("image");
    assert_eq!(got, PNG);
    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    let head = reqs[0].to_ascii_lowercase();
    assert!(head.starts_with("get /a.png http/1.1\r\n"), "{head}");
    assert!(
        head.contains(&format!("\r\nhost: img.test:{port}\r\n")),
        "{head}"
    );
    assert!(head.contains("\r\nuser-agent: towhom\r\n"), "{head}");
    assert!(head.contains("\r\naccept-encoding: identity\r\n"), "{head}");
    for leak in [
        "cookie:",
        "referer:",
        "authorization:",
        "x-forwarded-for:",
        "forwarded:",
        "origin:",
    ] {
        assert!(!head.contains(leak), "{leak} in {head}");
    }
}

#[tokio::test]
async fn redirects_are_followed_bounded_and_rechecked() {
    let (server, port) = Server::http(image_answers).await;
    let fetch = GuardedFetch::with_guard(loopback_guard());
    let got = fetch
        .fetch_image(&format!("http://img.test:{port}/r1"), &limits())
        .await
        .expect("two hops");
    assert_eq!(got, PNG);
    assert_eq!(server.requests().len(), 3);
    // Endless redirects stop at the bound (3 hops) and are refused.
    let loop_err = fetch
        .fetch_image(&format!("http://img.test:{port}/loop"), &limits())
        .await;
    assert_eq!(loop_err, Err(FetchError::Refused));
    // A hop to the metadata service or to a network the operator did not open is refused before connecting.
    for path in ["/meta", "/private"] {
        let before = server.requests().len();
        let r = fetch
            .fetch_image(&format!("http://img.test:{port}{path}"), &limits())
            .await;
        assert_eq!(r, Err(FetchError::Refused), "{path}");
        assert_eq!(
            server.requests().len(),
            before + 1,
            "{path}: only the first hop ran"
        );
    }
}

#[tokio::test]
async fn private_and_metadata_targets_are_refused_on_the_official_cloud() {
    let (server, port) = Server::http(image_answers).await;
    let cloud = GuardedFetch::with_guard(EgressGuard::with_resolver(
        EgressPolicy::official_cloud(),
        Names,
    ));
    for url in [
        format!("http://img.test:{port}/a.png"),
        format!("http://127.0.0.1:{port}/a.png"),
        format!("http://[::1]:{port}/a.png"),
        format!("http://meta.test:{port}/a.png"),
        "http://169.254.169.254/latest/meta-data/".to_owned(),
        "http://0x7f.1/a.png".to_owned(),
        "http://localhost/a.png".to_owned(),
        format!("http://user:pw@img.test:{port}/a.png"),
        "file:///etc/passwd".to_owned(),
        "ftp://img.test/a.png".to_owned(),
    ] {
        assert_eq!(
            cloud.fetch_image(&url, &limits()).await,
            Err(FetchError::Refused),
            "{url}"
        );
    }
    assert!(server.requests().is_empty(), "nothing reached the server");
}

#[tokio::test]
async fn size_status_and_time_limits() {
    let (_server, port) = Server::http(image_answers).await;
    let fetch = GuardedFetch::with_guard(loopback_guard());
    let url = |p: &str| format!("http://img.test:{port}{p}");
    assert_eq!(
        fetch.fetch_image(&url("/big"), &limits()).await,
        Err(FetchError::TooLarge)
    );
    assert_eq!(
        fetch.fetch_image(&url("/stream"), &limits()).await,
        Err(FetchError::TooLarge)
    );
    assert_eq!(
        fetch.fetch_image(&url("/gone"), &limits()).await,
        Err(FetchError::Failed)
    );
    assert_eq!(
        fetch.fetch_image(&url("/other"), &limits()).await,
        Err(FetchError::Failed)
    );
    let short = RemoteLimits {
        timeout: Duration::from_millis(300),
        ..limits()
    };
    let started = std::time::Instant::now();
    assert_eq!(
        fetch.fetch_image(&url("/silent"), &short).await,
        Err(FetchError::Failed)
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

fn cert() -> (CertificateDer<'static>, TlsAcceptor) {
    let ck = rcgen::generate_simple_self_signed(vec!["list.test".to_owned()]).expect("rcgen");
    let der = ck.cert.der().clone();
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("versions")
        .with_no_client_auth()
        .with_single_cert(
            vec![der.clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der())),
        )
        .expect("cert");
    (der, TlsAcceptor::from(Arc::new(config)))
}

fn list_answers(path: &str, _port: u16) -> Option<Vec<u8>> {
    Some(match path {
        "/u" => reply("200 OK", &[("Content-Length", "2".to_owned())], b"ok"),
        "/moved" => reply(
            "302 Found",
            &[
                ("Location", "https://list.test/u".to_owned()),
                ("Content-Length", "0".to_owned()),
            ],
            b"",
        ),
        _ => reply("500 Oops", &[("Content-Length", "0".to_owned())], b""),
    })
}

#[tokio::test]
async fn one_click_posts_the_rfc_8058_body_over_https_only() {
    let (root, acceptor) = cert();
    let (server, port) = Server::https(list_answers, acceptor).await;
    let fetch = GuardedFetch::with_guard(loopback_guard()).with_only_roots(vec![root]);
    fetch
        .one_click(&format!("https://list.test:{port}/u"), &limits())
        .await
        .expect("accepted");
    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    let req = &reqs[0];
    assert!(req.starts_with("POST /u HTTP/1.1\r\n"), "{req}");
    assert!(req.ends_with(&format!("\r\n\r\n{ONE_CLICK_BODY}")), "{req}");
    let head = req.to_ascii_lowercase();
    assert!(head.contains("\r\ncontent-type: application/x-www-form-urlencoded\r\n"));
    assert!(
        !head.contains("cookie:") && !head.contains("referer:") && !head.contains("authorization:")
    );

    // A redirect is not followed (and is not success); an error status fails.
    assert_eq!(
        fetch
            .one_click(&format!("https://list.test:{port}/moved"), &limits())
            .await,
        Err(FetchError::Failed)
    );
    assert_eq!(server.requests().len(), 2);
    assert_eq!(
        fetch
            .one_click(&format!("https://list.test:{port}/err"), &limits())
            .await,
        Err(FetchError::Failed)
    );
    // Plain http is refused before connecting; so is a private target on the official cloud.
    let before = server.requests().len();
    assert_eq!(
        fetch
            .one_click(&format!("http://list.test:{port}/u"), &limits())
            .await,
        Err(FetchError::Refused)
    );
    let cloud = GuardedFetch::with_guard(EgressGuard::with_resolver(
        EgressPolicy::official_cloud(),
        Names,
    ));
    assert_eq!(
        cloud
            .one_click(&format!("https://list.test:{port}/u"), &limits())
            .await,
        Err(FetchError::Refused)
    );
    assert_eq!(server.requests().len(), before);
}

#[tokio::test]
async fn an_untrusted_certificate_fails() {
    let (_root, acceptor) = cert();
    let (server, port) = Server::https(list_answers, acceptor).await;
    // Mozilla roots only: the self-signed test certificate is not trusted.
    let fetch = GuardedFetch::with_guard(loopback_guard());
    assert_eq!(
        fetch
            .one_click(&format!("https://list.test:{port}/u"), &limits())
            .await,
        Err(FetchError::Failed)
    );
    assert!(server.requests().is_empty());
}

/// P12.12: the JMAP well-known answers of "Other" autodiscovery's probe.
fn jmap_answers(path: &str, _port: u16) -> Option<Vec<u8>> {
    Some(match path {
        "/.well-known/jmap" => reply(
            "401 Unauthorized",
            &[
                ("WWW-Authenticate", "Basic realm=\"jmap\"".to_owned()),
                ("Content-Length", "0".to_owned()),
            ],
            b"",
        ),
        _ => reply("404 Not Found", &[("Content-Length", "0".to_owned())], b""),
    })
}

fn moved_answers(path: &str, _port: u16) -> Option<Vec<u8>> {
    Some(match path {
        "/.well-known/jmap" => reply(
            "307 Temporary Redirect",
            &[
                ("Location", "https://list.test/jmap/session".to_owned()),
                ("Content-Length", "0".to_owned()),
            ],
            b"",
        ),
        _ => reply("404 Not Found", &[("Content-Length", "0".to_owned())], b""),
    })
}

fn absent_answers(_path: &str, _port: u16) -> Option<Vec<u8>> {
    Some(reply(
        "404 Not Found",
        &[("Content-Length", "0".to_owned())],
        b"",
    ))
}

/// P12.12 acceptance (blueprint §7.2 "Other … with autodiscovery", RFC 8620 §2.2): the probe is one unauthenticated
/// `GET` of the well-known URL through the egress guard. A sign-in demand (`401`) or a redirect to the session shows a
/// JMAP server; `404` does not; no redirect is followed, no credential is sent, and a target the policy refuses is
/// never contacted.
#[tokio::test]
async fn the_jmap_well_known_probe_sends_no_credential_and_follows_nothing() {
    use service::accounts::JmapServer;
    use service::discovery::{DiscoveryLookup, DnsDiscovery, jmap_present};

    let server_at = |port: u16| JmapServer::WellKnown {
        host: "list.test".to_owned(),
        port: Some(port),
    };
    let (root, acceptor) = cert();
    let (present, p1) = Server::https(jmap_answers, acceptor.clone()).await;
    let (moved, p2) = Server::https(moved_answers, acceptor.clone()).await;
    let (absent, p3) = Server::https(absent_answers, acceptor).await;
    let lookup = DnsDiscovery::system(
        GuardedFetch::with_guard(loopback_guard()).with_only_roots(vec![root.clone()]),
    )
    .expect("system DNS configuration");

    assert!(lookup.jmap_well_known(&server_at(p1)).await);
    let reqs = present.requests();
    assert_eq!(reqs.len(), 1);
    assert!(
        reqs[0].starts_with("GET /.well-known/jmap HTTP/1.1\r\n"),
        "{}",
        reqs[0]
    );
    let head = reqs[0].to_ascii_lowercase();
    assert!(
        !head.contains("authorization:") && !head.contains("cookie:"),
        "{head}"
    );

    assert!(lookup.jmap_well_known(&server_at(p2)).await);
    // The redirect is evidence only: its target is never requested.
    assert_eq!(moved.requests().len(), 1);

    assert!(!lookup.jmap_well_known(&server_at(p3)).await);
    assert_eq!(absent.requests().len(), 1);

    // On the official cloud a loopback target is refused before connecting.
    let cloud = DnsDiscovery::system(
        GuardedFetch::with_guard(EgressGuard::with_resolver(
            EgressPolicy::official_cloud(),
            Names,
        ))
        .with_only_roots(vec![root]),
    )
    .expect("system DNS configuration");
    assert!(!cloud.jmap_well_known(&server_at(p1)).await);
    assert_eq!(present.requests().len(), 1);

    for (status, expected) in [
        (200, true),
        (401, true),
        (301, true),
        (308, true),
        (403, false),
        (404, false),
        (500, false),
        (503, false),
    ] {
        assert_eq!(jmap_present(status), expected, "{status}");
    }
}

/// Two addresses for every name; the first one accepts TCP and closes, so it never gets through TLS.
struct Two;

impl Two {
    const DEAD_END: [u8; 4] = [127, 74, 0, 3];

    async fn guard(port: u16) -> EgressGuard<Self> {
        let dead_end =
            tokio::net::TcpListener::bind(std::net::SocketAddr::from((Self::DEAD_END, port)))
                .await
                .unwrap();
        tokio::spawn(async move { while dead_end.accept().await.is_ok() {} });
        let policy =
            EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]).unwrap();
        EgressGuard::with_resolver(policy, Self)
    }
}

impl Resolve for Two {
    async fn lookup(&self, _: &str, port: u16) -> std::io::Result<Vec<std::net::SocketAddr>> {
        Ok([Self::DEAD_END, [127, 0, 0, 1]]
            .map(|ip| (ip, port).into())
            .to_vec())
    }
}

/// P23 root cause: an address that accepts TCP but not TLS does not hide the server behind it, neither for an image and an
/// unsubscribe nor for a webhook, and each request is sent once.
#[tokio::test]
async fn an_address_that_does_not_get_through_tls_leaves_its_turn_to_the_next() {
    let (cert, acceptor) = cert();
    let (server, port) = Server::https(
        |_, _| {
            Some(reply(
                "200 OK",
                &[("Content-Length", PNG.len().to_string())],
                PNG,
            ))
        },
        acceptor.clone(),
    )
    .await;
    let url = format!("https://list.test:{port}/a.png");
    let fetch =
        GuardedFetch::with_guard(Two::guard(port).await).with_only_roots(vec![cert.clone()]);
    assert_eq!(fetch.fetch_image(&url, &limits()).await.unwrap(), PNG);
    fetch.one_click(&url, &limits()).await.unwrap();
    assert_eq!(server.requests().len(), 2);

    let (server, port) =
        Server::https(|_, _| Some(reply("204 No Content", &[], b"")), acceptor).await;
    let hook =
        GuardedWebhookTransport::with_guard(Two::guard(port).await).with_only_roots(vec![cert]);
    let request = WebhookRequest {
        url: &format!("https://list.test:{port}/hook"),
        headers: Vec::new(),
        body: b"{}",
    };
    assert_eq!(hook.post(&request).await.unwrap().status, 204);
    assert_eq!(server.requests().len(), 1);
}
