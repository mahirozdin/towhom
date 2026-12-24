// SPDX-License-Identifier: AGPL-3.0-only
//! Shared test support: a resolver that pins every name to loopback, a self-hosted egress policy that opens
//! only 127.0.0.0/8, test certificates, and a scripted IMAP server (implicit TLS, STARTTLS or plaintext) that
//! records every command it receives and whether it arrived over TLS. `smtp` holds the scripted SMTP
//! submission server (P7.08).

#![allow(dead_code)]

pub mod smtp;

use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use egress::{Deployment, EgressGuard, EgressPolicy, Resolve};
use provider_imap::{CertificateDer, TlsTrust};
use rustls::ServerConfig;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

/// Resolves every name to `127.0.0.1` (the test server); records the names asked for.
#[derive(Default)]
pub struct Loopback {
    pub asked: Mutex<Vec<String>>,
}

impl Resolve for Loopback {
    async fn lookup(&self, name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        self.asked.lock().unwrap().push(name.to_owned());
        Ok(vec![SocketAddr::from(([127, 0, 0, 1], port))])
    }
}

/// A self-hosted guard whose operator opened loopback only (the test servers live there).
pub fn loopback_guard() -> EgressGuard<Loopback> {
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"])
        .expect("policy");
    EgressGuard::with_resolver(policy, Loopback::default())
}

/// A self-signed certificate for `names` and its PKCS#8 key (DER), generated per test run.
pub struct TestCert {
    pub cert: CertificateDer<'static>,
    pub key_der: Vec<u8>,
    pub cert_pem: String,
    pub key_pem: String,
}

pub fn test_cert(names: &[&str]) -> TestCert {
    let ck =
        rcgen::generate_simple_self_signed(names.iter().map(|n| n.to_string()).collect::<Vec<_>>())
            .expect("rcgen");
    TestCert {
        cert: ck.cert.der().clone(),
        key_der: ck.signing_key.serialize_der(),
        cert_pem: ck.cert.pem(),
        key_pem: ck.signing_key.serialize_pem(),
    }
}

impl TestCert {
    pub fn trust(&self) -> TlsTrust {
        TlsTrust::only(vec![self.cert.clone()])
    }

    pub fn acceptor(&self) -> TlsAcceptor {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![self.cert.clone()],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key_der.clone())),
            )
            .expect("server config");
        TlsAcceptor::from(Arc::new(config))
    }
}

