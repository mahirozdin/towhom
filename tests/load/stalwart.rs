// SPDX-License-Identifier: AGPL-3.0-only
//! A throwaway Stalwart in Docker for the load suites that measure the worker against a real server (P17.13, P20.07):
//! `classified.rs` and `first_sync.rs`, and for the outage test of the worker (`backend/bin/worker/tests/outage.rs`, P23.06).
//! Synthetic data only (I-15).

#![allow(dead_code)]

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::process::Command;
use std::time::{Duration, Instant};

use base64::Engine as _;
use egress::{Deployment, EgressGuard, EgressPolicy, Resolve};
use provider_core::ProviderError;
use provider_imap::{
    CertificateDer, Credentials, ImapServer, ImapSession, Limits, Login, LoginSource, Security,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const IMAGE: &str = "stalwartlabs/stalwart:v1.2.4";
pub const HOST: &str = "mail.towhom.test";

pub fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut buf))
        .expect("urandom");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Resolves every name to the Stalwart container's loopback address.
pub struct Pinned(pub IpAddr);

impl Resolve for Pinned {
    async fn lookup(&self, _name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok(vec![SocketAddr::new(self.0, port)])
    }
}

/// A self-hosted guard whose operator opened loopback only (the SSRF guard stays in the path).
pub fn guard(ip: IpAddr) -> EgressGuard<Pinned> {
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"])
        .expect("policy");
    EgressGuard::with_resolver(policy, Pinned(ip))
}

pub fn docker(args: &[&str]) -> String {
    let out = Command::new("docker")
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("docker is required for the load suites: {e}"));
    assert!(
        out.status.success(),
        "docker {}: {}",
        args.first().unwrap_or(&""),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A throwaway Stalwart with one user per provider run; removed with its anonymous volumes on drop.
pub struct Stalwart {
    id: String,
    pub ip: IpAddr,
    admin_auth: String,
    pub password: String,
    cert: CertificateDer<'static>,
}

impl Drop for Stalwart {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", "-v", &self.id])
            .output();
    }
}

/// Gives `eth0` the second address `$ARGV[1]` (`SIOCSIFADDR`) and points the ARP entry of the address `$ARGV[0]` at a
/// hardware address nobody has, for good (`SIOCSARP`).
const LOSE_REPLIES: &str = r#"socket(S, 2, 2, 0) or die $!;
my $entry = pack("S n a4 x8", 2, 0, pack("C4", split /\./, $ARGV[0]))
  . pack("S a6 x8", 1, "\x02\0\0\0\0\x99") . pack("i x16 a16", 6, "eth0");
my $twin = pack("a16 S n a4 x8", "eth0:1", 2, 0, pack("C4", split /\./, $ARGV[1]));
ioctl(S, 0x8916, $twin) or die $!;
ioctl(S, 0x8955, $entry) or die $!;"#;

impl Stalwart {
    /// The container's address on Docker's bridge: a connection to it has the container as its TCP peer and not Docker's
    /// port proxy, so it feels [`Self::cut_network`].
    pub fn bridge_ip(&self) -> IpAddr {
        let networks = "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}";
        docker(&["inspect", "-f", networks, &self.id])
            .parse()
            .expect("bridge address")
    }

    /// A second address of the server, as large providers have several: the end of Docker's default bridge network (a /16),
    /// which Docker hands out last. Nothing answers there before [`Self::cut_network`], and nothing after it.
    pub fn twin_ip(&self) -> IpAddr {
        let IpAddr::V4(ip) = self.bridge_ip() else {
            panic!("an IPv4 bridge")
        };
        let [a, b, _, d] = ip.octets();
        IpAddr::V4(Ipv4Addr::new(a, b, 255, d))
    }

    /// Cuts the network between this host and the container without a word: packets still leave, nothing comes back, no
    /// reset and no "host unreachable" (P23 review r1).
    pub fn cut_network(&self) {
        let networks = "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}";
        let host = docker(&["inspect", "-f", networks, &self.id]);
        docker(&[
            "run",
            "--rm",
            "--label",
            "t3.project=towhom",
            "--user",
            "0",
            "--network",
            &format!("container:{}", self.id),
            "--cap-add",
            "NET_ADMIN",
            "--entrypoint",
            "perl",
            IMAGE,
            "-e",
            LOSE_REPLIES,
            &host,
            &self.twin_ip().to_string(),
        ]);
    }

