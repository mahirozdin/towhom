// SPDX-License-Identifier: AGPL-3.0-only
//! The JMAP client: guarded session discovery and the batched API call (RFC 8620 §3) with the server's and
//! the engine's limits enforced before anything is sent.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bytes::Bytes;
use egress::{EgressGuard, GuardedUrl, Resolve, SystemResolver};
use hyper::Method;
use hyper::header::HeaderValue;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::error::{JmapError, MethodErrorType, Result};
use crate::http::{self, JmapAuth, Request, Response, TlsTrust};
use crate::session::{CAP_CORE, CAP_MAIL, CAP_SUBMISSION, JmapServer, JmapSession, Limits};

/// One method call: name and arguments. Call ids are assigned by [`JmapClient::call`] (`c0`, `c1`, …), so
/// a back-reference (`#ids` with `resultOf`) names an earlier call by its index.
#[derive(Clone)]
pub struct Invocation {
    /// Method name (`Email/get`).
    pub name: String,
    /// Arguments object.
    pub args: Value,
}

impl Invocation {
    /// A call.
    pub fn new(name: impl Into<String>, args: Value) -> Self {
        Self {
            name: name.into(),
            args,
        }
    }
}

impl fmt::Debug for Invocation {
    /// Arguments can hold search text or ids: only the method name.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Invocation")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// One method response.
#[derive(Clone)]
pub struct MethodResponse {
    /// Method name, or `error`.
    pub name: String,
    /// Response arguments.
    pub args: Value,
    /// The call id it answers.
    pub call_id: String,
}

impl fmt::Debug for MethodResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MethodResponse")
            .field("name", &self.name)
            .field("call_id", &self.call_id)
            .finish_non_exhaustive()
    }
}

/// The arguments of the first response to call `index`, or its method error.
pub fn response_for(responses: &[MethodResponse], index: usize) -> Result<&Value> {
    let id = format!("c{index}");
    let r = responses
        .iter()
        .find(|r| r.call_id == id)
        .ok_or(JmapError::Protocol)?;
    if r.name == "error" {
        let t = r.args.get("type").and_then(Value::as_str).unwrap_or("");
        return Err(JmapError::Method(MethodErrorType::parse(t)));
    }
    Ok(&r.args)
}

/// A connected JMAP account: the session, the credentials and the guarded transport.
pub struct JmapClient<R: Resolve = SystemResolver> {
    pub(crate) guard: Arc<EgressGuard<R>>,
    pub(crate) trust: TlsTrust,
    pub(crate) auth_header: HeaderValue,
    pub(crate) bearer: bool,
    pub(crate) session: JmapSession,
    pub(crate) limits: Limits,
    pub(crate) requests: Arc<Semaphore>,
    pub(crate) uploads: Arc<Semaphore>,
    session_stale: AtomicBool,
    /// The server answered 401: this client presents its credential no more (P20.13, ADR-0033).
    refused: AtomicBool,
    progress: provider_core::Progress,
}

impl<R: Resolve> fmt::Debug for JmapClient<R> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JmapClient")
            .field("session", &self.session)
            .finish_non_exhaustive()
    }
}

