// SPDX-License-Identifier: AGPL-3.0-only
//! The canonical [`ProviderAdapter`] over JMAP for one account (P8.22; blueprint §7.1, §7.6, §8.1–§8.5;
//! ADR-0006; `.claude/rules/sync-send.md`).
//!
//! [`JmapAdapter`] drives one leased account through one [`JmapClient`] (session discovered through the SSRF
//! guard). Provider identity is the immutable `Email` id; locations are the account's folder map applied to
//! `mailboxIds`.
//!
//! * **Snapshot:** the `Email` state is read first (the delta cursor), then `Email/query` newest first in pages
//!   anchored on the last id of the previous page (a page token is `state + anchor`; a vanished anchor is
//!   `cursor_invalid`, the engine restarts the snapshot). Mail that arrives meanwhile is replayed by the delta.
//! * **Delta:** `Email/changes` from the cursor state; created and updated ids are read with `Email/get`
//!   (metadata only), destroyed ids and ids gone before the read are tombstones; `cannotCalculateChanges` is
//!   `cursor_invalid` (controlled snapshot).
//! * **Actions:** desired-state keyword and mailbox patches under `ifInState`; a `stateMismatch` is `conflict`
//!   (nothing applied, the job retries). `Email` ids never change, so no action re-keys.
//! * **Drafts and submission:** upload + `Email/import` into the Drafts role; `EmailSubmission/set` with the
//!   identity of the draft's sender and `onSuccessUpdateEmail` moving the draft to Sent without `$draft`. A retry
//!   after a lost submission response submits nothing when the draft already sits in Sent without `$draft` or the
//!   provider holds a non-cancelled `EmailSubmission` of it (P8.26): the earlier acceptance stands.
//! * **Notices:** EventSource (`Email`, `Mailbox`) as wake-up hints.
//!
//! Bodies are streamed into memory for the caller only (I-06); errors are taxonomy kinds only.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use domain::id::{FolderId, OperationId};
use domain::mail::{MessageFlags, Timestamp, normalize_message_id};
use domain::provider::{JmapKey, OpaqueId};
use egress::Resolve;
use provider_core::{
    AccountRef, Capabilities, ChangePage, CommandOutcome, DraftMessage, FetchFields,
    MessagePayload, OpaqueCursor, ProviderAction, ProviderAdapter, ProviderCommand,
    ProviderDraftRef, ProviderError, ProviderErrorKind, ProviderKey, ProviderQuery, ProviderRef,
    RemoteChange, RemoteMessage, SearchPage, SenderIdentity, SnapshotPage, SubmissionOutcome,
    ThreadHeaders,
};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

use crate::client::{Invocation, JmapClient, response_for};
use crate::error::{JmapError, MethodErrorType};
use crate::mail::{
    ChangesOutcome, DataType, EmailPatch, EmailSet, JmapEmail, JmapMailbox, SetOutcome,
};
use crate::push::{EventSource, PushEvent};

/// Largest message fetched whole (engineering bound; providers accept 25–50 MB).
pub const MAX_MESSAGE_BYTES: u64 = 50 << 20;

/// Largest header block a header-only fetch reads (P16 review r1; engineering bound): the fetch stops at the end of
/// the header block, so a message over [`MAX_MESSAGE_BYTES`] still yields its headers; a longer header block yields
/// its complete fields within this bound instead of failing the fetch (P16.31).
pub const MAX_HEADER_BYTES: u64 = 1 << 20;

/// More levels of mailboxes than this are not followed: the mailbox has no path.
const MAX_LEVELS: usize = 64;

/// One mailbox as the adapter lists it: id, display name, RFC 8621 role.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListedMailbox {
    /// The `Mailbox` id.
    pub id: OpaqueId,
    /// Display name.
    pub name: String,
    /// The names from the root to this mailbox (P24.02); `None` when a parent is missing from the list, a name is
    /// empty, or there are more than [`MAX_LEVELS`] levels (a cycle).
    pub path: Option<Vec<String>>,
    /// The `Mailbox` id of the parent, also when the list lacks it (P24.12).
    pub parent: Option<String>,
    /// Role (`inbox`, `sent`, `drafts`, …), lower case.
    pub role: Option<String>,
}

/// The names from the root to each of `boxes` ([`ListedMailbox::path`]), in the same order.
fn paths(boxes: &[JmapMailbox]) -> Vec<Option<Vec<String>>> {
    let by_id: HashMap<&str, &JmapMailbox> = boxes.iter().map(|m| (m.id.as_str(), m)).collect();
    let path = |own: &JmapMailbox| {
        let mut names = Vec::new();
        let mut next = Some(own);
        while let Some(m) = next {
            if m.name.is_empty() || names.len() == MAX_LEVELS {
                return None;
            }
            names.push(m.name.clone());
            next = match m.parent_id.as_deref() {
                Some(parent) => Some(*by_id.get(parent)?),
                None => None,
            };
        }
        names.reverse();
        Some(names)
    };
    boxes.iter().map(path).collect()
}

