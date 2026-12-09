// SPDX-License-Identifier: AGPL-3.0-only
//! EventSource push (RFC 8620 §7.3). A `StateChange` is a wake-up hint only: duplicate, out-of-order and
//! lost events are normal and the `*/changes` cursor stays the truth. The stream is parsed incrementally with
//! a bound per line and per event; a silent stream past the caller's deadline is [`JmapError::Timeout`] and
//! an ended one [`JmapError::ConnectionClosed`] (the watcher reconnects and runs a delta first).

use std::collections::BTreeMap;
use std::time::Duration;

use bytes::Bytes;
use egress::Resolve;
use hyper::Method;
use serde_json::Value;

use crate::client::JmapClient;
use crate::error::{JmapError, Result};
use crate::http::{self, Request, Response};
use crate::mail::DataType;
use crate::session::{expand_template, valid_id};

/// A push event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PushEvent {
    /// `StateChange`: account id → type name → new state.
    StateChange(StateChange),
    /// A keep-alive ping.
    Ping,
}

/// The states a `StateChange` announces.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StateChange {
    /// Account id → type name → state.
    pub changed: BTreeMap<String, BTreeMap<String, String>>,
}

impl StateChange {
    /// The announced state of `ty` in `account`.
    pub fn state_of(&self, account: &str, ty: DataType) -> Option<&str> {
        self.changed
            .get(account)?
            .get(ty.name())
            .map(String::as_str)
    }
}

/// An open EventSource stream.
pub struct EventSource {
    resp: Response,
    pending: Vec<u8>,
    skip_lf: bool,
    event: String,
    data: String,
    has_data: bool,
    max: usize,
    ready: std::collections::VecDeque<PushEvent>,
}

impl std::fmt::Debug for EventSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EventSource").finish_non_exhaustive()
    }
}

impl<R: Resolve> JmapClient<R> {
    /// Opens the EventSource for `types` (empty → all) with `closeafter=no` and the given ping interval
    /// (servers may clamp it; Stalwart: ≥ 30 s). The open counts against the request limit; the open stream
    /// does not hold it.
    pub async fn event_source(&self, types: &[DataType], ping_secs: u32) -> Result<EventSource> {
        let template = self
            .session
            .event_source_url
            .as_deref()
            .ok_or(JmapError::Unsupported)?;
        let types = if types.is_empty() {
            "*".to_owned()
        } else {
            types
                .iter()
                .map(DataType::name)
                .collect::<Vec<_>>()
                .join(",")
        };
        let ping = ping_secs.to_string();
        let url = expand_template(
            template,
            &[("types", &types), ("closeafter", "no"), ("ping", &ping)],
        );
        let url = self.guarded(&url).await?;
        let resp = {
            let _permit = self
                .requests
                .acquire()
                .await
                .map_err(|_| JmapError::ConnectionClosed)?;
            self.send(Request {
                method: Method::GET,
                url: &url,
                auth: Some(&self.auth_header),
                content_type: None,
                accept: "text/event-stream",
                body: Bytes::new(),
            })
            .await?
        };
        if resp.status != 200 {
            return Err(http::status_error(&resp));
        }
        if resp.media_type() != "text/event-stream" {
            return Err(JmapError::Protocol);
        }
        Ok(EventSource {
            resp,
            pending: Vec::new(),
            skip_lf: false,
            event: String::new(),
            data: String::new(),
            has_data: false,
            max: self.limits.max_event_bytes,
            ready: Default::default(),
        })
    }
}

fn parse_state_change(data: &str) -> Result<Option<StateChange>> {
    let v: Value = serde_json::from_str(data).map_err(|_| JmapError::Protocol)?;
    if v.get("@type").and_then(Value::as_str) != Some("StateChange") {
        return Ok(None);
    }
    let mut out = StateChange::default();
    let changed = v
        .get("changed")
        .and_then(Value::as_object)
        .ok_or(JmapError::Protocol)?;
    for (account, types) in changed {
        if !valid_id(account) {
            return Err(JmapError::Protocol);
        }
        let types = types.as_object().ok_or(JmapError::Protocol)?;
        let mut map = BTreeMap::new();
        for (ty, state) in types {
            let state = state
                .as_str()
                .filter(|s| s.len() <= 1024)
                .ok_or(JmapError::Protocol)?;
            map.insert(ty.clone(), state.to_owned());
        }
        out.changed.insert(account.clone(), map);
    }
    Ok(Some(out))
}

impl EventSource {
    /// The next event, waiting at most `idle` for any byte of the stream.
    pub async fn next(&mut self, idle: Duration) -> Result<PushEvent> {
        loop {
            if let Some(ev) = self.ready.pop_front() {
                return Ok(ev);
            }
            match self.resp.chunk(idle).await? {
                None => return Err(JmapError::ConnectionClosed),
                Some(chunk) => self.feed(&chunk)?,
            }
        }
    }

    fn feed(&mut self, chunk: &[u8]) -> Result<()> {
        for &b in chunk {
            if self.skip_lf {
                self.skip_lf = false;
                if b == b'\n' {
                    continue;
                }
            }
            match b {
                b'\r' | b'\n' => {
                    self.skip_lf = b == b'\r';
                    let line = std::mem::take(&mut self.pending);
                    self.line(&line)?;
                }
                _ => {
                    if self.pending.len() >= self.max {
                        return Err(JmapError::ResponseTooLarge);
                    }
                    self.pending.push(b);
                }
            }
        }
        Ok(())
    }

    fn line(&mut self, line: &[u8]) -> Result<()> {
        let line = std::str::from_utf8(line).map_err(|_| JmapError::Protocol)?;
        if line.is_empty() {
            return self.dispatch();
        }
        if line.starts_with(':') {
            return Ok(());
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => self.event = value.to_owned(),
            "data" => {
                if self.data.len() + value.len() + 1 > self.max {
                    return Err(JmapError::ResponseTooLarge);
                }
                if self.has_data {
                    self.data.push('\n');
                }
                self.data.push_str(value);
                self.has_data = true;
            }
            _ => {}
        }
        Ok(())
    }

    fn dispatch(&mut self) -> Result<()> {
        let event = std::mem::take(&mut self.event);
        let data = std::mem::take(&mut self.data);
        let has_data = std::mem::replace(&mut self.has_data, false);
        if !has_data {
            return Ok(());
        }
        match event.as_str() {
            "ping" => self.ready.push_back(PushEvent::Ping),
            "state" | "" => {
                if let Some(sc) = parse_state_change(&data)? {
                    self.ready.push_back(PushEvent::StateChange(sc));
                }
            }
            _ => {}
        }
        Ok(())
    }
}
