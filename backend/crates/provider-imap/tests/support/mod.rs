// SPDX-License-Identifier: AGPL-3.0-only
//! Shared test support: a resolver that pins every name to loopback, a self-hosted egress policy that opens
//! only 127.0.0.0/8, test certificates, and a scripted IMAP server (implicit TLS, STARTTLS or plaintext) that
//! records every command it receives and whether it arrived over TLS. `smtp` holds the scripted SMTP
//! submission server (P7.08).

#![allow(dead_code)]

pub mod gmail;
pub mod smtp;

use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
    /// Sends these lines after this long, unless `DONE` comes first.
    Later(Duration, String),
    /// Sends nothing until `DONE`.
    Silent,
    /// Never answers again, also not to `DONE`; the connection stays open (a cut network).
    Mute,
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
    /// Each answers one command with its prefix, before everything else and on any connection; the first match goes
    /// first. A test may add more while the server runs.
    pub once: Arc<Mutex<Vec<(String, String, String)>>>,
    /// IDLE behaviour per connection (index = connection number from 0; the last entry repeats).
    pub idle: Vec<IdleMode>,
    /// Answers `EXAMINE`, `UID SEARCH UID` and `UID FETCH` from this folder (before `replies`).
    pub folder: Option<ScriptFolder>,
    /// Answers every mailbox command from this Gmail account (before `replies`).
    pub gmail: Option<Arc<Mutex<gmail::GmailBox>>>,
    /// A slow link: a pause after every this many response lines.
    pub pace: Option<(usize, Duration)>,
}

/// A folder the scripted server really evaluates UID sets against (UIDVALIDITY 9; every message has the flags
/// `\Seen`, size 100, one date and the Message-ID `<m{uid}@example.test>`).
#[derive(Clone, Debug, Default)]
pub struct ScriptFolder {
    /// The messages when the folder is opened.
    pub uids: Vec<u32>,
    /// A message that arrives after `EXAMINE` answered.
    pub arrives: Option<u32>,
    /// CONDSTORE: these messages have MODSEQ 20 (`HIGHESTMODSEQ`), every other one 10. `None`: no mod-sequences.
    pub changed: Option<Vec<u32>>,
    /// The server refuses `UID SEARCH … MODSEQ`.
    pub refuses_modseq_search: bool,
    /// Messages whose body sections the server answers with `NIL`.
    pub unreadable: Vec<u32>,
    /// What the test changes while the server runs.
    pub live: Arc<Mutex<LiveFolder>>,
}

/// Changes of a [`ScriptFolder`] while the server runs (P20.08).
#[derive(Clone, Debug, Default)]
pub struct LiveFolder {
    /// Messages a session sees only once it opens the folder again.
    pub waiting: Vec<u32>,
    /// Messages that arrived after the server started.
    pub arrived: Vec<u32>,
    /// Expunged messages.
    pub gone: Vec<u32>,
    /// The UIDVALIDITY the next `EXAMINE` reports (default 9).
    pub epoch: Option<u32>,
    /// The connection closes instead of answering a `UID FETCH`.
    pub hang_up: bool,
}

impl ScriptFolder {
    fn select(&self, set: &str) -> Vec<(usize, u32)> {
        let live = self.live.lock().unwrap().clone();
        let mut all = self.uids.clone();
        all.extend(live.arrived.iter().copied().chain(self.arrives));
        all.retain(|u| !live.gone.contains(u));
        let max = all.last().copied().unwrap_or(0);
        let num = |s: &str| if s == "*" { max } else { s.parse().unwrap() };
        let ranges: Vec<(u32, u32)> = set
            .split(',')
            .map(|p| p.split_once(':').unwrap_or((p, p)))
            .map(|(a, b)| (num(a).min(num(b)), num(a).max(num(b))))
            .collect();
        all.into_iter()
            .enumerate()
            .filter(|(_, u)| ranges.iter().any(|(a, b)| (a..=b).contains(&u)))
            .map(|(i, u)| (i + 1, u))
            .collect()
    }

    fn modseq(&self, uid: u32) -> u64 {
        match &self.changed {
            Some(c) if c.contains(&uid) => 20,
            _ => 10,
        }
    }

