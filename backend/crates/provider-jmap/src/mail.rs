// SPDX-License-Identifier: AGPL-3.0-only
//! Mail methods (RFC 8621): `Mailbox/get`, `Email/query`, `Email/get` (metadata only), `Thread/get`,
//! `*/changes`, `Email/queryChanges` and `Email/set` with `ifInState`. Batched by `maxObjectsInGet`/`InSet`
//! and `maxCallsInRequest`. Bodies are never requested here: the raw message is streamed as a blob
//! ([`JmapClient::download_blob`]) into `mime::parse`, in RAM only (I-06).

use std::fmt;

use egress::Resolve;
use serde_json::{Map, Value, json};

use crate::client::{Invocation, JmapClient, response_for};
use crate::error::{JmapError, MethodErrorType, Result};
use crate::session::valid_id;

/// A JMAP data type with `/changes`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DataType {
    /// `Email`.
    Email,
    /// `Mailbox`.
    Mailbox,
    /// `Thread`.
    Thread,
    /// `EmailSubmission`.
    EmailSubmission,
}

impl DataType {
    /// The type name on the wire.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Email => "Email",
            Self::Mailbox => "Mailbox",
            Self::Thread => "Thread",
            Self::EmailSubmission => "EmailSubmission",
        }
    }
}

/// A `*/changes` page. States are opaque.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changes {
    /// The state asked from.
    pub old_state: String,
    /// The state this page brings the caller to (`sinceState` of the next page).
    pub new_state: String,
    /// More changes follow (`hasMoreChanges`).
    pub has_more: bool,
    /// Created ids.
    pub created: Vec<String>,
    /// Updated ids.
    pub updated: Vec<String>,
    /// Destroyed ids.
    pub destroyed: Vec<String>,
}

/// The result of asking for changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChangesOutcome {
    /// A page of changes.
    Changes(Changes),
    /// The server cannot compute changes from that state (`cannotCalculateChanges`, or `invalidArguments`
    /// for a state it no longer parses): run a controlled snapshot of this type (ADR-0006).
    SnapshotRequired,
}

/// A mailbox.
#[derive(Clone, PartialEq, Eq)]
pub struct JmapMailbox {
    /// Opaque id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Parent id.
    pub parent_id: Option<String>,
    /// RFC 8621 role (`inbox`, `drafts`, `sent`, `trash`, `junk`, `archive`, …), lower-case.
    pub role: Option<String>,
    /// `totalEmails`.
    pub total_emails: u64,
    /// `unreadEmails`.
    pub unread_emails: u64,
}

impl fmt::Debug for JmapMailbox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JmapMailbox")
            .field("role", &self.role)
            .field("total_emails", &self.total_emails)
            .finish_non_exhaustive()
    }
}

/// An address of `from`/`to`/`cc`.
#[derive(Clone, PartialEq, Eq)]
pub struct EmailAddress {
    /// Display name.
    pub name: Option<String>,
    /// Address.
    pub email: String,
}

/// Email metadata (no body, no preview).
#[derive(Clone, PartialEq, Eq, Default)]
pub struct JmapEmail {
    /// Opaque, immutable id.
    pub id: String,
    /// The raw RFC 5322 message blob.
    pub blob_id: String,
    /// Provider thread id.
    pub thread_id: String,
    /// Mailboxes holding it.
    pub mailbox_ids: Vec<String>,
    /// Keywords (lower-case).
    pub keywords: Vec<String>,
    /// Raw size in octets.
    pub size: u64,
    /// `receivedAt` (RFC 3339 UTC).
    pub received_at: Option<String>,
    /// `Message-ID` values (not assumed unique).
    pub message_id: Vec<String>,
    /// `In-Reply-To` values.
    pub in_reply_to: Vec<String>,
    /// `References` values.
    pub references: Vec<String>,
    /// Subject.
    pub subject: Option<String>,
    /// From.
    pub from: Vec<EmailAddress>,
    /// To.
    pub to: Vec<EmailAddress>,
    /// Cc.
    pub cc: Vec<EmailAddress>,
    /// `sentAt` (`Date:` header).
    pub sent_at: Option<String>,
}