#[derive(Debug, Default)]
struct State {
    /// `Mailbox` id → (ToWhom folder, role).
    folders: BTreeMap<String, (FolderId, Option<String>)>,
    roles: BTreeMap<String, String>,
    /// The mailboxes of the last list, with their roles.
    listed: BTreeMap<String, Option<String>>,
}

/// A wait that lost its stream ends after this long, so that the next sync says whether the server is away (P23.06). [TARGET]
pub const AFTER_LOSS: Duration = Duration::from_secs(1);
/// Only one loss in this time ends a wait early: a server that ends every stream is not asked more often than others. [TARGET]
const LOSS_EVERY: Duration = Duration::from_secs(60);

/// One JMAP account.
pub struct JmapAdapter<R: Resolve> {
    account: AccountRef,
    client: JmapClient<R>,
    page_size: u64,
    state: StdMutex<State>,
    events: Mutex<Option<EventSource>>,
    /// When a lost stream last ended a wait early.
    lost_at: StdMutex<Option<Instant>>,
}

impl<R: Resolve> std::fmt::Debug for JmapAdapter<R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JmapAdapter")
            .field("account", &self.account)
            .finish_non_exhaustive()
    }
}

fn err(kind: ProviderErrorKind) -> ProviderError {
    ProviderError::new(kind)
}

fn invalid() -> ProviderError {
    err(ProviderErrorKind::CursorInvalid)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// RFC 3339 `UTCDate` / `Date` (`2026-12-09T10:00:00Z`, fractional seconds and offsets accepted) → Unix ms.
pub fn parse_date(s: &str) -> Option<Timestamp> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't') {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        t.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| t.parse().ok())?
    };
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (h, mi, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut i = 19;
    let mut millis = 0i64;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == start {
            return None;
        }
        let frac = &s[start..i.min(start + 3)];
        millis = frac.parse::<i64>().ok()? * 10i64.pow(3 - frac.len() as u32);
    }
    let offset = match b.get(i)? {
        b'Z' | b'z' if i + 1 == b.len() => 0,
        sign @ (b'+' | b'-') if i + 6 == b.len() && b[i + 3] == b':' => {
            let o = num(i + 1..i + 3)? * 60 + num(i + 4..i + 6)?;
            if *sign == b'+' { o } else { -o }
        }
        _ => return None,
    };
    let secs = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + sec - offset * 60;
    Some(Timestamp(secs * 1000 + millis))
}

/// JMAP keywords → flags.
pub fn flags_of(keywords: &[String]) -> MessageFlags {
    let has = |k: &str| keywords.iter().any(|x| x.eq_ignore_ascii_case(k));
    MessageFlags {
        seen: has("$seen"),
        flagged: has("$flagged"),
        answered: has("$answered"),
        draft: has("$draft"),
    }
}

fn text_cursor(prefix: &str, parts: &[&str]) -> Result<OpaqueCursor, ProviderError> {
    let mut s = prefix.to_owned();
    for p in parts {
        s.push('.');
        s.push_str(p);
    }
    OpaqueCursor::new(s).map_err(|_| err(ProviderErrorKind::Permanent))
}