    fn answer(&self, upper: &str) -> Option<String> {
        if upper.starts_with("EXAMINE") {
            let (epoch, arrived, gone) = {
                let mut live = self.live.lock().unwrap();
                let waiting = std::mem::take(&mut live.waiting);
                live.arrived.extend(waiting);
                (
                    live.epoch.unwrap_or(9),
                    live.arrived.clone(),
                    live.gone.len(),
                )
            };
            let next = arrived.last().or(self.uids.last()).map_or(1, |u| u + 1);
            let mut out = format!(
                "* {} EXISTS\r\n* OK [UIDVALIDITY {epoch}] ok\r\n* OK [UIDNEXT {next}] ok\r\n",
                self.uids.len() + arrived.len() - gone
            );
            if self.changed.is_some() {
                out += "* OK [HIGHESTMODSEQ 20] ok\r\n";
            }
            // The resync report: one FETCH per changed message, all in the answer of this one command.
            if let Some((_, resync)) = upper.split_once("(QRESYNC (") {
                let since: u64 = resync.split([' ', ')']).nth(1).unwrap().parse().unwrap();
                out += &self.answer(&format!(
                    "UID FETCH 1:* (UID FLAGS MODSEQ) (CHANGEDSINCE {since})"
                ))?;
            }
            return Some(out);
        }
        if let Some(criteria) = upper.strip_prefix("UID SEARCH UID ") {
            let (set, least) = match criteria.split_once(" MODSEQ ") {
                Some(_) if self.refuses_modseq_search => return None,
                Some((set, n)) => (set, n.parse().unwrap()),
                None => (criteria, 0),
            };
            let found: String = self
                .select(set)
                .iter()
                .filter(|(_, u)| self.modseq(*u) >= least)
                .map(|(_, u)| format!(" {u}"))
                .collect();
            return Some(format!("* SEARCH{found}\r\n"));
        }
        let (set, items) = upper.strip_prefix("UID FETCH ")?.split_once(' ')?;
        let since: Option<u64> = items
            .split_once("(CHANGEDSINCE ")
            .map(|(_, n)| n.trim_end_matches(')').parse().unwrap());
        Some(
            self.select(set)
                .iter()
                .filter(|(_, u)| since.is_none_or(|n| self.modseq(*u) > n))
                .map(|(seq, u)| {
                    let mut line = format!("* {seq} FETCH (UID {u}");
                    if items.contains("FLAGS") {
                        line += " FLAGS (\\Seen)";
                    }
                    if items.contains("MODSEQ") {
                        line += &format!(" MODSEQ ({})", self.modseq(*u));
                    }
                    if items.contains("RFC822.SIZE") {
                        line += " RFC822.SIZE 100 INTERNALDATE \"09-Dec-2026 10:00:00 +0000\"";
                    }
                    if let Some(section) = envelope_section(items) {
                        if self.unreadable.contains(u) {
                            return line + &format!(" BODY[{section}] NIL)\r\n");
                        }
                        let h = script_message(*u, section);
                        line += &format!(" BODY[{section}] {{{}}}\r\n{h}", h.len());
                    } else if items.contains("BODY.PEEK[HEADER.FIELDS") {
                        let h = format!("Message-ID: <m{u}@example.test>\r\n\r\n");
                        line +=
                            &format!(" BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{h}", h.len());
                    }
                    line + ")\r\n"
                })
                .collect(),
        )
    }
}

/// The section of an envelope read (`BODY.PEEK[…]`): the whole message, its header or the envelope fields.
fn envelope_section(items: &str) -> Option<&str> {
    let (_, rest) = items.split_once("BODY.PEEK[")?;
    let (section, _) = rest.split_once(']')?;
    (matches!(section, "" | "HEADER") || section.starts_with("HEADER.FIELDS (FROM"))
        .then_some(section)
}

/// What section `section` of the scripted message `uid` holds.
fn script_message(uid: u32, section: &str) -> String {
    let head = format!("From: Ali <ali{uid}@example.test>\r\nSubject: Konu {uid}\r\n\r\n");
    if section.is_empty() {
        head + "Merhaba\r\n"
    } else {
        head
    }
}

/// The compressed set text (`1:3,7`) of ascending `uids`.
fn uid_set(uids: &[u32]) -> String {
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for u in uids {
        match ranges.last_mut() {
            Some(r) if r.1 + 1 == *u => r.1 = *u,
            _ => ranges.push((*u, *u)),
        }
    }
    let text = |(a, b): &(u32, u32)| {
        if a == b {
            a.to_string()
        } else {
            format!("{a}:{b}")
        }
    };
    ranges.iter().map(text).collect::<Vec<_>>().join(",")
}