/// How the scripted server secures the connection.
#[derive(Clone, Debug)]
pub enum ServerTls {
    /// TLS from the first byte.
    Implicit,
    /// Plain greeting; `STARTTLS` answered with `reply` (`"OK"` upgrades). `inject` appends a forged
    /// response to the `OK` in the same write.
    StartTls { reply: &'static str, inject: bool },
    /// Never TLS.
    Plaintext,
}

/// How the scripted server answers `IDLE` (after its `+` continuation).
#[derive(Clone, Debug)]
pub enum IdleMode {
    /// Sends these CRLF-terminated lines at once, then waits for `DONE`.
    Push(String),
    /// Sends nothing until `DONE`.
    Silent,
    /// Closes the TCP connection without a word (NAT drop, server crash).
    Drop,
    /// Sends `* BYE` and closes.
    Bye,
}

/// The script.
#[derive(Clone, Debug)]
pub struct Script {
    pub tls: ServerTls,
    /// The full greeting line without CRLF (`* OK …`, `* PREAUTH …`).
    pub greeting: String,
    /// `CAPABILITY` atoms before TLS (STARTTLS mode), after TLS before login, after login.
    pub caps_plain: String,
    pub caps_pre_auth: String,
    pub caps_post_auth: String,
    pub username: String,
    pub password: String,
    /// Tagged reply to a failed login (default `NO [AUTHENTICATIONFAILED] Invalid credentials`).
    pub login_failure: String,
    /// The access token `AUTHENTICATE XOAUTH2` accepts (for `username`).
    pub bearer: String,
    /// The RFC 7628 error challenge (JSON) sent before the failure completion of `AUTHENTICATE XOAUTH2`;
    /// `None` = complete with `login_failure` straight away (Microsoft style).
    pub xoauth2_challenge: Option<String>,
    /// `(command prefix, untagged lines (CRLF-terminated), tagged completion text)`; longest prefix wins.
    pub replies: Vec<(String, String, String)>,
    /// Replies that take precedence from the second connection on (state after a reconnect).
    pub later_replies: Vec<(String, String, String)>,
    /// IDLE behaviour per connection (index = connection number from 0; the last entry repeats).
    pub idle: Vec<IdleMode>,
}

impl Script {
    pub fn new(tls: ServerTls, caps: &str) -> Self {
        Self {
            tls,
            greeting: "* OK scripted server ready".into(),
            caps_plain: caps.into(),
            caps_pre_auth: caps.into(),
            caps_post_auth: caps.into(),
            username: "alice@example.test".into(),
            password: "correct horse".into(),
            login_failure: "NO [AUTHENTICATIONFAILED] Invalid credentials".into(),
            bearer: "access-token-1".into(),
            xoauth2_challenge: Some(r#"{"status":"401","schemes":"bearer","scope":"imap"}"#.into()),
            replies: Vec::new(),
            later_replies: Vec::new(),
            idle: vec![IdleMode::Silent],
        }
    }

    pub fn reply(mut self, prefix: &str, untagged: &str, tagged: &str) -> Self {
        self.replies
            .push((prefix.to_ascii_uppercase(), untagged.into(), tagged.into()));
        self
    }

    pub fn later(mut self, prefix: &str, untagged: &str, tagged: &str) -> Self {
        self.later_replies
            .push((prefix.to_ascii_uppercase(), untagged.into(), tagged.into()));
        self
    }
}

/// One received command: `(over_tls, line)`; literals are appended to the line as `<literal n>`.
pub type Log = Arc<Mutex<Vec<(bool, String)>>>;

/// Every literal received (an `APPEND`ed message), in order.
pub type Literals = Arc<Mutex<Vec<Vec<u8>>>>;

pub struct Server {
    pub port: u16,
    pub log: Log,
    pub literals: Literals,
    pub accepted: Arc<AtomicUsize>,
}

impl Server {
    pub fn commands(&self) -> Vec<(bool, String)> {
        self.log.lock().unwrap().clone()
    }

    pub fn literals(&self) -> Vec<Vec<u8>> {
        self.literals.lock().unwrap().clone()
    }

    pub fn accepted(&self) -> usize {
        self.accepted.load(Ordering::SeqCst)
    }
}

/// Starts the scripted server on an ephemeral loopback port; it serves connections until the test ends.
pub async fn start(script: Script, cert: &TestCert) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let log: Log = Arc::default();
    let literals: Literals = Arc::default();
    let accepted = Arc::new(AtomicUsize::new(0));
    let acceptor = cert.acceptor();
    let (l2, a2, literals2) = (log.clone(), accepted.clone(), literals.clone());
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let conn = a2.fetch_add(1, Ordering::SeqCst);
            let (script, log, acceptor) = (script.clone(), l2.clone(), acceptor.clone());
            let lits = literals2.clone();
            tokio::spawn(async move {
                match script.tls {
                    ServerTls::Implicit => {
                        if let Ok(tls) = acceptor.accept(tcp).await {
                            let mut s = BufReader::new(tls);
                            let _ = greet(&mut s, &script).await;
                            let _ = serve(&mut s, &script, (&log, &lits), true, conn).await;
                        }
                    }
                    ServerTls::Plaintext => {
                        let mut s = BufReader::new(tcp);
                        let _ = greet(&mut s, &script).await;
                        let _ = serve(&mut s, &script, (&log, &lits), false, conn).await;
                    }
                    ServerTls::StartTls { .. } => {
                        let mut s = BufReader::new(tcp);
                        let _ = greet(&mut s, &script).await;
                        if let Ok(Phase::Upgrade) =
                            serve(&mut s, &script, (&log, &lits), false, conn).await
                            && let Ok(tls) = acceptor.accept(s.into_inner()).await
                        {
                            let mut s = BufReader::new(tls);
                            let _ = serve(&mut s, &script, (&log, &lits), true, conn).await;
                        }
                    }
                }
            });
        }
    });
    Server {
        port,
        log,
        literals,
        accepted,
    }
}

