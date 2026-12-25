// SPDX-License-Identifier: AGPL-3.0-only
//! Provider search (P8.21; blueprint §8.8 / docs/architecture/sync.md#local-full-text-search, UX-05, I-03, I-06, I-09,
//! I-11).
//!
//! `POST /v1/search` completes the client's local search for the mailboxes its cache cannot answer (the P11.07
//! `ServerSearchSource`). [`Service::search`] runs the service steps (organization, explicit authorization
//! `MailboxRead`, a live grant on **every** named account — any scope reads; one ungranted, foreign or unknown account
//! is `not_found` for the whole request — the folder must be a live folder of the one named account, then the quota
//! for the organization, the user and each account) and then, with no database transaction held across provider
//! calls:
//!
//! 1. **Candidates.** With a textual term (`text`, else `subject`, `from`, `to`) the account's adapter searches the
//!    provider ([`SearchSource::search`], at most [`MAX_SCAN`] hits per account, page after page; with a folder filter
//!    the provider query is scoped to that folder, so matches elsewhere cannot fill the pages, P8.30); the hits are
//!    matched to the account's live messages by their stored provider key, so a hit the backend has not synced, a
//!    duplicate or a key of another account is dropped (the result is then not `complete`). Without a textual term
//!    (dates, unread, attachment only) the candidates are the account's live messages. Date range (half-open:
//!    `after` ≤ received < `before`), unread (`\Seen` clear) and folder are metadata filters on the stored rows, and
//!    so is `exclude_junk_trash` (P21.03): without the messages whose folders are all junk or trash.
//! 2. **Verification.** Candidates are taken newest first across accounts; each one's header block is fetched
//!    transiently ([`SearchSource::fetch`]) and `from` (name or address of From), `to` (To/Cc/Bcc) and `subject` must
//!    contain their term (case-insensitive, Turkish dotted/dotless I folded, like the client index); with
//!    `has_attachment` the whole message is fetched (stored size at most [`SearchLimits::max_fetch_bytes`]) and must
//!    carry a non-inline part. Free `text` is the provider's match (it also searches bodies). Provider results are
//!    untrusted: everything is re-checked here.
//! 3. **Answer.** At most `limit` hits, newest first: IDs, receive time, sender display, subject, seen flag. Nothing
//!    is stored, logged or queued: headers and bodies live in RAM for the request only (I-06); `Debug` redacts terms.
//!
//! `complete` is `false` when a mailbox could not be searched (no server search, provider failure), a hit was not
//! synced yet, a fetch failed or was too large, or the result was cut (scan cap, fetch budget or `limit`). When no
//! account could be searched and at least one failed at the provider (not merely lacking server search) the call is
//! `provider_unavailable` (503, retryable). Without a configured
//! [`SearchConfig`] every call is `provider_unavailable`; `towhom-api --real-providers` configures it over
//! `worker::routing::ConnectedAccounts` (P8.24).

use std::collections::HashSet;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use billing::quota::Subject;
use domain::error::ProviderErrorKind;
use domain::id::{FolderId, MailboxAccountId, MessageId, ThreadId};
use mime::Disposition;
use provider_core::{
    AccountRef, FetchFields, MessagePayload, ProviderAdapter, ProviderError, ProviderQuery,
    ProviderRef, SearchPage,
};
use provider_sync::key::{key_text, parse_key};
use tenancy::authz::{Authorized, Permission};

use crate::drafts::parse_rfc3339_ms;
use crate::streams::rfc3339_ms;
use crate::{Caller, Service, ServiceError, now_ms, require_read};

/// Default number of hits.
pub const DEFAULT_LIMIT: u32 = 50;
/// Largest `limit` (the client's `MAX_SEARCH_LIMIT`).
pub const MAX_LIMIT: u32 = 500;
/// Most accounts one request may name.
pub const MAX_ACCOUNTS: usize = 50;
/// Longest search term (characters).
pub const MAX_TERM_CHARS: usize = 256;
/// Most provider hits examined per account.
pub const MAX_SCAN: usize = 1_000;
/// Provider search page size.
const PAGE: u32 = 200;

/// A boxed, sendable future (the search port is object-safe).
pub type SearchFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, ProviderError>> + Send + 'a>>;