impl fmt::Debug for JmapEmail {
    /// Subject and addresses are mail content: redacted.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JmapEmail")
            .field("keywords", &self.keywords)
            .field("mailboxes", &self.mailbox_ids.len())
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

/// The metadata properties [`JmapClient::get_emails`] asks for.
pub const EMAIL_METADATA: &[&str] = &[
    "id",
    "blobId",
    "threadId",
    "mailboxIds",
    "keywords",
    "size",
    "receivedAt",
    "messageId",
    "inReplyTo",
    "references",
    "subject",
    "from",
    "to",
    "cc",
    "sentAt",
];

/// The result of `Email/get` over any number of ids.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EmailsPage {
    /// The oldest state among the batches: replaying changes from it is idempotent.
    pub state: String,
    /// Emails found.
    pub list: Vec<JmapEmail>,
    /// Ids the server did not find.
    pub not_found: Vec<String>,
}

/// An `Email/query` filter (all conditions AND).
#[derive(Clone, Default, PartialEq, Eq)]
pub struct EmailFilter {
    /// `inMailbox`.
    pub in_mailbox: Option<String>,
    /// `text` (server search).
    pub text: Option<String>,
    /// `hasKeyword`.
    pub has_keyword: Option<String>,
    /// `notKeyword`.
    pub not_keyword: Option<String>,
    /// `after` (RFC 3339 UTC).
    pub after: Option<String>,
    /// `before` (RFC 3339 UTC).
    pub before: Option<String>,
}

impl fmt::Debug for EmailFilter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EmailFilter")
            .field("text", &self.text.as_ref().map(|_| "<redacted>"))
            .finish_non_exhaustive()
    }
}

impl EmailFilter {
    fn to_json(&self) -> Result<Value> {
        let mut m = Map::new();
        if let Some(id) = &self.in_mailbox {
            check_id(id)?;
            m.insert("inMailbox".into(), json!(id));
        }
        if let Some(t) = &self.text {
            m.insert("text".into(), json!(t));
        }
        if let Some(k) = &self.has_keyword {
            m.insert("hasKeyword".into(), json!(keyword(k)?));
        }
        if let Some(k) = &self.not_keyword {
            m.insert("notKeyword".into(), json!(keyword(k)?));
        }
        if let Some(a) = &self.after {
            m.insert("after".into(), json!(a));
        }
        if let Some(b) = &self.before {
            m.insert("before".into(), json!(b));
        }
        Ok(Value::Object(m))
    }
}

/// An `Email/query`: newest first (`receivedAt` descending).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EmailQuery {
    /// Filter.
    pub filter: EmailFilter,
    /// Zero-based start position.
    pub position: u64,
    /// Page size (capped by the engine's objects-per-call bound).
    pub limit: u64,
}

/// One query page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QueryPage {
    /// `queryState` for `Email/queryChanges`.
    pub query_state: String,
    /// Whether `Email/queryChanges` can work from this state.
    pub can_calculate_changes: bool,
    /// Position of the first id.
    pub position: u64,
    /// Email ids, newest first.
    pub ids: Vec<String>,
    /// Total matches when the server computed it.
    pub total: Option<u64>,
}

/// An `Email/queryChanges` result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QueryChanges {
    /// State asked from.
    pub old_query_state: String,
    /// New state.
    pub new_query_state: String,
    /// Removed ids.
    pub removed: Vec<String>,
    /// Added ids with their index.
    pub added: Vec<(String, u64)>,
    /// Total, when given.
    pub total: Option<u64>,
}

/// The result of asking for query changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QueryChangesOutcome {
    /// The delta.
    Changes(QueryChanges),
    /// Re-run the query (`cannotCalculateChanges`, `tooManyChanges`, or an unparsable state).
    SnapshotRequired,
}

/// A desired-state patch of one email (never a toggle).
#[derive(Clone, Default, PartialEq, Eq)]
pub struct EmailPatch {
    entries: Vec<(String, Value)>,
}

impl fmt::Debug for EmailPatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EmailPatch")
            .field("entries", &self.entries.len())
            .finish()
    }
}

/// RFC 6901 escaping of one path segment.
fn pointer(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

fn check_id(id: &str) -> Result<()> {
    if valid_id(id) {
        Ok(())
    } else {
        Err(JmapError::InvalidRequest)
    }
}

/// Validates and lower-cases a keyword (RFC 8621 §4.1.1: 1–255 of `%x21-%x7E` except `( ) { ] % * " \`).
pub fn keyword(k: &str) -> Result<String> {
    let ok = !k.is_empty()
        && k.len() <= 255
        && k.bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && !b"(){]%*\"\\".contains(&b));
    if ok {
        Ok(k.to_ascii_lowercase())
    } else {
        Err(JmapError::InvalidRequest)
    }
}

