// SPDX-License-Identifier: AGPL-3.0-only
//! G-05 spike helpers: just enough IMAP (RFC 9051/3501) and JMAP (RFC 8620/8621) to prove the pinned
//! toolchain logs in to the Stalwart reference server. Spike code, not the backend provider engine:
//! crate selection for the real engine is P2.02 (G-05 crate audit).

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::time::Duration;

/// Where the spike server listens and which synthetic account to use (defaults match compose.yaml).
#[derive(Debug, Clone)]
pub struct Config {
    pub imap_addr: String,
    pub jmap_url: String,
    pub user: String,
    pub password: String,
}

impl Config {
    pub fn from_env() -> Self {
        let var = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.to_string());
        let imap_port = var("G05_IMAP_PORT", "31143");
        let http_port = var("G05_HTTP_PORT", "38080");
        Self {
            imap_addr: format!("127.0.0.1:{imap_port}"),
            jmap_url: format!("http://127.0.0.1:{http_port}"),
            user: var("G05_USER", "alice@towhom.test"),
            password: var("G05_PASSWORD", "towhom-g05-spike-alice"),
        }
    }
}

// ───────────────────────────── IMAP ─────────────────────────────

/// Mailbox state from a SELECT response.
#[derive(Debug, Clone, Default)]
pub struct Selected {
    pub exists: u32,
    pub uid_validity: u32,
    pub uid_next: u32,
}

/// A minimal synchronous IMAP session over plain TCP (the spike server is loopback-only).
pub struct ImapSession {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    greeting: String,
    tag: u32,
}

/// Encodes an IMAP quoted string (RFC 9051 §4.3): backslash and double quote are escaped.
/// Non-ASCII is sent as UTF-8, which IMAP4rev2 allows in quoted strings.
pub fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        if c == '"' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

impl ImapSession {
    pub fn connect(addr: &str) -> Result<Self, String> {
        let stream = TcpStream::connect(addr).map_err(|e| format!("connect {addr}: {e}"))?;
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| e.to_string())?;
        let writer = stream.try_clone().map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(stream);
        let mut greeting = String::new();
        reader
            .read_line(&mut greeting)
            .map_err(|e| format!("greeting: {e}"))?;
        Ok(Self {
            reader,
            writer,
            greeting: greeting.trim_end().to_string(),
            tag: 0,
        })
    }

    pub fn greeting(&self) -> &str {
        &self.greeting
    }

    /// Sends one command; returns the untagged lines on a tagged OK, or the tagged line as the error.
    fn command(&mut self, cmd: &str) -> Result<Vec<String>, String> {
        self.tag += 1;
        let tag = format!("s{}", self.tag);
        self.writer
            .write_all(format!("{tag} {cmd}\r\n").as_bytes())
            .map_err(|e| e.to_string())?;
        let mut untagged = Vec::new();
        loop {
            let mut line = String::new();
            if self
                .reader
                .read_line(&mut line)
                .map_err(|e| e.to_string())?
                == 0
            {
                return Err("connection closed".into());
            }
            let line = line.trim_end().to_string();
            if let Some(rest) = line.strip_prefix(&format!("{tag} ")) {
                return if rest.starts_with("OK") {
                    Ok(untagged)
                } else {
                    Err(line)
                };
            }
            untagged.push(line);
        }
    }

    pub fn capability(&mut self) -> Result<Vec<String>, String> {
        let lines = self.command("CAPABILITY")?;
        Ok(lines
            .iter()
            .filter_map(|l| l.strip_prefix("* CAPABILITY "))
            .flat_map(|l| l.split_whitespace().map(str::to_string))
            .collect())
    }

    pub fn login(&mut self, user: &str, password: &str) -> Result<(), String> {
        self.command(&format!("LOGIN {} {}", quote(user), quote(password)))
            .map(|_| ())
    }

    pub fn select(&mut self, mailbox: &str) -> Result<Selected, String> {
        let lines = self.command(&format!("SELECT {}", quote(mailbox)))?;
        let mut sel = Selected::default();
        for l in &lines {
            if let Some(n) = l.strip_prefix("* ").and_then(|r| r.strip_suffix(" EXISTS")) {
                sel.exists = n.parse().unwrap_or(0);
            }
            if let Some(v) = code_value(l, "UIDVALIDITY") {
                sel.uid_validity = v;
            }
            if let Some(v) = code_value(l, "UIDNEXT") {
                sel.uid_next = v;
            }
        }
        Ok(sel)
    }

    pub fn logout(&mut self) -> Result<(), String> {
        self.command("LOGOUT").map(|_| ())
    }
}

/// Reads `[NAME <u32>]` from a response line, e.g. `* OK [UIDVALIDITY 42] …`.
fn code_value(line: &str, name: &str) -> Option<u32> {
    let start = line.find(&format!("[{name} "))? + name.len() + 2;
    let end = start + line[start..].find(']')?;
    line[start..end].trim().parse().ok()
}

// ───────────────────────────── JMAP ─────────────────────────────

#[derive(Debug)]
pub enum JmapError {
    /// Non-2xx HTTP status.
    Status(u16),
    Transport(String),
    Protocol(String),
}