/// The provider side of the search: the account adapter's server search and transient message fetch.
pub trait SearchSource: Send + Sync {
    /// One page of a server-side search of `account`.
    fn search<'a>(
        &'a self,
        account: &'a AccountRef,
        query: ProviderQuery,
    ) -> SearchFuture<'a, SearchPage>;

    /// Fetches `message` transiently (header block or whole message; never persisted, I-06).
    fn fetch<'a>(
        &'a self,
        message: &'a ProviderRef,
        fields: FetchFields,
    ) -> SearchFuture<'a, MessagePayload>;
}

/// A [`SearchSource`] over one adapter that serves every account it knows.
pub struct AdapterSearch<A> {
    adapter: Arc<A>,
}

impl<A> AdapterSearch<A> {
    /// Searches through `adapter`.
    pub fn new(adapter: Arc<A>) -> Self {
        Self { adapter }
    }
}

impl<A: ProviderAdapter + Send + Sync> SearchSource for AdapterSearch<A> {
    fn search<'a>(
        &'a self,
        account: &'a AccountRef,
        query: ProviderQuery,
    ) -> SearchFuture<'a, SearchPage> {
        Box::pin(self.adapter.search(account, query))
    }

    fn fetch<'a>(
        &'a self,
        message: &'a ProviderRef,
        fields: FetchFields,
    ) -> SearchFuture<'a, MessagePayload> {
        Box::pin(self.adapter.fetch_message(message, fields))
    }
}

/// Search limits (engineering defaults).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchLimits {
    /// Largest stored message size fetched whole for the attachment check.
    pub max_fetch_bytes: u64,
    /// Most fetches of one request, per hit asked for (`limit × fetches_per_hit`, at least 50).
    pub fetches_per_hit: usize,
}

impl Default for SearchLimits {
    fn default() -> Self {
        Self {
            max_fetch_bytes: 25 * 1024 * 1024,
            fetches_per_hit: 4,
        }
    }
}

/// Search configuration of the API process.
pub struct SearchConfig {
    /// The account adapters.
    pub source: Box<dyn SearchSource>,
    /// Limits.
    pub limits: SearchLimits,
}

impl fmt::Debug for SearchConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SearchConfig")
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

/// `POST /v1/search`. Terms are user content: `Debug` shows only which ones are set.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct SearchRequest {
    /// Mailboxes to search (1..=[`MAX_ACCOUNTS`], each once).
    pub accounts: Vec<MailboxAccountId>,
    /// One folder of the (single) named account.
    pub folder: Option<FolderId>,
    /// Free text (provider match: headers and body).
    pub text: Option<String>,
    /// From (name or address) contains.
    pub from: Option<String>,
    /// To/Cc/Bcc contains.
    pub to: Option<String>,
    /// Subject contains.
    pub subject: Option<String>,
    /// Received at or after (RFC 3339).
    pub after: Option<String>,
    /// Received before (RFC 3339).
    pub before: Option<String>,
    /// Only messages with an attachment.
    pub has_attachment: bool,
    /// Only unread messages.
    pub unread: bool,
    /// Without messages whose folders are all junk or trash (no effect with `folder`).
    pub exclude_junk_trash: bool,
    /// Most hits ([`DEFAULT_LIMIT`] when absent; 1..=[`MAX_LIMIT`]).
    pub limit: Option<u32>,
}

impl fmt::Debug for SearchRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SearchRequest")
            .field("accounts", &self.accounts)
            .field("folder", &self.folder)
            .field("text", &self.text.is_some())
            .field("from", &self.from.is_some())
            .field("to", &self.to.is_some())
            .field("subject", &self.subject.is_some())
            .field("after", &self.after)
            .field("before", &self.before)
            .field("has_attachment", &self.has_attachment)
            .field("unread", &self.unread)
            .field("exclude_junk_trash", &self.exclude_junk_trash)
            .field("limit", &self.limit)
            .finish()
    }
}

/// One hit. Transient; `Debug` shows only the IDs.
#[derive(Clone, PartialEq, Eq)]
pub struct SearchHit {
    /// The account.
    pub account: MailboxAccountId,
    /// The message.
    pub message: MessageId,
    /// Its thread.
    pub thread: ThreadId,
    /// Receive time, RFC 3339 UTC.
    pub received_at: String,
    /// From: display name, else address.
    pub sender: String,
    /// Decoded subject.
    pub subject: String,
    /// `\Seen` set.
    pub seen: bool,
}