    /// The published admin port; right after a restart Docker may not name it yet.
    fn admin_port(&self) -> u16 {
        for _ in 0..40 {
            let out = Command::new("docker")
                .args(["port", &self.id, "8080/tcp"])
                .output()
                .unwrap_or_else(|e| panic!("docker is required for the load suites: {e}"));
            let port = String::from_utf8_lossy(&out.stdout)
                .lines()
                .find_map(|l| l.strip_prefix("127.0.0.1:"))
                .and_then(|p| p.trim().parse().ok());
            if let Some(port) = port {
                return port;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        let state = docker(&["inspect", "-f", "{{.State.Status}}", &self.id]);
        panic!("no admin port (container {state}); a full Docker disk is a known cause")
    }

    async fn http(&self, method: &str, path: &str, body: Option<&Value>) -> Option<(u16, Value)> {
        self.http_as(&self.admin_auth, method, path, body).await
    }

    /// [`Self::http`] with the HTTP basic credentials `auth` (base64).
    async fn http_as(
        &self,
        auth: &str,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Option<(u16, Value)> {
        let mut sock = tokio::net::TcpStream::connect(("127.0.0.1", self.admin_port()))
            .await
            .ok()?;
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let req = format!(
            "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Basic {}\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            auth,
            body.len()
        );
        sock.write_all(req.as_bytes()).await.ok()?;
        let mut resp = Vec::new();
        tokio::time::timeout(Duration::from_secs(60), sock.read_to_end(&mut resp))
            .await
            .ok()?
            .ok()?;
        let text = String::from_utf8_lossy(&resp);
        let (head, payload) = text.split_once("\r\n\r\n")?;
        let status = head.split_whitespace().nth(1)?.parse().ok()?;
        Some((status, serde_json::from_str(payload).unwrap_or(Value::Null)))
    }

    async fn wait_http(&self) {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(90) {
            if let Some((200, _)) = self.http("GET", "/jmap/session", None).await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        panic!("Stalwart HTTP did not come up");
    }

    /// One registry API call (Stalwart v1.x is configured through JMAP).
    async fn admin(&self, calls: Value) -> Vec<Value> {
        let body = json!({"using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], "methodCalls": calls});
        let (status, resp) = self
            .http("POST", "/jmap/", Some(&body))
            .await
            .expect("registry call");
        assert_eq!(status, 200, "registry call failed: {resp}");
        let responses = resp["methodResponses"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for r in &responses {
            assert!(
                r[0] != "error"
                    && r[1].get("notCreated").is_none()
                    && r[1].get("notUpdated").is_none(),
                "registry call refused: {r}"
            );
        }
        responses
    }

    async fn restart(&self) {
        docker(&["restart", &self.id]);
        self.wait_http().await;
    }

    /// IMAPS on 993 and HTTPS (JMAP) on 443 of a random 127.x address, a certificate for [`HOST`] generated here
    /// and the synthetic users `users` (synthetic data only, I-15).
    pub async fn start(users: &[&str]) -> Self {
        let r = random_hex(2);
        let r = u16::from_str_radix(&r, 16).unwrap_or(0);
        let ip = IpAddr::V4(Ipv4Addr::new(
            127,
            84,
            (r >> 8) as u8 % 250 + 1,
            (r & 0xff) as u8 % 250 + 1,
        ));
        let ck = rcgen::generate_simple_self_signed(vec![HOST.to_owned()]).expect("rcgen");
        let admin_password = random_hex(16);
        let id = docker(&[
            "run",
            "-d",
            "--label",
            "t3.project=towhom",
            "--label",
            "towhom.purpose=load-bench",
            "-e",
            &format!("STALWART_HOSTNAME={HOST}"),
            "-e",
            &format!("STALWART_RECOVERY_ADMIN=admin:{admin_password}"),
            "-p",
            "127.0.0.1::8080",
            "-p",
            &format!("{ip}:443:443"),
            "-p",
            &format!("{ip}:993:993"),
            IMAGE,
        ]);
        let server = Self {
            id,
            ip,
            admin_auth: base64::engine::general_purpose::STANDARD
                .encode(format!("admin:{admin_password}")),
            password: format!("bench-{}", random_hex(8)),
            cert: ck.cert.der().clone(),
        };
        server.wait_http().await;
        server
            .admin(
                json!([["x:Bootstrap/set", {"accountId": "x", "update": {"singleton": {
                "defaultHostname": HOST, "defaultDomain": "towhom.test",
                "requestTlsCertificate": false, "generateDkimKeys": false}}}, "0"]]),
            )
            .await;
        server.restart().await;
        let domains = server
            .admin(json!([["x:Domain/get", {"accountId": "x"}, "0"]]))
            .await;
        let domain_id = domains[0][1]["list"]
            .as_array()
            .and_then(|l| l.iter().find(|d| d["name"] == "towhom.test"))
            .and_then(|d| d["id"].as_str())
            .expect("domain towhom.test")
            .to_owned();
        let mut calls = vec![
            json!(["x:Certificate/set", {"accountId": "x", "create": {"c1": {
            "certificate": {"@type": "Text", "value": ck.cert.pem()},
            "privateKey": {"@type": "Text", "secret": ck.signing_key.serialize_pem()}}}}, "c"]),
        ];
        for (n, user) in users.iter().enumerate() {
            calls.push(
                json!(["x:Account/set", {"accountId": "x", "create": {format!("u{n}"): {
                "@type": "User", "name": user, "domainId": domain_id,
                "credentials": {"0": {"@type": "Password", "secret": server.password}},
                "roles": {"@type": "User"}}}}, format!("{n}")]),
            );
        }
        server.admin(Value::Array(calls)).await;
        server.restart().await;
        server
    }

    /// HTTP basic credentials of `user`.
    fn auth(&self, user: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(format!(
            "{}:{}",
            Self::address(user),
            self.password
        ))
    }

    /// One JMAP call as `user`; the arguments of its response.
    async fn jmap_as(&self, user: &str, method: &str, args: Value) -> Value {
        let auth = self.auth(user);
        let body = json!({"using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
                          "methodCalls": [[method, args, "0"]]});
        let answer = self.http_as(&auth, "POST", "/jmap/", Some(&body)).await;
        let (status, resp) = answer.expect("JMAP call");
        assert_eq!(status, 200, "{method}: {resp}");
        assert_eq!(resp["methodResponses"][0][0], method, "{resp}");
        resp["methodResponses"][0][1].clone()
    }

    /// Fills the INBOX of `user` with `count` small synthetic messages, each its own conversation. Over JMAP in
    /// batches: Stalwart throttles an IMAP client that appends thousands of messages.
    pub async fn fill(&self, user: &str, count: u64) {
        const BATCH: usize = 200;
        let session = self.session(user).await;
        drop(session); // the user's listeners and mailboxes are up
        let auth = self.auth(user);
        let (_, doc) = self
            .http_as(&auth, "GET", "/jmap/session", None)
            .await
            .expect("JMAP session");
        let account = doc["primaryAccounts"]["urn:ietf:params:jmap:mail"]
            .as_str()
            .expect("mail account")
            .to_owned();
        let args = json!({"accountId": account, "ids": null});
        let boxes = self.jmap_as(user, "Mailbox/get", args).await;
        let inbox = boxes["list"]
            .as_array()
            .and_then(|l| l.iter().find(|m| m["role"] == "inbox"))
            .and_then(|m| m["id"].as_str())
            .expect("inbox")
            .to_owned();
        let all: Vec<u64> = (0..count).collect();
        for batch in all.chunks(BATCH) {
            let create: serde_json::Map<String, Value> = batch
                .iter()
                .map(|n| {
                    (
                        format!("m{n}"),
                        json!({
                            "mailboxIds": {inbox.as_str(): true}, "keywords": {"$seen": true},
                            "from": [{"name": "Bench Sender", "email": "sender@customer.example"}],
                            "to": [{"email": Self::address(user)}], "subject": format!("Fatura {n}"),
                            "messageId": [format!("fill-{n}@customer.example")],
                            "bodyStructure": {"type": "text/plain", "partId": "t"},
                            "bodyValues": {"t": {"value": format!("Merhaba, {n}.")}},
                        }),
                    )
                })
                .collect();
            let args = json!({"accountId": account, "create": create});
            let done = self.jmap_as(user, "Email/set", args).await;
            let created = done["created"].as_object().map_or(0, serde_json::Map::len);
            assert_eq!(created, batch.len(), "{}", done["notCreated"]);
        }
    }

    pub fn address(user: &str) -> String {
        format!("{user}@towhom.test")
    }

    pub fn imaps(&self) -> ImapServer {
        ImapServer {
            host: HOST.into(),
            port: 993,
            security: Security::ImplicitTls,
        }
    }

    pub fn imap_trust(&self) -> provider_imap::TlsTrust {
        provider_imap::TlsTrust::only(vec![self.cert.clone()])
    }

    pub fn jmap_trust(&self) -> provider_jmap::TlsTrust {
        provider_jmap::TlsTrust::only(vec![self.cert.clone()])
    }

    pub fn creds(&self, user: &str) -> Credentials {
        Credentials::password(Self::address(user), self.password.clone())
    }

    /// A logged-in IMAP session of `user` (the other client that makes the change), retried while the listeners
    /// come up with the new certificate.
    pub async fn session(&self, user: &str) -> ImapSession {
        let start = Instant::now();
        loop {
            let attempt = async {
                let mut s = ImapSession::connect(
                    &guard(self.ip),
                    &self.imaps(),
                    &self.imap_trust(),
                    Limits::default(),
                )
                .await?;
                s.login(&self.creds(user)).await?;
                Ok::<_, provider_imap::ImapError>(s)
            };
            match attempt.await {
                Ok(s) => return s,
                Err(e) if start.elapsed() > Duration::from_secs(60) => panic!("IMAP session: {e}"),
                Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
            }
        }
    }
}

/// The password login of a synthetic user.
pub struct BenchLogin(pub Credentials);

impl LoginSource for BenchLogin {
    async fn login(&self) -> Result<Login, ProviderError> {
        Ok(Login::Password(self.0.clone()))
    }
}