enum Phase {
    Upgrade,
    Closed,
}

async fn greet<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
    script: &Script,
) -> io::Result<()> {
    s.get_mut()
        .write_all(format!("{}\r\n", script.greeting).as_bytes())
        .await
}

fn literal_len(line: &str) -> Option<(usize, bool)> {
    let body = line.strip_suffix('}')?;
    let open = body.rfind('{')?;
    let digits = &body[open + 1..];
    let (digits, plus) = match digits.strip_suffix('+') {
        Some(d) => (d, true),
        None => (digits, false),
    };
    digits.parse().ok().map(|n| (n, plus))
}

/// Reads one command, answering `+` to synchronizing literals; literal octets are returned separately.
async fn read_command<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
) -> io::Result<Option<(String, Vec<Vec<u8>>)>> {
    let mut text = String::new();
    let mut literals = Vec::new();
    loop {
        let mut line = Vec::new();
        if s.read_until(b'\n', &mut line).await? == 0 {
            return Ok(None);
        }
        let line = String::from_utf8_lossy(&line)
            .trim_end_matches(['\r', '\n'])
            .to_string();
        match literal_len(&line) {
            Some((n, plus)) => {
                text.push_str(&line[..line.rfind('{').unwrap()]);
                text.push_str(&format!("<literal {n}>"));
                if !plus {
                    s.get_mut().write_all(b"+ go ahead\r\n").await?;
                }
                let mut buf = vec![0; n];
                s.read_exact(&mut buf).await?;
                literals.push(buf);
            }
            None => {
                text.push_str(&line);
                return Ok(Some((text, literals)));
            }
        }
    }
}