impl fmt::Debug for SearchHit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SearchHit")
            .field("account", &self.account)
            .field("message", &self.message)
            .finish_non_exhaustive()
    }
}

/// The answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchResult {
    /// Hits, newest first.
    pub hits: Vec<SearchHit>,
    /// Everything asked for was searched and nothing was cut.
    pub complete: bool,
}

/// A checked request.
struct Query {
    accounts: Vec<MailboxAccountId>,
    folder: Option<FolderId>,
    text: Option<String>,
    from: Option<String>,
    to: Option<String>,
    subject: Option<String>,
    after_ms: Option<i64>,
    before_ms: Option<i64>,
    has_attachment: bool,
    unread: bool,
    exclude_junk_trash: bool,
    limit: usize,
}

impl Query {
    /// The term the provider searches for: free text, else the most specific header term.
    fn provider_text(&self) -> Option<&str> {
        self.text
            .as_deref()
            .or(self.subject.as_deref())
            .or(self.from.as_deref())
            .or(self.to.as_deref())
    }
}

fn term(v: &Option<String>, what: &'static str) -> Result<Option<String>, ServiceError> {
    match v.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(t) if t.chars().count() > MAX_TERM_CHARS || t.chars().any(char::is_control) => {
            Err(ServiceError::BadRequest(what))
        }
        Some(t) => Ok(Some(t.to_owned())),
    }
}

fn check(req: &SearchRequest) -> Result<Query, ServiceError> {
    if req.accounts.is_empty() || req.accounts.len() > MAX_ACCOUNTS {
        return Err(ServiceError::BadRequest(
            "account_ids must name 1 to 50 accounts",
        ));
    }
    let unique: HashSet<_> = req.accounts.iter().collect();
    if unique.len() != req.accounts.len() {
        return Err(ServiceError::BadRequest("account_ids must not repeat"));
    }
    if req.folder.is_some() && req.accounts.len() != 1 {
        return Err(ServiceError::BadRequest(
            "folder_id needs exactly one account",
        ));
    }
    let date = |v: &Option<String>, what| {
        v.as_deref()
            .map(|s| parse_rfc3339_ms(s).ok_or(ServiceError::BadRequest(what)))
            .transpose()
    };
    let q = Query {
        accounts: req.accounts.clone(),
        folder: req.folder,
        text: term(&req.text, "text must be at most 256 printable characters")?,
        from: term(&req.from, "from must be at most 256 printable characters")?,
        to: term(&req.to, "to must be at most 256 printable characters")?,
        subject: term(
            &req.subject,
            "subject must be at most 256 printable characters",
        )?,
        after_ms: date(&req.after, "after must be an RFC 3339 date-time")?,
        before_ms: date(&req.before, "before must be an RFC 3339 date-time")?,
        has_attachment: req.has_attachment,
        unread: req.unread,
        // The chosen folder is what the caller wants to see, whatever its role.
        exclude_junk_trash: req.exclude_junk_trash && req.folder.is_none(),
        limit: match req.limit {
            None => DEFAULT_LIMIT as usize,
            Some(l) if (1..=MAX_LIMIT).contains(&l) => l as usize,
            Some(_) => return Err(ServiceError::BadRequest("limit must be 1 to 500")),
        },
    };
    if let (Some(a), Some(b)) = (q.after_ms, q.before_ms)
        && a >= b
    {
        return Err(ServiceError::BadRequest("after must be before before"));
    }
    let any = q.provider_text().is_some()
        || q.after_ms.is_some()
        || q.before_ms.is_some()
        || q.has_attachment
        || q.unread;
    if !any {
        // An account or folder alone is not a search (the client's rule, docs/product/ux.md).
        return Err(ServiceError::BadRequest(
            "a search needs a term or a filter",
        ));
    }
    Ok(q)
}

/// Case-insensitive comparison form: lower case with the Turkish dotted/dotless I folded to `i` (the client index
/// folds the same way, `store/search.ts`).
pub fn fold(s: &str) -> String {
    s.chars()
        .flat_map(|c| match c {
            'ı' | 'İ' | 'I' => vec!['i'],
            '\u{307}' => vec![],
            c => c.to_lowercase().collect(),
        })
        .collect()
}

fn contains(haystack: &str, needle: &str) -> bool {
    fold(haystack).contains(&fold(needle))
}

