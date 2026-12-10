// SPDX-License-Identifier: AGPL-3.0-only
//! A scripted SMTP submission server (P7.08): implicit TLS, STARTTLS (optionally refused or with injected
//! bytes) or plaintext; `EHLO` keywords before and after TLS; `AUTH PLAIN`/`LOGIN`; per-verb reply overrides;
//! and what happens after the end-of-data marker (reply, close, silence). Records every command line with
//! whether it arrived over TLS, and every received DATA payload (still dot-stuffed, without the marker).

use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use super::{ServerTls, TestCert, b64, plain_b64, xoauth2_b64};

/// What the server does once it has read the end-of-data marker.
#[derive(Clone, Debug)]
pub enum AfterData {
    /// Sends this reply line (without CRLF).
    Reply(String),
    /// Closes the connection without a reply (the reply was lost).
    Close,
    /// Keeps the connection open and says nothing.
    Silent,
}

#[derive(Clone, Debug)]
pub struct SmtpScript {
    pub tls: ServerTls,
    pub greeting: String,
    /// `EHLO` keywords before TLS (STARTTLS mode) and over TLS.
    pub ehlo_plain: Vec<String>,
    pub ehlo_tls: Vec<String>,
    pub username: String,
    pub password: String,
    /// The access token `AUTH XOAUTH2` accepts (for `username`).
    pub bearer: String,
    /// The RFC 7628 error challenge (JSON) sent as `334` before the failure reply; `None` = fail at once.
    pub xoauth2_challenge: Option<String>,
    /// The reply to a refused `AUTH XOAUTH2`.
    pub xoauth2_failure: String,
    /// `(verb prefix upper-case, reply line)`, longest prefix wins (`MAIL`, `RCPT TO:<x@y>`, `DATA`).
    pub replies: Vec<(String, String)>,
    pub after_data: AfterData,
}

impl SmtpScript {
    pub fn new(tls: ServerTls, ehlo: &[&str]) -> Self {
        let ehlo: Vec<String> = ehlo.iter().map(|s| s.to_string()).collect();
        let mut plain = ehlo.clone();
        plain.push("STARTTLS".into());
        Self {
            tls,
            greeting: "220 smtp.example.test scripted ESMTP".into(),
            ehlo_plain: plain,
            ehlo_tls: ehlo,
            username: "alice@example.test".into(),
            password: "correct horse".into(),
            bearer: "access-token-1".into(),
            xoauth2_challenge: Some(r#"{"status":"401","schemes":"bearer","scope":"smtp"}"#.into()),
            xoauth2_failure: "535 5.7.8 Username and Password not accepted".into(),
            replies: Vec::new(),
            after_data: AfterData::Reply("250 2.0.0 queued".into()),
        }
    }

    pub fn reply(mut self, prefix: &str, line: &str) -> Self {
        self.replies
            .push((prefix.to_ascii_uppercase(), line.into()));
        self
    }
}

pub type Log = Arc<Mutex<Vec<(bool, String)>>>;

pub struct SmtpServerHandle {
    pub port: u16,
    pub log: Log,
    pub payloads: Arc<Mutex<Vec<Vec<u8>>>>,
    pub accepted: Arc<AtomicUsize>,
}

impl SmtpServerHandle {
    pub fn commands(&self) -> Vec<(bool, String)> {
        self.log.lock().unwrap().clone()
    }

    pub fn lines(&self) -> Vec<String> {
        self.commands().into_iter().map(|(_, l)| l).collect()
    }

    pub fn payloads(&self) -> Vec<Vec<u8>> {
        self.payloads.lock().unwrap().clone()
    }
}

pub async fn start(script: SmtpScript, cert: &TestCert) -> SmtpServerHandle {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let log: Log = Arc::default();
    let payloads: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
    let accepted = Arc::new(AtomicUsize::new(0));
    let acceptor = cert.acceptor();
    let (l2, p2, a2) = (log.clone(), payloads.clone(), accepted.clone());
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            a2.fetch_add(1, Ordering::SeqCst);
            let (script, log, payloads, acceptor) =
                (script.clone(), l2.clone(), p2.clone(), acceptor.clone());
            tokio::spawn(async move {
                let ctx = Ctx {
                    script: &script,
                    log: &log,
                    payloads: &payloads,
                };
                match script.tls {
                    ServerTls::Implicit => {
                        if let Ok(tls) = acceptor.accept(tcp).await {
                            let mut s = BufReader::new(tls);
                            if greet(&mut s, &script).await.is_ok() {
                                let _ = serve(&mut s, &ctx, true).await;
                            }
                        }
                    }
                    ServerTls::Plaintext => {
                        let mut s = BufReader::new(tcp);
                        if greet(&mut s, &script).await.is_ok() {
                            let _ = serve(&mut s, &ctx, false).await;
                        }
                    }
                    ServerTls::StartTls { .. } => {
                        let mut s = BufReader::new(tcp);
                        if greet(&mut s, &script).await.is_ok()
                            && let Ok(true) = serve(&mut s, &ctx, false).await
                            && let Ok(tls) = acceptor.accept(s.into_inner()).await
                        {
                            let mut s = BufReader::new(tls);
                            let _ = serve(&mut s, &ctx, true).await;
                        }
                    }
                }
            });
        }
    });
    SmtpServerHandle {
        port,
        log,
        payloads,
        accepted,
    }
}