fn same_origin(a: &url::Url, b: &url::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

fn is_https(url: &str) -> bool {
    url.trim()
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
}

impl<R: Resolve> JmapClient<R> {
    /// Discovers the session (well-known or session URL) through the guard and authenticates. Redirects are
    /// followed only within the same origin (credentials are re-sent there), at most `limits.max_redirects`
    /// hops; another origin is [`JmapError::CrossOriginRedirect`] (a preset gives the session URL directly).
    pub async fn connect(
        guard: EgressGuard<R>,
        trust: TlsTrust,
        server: &JmapServer,
        auth: &JmapAuth,
        limits: Limits,
    ) -> Result<Self> {
        let auth_header = auth.header()?;
        let session = discover(&guard, &trust, server, &auth_header, &limits).await?;
        let core = session.limits();
        let requests = (core.max_concurrent_requests as usize)
            .min(limits.max_concurrent_requests)
            .max(1);
        let uploads = (core.max_concurrent_upload as usize)
            .min(limits.max_concurrent_requests)
            .max(1);
        Ok(Self {
            guard: Arc::new(guard),
            trust,
            auth_header,
            bearer: matches!(auth, JmapAuth::Bearer(_)),
            session,
            limits,
            requests: Arc::new(Semaphore::new(requests)),
            uploads: Arc::new(Semaphore::new(uploads)),
            session_stale: AtomicBool::new(false),
            refused: AtomicBool::new(false),
            progress: provider_core::Progress::default(),
        })
    }

    /// The session.
    pub fn session(&self) -> &JmapSession {
        &self.session
    }

    /// The domain capability model of this account (reads the mailboxes for the archive role).
    pub async fn domain_capabilities(&self) -> Result<domain::capability::Capabilities> {
        let (_, boxes) = self.mailboxes().await?;
        let archive = boxes.iter().any(|b| b.role.as_deref() == Some("archive"));
        Ok(self.session.domain_capabilities(self.bearer, archive))
    }

    /// Engine limits in force.
    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// Whether an API response carried another `sessionState` (re-discover before the next sync).
    pub fn session_stale(&self) -> bool {
        self.session_stale.load(Ordering::Relaxed)
    }

    /// Method calls allowed per request (server and engine bound).
    pub fn max_calls(&self) -> usize {
        (self.session.limits.max_calls_in_request as usize)
            .min(self.limits.max_calls_per_request)
            .max(1)
    }

    /// Objects allowed per `/get` call.
    pub fn max_get(&self) -> usize {
        (self.session.limits.max_objects_in_get as usize)
            .min(self.limits.max_objects_per_call)
            .max(1)
    }

    /// Objects allowed per `/set` call.
    pub fn max_set(&self) -> usize {
        (self.session.limits.max_objects_in_set as usize)
            .min(self.limits.max_objects_per_call)
            .max(1)
    }

    pub(crate) async fn guarded(&self, url: &str) -> Result<GuardedUrl> {
        if !is_https(url) {
            return Err(JmapError::InsecureUrl);
        }
        Ok(self.guard.resolve_url(url, &["https"]).await?)
    }

    pub(crate) async fn send(&self, req: Request<'_>) -> Result<Response> {
        if self.refused.load(Ordering::SeqCst) {
            return Err(JmapError::Unauthorized);
        }
        let answered =
            http::send(&self.guard, &self.trust, req, self.limits.request_timeout).await?;
        self.progress.tick();
        if answered.status == 401 {
            self.refused.store(true, Ordering::SeqCst);
        }
        Ok(answered)
    }

    /// Ticks once per HTTP request the server answered.
    pub fn progress(&self) -> provider_core::Progress {
        self.progress.clone()
    }

    /// Sends one API request with these calls (ids `c0`…). Refused before sending when there are more calls
    /// than allowed or the body is over `maxSizeRequest`. At most the allowed number of requests is in
    /// flight per client; the request-level `limit` error and `429` are [`JmapError::RateLimited`].
    pub async fn call(&self, calls: &[Invocation]) -> Result<Vec<MethodResponse>> {
        if calls.is_empty() {
            return Ok(Vec::new());
        }
        if calls.len() > self.max_calls() {
            return Err(JmapError::RequestTooLarge);
        }
        let mut using = vec![CAP_CORE, CAP_MAIL];
        if self.session.submission_account.is_some() {
            using.push(CAP_SUBMISSION);
        }
        let method_calls: Vec<Value> = calls
            .iter()
            .enumerate()
            .map(|(i, c)| json!([c.name, c.args, format!("c{i}")]))
            .collect();
        let body = serde_json::to_vec(&json!({"using": using, "methodCalls": method_calls}))
            .map_err(|_| JmapError::InvalidRequest)?;
        if body.len() as u64 > self.session.limits.max_size_request {
            return Err(JmapError::RequestTooLarge);
        }
        let _permit = self
            .requests
            .acquire()
            .await
            .map_err(|_| JmapError::ConnectionClosed)?;
        let url = self.guarded(&self.session.api_url).await?;
        let resp = self
            .send(Request {
                method: Method::POST,
                url: &url,
                auth: Some(&self.auth_header),
                content_type: Some("application/json"),
                accept: "application/json",
                body: Bytes::from(body),
            })
            .await?;
        if resp.status != 200 {
            let err = http::status_error(&resp);
            if resp.status == 400 {
                // RFC 8620 §3.6.1 problem details: only the type is read.
                let problem = resp.read_all(64 << 10, self.limits.body_timeout).await?;
                let kind = serde_json::from_slice::<Value>(&problem)
                    .ok()
                    .and_then(|v| v.get("type").and_then(Value::as_str).map(str::to_owned));
                if kind.as_deref() == Some("urn:ietf:params:jmap:error:limit") {
                    return Err(JmapError::RateLimited(None));
                }
            }
            return Err(err);
        }
        let raw = resp
            .read_all(self.limits.max_response_bytes, self.limits.body_timeout)
            .await?;
        let doc: Value = serde_json::from_slice(&raw).map_err(|_| JmapError::Protocol)?;
        if let Some(state) = doc.get("sessionState").and_then(Value::as_str)
            && state != self.session.state
        {
            self.session_stale.store(true, Ordering::Relaxed);
        }
        let list = doc
            .get("methodResponses")
            .and_then(Value::as_array)
            .ok_or(JmapError::Protocol)?;
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let triple = item.as_array().ok_or(JmapError::Protocol)?;
            let (Some(name), Some(args), Some(id)) = (
                triple.first().and_then(Value::as_str),
                triple.get(1),
                triple.get(2).and_then(Value::as_str),
            ) else {
                return Err(JmapError::Protocol);
            };
            out.push(MethodResponse {
                name: name.to_owned(),
                args: args.clone(),
                call_id: id.to_owned(),
            });
        }
        Ok(out)
    }
}