/// A stored candidate.
struct Candidate {
    account: MailboxAccountId,
    message: MessageId,
    thread: ThreadId,
    key: String,
    received_ms: i64,
    seen: bool,
    size: i64,
}

impl Service {
    /// Enables `POST /v1/search`.
    pub fn with_search(mut self, config: SearchConfig) -> Self {
        self.search = Some(Arc::new(config));
        self
    }

    /// Steps 1–3 for every named account (and the folder); 404 for anything not visible to the caller.
    async fn search_auth(&self, caller: &Caller, q: &Query) -> Result<Authorized, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        for account in &q.accounts {
            require_read(&mut auth, *account).await?;
        }
        if let Some(folder) = q.folder {
            let live: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM folders
                                 WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL)",
            )
            .bind(folder.to_string())
            .bind(q.accounts[0].to_string())
            .fetch_one(&mut *auth.tx)
            .await?;
            if !live {
                return Err(ServiceError::NotFound);
            }
        }
        Ok(auth)
    }

    /// The account's live messages matching the metadata filters, newest first; `keys` restricts them to those
    /// provider keys.
    async fn candidates(
        auth: &mut Authorized,
        q: &Query,
        account: MailboxAccountId,
        keys: Option<Vec<String>>,
    ) -> Result<Vec<Candidate>, ServiceError> {
        type Row = (String, String, String, i64, i16, i64);
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT m.id::text, m.thread_id::text, m.provider_key,
                    (extract(epoch FROM m.received_at) * 1000)::bigint, m.flags, m.size
               FROM messages m
              WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL
                AND ($2::text[] IS NULL OR m.provider_key = ANY($2))
                AND ($3::bigint IS NULL OR m.received_at >= to_timestamp($3::double precision / 1000))
                AND ($4::bigint IS NULL OR m.received_at < to_timestamp($4::double precision / 1000))
                AND (NOT $5 OR m.flags & 1 = 0)
                AND ($6::uuid IS NULL OR EXISTS (
                        SELECT 1 FROM message_locations l WHERE l.message_id = m.id AND l.folder_id = $6::uuid))
                AND (NOT $7
                     OR NOT EXISTS (SELECT 1 FROM message_locations l WHERE l.message_id = m.id)
                     OR EXISTS (SELECT 1 FROM message_locations l JOIN folders f ON f.id = l.folder_id
                                 WHERE l.message_id = m.id AND coalesce(f.role, '') NOT IN ('junk', 'trash')))
              ORDER BY m.received_at DESC, m.id DESC
              LIMIT $8",
        )
        .bind(account.to_string())
        .bind(keys)
        .bind(q.after_ms)
        .bind(q.before_ms)
        .bind(q.unread)
        .bind(q.folder.map(|f| f.to_string()))
        .bind(q.exclude_junk_trash)
        .bind(MAX_SCAN as i64 + 1)
        .fetch_all(&mut *auth.tx)
        .await?;
        let unreadable = || ServiceError::Internal("unreadable_message");
        rows.into_iter()
            .map(|(id, thread, key, received_ms, flags, size)| {
                Ok(Candidate {
                    account,
                    message: id.parse().map_err(|_| unreadable())?,
                    thread: thread.parse().map_err(|_| unreadable())?,
                    key,
                    received_ms,
                    seen: flags & 1 != 0,
                    size,
                })
            })
            .collect()
    }

    /// How many of the provider `keys` (distinct) name a live stored message of `account`, whatever the filters.
    async fn known(
        auth: &mut Authorized,
        account: MailboxAccountId,
        keys: &[String],
    ) -> Result<usize, ServiceError> {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(DISTINCT m.provider_key) FROM messages m
              WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL AND m.provider_key = ANY($2)",
        )
        .bind(account.to_string())
        .bind(keys)
        .fetch_one(&mut *auth.tx)
        .await?;
        Ok(usize::try_from(n).unwrap_or(0))
    }

    /// Up to [`MAX_SCAN`] distinct provider hits of `account` (stored key texts) in `folder` (the whole account
    /// without one); `Ok((keys, cut))`. Adapter folder IDs are ToWhom folder IDs (the worker's folder map), so
    /// the request's folder scopes the provider query itself (P8.30).
    async fn provider_hits(
        source: &dyn SearchSource,
        organization: domain::id::OrganizationId,
        account: MailboxAccountId,
        folder: Option<FolderId>,
        text: &str,
    ) -> Result<(Vec<String>, bool), ProviderError> {
        let reference = AccountRef::new(organization, account);
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        let mut page = None;
        let mut pages = 0;
        loop {
            let mut query = ProviderQuery::new(text, PAGE);
            query.folder = folder;
            query.page = page.take();
            let result = source.search(&reference, query).await?;
            pages += 1;
            for key in result.hits {
                // Untrusted: a key of another account never matches a row of this one.
                if key.account() != account {
                    continue;
                }
                let text = key_text(&key);
                if seen.insert(text.clone()) {
                    keys.push(text);
                }
            }
            match result.next_page {
                None => return Ok((keys, false)),
                Some(next) if keys.len() < MAX_SCAN && pages < MAX_SCAN => page = Some(next),
                Some(_) => return Ok((keys, true)),
            }
        }
    }

    /// `POST /v1/search`: the provider-side completion of a local search (module docs).
    pub async fn search(
        &self,
        caller: &Caller,
        request: &SearchRequest,
    ) -> Result<SearchResult, ServiceError> {
        let q = check(request)?;
        let config = self.search.clone().ok_or(ServiceError::Unavailable)?;
        let auth = self.search_auth(caller, &q).await?;
        let mut subjects = vec![
            Subject::Organization(auth.context.organization),
            Subject::User(auth.context.user),
        ];
        subjects.extend(q.accounts.iter().copied().map(Subject::Mailbox));
        self.quota
            .check(&subjects, now_ms() as u64)
            .map_err(|e| ServiceError::RateLimited {
                retry_after_s: e.retry_after_s,
            })?;
        let organization = auth.context.organization;
        drop(auth);

        let mut complete = true;
        // Provider hits per account (`None`: no textual term, all live messages are candidates).
        let mut searched: Vec<(MailboxAccountId, Option<Vec<String>>)> = Vec::new();
        let mut failed = None;
        match q.provider_text() {
            None => searched.extend(q.accounts.iter().map(|a| (*a, None))),
            Some(text) => {
                for account in &q.accounts {
                    match Self::provider_hits(
                        &*config.source,
                        organization,
                        *account,
                        q.folder,
                        text,
                    )
                    .await
                    {
                        Ok((keys, cut)) => {
                            complete &= !cut;
                            searched.push((*account, Some(keys)));
                        }
                        Err(e) => {
                            complete = false;
                            if e.kind() != ProviderErrorKind::Unsupported {
                                failed = Some(e.kind());
                            }
                        }
                    }
                }
                if searched.is_empty()
                    && let Some(kind) = failed
                {
                    return Err(crate::streams::provider_failure(kind));
                }
            }
        }

        // Stored rows (a fresh authorization: no transaction was held across the provider calls).
        let mut candidates = Vec::new();
        {
            let mut auth = self.search_auth(caller, &q).await?;
            for (account, keys) in searched {
                if let Some(keys) = keys.as_ref().filter(|k| !k.is_empty())
                    && Self::known(&mut auth, account, keys).await? < keys.len()
                {
                    // A provider hit the backend has not synced (or a stale one): it cannot be named. Counted
                    // without the metadata filters, so a date, unread or folder filter cannot hide it.
                    complete = false;
                }
                let rows = Self::candidates(&mut auth, &q, account, keys).await?;
                if rows.len() > MAX_SCAN {
                    complete = false;
                }
                candidates.extend(rows.into_iter().take(MAX_SCAN));
            }
        }
        candidates.sort_by(|a, b| {
            b.received_ms
                .cmp(&a.received_ms)
                .then_with(|| b.message.to_string().cmp(&a.message.to_string()))
        });

        let budget = (q.limit * config.limits.fetches_per_hit).max(50);
        let mut fetches = 0usize;
        let mut hits = Vec::new();
        let mut rest = candidates.into_iter();
        for c in rest.by_ref() {
            if hits.len() == q.limit {
                complete = false;
                break;
            }
            if fetches >= budget {
                complete = false;
                break;
            }
            let Some(key) = parse_key(c.account, &c.key) else {
                complete = false;
                continue;
            };
            let reference = ProviderRef::new(AccountRef::new(organization, c.account), key);
            fetches += 1;
            let Ok(head) = config.source.fetch(&reference, FetchFields::Headers).await else {
                complete = false;
                continue;
            };
            let Ok(parsed) = mime::parse(head.raw(), &mime::Limits::default()) else {
                complete = false;
                continue;
            };
            let h = &parsed.headers;
            let sender_text: Vec<String> = h
                .from
                .iter()
                .map(|m| {
                    format!(
                        "{} {}",
                        m.name.as_deref().unwrap_or(""),
                        m.address.as_deref().unwrap_or("")
                    )
                })
                .collect();
            if let Some(from) = &q.from
                && !sender_text.iter().any(|s| contains(s, from))
            {
                continue;
            }
            if let Some(to) = &q.to {
                let found = h.to.iter().chain(&h.cc).chain(&h.bcc).any(|m| {
                    m.name.as_deref().is_some_and(|n| contains(n, to))
                        || m.address.as_deref().is_some_and(|a| contains(a, to))
                });
                if !found {
                    continue;
                }
            }
            let subject = h.subject.clone().unwrap_or_default();
            if let Some(s) = &q.subject
                && !contains(&subject, s)
            {
                continue;
            }
            if q.has_attachment {
                if u64::try_from(c.size).unwrap_or(u64::MAX) > config.limits.max_fetch_bytes
                    || fetches >= budget
                {
                    complete = false;
                    continue;
                }
                fetches += 1;
                let Ok(full) = config.source.fetch(&reference, FetchFields::Full).await else {
                    complete = false;
                    continue;
                };
                let Ok(whole) = mime::parse(full.raw(), &mime::Limits::default()) else {
                    complete = false;
                    continue;
                };
                let attached = whole
                    .attachments
                    .iter()
                    .any(|a| a.disposition == Disposition::Attachment || a.content_id.is_none());
                if !attached {
                    continue;
                }
            }
            let sender = h
                .from
                .first()
                .and_then(|m| {
                    m.name
                        .clone()
                        .filter(|n| !n.trim().is_empty())
                        .or_else(|| m.address.clone())
                })
                .unwrap_or_default();
            hits.push(SearchHit {
                account: c.account,
                message: c.message,
                thread: c.thread,
                received_at: rfc3339_ms(c.received_ms),
                sender,
                subject,
                seen: c.seen,
            });
        }
        Ok(SearchResult { hits, complete })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req() -> SearchRequest {
        SearchRequest {
            accounts: vec!["01900000-0000-7000-8000-00000001a001".parse().expect("id")],
            text: Some("rapor".into()),
            ..SearchRequest::default()
        }
    }

    #[test]
    fn folds_turkish_i_and_case() {
        assert!(contains("IŞIK Raporu", "ışık"));
        assert!(contains("İstanbul", "istanbul"));
        assert!(contains("istanbul", "İSTANBUL"));
        assert!(!contains("Ankara", "izmir"));
    }

    #[test]
    fn checks_the_request() {
        assert!(check(&req()).is_ok());
        let bad = |f: fn(&mut SearchRequest)| {
            let mut r = req();
            f(&mut r);
            matches!(check(&r), Err(ServiceError::BadRequest(_)))
        };
        assert!(bad(|r| r.accounts.clear()));
        assert!(bad(|r| {
            let a = r.accounts[0];
            r.accounts.push(a);
        }));
        assert!(bad(|r| r.limit = Some(0)));
        assert!(bad(|r| r.limit = Some(501)));
        assert!(bad(|r| r.text = Some("x".repeat(257))));
        assert!(bad(|r| r.text = Some("a\nb".into())));
        assert!(bad(|r| r.after = Some("yesterday".into())));
        assert!(bad(|r| {
            r.after = Some("2026-12-10T00:00:00Z".into());
            r.before = Some("2026-12-09T00:00:00Z".into());
        }));
        // An account alone, or only blank terms, is not a search.
        assert!(bad(|r| r.text = Some("   ".into())));
        assert!(!bad(|r| {
            r.text = None;
            r.unread = true;
        }));
        let mut two = req();
        two.accounts
            .push("01900000-0000-7000-8000-00000001a002".parse().expect("id"));
        two.folder = Some("01900000-0000-7000-8000-00000002a001".parse().expect("id"));
        assert!(matches!(check(&two), Err(ServiceError::BadRequest(_))));
    }

    #[test]
    fn debug_redacts_terms() {
        let shown = format!("{:?}", req());
        assert!(!shown.contains("rapor"));
    }
}