/// The UIDs named in FETCH `lines`, ascending.
fn uids_in(lines: &str) -> Vec<u32> {
    let mut out: Vec<u32> = lines
        .lines()
        .filter(|l| l.starts_with("* ") && l.contains(" FETCH "))
        .filter_map(|l| l.split_once("UID ").map(|(_, r)| r))
        .filter_map(|r| {
            r.split(|c: char| !c.is_ascii_digit())
                .next()
                .and_then(|n| n.parse().ok())
        })
        .collect();
    out.sort_unstable();
    out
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
            once: Arc::default(),
            idle: vec![IdleMode::Silent],
            folder: None,
            gmail: None,
            pace: None,
        }
    }

    /// A folder listing from UID `first` on (P20.07b): `UID SEARCH UID first:*` names the UIDs of `lines`, and the
    /// `UID FETCH` of exactly those UIDs with `items` answers `lines`.
    pub fn listing(self, first: u32, items: &str, lines: &str) -> Self {
        let uids = uids_in(lines);
        let found: String = uids.iter().map(|u| format!(" {u}")).collect();
        let s = self.reply(
            &format!("UID SEARCH UID {first}:*"),
            &format!("* SEARCH{found}\r\n"),
            "OK SEARCH completed",
        );
        if uids.is_empty() {
            return s;
        }
        s.reply(
            &format!("UID FETCH {} {items}", uid_set(&uids)),
            lines,
            "OK UID FETCH completed",
        )
    }

    pub fn reply(mut self, prefix: &str, untagged: &str, tagged: &str) -> Self {
        self.replies
            .push((prefix.to_ascii_uppercase(), untagged.into(), tagged.into()));
        self
    }

    /// The next command with this prefix gets this answer, the one after it the usual one. Without a tagged line the
    /// server closes the connection instead of carrying the command out.
    pub fn once(self, prefix: &str, untagged: &str, tagged: &str) -> Self {
        self.once.lock().unwrap().push((
            prefix.to_ascii_uppercase(),
            untagged.into(),
            tagged.into(),
        ));
        self
    }

    fn take_once(&self, upper: &str) -> Option<(String, String)> {
        let mut once = self.once.lock().unwrap();
        let i = once
            .iter()
            .position(|(p, ..)| upper.starts_with(p.as_str()))?;
        let (_, untagged, tagged) = once.remove(i);
        Some((untagged, tagged))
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
    let mut selected = None;
    while let Some((line, literals)) = read_command(s).await? {
        log.lock().unwrap().push((tls, line.clone()));
        let (tag, rest) = line.split_once(' ').unwrap_or((&line, ""));
        let upper = rest.to_ascii_uppercase();
        let once = script.take_once(&upper);
        if let Some((untagged, "")) = once.as_ref().map(|(u, t)| (u, t.as_str())) {
            s.get_mut().write_all(untagged.as_bytes()).await?;
            return Ok(Phase::Closed);
        }
        let out = if let Some((untagged, tagged)) = once {
            format!("{untagged}{tag} {tagged}\r\n")
        } else if upper == "CAPABILITY" {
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
                IdleMode::Later(after, lines) => {
                    // `fill_buf` takes nothing out of the stream, so it may be dropped.
                    let quiet = tokio::time::timeout(after, s.fill_buf()).await.is_err();
                    if quiet {
                        s.get_mut().write_all(lines.as_bytes()).await?;
                    }
                }
                IdleMode::Silent => {}
                IdleMode::Mute => std::future::pending().await,
            }
            let mut done = String::new();
            if s.read_line(&mut done).await? == 0 {
                return Ok(Phase::Closed);
            }
            log.lock().unwrap().push((tls, done.trim_end().to_string()));
            format!("{tag} OK IDLE terminated\r\n")
        } else if upper.starts_with("UID FETCH")
            && script
                .folder
                .as_ref()
                .is_some_and(|f| f.live.lock().unwrap().hang_up)
        {
            return Ok(Phase::Closed);
        } else if let Some(answer) = script
            .gmail
            .as_ref()
            .and_then(|g| g.lock().unwrap().answer(&mut selected, rest, &literals))
        {
            answer.replace("<tag>", tag)
        } else if let Some(untagged) = script.folder.as_ref().and_then(|f| f.answer(&upper)) {
            format!("{untagged}{tag} OK done\r\n")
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
        let Some((lines, pause)) = script.pace else {
            s.get_mut().write_all(out.as_bytes()).await?;
            continue;
        };
        let out: Vec<&str> = out.split_inclusive("\r\n").collect();
        for (i, part) in out.chunks(lines).enumerate() {
            if i > 0 {
                tokio::time::sleep(pause).await;
            }
            s.get_mut().write_all(part.concat().as_bytes()).await?;
            s.get_mut().flush().await?;
        }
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