async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
    script: &Script,
    (log, lits): (&Log, &Literals),
    tls: bool,
    conn: usize,
) -> io::Result<Phase> {
    let mut authed = script.greeting.starts_with("* PREAUTH");
    while let Some((line, literals)) = read_command(s).await? {
        log.lock().unwrap().push((tls, line.clone()));
        let (tag, rest) = line.split_once(' ').unwrap_or((&line, ""));
        let upper = rest.to_ascii_uppercase();
        let out = if upper == "CAPABILITY" {
            let caps = if !tls {
                &script.caps_plain
            } else if authed {
                &script.caps_post_auth
            } else {
                &script.caps_pre_auth
            };
            format!("* CAPABILITY {caps}\r\n{tag} OK CAPABILITY completed\r\n")
        } else if upper == "STARTTLS" {
            let ServerTls::StartTls { reply, inject } = &script.tls else {
                s.get_mut()
                    .write_all(format!("{tag} BAD no\r\n").as_bytes())
                    .await?;
                continue;
            };
            let mut out = format!("{tag} {reply} Begin TLS negotiation now\r\n");
            if *inject {
                out.push_str("* 1 EXISTS\r\n");
            }
            s.get_mut().write_all(out.as_bytes()).await?;
            if *reply == "OK" && !tls {
                return Ok(Phase::Upgrade);
            }
            continue;
        } else if upper.starts_with("LOGIN ") {
            let expected = format!("LOGIN \"{}\" \"{}\"", script.username, script.password);
            if rest == expected {
                authed = true;
                format!("{tag} OK LOGIN completed\r\n")
            } else {
                format!("{tag} {}\r\n", script.login_failure)
            }
        } else if upper == "AUTHENTICATE PLAIN" {
            s.get_mut().write_all(b"+ \r\n").await?;
            let mut resp = String::new();
            s.read_line(&mut resp).await?;
            let resp = resp.trim_end().to_string();
            log.lock().unwrap().push((tls, format!("<sasl {resp}>")));
            let expected = plain_b64(&script.username, &script.password);
            if resp == expected {
                authed = true;
                format!("{tag} OK AUTHENTICATE completed\r\n")
            } else {
                format!("{tag} {}\r\n", script.login_failure)
            }
        } else if upper.starts_with("AUTHENTICATE XOAUTH2") {
            let given = match rest.split_whitespace().nth(2) {
                Some(p) => p.to_owned(),
                None => {
                    s.get_mut().write_all(b"+ \r\n").await?;
                    let mut resp = String::new();
                    s.read_line(&mut resp).await?;
                    resp.trim_end().to_string()
                }
            };
            log.lock().unwrap().push((tls, format!("<sasl {given}>")));
            if given == xoauth2_b64(&script.username, &script.bearer) {
                authed = true;
                format!("{tag} OK AUTHENTICATE completed\r\n")
            } else {
                if let Some(challenge) = &script.xoauth2_challenge {
                    s.get_mut()
                        .write_all(format!("+ {}\r\n", b64(challenge.as_bytes())).as_bytes())
                        .await?;
                    let mut resp = String::new();
                    s.read_line(&mut resp).await?;
                    log.lock()
                        .unwrap()
                        .push((tls, format!("<challenge answer {:?}>", resp)));
                }
                format!("{tag} {}\r\n", script.login_failure)
            }
        } else if upper == "LOGOUT" {
            s.get_mut()
                .write_all(format!("* BYE logging out\r\n{tag} OK LOGOUT completed\r\n").as_bytes())
                .await?;
            return Ok(Phase::Closed);
        } else if upper == "IDLE" {
            s.get_mut().write_all(b"+ idling\r\n").await?;
            let mode = script
                .idle
                .get(conn)
                .or(script.idle.last())
                .cloned()
                .unwrap_or(IdleMode::Silent);
            match mode {
                IdleMode::Drop => return Ok(Phase::Closed),
                IdleMode::Bye => {
                    s.get_mut()
                        .write_all(b"* BYE server shutting down\r\n")
                        .await?;
                    return Ok(Phase::Closed);
                }
                IdleMode::Push(lines) => s.get_mut().write_all(lines.as_bytes()).await?,
                IdleMode::Silent => {}
            }
            let mut done = String::new();
            if s.read_line(&mut done).await? == 0 {
                return Ok(Phase::Closed);
            }
            log.lock().unwrap().push((tls, done.trim_end().to_string()));
            format!("{tag} OK IDLE terminated\r\n")
        } else if let Some((_, untagged, tagged)) = (if conn > 0 {
            script
                .later_replies
                .iter()
                .filter(|(p, _, _)| upper.starts_with(p.as_str()))
                .max_by_key(|(p, _, _)| p.len())
        } else {
            None
        })
        .or_else(|| {
            script
                .replies
                .iter()
                .filter(|(p, _, _)| upper.starts_with(p.as_str()))
                .max_by_key(|(p, _, _)| p.len())
        }) {
            lits.lock().unwrap().extend(literals);
            format!("{untagged}{tag} {tagged}\r\n")
        } else {
            format!("{tag} BAD unknown command\r\n")
        };
        s.get_mut().write_all(out.as_bytes()).await?;
    }
    Ok(Phase::Closed)
}

/// Base64 of the SASL PLAIN message `\0user\0password`.
pub fn plain_b64(user: &str, password: &str) -> String {
    let mut input = vec![0u8];
    input.extend_from_slice(user.as_bytes());
    input.push(0);
    input.extend_from_slice(password.as_bytes());
    b64(&input)
}

/// The SASL XOAUTH2 initial response for `user` and `token` (base64).
pub fn xoauth2_b64(user: &str, token: &str) -> String {
    b64(format!("user={user}\x01auth=Bearer {token}\x01\x01").as_bytes())
}

/// Standard base64 with padding.
pub fn b64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}