#[derive(Debug, Clone)]
pub struct JmapSession {
    pub capabilities: Vec<String>,
    pub mail_account_id: String,
    /// Absolute API URL (Stalwart may advertise a relative one; it is resolved against the base).
    pub api_url: String,
}

#[derive(Debug, Clone)]
pub struct Mailbox {
    pub id: String,
    pub name: String,
    pub role: Option<String>,
}

pub struct JmapClient {
    base: String,
    auth: String,
    agent: ureq::Agent,
}

impl JmapClient {
    pub fn new(base_url: &str, user: &str, password: &str) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(15)))
            // Redirects are followed by hand (same origin only) so the credentials go with them.
            .max_redirects(0)
            .build()
            .new_agent();
        Self {
            base: base_url.trim_end_matches('/').to_string(),
            auth: format!("Basic {}", STANDARD.encode(format!("{user}:{password}"))),
            agent,
        }
    }

    fn absolute(&self, url: &str) -> String {
        if url.starts_with("http://") || url.starts_with("https://") {
            url.to_string()
        } else {
            format!("{}/{}", self.base, url.trim_start_matches('/'))
        }
    }

    fn read(
        resp: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<Value, JmapError> {
        let mut resp = resp.map_err(|e| match e {
            ureq::Error::StatusCode(code) => JmapError::Status(code),
            other => JmapError::Transport(other.to_string()),
        })?;
        let text = resp
            .body_mut()
            .read_to_string()
            .map_err(|e| JmapError::Transport(e.to_string()))?;
        serde_json::from_str(&text).map_err(|e| JmapError::Protocol(format!("{e}: {text}")))
    }

    /// GET the session resource via the well-known URL (RFC 8620 §2.2). Stalwart answers it with a
    /// redirect to `/jmap/session` before checking credentials, and serves an anonymous session (200,
    /// no accounts) to unauthenticated requests; so the redirect is followed here with the
    /// Authorization header re-sent, and only within the same origin.
    pub fn session(&self) -> Result<JmapSession, JmapError> {
        let mut url = format!("{}/.well-known/jmap", self.base);
        let mut hops = 0;
        let v = loop {
            let resp = self
                .agent
                .get(&url)
                .header("Authorization", &self.auth)
                .call();
            if let Ok(r) = &resp
                && r.status().is_redirection()
            {
                let location = r
                    .headers()
                    .get("location")
                    .and_then(|h| h.to_str().ok())
                    .ok_or_else(|| JmapError::Protocol("redirect without Location".into()))?;
                let next = self.absolute(location);
                if !next.starts_with(&format!("{}/", self.base)) || hops >= 3 {
                    return Err(JmapError::Protocol(format!("refusing redirect to {next}")));
                }
                url = next;
                hops += 1;
                continue;
            }
            break Self::read(resp)?;
        };
        let capabilities = v["capabilities"]
            .as_object()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        let mail_account_id = v["primaryAccounts"]["urn:ietf:params:jmap:mail"]
            .as_str()
            .ok_or_else(|| JmapError::Protocol("no primary mail account".into()))?
            .to_string();
        let api_url = self.absolute(
            v["apiUrl"]
                .as_str()
                .ok_or_else(|| JmapError::Protocol("no apiUrl".into()))?,
        );
        Ok(JmapSession {
            capabilities,
            mail_account_id,
            api_url,
        })
    }

    /// Mailbox/get for every mailbox of the primary mail account.
    pub fn mailboxes(&self, session: &JmapSession) -> Result<Vec<Mailbox>, JmapError> {
        let req = json!({
            "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
            "methodCalls": [["Mailbox/get", {"accountId": session.mail_account_id, "ids": null,
                             "properties": ["name", "role"]}, "0"]]
        });
        let v = Self::read(
            self.agent
                .post(&session.api_url)
                .header("Authorization", &self.auth)
                .header("Content-Type", "application/json")
                .send(req.to_string()),
        )?;
        let call = &v["methodResponses"][0];
        if call[0] != "Mailbox/get" {
            return Err(JmapError::Protocol(format!("unexpected response: {call}")));
        }
        Ok(call[1]["list"]
            .as_array()
            .map(|list| {
                list.iter()
                    .map(|m| Mailbox {
                        id: m["id"].as_str().unwrap_or_default().to_string(),
                        name: m["name"].as_str().unwrap_or_default().to_string(),
                        role: m["role"].as_str().map(str::to_string),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_escapes_quote_and_backslash() {
        assert_eq!(quote(r#"a"b\c"#), r#""a\"b\\c""#);
        assert_eq!(quote(""), r#""""#);
        assert_eq!(quote("ğüş"), "\"ğüş\"");
    }

    #[test]
    fn code_value_reads_response_codes() {
        assert_eq!(
            code_value("* OK [UIDVALIDITY 2618861561] UIDs valid", "UIDVALIDITY"),
            Some(2618861561)
        );
        assert_eq!(code_value("* OK [UIDNEXT 1] Next", "UIDNEXT"), Some(1));
        assert_eq!(code_value("* OK [UIDNEXT x] Next", "UIDNEXT"), None);
        assert_eq!(code_value("* OK no code", "UIDNEXT"), None);
        assert_eq!(code_value("* OK [UIDNEXT 7", "UIDNEXT"), None);
    }
}