/// Splits `prefix.a.b…` into its parts (JMAP ids and states never contain `.`-free guarantees, so the parts
/// are encoded hex).
fn hex(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<String> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let bytes: Option<Vec<u8>> = (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect();
    String::from_utf8(bytes?).ok()
}

fn parse_text_cursor(c: &OpaqueCursor, prefix: &str, n: usize) -> Option<Vec<String>> {
    let mut it = c.expose().split('.');
    if it.next()? != prefix {
        return None;
    }
    let parts: Option<Vec<String>> = it.map(unhex).collect();
    parts.filter(|p| p.len() == n)
}

impl<R: Resolve> JmapAdapter<R> {
    /// An adapter for `account` over a connected client.
    pub fn new(account: AccountRef, client: JmapClient<R>) -> Self {
        Self {
            account,
            client,
            page_size: 200,
            state: StdMutex::new(State::default()),
            events: Mutex::new(None),
            lost_at: StdMutex::new(None),
        }
    }

    /// The same adapter with another snapshot page size.
    pub fn with_page_size(mut self, page_size: u64) -> Self {
        self.page_size = page_size.max(1);
        self
    }

    /// The client (tests and diagnostics).
    pub fn client(&self) -> &JmapClient<R> {
        &self.client
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn check(&self, account: &AccountRef) -> Result<(), ProviderError> {
        if *account == self.account {
            Ok(())
        } else {
            Err(err(ProviderErrorKind::NotFound))
        }
    }

    fn email_id<'a>(&self, key: &'a ProviderKey) -> Result<&'a str, ProviderError> {
        match key {
            ProviderKey::Jmap(k) if k.account == self.account.account() => Ok(k.email_id.as_str()),
            _ => Err(err(ProviderErrorKind::NotFound)),
        }
    }

    fn key(&self, id: &str) -> Option<ProviderKey> {
        Some(ProviderKey::Jmap(JmapKey {
            account: self.account.account(),
            email_id: OpaqueId::new(id).ok()?,
        }))
    }

    fn mailbox_of(&self, folder: FolderId) -> Result<String, ProviderError> {
        self.state()
            .folders
            .iter()
            .find(|(_, (f, _))| *f == folder)
            .map(|(id, _)| id.clone())
            .ok_or(err(ProviderErrorKind::NotFound))
    }

    fn role(&self, role: &str) -> Option<String> {
        self.state().roles.get(role).cloned()
    }

    /// The account's mailboxes for the folder map.
    pub async fn list_folders(
        &self,
        account: &AccountRef,
    ) -> Result<Vec<ListedMailbox>, ProviderError> {
        self.check(account)?;
        let (_, boxes) = self.client.mailboxes().await?;
        let mut roles = BTreeMap::new();
        let mut listed = BTreeMap::new();
        let mut out = Vec::new();
        let paths = paths(&boxes);
        for (m, path) in boxes.into_iter().zip(paths) {
            let Ok(id) = OpaqueId::new(m.id.clone()) else {
                continue;
            };
            let role = m.role.map(|r| r.to_ascii_lowercase());
            if let Some(r) = &role {
                roles.entry(r.clone()).or_insert_with(|| m.id.clone());
            }
            listed.insert(m.id.clone(), role.clone());
            out.push(ListedMailbox {
                id,
                name: m.name,
                path,
                parent: m.parent_id,
                role,
            });
        }
        // A mailbox missing from one of two lists in a row keeps its role (P20.12).
        let mut st = self.state();
        for (id, role) in std::mem::take(&mut st.listed) {
            if let Some(role) = role.filter(|_| !listed.contains_key(&id)) {
                roles.entry(role).or_insert(id);
            }
        }
        st.listed = listed;
        st.roles = roles;
        drop(st);
        Ok(out)
    }

    /// The folder map after enumeration: `Mailbox` id → ToWhom folder.
    pub fn use_folder_map<'a>(&self, map: impl IntoIterator<Item = (&'a str, FolderId)>) {
        let mut st = self.state();
        let roles: BTreeMap<String, String> = st
            .roles
            .iter()
            .map(|(r, id)| (id.clone(), r.clone()))
            .collect();
        st.folders = map
            .into_iter()
            .map(|(id, f)| (id.to_owned(), (f, roles.get(id).cloned())))
            .collect();
    }

    /// The folder map while the enumeration fails (P20.06): `roles` (role → `Mailbox` id, as last stored) stand in for
    /// the ones [`Self::list_folders`] would have read.
    pub fn use_stored_folders<'a>(
        &self,
        map: impl IntoIterator<Item = (&'a str, FolderId)>,
        roles: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) {
        self.state().roles = roles
            .into_iter()
            .map(|(role, id)| (role.to_owned(), id.to_owned()))
            .collect();
        self.use_folder_map(map);
    }

    /// Waits at most `max` for an EventSource `StateChange`. Opening the stream is a notice itself: the server does not
    /// repeat what changed between the last delta and the open. `false` on timeout, without EventSource (after
    /// waiting `max`) and on a failure (the stream is dropped and opened again next time; a lost
    /// one ends the wait after [`AFTER_LOSS`]). `Err` only for a refused
    /// sign-in, at once: waiting does not heal it.
    pub async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        let deadline = tokio::time::Instant::now() + max;
        let mut guard = self.events.lock().await;
        if guard.is_none() {
            match self
                .client
                .event_source(&[DataType::Email, DataType::Mailbox], 30)
                .await
            {
                Ok(es) => {
                    *guard = Some(es);
                    return Ok(true);
                }
                Err(JmapError::Unauthorized) => return Err(JmapError::Unauthorized.into()),
                Err(_) => {
                    drop(guard);
                    tokio::time::sleep_until(deadline).await;
                    return Ok(false);
                }
            }
        }
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return Ok(false);
            }
            let Some(es) = guard.as_mut() else {
                return Ok(false);
            };
            match tokio::time::timeout(left, es.next(left)).await {
                Ok(Ok(PushEvent::StateChange(_))) => return Ok(true),
                Ok(Ok(PushEvent::Ping)) => continue,
                // The wait ran out with the stream still open.
                Err(_) | Ok(Err(JmapError::Timeout)) => return Ok(false),
                Ok(Err(JmapError::Unauthorized)) => return Err(JmapError::Unauthorized.into()),
                Ok(Err(e)) => {
                    *guard = None;
                    drop(guard);
                    let until = match e {
                        JmapError::ConnectionClosed | JmapError::Io => self.after_loss(deadline),
                        _ => deadline,
                    };
                    tokio::time::sleep_until(until).await;
                    return Ok(false);
                }
            }
        }
    }

    /// When a wait ends whose stream was lost: soon, because the caller then syncs and learns whether the server is away
    /// (P23.06), but at `deadline` when another loss ended a wait early in the last [`LOSS_EVERY`].
    fn after_loss(&self, deadline: tokio::time::Instant) -> tokio::time::Instant {
        let mut lost_at = self.lost_at.lock().unwrap_or_else(|e| e.into_inner());
        if lost_at.is_some_and(|t| t.elapsed() < LOSS_EVERY) {
            return deadline;
        }
        *lost_at = Some(Instant::now());
        deadline.min(tokio::time::Instant::now() + AFTER_LOSS)
    }

    fn remote(&self, e: &JmapEmail) -> Option<RemoteMessage> {
        let folders = &self.state().folders;
        let mut locations: Vec<FolderId> = e
            .mailbox_ids
            .iter()
            .filter_map(|m| folders.get(m).map(|(f, _)| *f))
            .collect();
        locations.sort();
        locations.dedup();
        Some(RemoteMessage {
            key: self.key(&e.id)?,
            thread: OpaqueId::new(e.thread_id.clone()).ok(),
            locations,
            flags: flags_of(&e.keywords),
            received_at: e
                .received_at
                .as_deref()
                .and_then(parse_date)
                .unwrap_or(Timestamp(0)),
            size: e.size,
            headers: ThreadHeaders {
                message_id: e.message_id.first().cloned(),
                in_reply_to: e.in_reply_to.clone(),
                references: e.references.clone(),
                subject: e.subject.clone(),
            },
        })
    }

    async fn email_state(&self) -> Result<String, ProviderError> {
        let responses = self
            .client
            .call(&[Invocation::new(
                "Email/get",
                json!({"accountId": self.client.session.mail_account, "ids": [], "properties": ["id"]}),
            )])
            .await?;
        let r = response_for(&responses, 0)?;
        r.get("state")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(err(ProviderErrorKind::Transient))
    }

    async fn query(
        &self,
        filter: Value,
        anchor: Option<&str>,
        position: u64,
        limit: u64,
    ) -> Result<Vec<String>, JmapError> {
        let mut args = json!({
            "accountId": self.client.session.mail_account,
            "filter": filter,
            "sort": [{"property": "receivedAt", "isAscending": false}],
            "collapseThreads": false,
            "limit": limit.clamp(1, self.client.limits.max_objects_per_call as u64),
        });
        match anchor {
            Some(a) => {
                args["anchor"] = json!(a);
                args["anchorOffset"] = json!(1);
            }
            None => args["position"] = json!(position),
        }
        let responses = self
            .client
            .call(&[Invocation::new("Email/query", args)])
            .await?;
        let r = response_for(&responses, 0)?;
        r.get("ids")
            .and_then(Value::as_array)
            .ok_or(JmapError::Protocol)?
            .iter()
            .map(|v| v.as_str().map(str::to_owned).ok_or(JmapError::Protocol))
            .collect()
    }

    async fn do_bootstrap(
        &self,
        page: Option<OpaqueCursor>,
    ) -> Result<SnapshotPage, ProviderError> {
        let (state, anchor) = match &page {
            None => (self.email_state().await?, None),
            Some(t) => {
                let parts = parse_text_cursor(t, "jmapsnap1", 2).ok_or_else(invalid)?;
                (parts[0].clone(), Some(parts[1].clone()))
            }
        };
        let ids = match self
            .query(json!({}), anchor.as_deref(), 0, self.page_size)
            .await
        {
            Ok(ids) => ids,
            Err(JmapError::Method(MethodErrorType::AnchorNotFound)) => return Err(invalid()),
            Err(e) => return Err(e.into()),
        };
        let emails = self.client.get_emails(&ids).await?;
        let mut by_id: BTreeMap<&str, &JmapEmail> =
            emails.list.iter().map(|e| (e.id.as_str(), e)).collect();
        let messages: Vec<RemoteMessage> = ids
            .iter()
            .filter_map(|id| by_id.remove(id.as_str()))
            .filter_map(|e| self.remote(e))
            .collect();
        let full = ids.len() as u64
            >= self
                .page_size
                .min(self.client.limits.max_objects_per_call as u64);
        match ids.last() {
            Some(last) if full => Ok(SnapshotPage {
                messages,
                next_page: Some(text_cursor("jmapsnap1", &[&hex(&state), &hex(last)])?),
                delta_cursor: None,
                unreadable: Vec::new(),
            }),
            _ => Ok(SnapshotPage {
                messages,
                next_page: None,
                delta_cursor: Some(text_cursor("jmap1", &[&hex(&state)])?),
                unreadable: Vec::new(),
            }),
        }
    }

    async fn do_changes(&self, cursor: OpaqueCursor) -> Result<ChangePage, ProviderError> {
        let parts = parse_text_cursor(&cursor, "jmap1", 1).ok_or_else(invalid)?;
        let changes = match self
            .client
            .changes(DataType::Email, &parts[0], Some(self.page_size))
            .await?
        {
            ChangesOutcome::SnapshotRequired => return Err(invalid()),
            ChangesOutcome::Changes(c) => c,
        };
        let wanted: Vec<String> = changes
            .created
            .iter()
            .chain(&changes.updated)
            .filter(|id| !changes.destroyed.contains(id))
            .cloned()
            .collect();
        let emails = self.client.get_emails(&wanted).await?;
        let mut out = Vec::new();
        for e in &emails.list {
            if let Some(m) = self.remote(e) {
                out.push(RemoteChange::Upsert(m));
            }
        }
        for id in emails.not_found.iter().chain(&changes.destroyed) {
            if let Some(k) = self.key(id) {
                out.push(RemoteChange::Vanished(k));
            }
        }
        Ok(ChangePage {
            changes: out,
            cursor: text_cursor("jmap1", &[&hex(&changes.new_state)])?,
            more: changes.has_more,
            unreadable: Vec::new(),
        })
    }

    async fn one(&self, id: &str) -> Result<(String, JmapEmail), ProviderError> {
        let page = self.client.get_emails(&[id.to_owned()]).await?;
        let e = page
            .list
            .into_iter()
            .find(|e| e.id == id)
            .ok_or(err(ProviderErrorKind::NotFound))?;
        Ok((page.state, e))
    }

    async fn do_fetch(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> Result<MessagePayload, ProviderError> {
        self.check(message.account())?;
        let id = self.email_id(message.key())?;
        let (_, e) = self.one(id).await?;
        // a header-only fetch reads the blob only through its header block (P16 review r1): never bound by the size
        let raw = if fields == FetchFields::Headers {
            self.client
                .download_blob_head(&e.blob_id, "message/rfc822", MAX_HEADER_BYTES)
                .await?
        } else {
            let mut raw: Vec<u8> = Vec::new();
            self.client
                .download_blob(&e.blob_id, "message/rfc822", MAX_MESSAGE_BYTES, &mut raw)
                .await?;
            raw
        };
        Ok(MessagePayload::new(
            message.key().clone(),
            flags_of(&e.keywords),
            raw,
        ))
    }

    async fn do_search(&self, query: ProviderQuery) -> Result<SearchPage, ProviderError> {
        let mut filter = Map::new();
        filter.insert("text".into(), json!(query.text));
        if let Some(f) = query.folder {
            filter.insert("inMailbox".into(), json!(self.mailbox_of(f)?));
        }
        let position = match &query.page {
            None => 0,
            Some(p) => parse_text_cursor(p, "jmapsearch1", 1)
                .and_then(|v| v[0].parse().ok())
                .ok_or_else(invalid)?,
        };
        let limit = u64::from(query.limit.max(1));
        let ids = self
            .query(Value::Object(filter), None, position, limit)
            .await?;
        let next_page = if ids.len() as u64 >= limit {
            Some(text_cursor(
                "jmapsearch1",
                &[&hex(&(position + ids.len() as u64).to_string())],
            )?)
        } else {
            None
        };
        Ok(SearchPage {
            hits: ids.iter().filter_map(|id| self.key(id)).collect(),
            next_page,
        })
    }

    async fn do_apply(&self, command: &ProviderCommand) -> Result<CommandOutcome, ProviderError> {
        if !command.target.is_consistent() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        self.check(command.target.account())?;
        let id = self.email_id(command.target.key())?.to_owned();
        let (state, e) = self.one(&id).await?;
        let flags = flags_of(&e.keywords);
        let in_box = |m: &str| e.mailbox_ids.iter().any(|x| x == m);
        // The message is in exactly `dests` afterwards.
        let move_to = |dests: BTreeSet<String>| -> Result<Option<EmailPatch>, ProviderError> {
            if e.mailbox_ids.len() == dests.len() && dests.iter().all(|d| in_box(d)) {
                return Ok(None);
            }
            let mut p = EmailPatch::new();
            for d in &dests {
                p = p.mailbox(d, true)?;
            }
            for m in e.mailbox_ids.iter().filter(|m| !dests.contains(*m)) {
                p = p.mailbox(m, false)?;
            }
            Ok(Some(p))
        };
        let patch = match command.action {
            ProviderAction::SetSeen(v) => (flags.seen != v)
                .then(|| EmailPatch::new().keyword("$seen", v))
                .transpose()?,
            ProviderAction::SetFlagged(v) => (flags.flagged != v)
                .then(|| EmailPatch::new().keyword("$flagged", v))
                .transpose()?,
            ProviderAction::SetLabel { label, present } => {
                let m = self.mailbox_of(label)?;
                (in_box(&m) != present)
                    .then(|| EmailPatch::new().mailbox(&m, present))
                    .transpose()?
            }
            ProviderAction::Move { to } => move_to(self.folders_of(to, &command.also)?)?,
            ProviderAction::Archive => move_to(BTreeSet::from([self
                .role("archive")
                .ok_or(err(ProviderErrorKind::Unsupported))?]))?,
            ProviderAction::Trash => move_to(BTreeSet::from([self
                .role("trash")
                .ok_or(err(ProviderErrorKind::Unsupported))?]))?,
        };
        let Some(patch) = patch else {
            return Ok(CommandOutcome {
                applied: false,
                new_key: None,
            });
        };
        let refused = match self.update(&id, &state, patch).await? {
            None => {
                return Ok(CommandOutcome {
                    applied: true,
                    new_key: None,
                });
            }
            Some(e) => err(e),
        };
        // P20 review r1: the server refuses a whole move for one mailbox deleted since the folder map was read. The
        // further folders that are gone are left out; the destination never is.
        let ProviderAction::Move { to } = command.action else {
            return Err(refused);
        };
        if command.also.is_empty() {
            return Err(refused);
        }
        let (_, boxes) = self.client.mailboxes().await?;
        let dest = self.mailbox_of(to)?;
        let mut dests = self.folders_of(to, &command.also)?;
        let named = dests.len();
        dests.retain(|d| *d == dest || boxes.iter().any(|b| b.id == *d));
        if dests.len() == named {
            return Err(refused);
        }
        let applied = match move_to(dests)? {
            None => false,
            Some(patch) => match self.update(&id, &state, patch).await? {
                None => true,
                Some(e) => return Err(err(e)),
            },
        };
        Ok(CommandOutcome {
            applied,
            new_key: None,
        })
    }

    /// The mailboxes of a move: its destination and its further folders.
    fn folders_of(
        &self,
        to: FolderId,
        also: &[FolderId],
    ) -> Result<BTreeSet<String>, ProviderError> {
        std::iter::once(&to)
            .chain(also)
            .map(|f| self.mailbox_of(*f))
            .collect()
    }

    /// Patches one `Email` under `ifInState`; `Some` is why the server refused this `Email` (nothing is changed).
    async fn update(
        &self,
        id: &str,
        state: &str,
        patch: EmailPatch,
    ) -> Result<Option<ProviderErrorKind>, ProviderError> {
        let set = EmailSet {
            if_in_state: Some(state.to_owned()),
            update: vec![(id.to_owned(), patch)],
            destroy: Vec::new(),
        };
        match self.client.set_emails(&set).await? {
            SetOutcome::StateMismatch => Err(err(ProviderErrorKind::Conflict)),
            SetOutcome::Applied(r) if r.updated.iter().any(|u| u == id) => Ok(None),
            SetOutcome::Applied(r) => {
                Ok(Some(match r.not_updated.first().map(|(_, t)| t.as_str()) {
                    Some("notFound") => ProviderErrorKind::NotFound,
                    Some("forbidden") => ProviderErrorKind::PermissionDenied,
                    _ => ProviderErrorKind::Permanent,
                }))
            }
        }
    }

    async fn do_save_draft(
        &self,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> Result<ProviderKey, ProviderError> {
        let drafts = self
            .role("drafts")
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let replaces = replaces.map(|k| self.email_id(k)).transpose()?;
        let saved = self
            .client
            .save_draft(
                &drafts,
                bytes::Bytes::copy_from_slice(draft.raw()),
                replaces,
            )
            .await
            .map_err(|e| match e {
                JmapError::RequestTooLarge => err(ProviderErrorKind::MessageTooLarge),
                e => e.into(),
            })?;
        self.key(&saved.email_id)
            .ok_or(err(ProviderErrorKind::Permanent))
    }

    async fn do_submit(
        &self,
        draft: &ProviderDraftRef,
    ) -> Result<SubmissionOutcome, ProviderError> {
        if !draft.is_consistent() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        self.check(draft.account())?;
        let submission_account = self
            .client
            .session
            .submission_account
            .clone()
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let id = self.email_id(draft.key())?.to_owned();
        let (_, e) = self.one(&id).await?;
        // P8.26: JMAP has no idempotency key for `EmailSubmission/set`, and a submission whose response was lost
        // (timeout, dropped connection) comes back here on retry. The draft submitted before shows it: its
        // `onSuccessUpdateEmail` moved it to Sent without `$draft`, and the provider keeps the submission object.
        // Either is evidence of the earlier acceptance, and the draft is never submitted a second time.
        let sent = self.role("sent");
        if !e.keywords.iter().any(|k| k == "$draft")
            && sent.as_ref().is_some_and(|s| e.mailbox_ids.contains(s))
        {
            return Ok(SubmissionOutcome::Accepted);
        }
        let from = e
            .from
            .first()
            .map(|a| a.email.to_lowercase())
            .ok_or(err(ProviderErrorKind::Permanent))?;
        let responses = self
            .client
            .call(&[
                Invocation::new(
                    "Identity/get",
                    json!({"accountId": submission_account, "ids": null}),
                ),
                Invocation::new(
                    "EmailSubmission/query",
                    json!({"accountId": submission_account, "filter": {"emailIds": [id]}}),
                ),
                Invocation::new(
                    "EmailSubmission/get",
                    json!({
                        "accountId": submission_account,
                        "#ids": {"resultOf": "c1", "name": "EmailSubmission/query", "path": "/ids"},
                        "properties": ["emailId", "undoStatus"],
                    }),
                ),
            ])
            .await?;
        // A submission of this Email that was not cancelled: the earlier attempt was accepted.
        let submitted = response_for(&responses, 2)?
            .get("list")
            .and_then(Value::as_array)
            .is_some_and(|list| {
                list.iter().any(|s| {
                    s.get("emailId").and_then(Value::as_str) == Some(id.as_str())
                        && s.get("undoStatus").and_then(Value::as_str) != Some("canceled")
                })
            });
        if submitted {
            return Ok(SubmissionOutcome::Accepted);
        }
        let identities = response_for(&responses, 0)?
            .get("list")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let identity = identities
            .iter()
            .find(|i| {
                i.get("email")
                    .and_then(Value::as_str)
                    // P12.21: Unicode case folding, so an internationalized alias finds its identity.
                    .is_some_and(|m| m.to_lowercase() == from)
            })
            .or_else(|| identities.first())
            .and_then(|i| i.get("id").and_then(Value::as_str))
            .ok_or(err(ProviderErrorKind::PermissionDenied))?
            .to_owned();
        let mut on_success = Map::new();
        on_success.insert("keywords/$draft".into(), Value::Null);
        if let Some(drafts) = self.role("drafts") {
            on_success.insert(format!("mailboxIds/{drafts}"), Value::Null);
        }
        if let Some(sent) = sent {
            on_success.insert(format!("mailboxIds/{sent}"), json!(true));
        }
        let responses = self
            .client
            .call(&[Invocation::new(
                "EmailSubmission/set",
                json!({
                    "accountId": submission_account,
                    "create": {"send": {"identityId": identity, "emailId": id}},
                    "onSuccessUpdateEmail": {"#send": Value::Object(on_success)},
                }),
            )])
            .await?;
        let r = response_for(&responses, 0)?;
        if r.get("created").and_then(|c| c.get("send")).is_some() {
            return Ok(SubmissionOutcome::Accepted);
        }
        let refused = r
            .get("notCreated")
            .and_then(|c| c.get("send"))
            .and_then(|c| c.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        Err(err(match refused {
            "forbiddenFrom" | "forbiddenToSend" | "forbidden" => {
                ProviderErrorKind::PermissionDenied
            }
            "tooLarge" => ProviderErrorKind::MessageTooLarge,
            "tooManyRecipients" | "noRecipients" | "invalidRecipients" | "invalidEmail" => {
                ProviderErrorKind::Permanent
            }
            // No definite answer about the submission.
            _ => ProviderErrorKind::AmbiguousSubmission,
        }))
    }

    /// P12.21 (ADR-0027): the identities of the submission account (`Identity/get`), read live and never stored.
    async fn do_sender_identities(&self) -> Result<Vec<SenderIdentity>, ProviderError> {
        let submission_account = self
            .client
            .session
            .submission_account
            .clone()
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let responses = self
            .client
            .call(&[Invocation::new(
                "Identity/get",
                json!({"accountId": submission_account, "ids": null, "properties": ["email", "name"]}),
            )])
            .await?;
        Ok(identities_of(response_for(&responses, 0)?))
    }

    async fn do_find(
        &self,
        folder: FolderId,
        message_id: &str,
    ) -> Result<Vec<ProviderKey>, ProviderError> {
        let mailbox = self.mailbox_of(folder)?;
        let wanted = normalize_message_id(message_id);
        let mut found = Vec::new();
        let mut position = 0;
        let limit = self.client.limits.max_objects_per_call as u64;
        // Every message of the folder is compared by its parsed `messageId` (the server's header filter is not
        // relied on, like the IMAP side).
        loop {
            let ids = self
                .query(json!({"inMailbox": mailbox}), None, position, limit)
                .await?;
            let emails = self.client.get_emails(&ids).await?;
            for e in &emails.list {
                if e.mailbox_ids.contains(&mailbox)
                    && e.message_id
                        .iter()
                        .any(|m| normalize_message_id(m) == wanted)
                    && let Some(k) = self.key(&e.id)
                {
                    found.push(k);
                }
            }
            if (ids.len() as u64) < limit {
                return Ok(found);
            }
            position += ids.len() as u64;
        }
    }
}

impl<R: Resolve + 'static> ProviderAdapter for JmapAdapter<R> {
    async fn capabilities(&self, account: &AccountRef) -> provider_core::Result<Capabilities> {
        self.check(account)?;
        Ok(self.client.domain_capabilities().await?)
    }

    async fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> provider_core::Result<SnapshotPage> {
        self.check(account)?;
        self.do_bootstrap(page).await
    }

    async fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> provider_core::Result<ChangePage> {
        self.check(account)?;
        self.do_changes(cursor).await
    }

    async fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> provider_core::Result<MessagePayload> {
        self.do_fetch(message, fields).await
    }

    async fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> provider_core::Result<SearchPage> {
        self.check(account)?;
        self.do_search(query).await
    }

    async fn apply(&self, command: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        self.do_apply(command).await
    }

    async fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> provider_core::Result<ProviderKey> {
        self.check(account)?;
        self.do_save_draft(draft, replaces).await
    }

    async fn submit(
        &self,
        draft: &ProviderDraftRef,
        _key: OperationId,
    ) -> provider_core::Result<SubmissionOutcome> {
        self.do_submit(draft).await
    }

    /// P21.06: a draft is uploaded as one blob, so the announced `maxSizeUpload` bounds the whole message.
    async fn message_limit(&self, account: &AccountRef) -> provider_core::Result<Option<u64>> {
        self.check(account)?;
        Ok(self.client.session.announced_upload)
    }

    async fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> provider_core::Result<Vec<ProviderKey>> {
        self.check(account)?;
        self.do_find(folder, message_id).await
    }

    async fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> provider_core::Result<Vec<SenderIdentity>> {
        self.check(account)?;
        self.do_sender_identities().await
    }
}

/// The sender identities of an `Identity/get` response: entries with a well-formed `email` (at most 320 bytes, one
/// `@`, no whitespace, angle brackets or wildcard `*`), the `name` kept when it is a string; duplicates (case-insensitive) once.
fn identities_of(response: &Value) -> Vec<SenderIdentity> {
    let mut out: Vec<SenderIdentity> = Vec::new();
    for i in response
        .get("list")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let Some(email) = i.get("email").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let well_formed = email.len() <= 320
            && email.matches('@').count() == 1
            && !email.starts_with('@')
            && !email.ends_with('@')
            && !email.chars().any(|c| {
                c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | ',' | '"' | '*')
            });
        if !well_formed
            || out
                .iter()
                .any(|o| o.email.to_lowercase() == email.to_lowercase())
        {
            continue;
        }
        let name = i
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_control())
            .take(256)
            .collect();
        out.push(SenderIdentity {
            email: email.to_owned(),
            name,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identities_keep_well_formed_distinct_addresses() {
        let response = json!({"list": [
            {"id": "i1", "email": "Ayşe@Örnek.test", "name": "Ayşe Y."},
            {"id": "i2", "email": "ayşe@örnek.test", "name": "duplicate"},
            {"id": "i3", "email": "sales@example.test"},
            {"id": "i4", "email": "no-at-sign"},
            {"id": "i5", "email": "a@b@c.test"},
            {"id": "i6", "email": "x <y@z.test>"},
            {"id": "i7", "email": "team@example.test", "name": "Line\r\nBreak"},
            {"id": "i8"},
            {"id": "i9", "email": "*@wildcard.test", "name": "Any address"}
        ]});
        let got = identities_of(&response);
        let emails: Vec<&str> = got.iter().map(|i| i.email.as_str()).collect();
        // A wildcard identity (Fastmail `*@domain`) is not an address a From can carry.
        assert_eq!(
            emails,
            ["Ayşe@Örnek.test", "sales@example.test", "team@example.test"]
        );
        assert_eq!(got[0].name, "Ayşe Y.");
        assert_eq!(got[1].name, "");
        assert_eq!(
            got[2].name, "LineBreak",
            "control characters never reach a header"
        );
        assert!(identities_of(&json!({})).is_empty());
    }

    #[test]
    fn dates_parse_as_utc_milliseconds() {
        assert_eq!(parse_date("1970-01-01T00:00:00Z"), Some(Timestamp(0)));
        assert_eq!(
            parse_date("2026-12-09T10:00:00.25Z"),
            Some(Timestamp(1_796_810_400_250))
        );
        assert_eq!(
            parse_date("2026-12-09T12:00:00+02:00"),
            parse_date("2026-12-09T10:00:00Z")
        );
        for bad in [
            "",
            "2026-12-09",
            "2026-13-09T10:00:00Z",
            "2026-12-09T10:00:00",
            "2026-12-09T10:00:00Zx",
        ] {
            assert_eq!(parse_date(bad), None, "{bad}");
        }
    }

    #[test]
    fn keywords_map_to_flags_case_insensitively() {
        let f = flags_of(&[
            "$Seen".into(),
            "$flagged".into(),
            "$draft".into(),
            "custom".into(),
        ]);
        assert!(f.seen && f.flagged && f.draft && !f.answered);
    }

    #[test]
    fn cursors_round_trip_states_with_any_characters() {
        let c = text_cursor("jmapsnap1", &[&hex("s.1/x"), &hex("Mabc")]).unwrap();
        assert_eq!(
            parse_text_cursor(&c, "jmapsnap1", 2),
            Some(vec!["s.1/x".to_owned(), "Mabc".to_owned()])
        );
        assert_eq!(parse_text_cursor(&c, "jmap1", 1), None);
        let bad = OpaqueCursor::new("jmap1.zz").unwrap();
        assert_eq!(parse_text_cursor(&bad, "jmap1", 1), None);
    }
}