async fn discover<R: Resolve>(
    guard: &EgressGuard<R>,
    trust: &TlsTrust,
    server: &JmapServer,
    auth: &HeaderValue,
    limits: &Limits,
) -> Result<JmapSession> {
    let start = server.start_url();
    if !is_https(&start) {
        return Err(JmapError::InsecureUrl);
    }
    let first = guard.resolve_url(&start, &["https"]).await?;
    let mut url = first.clone();
    let mut hops = 0;
    loop {
        let resp = http::send(
            guard,
            trust,
            Request {
                method: Method::GET,
                url: &url,
                auth: Some(auth),
                content_type: None,
                accept: "application/json",
                body: Bytes::new(),
            },
            limits.request_timeout,
        )
        .await?;
        match resp.status {
            200 => {
                let raw = resp
                    .read_all(limits.max_session_bytes, limits.body_timeout)
                    .await?;
                let doc: Value = serde_json::from_slice(&raw).map_err(|_| JmapError::NotJmap)?;
                return JmapSession::parse(&doc);
            }
            301 | 302 | 303 | 307 | 308 => {
                let location = resp
                    .headers
                    .get(hyper::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or(JmapError::Protocol)?
                    .to_owned();
                // Check the origin before resolving the new name: credentials never follow elsewhere.
                let next = url
                    .url()
                    .join(location.trim())
                    .map_err(|_| JmapError::Protocol)?;
                if next.scheme() != "https" {
                    return Err(JmapError::Egress(egress::EgressError::RedirectDowngrade));
                }
                if !same_origin(first.url(), &next) {
                    return Err(JmapError::CrossOriginRedirect);
                }
                url = guard
                    .redirect(
                        &url,
                        location.trim(),
                        hops,
                        limits.max_redirects,
                        &["https"],
                    )
                    .await?;
                hops += 1;
            }
            _ => return Err(http::status_error(&resp)),
        }
    }
}