struct Ctx<'a> {
    script: &'a SmtpScript,
    log: &'a Log,
    payloads: &'a Arc<Mutex<Vec<Vec<u8>>>>,
}

async fn greet<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
    script: &SmtpScript,
) -> io::Result<()> {
    s.get_mut()
        .write_all(format!("{}\r\n", script.greeting).as_bytes())
        .await
}

async fn line<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    if s.read_until(b'\n', &mut buf).await? == 0 {
        return Ok(None);
    }
    Ok(Some(
        String::from_utf8_lossy(&buf)
            .trim_end_matches(['\r', '\n'])
            .to_string(),
    ))
}

async fn say<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
    text: &str,
) -> io::Result<()> {
    s.get_mut()
        .write_all(format!("{text}\r\n").as_bytes())
        .await
}

/// Serves commands; `Ok(true)` = upgrade to TLS now (STARTTLS accepted).
async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut BufReader<S>,
    ctx: &Ctx<'_>,
    tls: bool,
) -> io::Result<bool> {
    let script = ctx.script;
    while let Some(cmd) = line(s).await? {
        ctx.log.lock().unwrap().push((tls, cmd.clone()));
        let upper = cmd.to_ascii_uppercase();
        let over = script
            .replies
            .iter()
            .filter(|(p, _)| upper.starts_with(p.as_str()))
            .max_by_key(|(p, _)| p.len())
            .map(|(_, r)| r.clone());
        if upper.starts_with("EHLO") {
            let kws = if tls {
                &script.ehlo_tls
            } else {
                &script.ehlo_plain
            };
            let mut out = String::from("250-smtp.example.test hello\r\n");
            for (i, k) in kws.iter().enumerate() {
                let sep = if i + 1 == kws.len() { ' ' } else { '-' };
                out.push_str(&format!("250{sep}{k}\r\n"));
            }
            if kws.is_empty() {
                out = "250 smtp.example.test hello\r\n".into();
            }
            s.get_mut().write_all(out.as_bytes()).await?;
        } else if upper == "STARTTLS" && !tls {
            let ServerTls::StartTls { reply, inject } = &script.tls else {
                say(s, "502 5.5.1 not here").await?;
                continue;
            };
            let mut out = format!("{reply}\r\n");
            if *inject {
                out.push_str("250 forged\r\n");
            }
            s.get_mut().write_all(out.as_bytes()).await?;
            if reply.starts_with("220") {
                return Ok(true);
            }
        } else if upper.starts_with("AUTH XOAUTH2") {
            let given = cmd.split_whitespace().nth(2).unwrap_or_default().to_owned();
            if given == xoauth2_b64(&script.username, &script.bearer) {
                say(s, "235 2.7.0 Accepted").await?;
            } else {
                if let Some(challenge) = &script.xoauth2_challenge {
                    say(s, &format!("334 {}", b64(challenge.as_bytes()))).await?;
                    let answer = line(s).await?.unwrap_or_default();
                    ctx.log.lock().unwrap().push((tls, answer));
                }
                say(s, &script.xoauth2_failure).await?;
            }
        } else if upper.starts_with("AUTH PLAIN") {
            let given = match cmd.split_whitespace().nth(2) {
                Some(p) => p.to_owned(),
                None => {
                    say(s, "334 ").await?;
                    line(s).await?.unwrap_or_default()
                }
            };
            let ok = given == plain_b64(&script.username, &script.password);
            say(
                s,
                if ok {
                    "235 2.7.0 ok"
                } else {
                    "535 5.7.8 bad credentials"
                },
            )
            .await?;
        } else if upper == "AUTH LOGIN" {
            say(s, "334 VXNlcm5hbWU6").await?;
            let user = line(s).await?.unwrap_or_default();
            say(s, "334 UGFzc3dvcmQ6").await?;
            let pass = line(s).await?.unwrap_or_default();
            let ok =
                user == b64(script.username.as_bytes()) && pass == b64(script.password.as_bytes());
            say(
                s,
                if ok {
                    "235 2.7.0 ok"
                } else {
                    "535 5.7.8 bad credentials"
                },
            )
            .await?;
        } else if upper == "DATA" {
            let reply = over.unwrap_or_else(|| "354 go ahead".into());
            say(s, &reply).await?;
            if !reply.starts_with("354") {
                continue;
            }
            let mut payload = Vec::new();
            loop {
                let mut buf = Vec::new();
                if s.read_until(b'\n', &mut buf).await? == 0 {
                    return Ok(false);
                }
                if buf == b".\r\n" {
                    break;
                }
                payload.extend_from_slice(&buf);
            }
            ctx.payloads.lock().unwrap().push(payload);
            match &script.after_data {
                AfterData::Reply(r) => say(s, r).await?,
                AfterData::Close => return Ok(false),
                AfterData::Silent => {
                    let _ = line(s).await;
                    return Ok(false);
                }
            }
        } else if upper == "QUIT" {
            say(s, "221 2.0.0 bye").await?;
            return Ok(false);
        } else {
            say(s, over.as_deref().unwrap_or("250 2.0.0 ok")).await?;
        }
    }
    Ok(false)
}