impl EmailPatch {
    /// An empty patch.
    pub fn new() -> Self {
        Self::default()
    }

    fn push(mut self, path: String, value: Value) -> Result<Self> {
        if self.entries.iter().any(|(p, _)| *p == path) {
            return Err(JmapError::InvalidRequest);
        }
        self.entries.push((path, value));
        Ok(self)
    }

    /// Keyword present (`true`) or absent (`false`).
    pub fn keyword(self, k: &str, present: bool) -> Result<Self> {
        let k = keyword(k)?;
        let v = if present {
            Value::Bool(true)
        } else {
            Value::Null
        };
        self.push(format!("keywords/{}", pointer(&k)), v)
    }

    /// In mailbox (`true`) or not (`false`). Adding one and removing another is a move.
    pub fn mailbox(self, id: &str, member: bool) -> Result<Self> {
        check_id(id)?;
        let v = if member {
            Value::Bool(true)
        } else {
            Value::Null
        };
        self.push(format!("mailboxIds/{}", pointer(id)), v)
    }

    /// Whether nothing is patched.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn to_json(&self) -> Value {
        Value::Object(self.entries.iter().cloned().collect())
    }
}

/// An `Email/set` of updates and destroys under one `ifInState`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EmailSet {
    /// The state the caller computed the change from; `None` writes unconditionally.
    pub if_in_state: Option<String>,
    /// Updates.
    pub update: Vec<(String, EmailPatch)>,
    /// Destroys (permanent delete: a human action only, I-08).
    pub destroy: Vec<String>,
}

/// What the server applied.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SetResult {
    /// `oldState`.
    pub old_state: Option<String>,
    /// `newState`.
    pub new_state: String,
    /// Updated ids.
    pub updated: Vec<String>,
    /// Destroyed ids.
    pub destroyed: Vec<String>,
    /// Ids not updated, with the set-error type.
    pub not_updated: Vec<(String, String)>,
    /// Ids not destroyed, with the set-error type.
    pub not_destroyed: Vec<(String, String)>,
}

/// The result of an `Email/set`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SetOutcome {
    /// Applied (possibly partly: see `not_updated`/`not_destroyed`).
    Applied(SetResult),
    /// `stateMismatch`: nothing applied; re-read, recompute the desired state and retry.
    StateMismatch,
}

fn str_of(v: &Value, k: &str) -> Result<String> {
    v.get(k)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or(JmapError::Protocol)
}

fn ids_of(v: &Value, k: &str) -> Result<Vec<String>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| {
                x.as_str()
                    .filter(|s| valid_id(s))
                    .map(str::to_owned)
                    .ok_or(JmapError::Protocol)
            })
            .collect(),
        _ => Err(JmapError::Protocol),
    }
}

fn strings_of(v: &Value, k: &str) -> Vec<String> {
    v.get(k)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn true_keys(v: &Value, k: &str) -> Vec<String> {
    let mut keys: Vec<String> = v
        .get(k)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter(|(_, b)| b.as_bool() == Some(true))
                .map(|(k, _)| k.clone())
                .collect()
        })
        .unwrap_or_default();
    keys.sort();
    keys
}

fn addresses(v: &Value, k: &str) -> Vec<EmailAddress> {
    v.get(k)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| {
                    Some(EmailAddress {
                        name: x.get("name").and_then(Value::as_str).map(str::to_owned),
                        email: x.get("email").and_then(Value::as_str)?.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn set_errors(v: &Value, k: &str) -> Vec<(String, String)> {
    v.get(k)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .map(|(id, e)| {
                    let t: String = e
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .chars()
                        .filter(char::is_ascii_alphanumeric)
                        .take(64)
                        .collect();
                    (id.clone(), t)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_email(v: &Value) -> Result<JmapEmail> {
    let id = str_of(v, "id")?;
    check_id(&id).map_err(|_| JmapError::Protocol)?;
    Ok(JmapEmail {
        id,
        blob_id: v
            .get("blobId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        thread_id: v
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        mailbox_ids: true_keys(v, "mailboxIds"),
        keywords: true_keys(v, "keywords")
            .into_iter()
            .map(|k| k.to_ascii_lowercase())
            .collect(),
        size: v.get("size").and_then(Value::as_u64).unwrap_or(0),
        received_at: v
            .get("receivedAt")
            .and_then(Value::as_str)
            .map(str::to_owned),
        message_id: strings_of(v, "messageId"),
        in_reply_to: strings_of(v, "inReplyTo"),
        references: strings_of(v, "references"),
        subject: v.get("subject").and_then(Value::as_str).map(str::to_owned),
        from: addresses(v, "from"),
        to: addresses(v, "to"),
        cc: addresses(v, "cc"),
        sent_at: v.get("sentAt").and_then(Value::as_str).map(str::to_owned),
    })
}

/// Method errors on `*/changes` that mean "this state is unusable: snapshot" (G-05: a state the server
/// never issued → `cannotCalculateChanges`, a malformed or expired one → `invalidArguments`).
fn needs_snapshot(e: &JmapError) -> bool {
    matches!(
        e,
        JmapError::Method(
            MethodErrorType::CannotCalculateChanges
                | MethodErrorType::InvalidArguments
                | MethodErrorType::TooManyChanges
        )
    )
}

impl<R: Resolve> JmapClient<R> {
    fn account(&self) -> &str {
        &self.session.mail_account
    }

    /// Runs `/get` for `ids` in chunks of [`Self::max_get`], several chunks per request up to
    /// [`Self::max_calls`]. Returns each chunk's response arguments in order.
    async fn get_chunked(
        &self,
        method: &str,
        ids: &[String],
        properties: Option<&[&str]>,
    ) -> Result<Vec<Value>> {
        for id in ids {
            check_id(id)?;
        }
        let calls: Vec<Invocation> = ids
            .chunks(self.max_get())
            .map(|chunk| {
                let mut args = json!({"accountId": self.account(), "ids": chunk});
                if let Some(p) = properties {
                    args["properties"] = json!(p);
                }
                Invocation::new(method, args)
            })
            .collect();
        let mut out = Vec::with_capacity(calls.len());
        for group in calls.chunks(self.max_calls()) {
            let responses = self.call(group).await?;
            for i in 0..group.len() {
                out.push(response_for(&responses, i)?.clone());
            }
        }
        Ok(out)
    }

    /// All mailboxes and the `Mailbox` state.
    pub async fn mailboxes(&self) -> Result<(String, Vec<JmapMailbox>)> {
        let responses = self
            .call(&[Invocation::new(
                "Mailbox/get",
                json!({"accountId": self.account(), "ids": null,
                       "properties": ["id", "name", "parentId", "role", "totalEmails", "unreadEmails"]}),
            )])
            .await?;
        let r = response_for(&responses, 0)?;
        let state = str_of(r, "state")?;
        let list = r
            .get("list")
            .and_then(Value::as_array)
            .ok_or(JmapError::Protocol)?
            .iter()
            .map(|m| {
                let id = str_of(m, "id")?;
                check_id(&id).map_err(|_| JmapError::Protocol)?;
                Ok(JmapMailbox {
                    id,
                    name: m
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    parent_id: m.get("parentId").and_then(Value::as_str).map(str::to_owned),
                    role: m
                        .get("role")
                        .and_then(Value::as_str)
                        .map(str::to_ascii_lowercase),
                    total_emails: m.get("totalEmails").and_then(Value::as_u64).unwrap_or(0),
                    unread_emails: m.get("unreadEmails").and_then(Value::as_u64).unwrap_or(0),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok((state, list))
    }

    /// Changes of `ty` since `since_state`, at most `max_changes` ids when given.
    pub async fn changes(
        &self,
        ty: DataType,
        since_state: &str,
        max_changes: Option<u64>,
    ) -> Result<ChangesOutcome> {
        let account = match ty {
            DataType::EmailSubmission => self
                .session
                .submission_account
                .as_deref()
                .ok_or(JmapError::Unsupported)?,
            _ => self.account(),
        };
        let mut args = json!({"accountId": account, "sinceState": since_state});
        if let Some(n) = max_changes {
            args["maxChanges"] = json!(n.max(1));
        }
        let responses = self
            .call(&[Invocation::new(format!("{}/changes", ty.name()), args)])
            .await?;
        let r = match response_for(&responses, 0) {
            Ok(r) => r,
            Err(e) if needs_snapshot(&e) => return Ok(ChangesOutcome::SnapshotRequired),
            Err(e) => return Err(e),
        };
        Ok(ChangesOutcome::Changes(Changes {
            old_state: str_of(r, "oldState")?,
            new_state: str_of(r, "newState")?,
            has_more: r
                .get("hasMoreChanges")
                .and_then(Value::as_bool)
                .ok_or(JmapError::Protocol)?,
            created: ids_of(r, "created")?,
            updated: ids_of(r, "updated")?,
            destroyed: ids_of(r, "destroyed")?,
        }))
    }

    fn query_args(&self, q: &EmailQuery) -> Result<Value> {
        Ok(json!({
            "accountId": self.account(),
            "filter": q.filter.to_json()?,
            "sort": [{"property": "receivedAt", "isAscending": false}],
            "collapseThreads": false,
        }))
    }

    /// One `Email/query` page, newest first.
    pub async fn query_emails(&self, q: &EmailQuery) -> Result<QueryPage> {
        let mut args = self.query_args(q)?;
        args["position"] = json!(q.position);
        args["limit"] = json!(q.limit.clamp(1, self.limits.max_objects_per_call as u64));
        args["calculateTotal"] = json!(true);
        let responses = self.call(&[Invocation::new("Email/query", args)]).await?;
        let r = response_for(&responses, 0)?;
        Ok(QueryPage {
            query_state: str_of(r, "queryState")?,
            can_calculate_changes: r
                .get("canCalculateChanges")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            position: r.get("position").and_then(Value::as_u64).unwrap_or(0),
            ids: ids_of(r, "ids")?,
            total: r.get("total").and_then(Value::as_u64),
        })
    }

    /// `Email/queryChanges` for the same filter and sort as `q`.
    pub async fn query_changes(
        &self,
        q: &EmailQuery,
        since_query_state: &str,
        max_changes: Option<u64>,
    ) -> Result<QueryChangesOutcome> {
        let mut args = self.query_args(q)?;
        args["sinceQueryState"] = json!(since_query_state);
        args["calculateTotal"] = json!(true);
        if let Some(n) = max_changes {
            args["maxChanges"] = json!(n.max(1));
        }
        let responses = self
            .call(&[Invocation::new("Email/queryChanges", args)])
            .await?;
        let r = match response_for(&responses, 0) {
            Ok(r) => r,
            Err(e) if needs_snapshot(&e) => return Ok(QueryChangesOutcome::SnapshotRequired),
            Err(e) => return Err(e),
        };
        let added = r
            .get("added")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|x| {
                        let id = str_of(x, "id")?;
                        check_id(&id).map_err(|_| JmapError::Protocol)?;
                        Ok((
                            id,
                            x.get("index")
                                .and_then(Value::as_u64)
                                .ok_or(JmapError::Protocol)?,
                        ))
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?
            .unwrap_or_default();
        Ok(QueryChangesOutcome::Changes(QueryChanges {
            old_query_state: str_of(r, "oldQueryState")?,
            new_query_state: str_of(r, "newQueryState")?,
            removed: ids_of(r, "removed")?,
            added,
            total: r.get("total").and_then(Value::as_u64),
        }))
    }

    /// Metadata of `ids` ([`EMAIL_METADATA`]), batched by the server and engine limits.
    pub async fn get_emails(&self, ids: &[String]) -> Result<EmailsPage> {
        let mut page = EmailsPage {
            state: String::new(),
            list: Vec::new(),
            not_found: Vec::new(),
        };
        if ids.is_empty() {
            return Ok(page);
        }
        for r in self
            .get_chunked("Email/get", ids, Some(EMAIL_METADATA))
            .await?
        {
            if page.state.is_empty() {
                page.state = str_of(&r, "state")?;
            }
            for e in r
                .get("list")
                .and_then(Value::as_array)
                .ok_or(JmapError::Protocol)?
            {
                page.list.push(parse_email(e)?);
            }
            page.not_found.extend(ids_of(&r, "notFound")?);
        }
        Ok(page)
    }

    /// Thread members: `(thread id, email ids in thread order)`.
    pub async fn threads(&self, ids: &[String]) -> Result<Vec<(String, Vec<String>)>> {
        let mut out = Vec::new();
        for r in self.get_chunked("Thread/get", ids, None).await? {
            for t in r
                .get("list")
                .and_then(Value::as_array)
                .ok_or(JmapError::Protocol)?
            {
                out.push((str_of(t, "id")?, ids_of(t, "emailIds")?));
            }
        }
        Ok(out)
    }

    /// `Email/set` with `ifInState`. More objects than `maxObjectsInSet` (or the engine bound) is refused
    /// before sending: one `ifInState` cannot span two requests.
    pub async fn set_emails(&self, set: &EmailSet) -> Result<SetOutcome> {
        if set.update.len() + set.destroy.len() > self.max_set() {
            return Err(JmapError::RequestTooLarge);
        }
        if set.update.is_empty() && set.destroy.is_empty() {
            return Err(JmapError::InvalidRequest);
        }
        let mut update = Map::new();
        for (id, patch) in &set.update {
            check_id(id)?;
            if patch.is_empty() || update.contains_key(id) {
                return Err(JmapError::InvalidRequest);
            }
            update.insert(id.clone(), patch.to_json());
        }
        for id in &set.destroy {
            check_id(id)?;
        }
        let mut args = json!({"accountId": self.account()});
        if let Some(s) = &set.if_in_state {
            args["ifInState"] = json!(s);
        }
        if !update.is_empty() {
            args["update"] = Value::Object(update);
        }
        if !set.destroy.is_empty() {
            args["destroy"] = json!(set.destroy);
        }
        let responses = self.call(&[Invocation::new("Email/set", args)]).await?;
        let r = match response_for(&responses, 0) {
            Ok(r) => r,
            Err(JmapError::Method(MethodErrorType::StateMismatch)) => {
                return Ok(SetOutcome::StateMismatch);
            }
            Err(e) => return Err(e),
        };
        let updated = r
            .get("updated")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        Ok(SetOutcome::Applied(SetResult {
            old_state: r.get("oldState").and_then(Value::as_str).map(str::to_owned),
            new_state: str_of(r, "newState")?,
            updated,
            destroyed: ids_of(r, "destroyed")?,
            not_updated: set_errors(r, "notUpdated"),
            not_destroyed: set_errors(r, "notDestroyed"),
        }))
    }
}

/// Result of [`JmapClient::save_draft`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SavedDraft {
    /// The new draft's `Email` id.
    pub email_id: String,
    /// The previous copy was destroyed (`false` without one, or when it was already gone).
    pub replaced: bool,
}

/// Client-side creation id of the imported draft.
const DRAFT_CREATION_ID: &str = "draft";

impl<R: Resolve> JmapClient<R> {
    /// Persists a draft (P8.09, blueprint §8.5): uploads `raw` (RFC 5322) as a blob, then in one request
    /// `Email/import`s it into `drafts_mailbox` with `$draft` + `$seen` and, for an edit, `Email/set`-destroys the
    /// previous copy `replaces`. The destroy runs only after the import succeeded in the same request, so a
    /// failure leaves the old copy rather than none. The bytes are transient (I-06).
    pub async fn save_draft(
        &self,
        drafts_mailbox: &str,
        raw: bytes::Bytes,
        replaces: Option<&str>,
    ) -> Result<SavedDraft> {
        check_id(drafts_mailbox)?;
        if let Some(old) = replaces {
            check_id(old)?;
        }
        let blob = self.upload_blob("message/rfc822", raw).await?;
        let mut calls = vec![Invocation::new(
            "Email/import",
            json!({
                "accountId": self.account(),
                "emails": {DRAFT_CREATION_ID: {
                    "blobId": blob.blob_id,
                    "mailboxIds": {drafts_mailbox: true},
                    "keywords": {"$draft": true, "$seen": true},
                }},
            }),
        )];
        if let Some(old) = replaces {
            calls.push(Invocation::new(
                "Email/set",
                json!({"accountId": self.account(), "destroy": [old]}),
            ));
        }
        let responses = self.call(&calls).await?;
        let imported = response_for(&responses, 0)?;
        let email_id = match imported
            .get("created")
            .and_then(|c| c.get(DRAFT_CREATION_ID))
            .and_then(|c| c.get("id"))
            .and_then(Value::as_str)
        {
            Some(id) if valid_id(id) => id.to_owned(),
            Some(_) => return Err(JmapError::Protocol),
            None => {
                let refused = set_errors(imported, "notCreated");
                return Err(match refused.first().map(|(_, t)| t.as_str()) {
                    Some("forbidden") => JmapError::Forbidden,
                    Some(_) => JmapError::RequestRejected,
                    None => JmapError::Protocol,
                });
            }
        };
        let replaced = match replaces {
            None => false,
            Some(old) => match response_for(&responses, 1) {
                Ok(r) => ids_of(r, "destroyed")?.iter().any(|d| d == old),
                // The new copy exists; a failed destroy leaves both copies (draft conflicts keep both).
                Err(_) => false,
            },
        };
        Ok(SavedDraft { email_id, replaced })
    }
}
