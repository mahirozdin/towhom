// SPDX-License-Identifier: AGPL-3.0-only
//! The canonical [`ProviderAdapter`] over IMAP + SMTP for one account (P8.22; blueprint §7.1, §7.5, §8.1–§8.5;
//! ADR-0006; `.claude/rules/sync-send.md`).
//!
//! [`ImapAdapter`] drives one leased account with one command connection (plus one IDLE connection for
//! [`ImapAdapter::wait_for_change`]); a broken connection is dropped and opened again on the next call. The
//! credential is asked of the [`LoginSource`] for every new connection and dropped after the login (I-10).
//!
//! * **Folder map:** [`ImapAdapter::list_folders`] lists the selectable mailboxes (special use); the sync layer
//!   turns them into folders and hands the map back ([`ImapAdapter::use_folder_map`]). Keys carry the ToWhom
//!   folder id, the folder's UIDVALIDITY and the UID (plus `X-GM-MSGID` on Gmail).
//! * **Snapshot** ([`ProviderAdapter::bootstrap`]): every mapped folder is listed (`EXAMINE`, `UID FETCH` of
//!   flags, size, internal date; threading header fields read with `BODY.PEEK`), all messages are ordered newest
//!   first and served in pages. The per-folder cursors and the known UIDs are taken with the listing, so the
//!   delta cursor of the last page covers mail that arrived during the snapshot (a duplicate is harmless).
//!   The connection is given away after every command group of the listing (at most 500 messages, P20.06), so an
//!   action or a submission never waits for the whole of it; each group opens its mailbox again when needed.
//! * **User work during a listing or delta** ([`ImapAdapter::note_write`], P20.06): what this adapter changed since a
//!   folder was read is corrected in the pages not served yet: a message moved away is dropped, a flag is as written.
//! * **Delta** ([`ProviderAdapter::changes`]): QRESYNC / CONDSTORE / full compare per folder ([`ImapSession::delta`])
//!   against the known UIDs. Per-folder cursors and known UIDs live in this adapter's memory only: the opaque
//!   account cursor names this adapter instance and its generation, so a cursor of another process, of an older
//!   generation (a page the store did not commit) or a UIDVALIDITY change is `cursor_invalid`, and the sync
//!   layer takes a controlled snapshot (the worker also takes one whenever it takes the account).
//! * **Actions:** desired-state flags, move (`UID MOVE` or copy + safe delete), archive per [`archive_target`],
//!   trash; label membership is `unsupported` here. On Gmail (ADR-0031) archive moves the message's INBOX copy
//!   whatever copy the key names, and back to INBOX is a copy from `\All` (a move only from Trash and Spam).
//! * **Drafts and submission:** `APPEND` to `\Drafts`; a submission fetches the draft, gives it a `Message-ID` of
//!   its own (derived from the operation, P20.04: Gmail files no Sent copy of a mail that shares its draft's id;
//!   every other byte stays), submits it over SMTP
//!   (587 STARTTLS / 465 TLS through the SSRF guard), appends the sender's copy to Sent exactly once when the
//!   provider keeps none, and removes the draft only once a Sent copy is confirmed (appended, already there, or
//!   the provider's own copy found by Message-ID); otherwise the draft stays as the sender-side copy, until
//!   the sync finds the Sent copy and the worker calls [`ProviderAdapter::remove_draft`]. A lost
//!   final SMTP reply is `ambiguous_submission`.
//!
//! Nothing here is persisted: payloads go to the caller (I-06); errors are taxonomy kinds only.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::Future;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use domain::capability::SentCopy;
use domain::id::{FolderId, OperationId};
use domain::mail::{MessageFlags, Timestamp, normalize_message_id};
use domain::provider::{ImapKey, OpaqueId};
use egress::{EgressGuard, Resolve};
use provider_core::{
    AccountRef, Capabilities, ChangePage, CommandOutcome, DraftMessage, FetchFields,
    MessagePayload, OpaqueCursor, Progress, ProviderAction, ProviderAdapter, ProviderCommand,
    ProviderDraftRef, ProviderError, ProviderErrorKind, ProviderKey, ProviderQuery, ProviderRef,
    RemoteChange, RemoteMessage, SearchPage, SnapshotPage, SubmissionOutcome, ThreadHeaders,
};
use tokio::sync::Mutex;

use crate::delta::{
    DeltaOutcome, DeltaStrategy, FolderCursor, FolderTarget, KnownMessages, ListingItems,
};
use crate::error::ImapError;
use crate::fetch::RawSection;
use crate::mailbox::{Mailbox, MailboxName, SpecialUse};
use crate::mutate::{ArchiveTarget, DeleteOutcome, SystemFlag, archive_target};
use crate::search::SearchQuery;
use crate::sent::MessageIdScans;
use crate::session::{Credentials, ImapServer, ImapSession, OAuthBearer};
use crate::smtp::{
    Envelope, OutgoingMessage, SmtpConfig, SmtpError, SmtpServer, SmtpSession, SmtpStage,
    outgoing_message_id, with_message_id,
};
use crate::tls::TlsTrust;
use crate::uidset::UidSet;
use crate::wire::Limits;

/// How the account signs in, asked for every new connection and dropped after the login.
pub enum Login {
    /// Account or app password.
    Password(Credentials),
    /// OAuth 2.0 access token (XOAUTH2).
    XOAuth2(OAuthBearer),
}

/// The account's credential, read from the vault (or the token store) when a connection opens.
pub trait LoginSource: Send + Sync {
    /// The current credential. `unauthorized` when it is revoked or gone.
    fn login(&self) -> impl Future<Output = Result<Login, ProviderError>> + Send;
}

/// Servers and settings of one account.
#[derive(Clone, Debug)]
pub struct AdapterConfig {
    /// The IMAP server.
    pub imap: ImapServer,
    /// The submission server; `None`: submission is `unsupported`.
    pub smtp: Option<SmtpServer>,
    /// Trust roots for both.
    pub trust: TlsTrust,
    /// IMAP connection bounds (`max_response` must hold the largest message fetched whole).
    pub limits: Limits,
    /// SMTP bounds.
    pub smtp_config: SmtpConfig,
    /// Whether the provider keeps the sender's copy itself.
    pub sent_copy: SentCopy,
    /// The archive folder the preset or the user chose (see [`archive_target`]).
    pub archive: Option<MailboxName>,
    /// Messages per snapshot page.
    pub page_size: usize,
}

impl AdapterConfig {
    /// Settings for `imap` (and `smtp`) with the engineering defaults: 50 MiB responses, 500 messages per page.
    pub fn new(imap: ImapServer, smtp: Option<SmtpServer>) -> Self {
        Self {
            imap,
            smtp,
            trust: TlsTrust::default(),
            limits: Limits {
                max_response: 50 << 20,
                ..Limits::default()
            },
            smtp_config: SmtpConfig::default(),
            sent_copy: SentCopy::default(),
            archive: None,
            page_size: 500,
        }
    }
}

/// What the adapter remembers of one message (metadata only).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Known {
    flags: MessageFlags,
    size: u64,
    received_at: Timestamp,
    gm_msgid: Option<u64>,
    gm_thrid: Option<u64>,
}

/// One mapped folder.
#[derive(Clone, Debug)]
struct Folder {
    name: MailboxName,
    special: Option<SpecialUse>,
    cursor: Option<FolderCursor>,
    known: BTreeMap<NonZeroU32, Known>,
}

impl Folder {
    /// The cached flags of the message follow a write (same epoch only).
    fn note(&mut self, key: &ImapKey, write: Write) {
        if self
            .cursor
            .is_some_and(|c| c.uidvalidity != key.uidvalidity)
        {
            return;
        }
        if let Some(known) = self.known.get_mut(&key.uid) {
            write.correct(&mut known.flags);
        }
    }
}

#[derive(Debug, Default)]
struct State {
    mailboxes: Vec<Mailbox>,
    folders: BTreeMap<FolderId, Folder>,
    /// Bumped with every snapshot and committed change page; the account cursor names it.
    generation: u64,
    /// The per-folder cursors and known UIDs are valid (a snapshot ran in this instance).
    synced: bool,
    snapshot: Option<Snapshot>,
    next_snapshot: u64,
    /// While a listing or a delta reads the folders: what this adapter changed meanwhile, in order.
    writes: Option<Vec<(ImapKey, Write)>>,
    /// Where this adapter's last moves put a message, by the key the command named, oldest first. The worker
    /// stores the new key with the action's result (P20.10), except when another row holds it: then the stored key stays
    /// the old one until the next sync, and an undo may come before it (P20.09).
    moved: VecDeque<(ImapKey, ImapKey)>,
}

/// How many moves [`State::moved`] remembers. An older one is not followed: its undo fails visibly.
const MOVES_KEPT: usize = 4096;

/// A change this adapter made at the provider (P20.06).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Write {
    /// The message left its folder (moved, archived, deleted).
    Gone,
    /// `\Seen` as written.
    Seen(bool),
    /// `\Flagged` as written.
    Flagged(bool),
}

impl Write {
    fn correct(self, flags: &mut MessageFlags) {
        match self {
            Self::Gone => {}
            Self::Seen(v) => flags.seen = v,
            Self::Flagged(v) => flags.flagged = v,
        }
    }
}

/// A message's identity in its folder.
fn place(key: &ImapKey) -> (FolderId, NonZeroU32, NonZeroU32) {
    (key.folder, key.uidvalidity, key.uid)
}

fn is_at(key: &ProviderKey, at: &ImapKey) -> bool {
    matches!(key, ProviderKey::Imap(k) if place(k) == place(at))
}

#[derive(Debug)]
struct Snapshot {
    id: u64,
    messages: Vec<RemoteMessage>,
    /// Listed messages that left their folder since; left out when their page is served. They keep their place in
    /// `messages`, because a page token is an offset.
    gone: BTreeSet<(FolderId, NonZeroU32, NonZeroU32)>,
}

impl Snapshot {
    fn note(&mut self, key: &ImapKey, write: Write) {
        if write == Write::Gone {
            self.gone.insert(place(key));
        } else if let Some(m) = self.messages.iter_mut().find(|m| is_at(&m.key, key)) {
            write.correct(&mut m.flags);
        }
    }

    fn page(&self, from: usize, to: usize) -> Vec<RemoteMessage> {
        self.messages
            .get(from..to)
            .unwrap_or_default()
            .iter()
            .filter(|m| !matches!(&m.key, ProviderKey::Imap(k) if self.gone.contains(&place(k))))
            .cloned()
            .collect()
    }
}

/// One IMAP + SMTP account.
pub struct ImapAdapter<R, L> {
    account: AccountRef,
    guard: Arc<EgressGuard<R>>,
    config: AdapterConfig,
    login: L,
    instance: u64,
    session: Mutex<Option<ImapSession>>,
    idle: Mutex<Option<ImapSession>>,
    state: StdMutex<State>,
    progress: Progress,
    /// What the Message-ID lookups read so far; survives a lost connection.
    scans: MessageIdScans,
    /// The server refused the sign-in: no connection of this adapter presents the credential again (P20.13).
    refused: Mutex<bool>,
}

impl<R, L> std::fmt::Debug for ImapAdapter<R, L> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImapAdapter")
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

/// Connection-level failures: the connection is dropped and opened again on the next call.
fn broken(e: &ImapError) -> bool {
    matches!(
        e,
        ImapError::ConnectionClosed
            | ImapError::Io
            | ImapError::Timeout
            | ImapError::Protocol
            | ImapError::ResponseTooLarge
            | ImapError::TlsHandshake
    )
}

/// A process-unique instance number (time and address mixed), so a cursor of another process never matches.
fn instance_id(seed: usize) -> u64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as u64);
    let mut x = nanos ^ (seed as u64).rotate_left(29) ^ u64::from(std::process::id()) << 40;
    // splitmix64 finalizer.
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

fn cursor_text(instance: u64, generation: u64) -> OpaqueCursor {
    OpaqueCursor::new(format!("imapacct1.{instance:016x}.{generation}")).expect("short ASCII")
}

fn parse_cursor(c: &OpaqueCursor) -> Option<(u64, u64)> {
    let mut p = c.expose().split('.');
    if p.next()? != "imapacct1" {
        return None;
    }
    let instance = u64::from_str_radix(p.next()?, 16).ok()?;
    let generation = p.next()?.parse().ok()?;
    p.next().is_none().then_some((instance, generation))
}

fn page_text(instance: u64, snapshot: u64, offset: usize) -> OpaqueCursor {
    OpaqueCursor::new(format!("imapsnap1.{instance:016x}.{snapshot}.{offset}"))
        .expect("short ASCII")
}

/// A search page token: resume in `folder`, below `at`'s UID when the folder still has `at`'s UIDVALIDITY
/// (from the folder's newest match without `at`). Stateless, so any adapter instance of the account resumes it.
fn search_page_text(folder: FolderId, at: Option<(NonZeroU32, NonZeroU32)>) -> OpaqueCursor {
    let (uidvalidity, uid) = at.map_or((0, 0), |(v, u)| (v.get(), u.get()));
    OpaqueCursor::new(format!("imapsrch1.{folder}.{uidvalidity}.{uid}")).expect("short ASCII")
}

#[allow(clippy::type_complexity)]
fn parse_search_page(c: &OpaqueCursor) -> Option<(FolderId, Option<(NonZeroU32, NonZeroU32)>)> {
    let mut p = c.expose().split('.');
    if p.next()? != "imapsrch1" {
        return None;
    }
    let folder = p.next()?.parse().ok()?;
    let uidvalidity: u32 = p.next()?.parse().ok()?;
    let uid: u32 = p.next()?.parse().ok()?;
    if p.next().is_some() {
        return None;
    }
    let at = match (NonZeroU32::new(uidvalidity), NonZeroU32::new(uid)) {
        (Some(v), Some(u)) => Some((v, u)),
        (None, None) => None,
        _ => return None,
    };
    Some((folder, at))
}

fn parse_page(c: &OpaqueCursor) -> Option<(u64, u64, usize)> {
    let mut p = c.expose().split('.');
    if p.next()? != "imapsnap1" {
        return None;
    }
    let instance = u64::from_str_radix(p.next()?, 16).ok()?;
    let snapshot = p.next()?.parse().ok()?;
    let offset = p.next()?.parse().ok()?;
    p.next().is_none().then_some((instance, snapshot, offset))
}

/// The threading headers of a fetched header block (values parsed by [`mime::parse`]).
pub fn thread_headers(block: &[u8]) -> ThreadHeaders {
    let mut raw = block.to_vec();
    if !raw.ends_with(b"\r\n\r\n") {
        raw.extend_from_slice(b"\r\n");
    }
    match mime::parse(&raw, &mime::Limits::default()) {
        Ok(m) => ThreadHeaders {
            message_id: m.headers.message_id,
            in_reply_to: m.headers.in_reply_to,
            references: m.headers.references,
            subject: m.headers.subject,
        },
        Err(_) => ThreadHeaders::default(),
    }
}

/// The SMTP envelope of a draft: the first `From` address and every `To`/`Cc`/`Bcc` address.
pub fn draft_envelope(raw: &[u8]) -> Result<Envelope, ProviderError> {
    let parsed = mime::parse(raw, &mime::Limits::default())
        .map_err(|_| err(ProviderErrorKind::Permanent))?;
    let h = parsed.headers;
    let from = h
        .from
        .iter()
        .find_map(|m| m.address.clone())
        .ok_or(err(ProviderErrorKind::Permanent))?;
    let recipients: Vec<String> =
        h.to.iter()
            .chain(&h.cc)
            .chain(&h.bcc)
            .filter_map(|m| m.address.clone())
            .collect();
    Envelope::new(from, recipients).map_err(ProviderError::from)
}

/// P12.21: the kind of a failed sender check. A 5xx refusal of `MAIL FROM` or of the message itself is the provider
/// refusing this sender (`permission_denied`); the rest keeps its taxonomy kind.
fn sender_check_error(e: SmtpError) -> ProviderError {
    match e {
        SmtpError::Rejected {
            stage: SmtpStage::MailFrom | SmtpStage::EndOfData,
            code: 500..=599,
        } => err(ProviderErrorKind::PermissionDenied),
        other => ProviderError::from(other),
    }
}

/// The Gmail id of the message `key` names in `folder`, read from the server when the key does not carry it.
async fn gmail_id(
    s: &mut ImapSession,
    folder: &MailboxName,
    key: &ImapKey,
) -> Result<u64, ImapError> {
    if let Some(id) = key.gm_msgid {
        return Ok(id);
    }
    if s.examine(folder).await?.uidvalidity != key.uidvalidity {
        return Err(ImapError::UidValidityMismatch);
    }
    let ids = s.fetch_gm_msgids(&[key.uid]).await?;
    ids.get(&key.uid).copied().ok_or(ImapError::NoSuchMailbox)
}

fn remote(key: ImapKey, k: &Known, headers: ThreadHeaders) -> RemoteMessage {
    RemoteMessage {
        key: ProviderKey::Imap(key),
        thread: k.gm_thrid.and_then(|t| OpaqueId::new(t.to_string()).ok()),
        locations: vec![key.folder],
        flags: k.flags,
        received_at: k.received_at,
        size: k.size,
        headers,
    }
}

impl<R: Resolve + 'static, L: LoginSource> ImapAdapter<R, L> {
    /// An adapter for `account`. No connection is opened until the first call.
    pub fn new(
        account: AccountRef,
        guard: Arc<EgressGuard<R>>,
        config: AdapterConfig,
        login: L,
    ) -> Self {
        let instance = instance_id(&account as *const _ as usize);
        Self {
            account,
            guard,
            config,
            login,
            instance,
            session: Mutex::new(None),
            idle: Mutex::new(None),
            state: StdMutex::new(State::default()),
            progress: Progress::default(),
            scans: MessageIdScans::default(),
            refused: Mutex::new(false),
        }
    }

    /// Ticks once per IMAP command the server answered, on every connection of this adapter.
    pub fn progress(&self) -> Progress {
        self.progress.clone()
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

    fn imap_key<'a>(&self, key: &'a ProviderKey) -> Result<&'a ImapKey, ProviderError> {
        match key {
            ProviderKey::Imap(k) if k.account == self.account.account() => Ok(k),
            _ => Err(err(ProviderErrorKind::NotFound)),
        }
    }

    /// Opens and authenticates a new connection. A refused sign-in is final for this adapter: its command and IDLE
    /// connections present a refused credential once between them (ADR-0033).
    async fn open(&self) -> Result<ImapSession, ProviderError> {
        if *self.refused.lock().await {
            return Err(err(ProviderErrorKind::Unauthorized));
        }
        let mut s = ImapSession::connect(
            &self.guard,
            &self.config.imap,
            &self.config.trust,
            self.config.limits,
        )
        .await?;
        s.progress = self.progress.clone();
        s.scans = self.scans.clone();
        let mut refused = self.refused.lock().await;
        if *refused {
            return Err(err(ProviderErrorKind::Unauthorized));
        }
        let signed_in = match self.login.login().await? {
            Login::Password(c) => s.login(&c).await,
            Login::XOAuth2(b) => s.login_xoauth2(&b).await,
        };
        *refused = signed_in
            .as_ref()
            .is_err_and(|e| e.kind() == ProviderErrorKind::Unauthorized);
        signed_in?;
        drop(refused);
        Ok(s)
    }

    /// Runs `f` on the command connection (opened on demand; dropped when it broke).
    async fn with_session<T>(
        &self,
        f: impl AsyncFnOnce(&mut ImapSession) -> Result<T, ImapError>,
    ) -> Result<T, ProviderError> {
        let mut guard = self.session.lock().await;
        if guard.is_none() {
            *guard = Some(self.open().await?);
        }
        let Some(session) = guard.as_mut() else {
            return Err(err(ProviderErrorKind::Transient));
        };
        match f(session).await {
            Ok(v) => Ok(v),
            Err(e) => {
                if broken(&e) {
                    *guard = None;
                }
                Err(e.into())
            }
        }
    }

    /// The account's selectable mailboxes as folders for the sync layer: `(provider id = mailbox name, display
    /// name, special use, UIDVALIDITY)`. A name that is not valid UTF-8 is left out.
    pub async fn list_folders(
        &self,
        account: &AccountRef,
    ) -> Result<Vec<(OpaqueId, String, Option<SpecialUse>, Option<NonZeroU32>)>, ProviderError>
    {
        self.check(account)?;
        let boxes = self
            .with_session(async |s| s.list_mailboxes().await)
            .await?;
        let mut out = Vec::new();
        for m in boxes.iter().filter(|m| m.selectable()) {
            let Ok(name) = std::str::from_utf8(m.name().as_bytes()) else {
                continue;
            };
            let Ok(id) = OpaqueId::new(name) else {
                continue;
            };
            out.push((id, m.display_name(), m.special_use(), None));
        }
        self.state().mailboxes = boxes;
        Ok(out)
    }

    /// The folder map after enumeration: provider mailbox name → ToWhom folder. A changed map invalidates the
    /// in-memory delta state (the next delta is a controlled snapshot).
    pub fn use_folder_map<'a>(&self, map: impl IntoIterator<Item = (&'a str, FolderId)>) {
        let mailboxes = self.state().mailboxes.clone();
        self.set_folders(map.into_iter().map(|(name, folder)| {
            let special = mailboxes
                .iter()
                .find(|m| m.name().as_bytes() == name.as_bytes())
                .and_then(Mailbox::special_use);
            (name, folder, special)
        }));
    }

    /// The folder map while the enumeration fails (P20.06): the special uses are the stored ones, so Drafts, Sent and
    /// Trash are found although nothing was listed on this connection.
    pub fn use_stored_folders<'a>(
        &self,
        map: impl IntoIterator<Item = (&'a str, FolderId, Option<SpecialUse>)>,
    ) {
        self.set_folders(map);
    }

    fn set_folders<'a>(
        &self,
        map: impl IntoIterator<Item = (&'a str, FolderId, Option<SpecialUse>)>,
    ) {
        let mut st = self.state();
        let mut folders = BTreeMap::new();
        for (name, folder, special) in map {
            let name = MailboxName::new(name.as_bytes().to_vec());
            let previous = st.folders.get(&folder).filter(|f| f.name == name);
            folders.insert(
                folder,
                Folder {
                    special,
                    cursor: previous.and_then(|f| f.cursor),
                    known: previous.map(|f| f.known.clone()).unwrap_or_default(),
                    name,
                },
            );
        }
        let same = folders.len() == st.folders.len()
            && folders
                .iter()
                .all(|(id, f)| st.folders.get(id).is_some_and(|o| o.name == f.name));
        if !same {
            st.synced = false;
            st.generation += 1;
        }
        st.folders = folders;
    }

    /// Waits at most `max` for an IDLE change notice on INBOX (a second connection). `false` on timeout, on a
    /// server without IDLE (after waiting `max`: the caller polls) and on a failure (the connection is dropped). `Err`
    /// only for a refused sign-in, at once: waiting does not heal it.
    pub async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        let mut guard = self.idle.lock().await;
        if guard.is_none() {
            let opened = async {
                let mut s = self.open().await?;
                s.examine(&MailboxName::new(b"INBOX".to_vec())).await?;
                Ok::<_, ProviderError>(s)
            }
            .await;
            match opened {
                Ok(s) => *guard = Some(s),
                Err(e) if e.sign_in_refused() => return Err(e),
                Err(_) => {
                    drop(guard);
                    tokio::time::sleep(max).await;
                    return Ok(false);
                }
            }
        }
        let Some(s) = guard.as_mut() else {
            return Ok(false);
        };
        if !s.supports_idle() {
            drop(guard);
            tokio::time::sleep(max).await;
            return Ok(false);
        }
        match s.idle(max).await {
            Ok(crate::idle::IdleEvent::Changed) => Ok(true),
            Ok(crate::idle::IdleEvent::Timeout) => Ok(false),
            Err(_) => {
                *guard = None;
                drop(guard);
                tokio::time::sleep(max).await;
                Ok(false)
            }
        }
    }

    fn folder(&self, id: FolderId) -> Result<Folder, ProviderError> {
        self.state()
            .folders
            .get(&id)
            .cloned()
            .ok_or(err(ProviderErrorKind::NotFound))
    }

    fn special(&self, use_: SpecialUse) -> Option<(FolderId, MailboxName)> {
        self.state()
            .folders
            .iter()
            .find(|(_, f)| f.special == Some(use_))
            .map(|(id, f)| (*id, f.name.clone()))
    }

    fn folder_of_name(&self, name: &MailboxName) -> Option<FolderId> {
        self.state()
            .folders
            .iter()
            .find(|(_, f)| &f.name == name)
            .map(|(id, _)| *id)
    }

    /// Starts recording the writes of this adapter, for [`State::writes`].
    fn record_writes(&self) {
        self.state().writes = Some(Vec::new());
    }

    /// How many writes were recorded so far: the ones after it happened while or after a folder was read.
    fn writes_so_far(&self) -> usize {
        self.state().writes.as_ref().map_or(0, Vec::len)
    }

    /// Remembers a write the provider accepted, so that a page read before it does not undo it. Only the same epoch's
    /// cache entry is touched. A message that left its folder stays known: the next delta reports it
    /// as vanished.
    fn note_write(&self, key: ImapKey, write: Write) {
        let mut st = self.state();
        if let Some(writes) = st.writes.as_mut() {
            writes.push((key, write));
        }
        if let Some(snapshot) = st.snapshot.as_mut() {
            snapshot.note(&key, write);
        }
        if let Some(folder) = st.folders.get_mut(&key.folder) {
            folder.note(&key, write);
        }
    }

    /// The threading header blocks of `uids`, one command per turn on the connection.
    async fn thread_header_blocks(
        &self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &UidSet,
    ) -> Result<BTreeMap<NonZeroU32, Vec<u8>>, ProviderError> {
        let mut out = BTreeMap::new();
        for chunk in uids.fetch_chunks() {
            out.extend(
                self.with_session(async |s| {
                    s.reopen(mailbox, uidvalidity).await?;
                    s.thread_header_chunk(&chunk, uids).await
                })
                .await?,
            );
        }
        Ok(out)
    }

    /// Every message of `mailbox`, one command group per turn on the connection (P20.06).
    async fn list_folder(
        &self,
        mailbox: &MailboxName,
    ) -> Result<(FolderCursor, BTreeMap<NonZeroU32, Known>), ProviderError> {
        let (cursor, uids) = self
            .with_session(async |s| s.begin_listing(mailbox).await)
            .await?;
        let epoch = cursor.uidvalidity;
        let mut flags = BTreeMap::new();
        for chunk in uids.fetch_chunks() {
            let data = self
                .with_session(async |s| {
                    s.listing_chunk(mailbox, epoch, &chunk, ListingItems::Flags)
                        .await
                })
                .await?;
            for d in data {
                if let Some(uid) = d.uid.filter(|u| uids.contains(*u)) {
                    let f = d.flags.ok_or(ImapError::Protocol)?;
                    flags.insert(uid, (f, d.gm_msgid));
                }
            }
        }
        let mut known = BTreeMap::new();
        for chunk in UidSet::from_uids(flags.keys().copied()).fetch_chunks() {
            let data = self
                .with_session(async |s| {
                    s.listing_chunk(mailbox, epoch, &chunk, ListingItems::Metadata)
                        .await
                })
                .await?;
            for d in data {
                // Expunged between the two commands: absent here, so it is left out.
                let (Some(uid), Some(size), Some(received_at)) = (d.uid, d.size, d.received_at)
                else {
                    continue;
                };
                let Some((flags, gm_msgid)) = flags.get(&uid).copied() else {
                    continue;
                };
                known.insert(
                    uid,
                    Known {
                        flags,
                        size,
                        received_at,
                        gm_msgid: gm_msgid.or(d.gm_msgid),
                        gm_thrid: d.gm_thrid,
                    },
                );
            }
        }
        Ok((cursor, known))
    }

    /// Lists every mapped folder for a snapshot; commits the cursors and known UIDs.
    async fn take_snapshot(&self) -> Result<Snapshot, ProviderError> {
        let folders: Vec<(FolderId, Folder)> = self
            .state()
            .folders
            .iter()
            .map(|(id, f)| (*id, f.clone()))
            .collect();
        let account = self.account.account();
        // Each folder with the number of writes made before it was read.
        let mut listed: Vec<(FolderId, usize, Folder)> = Vec::new();
        let mut messages: Vec<RemoteMessage> = Vec::new();
        self.record_writes();
        for (id, folder) in folders {
            let before = self.writes_so_far();
            let (cursor, known) = match self.list_folder(&folder.name).await {
                Ok(l) => l,
                // A folder that went away since the enumeration: the next enumeration tombstones it.
                Err(e) if e.kind() == ProviderErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let uidvalidity = cursor.uidvalidity;
            // Threading headers: only for UIDs this instance has not read before in the same epoch.
            let same_epoch = folder.cursor.is_some_and(|c| c.uidvalidity == uidvalidity);
            let wanted = UidSet::from_uids(
                known
                    .keys()
                    .filter(|u| !(same_epoch && folder.known.contains_key(u)))
                    .copied(),
            );
            let blocks = self
                .thread_header_blocks(&folder.name, uidvalidity, &wanted)
                .await?;
            for (uid, k) in &known {
                let key = ImapKey {
                    account,
                    folder: id,
                    uidvalidity,
                    uid: *uid,
                    gm_msgid: k.gm_msgid,
                };
                let headers = blocks
                    .get(uid)
                    .map(|b| thread_headers(b))
                    .unwrap_or_default();
                messages.push(remote(key, k, headers));
            }
            listed.push((
                id,
                before,
                Folder {
                    cursor: Some(cursor),
                    known,
                    ..folder
                },
            ));
        }
        messages.sort_by(|a, b| {
            b.received_at
                .cmp(&a.received_at)
                .then_with(|| a.key.cmp(&b.key))
        });
        let mut st = self.state();
        st.next_snapshot += 1;
        let mut snapshot = Snapshot {
            id: st.next_snapshot,
            messages,
            gone: BTreeSet::new(),
        };
        let writes = st.writes.take().unwrap_or_default();
        for (id, before, mut folder) in listed {
            for (key, write) in writes.iter().skip(before).filter(|(k, _)| k.folder == id) {
                folder.note(key, *write);
                snapshot.note(key, *write);
            }
            if let Some(slot) = st.folders.get_mut(&id) {
                *slot = folder;
            }
        }
        st.generation += 1;
        st.synced = true;
        Ok(snapshot)
    }

    async fn do_bootstrap(
        &self,
        page: Option<OpaqueCursor>,
    ) -> Result<SnapshotPage, ProviderError> {
        let offset = match &page {
            None => {
                let snap = self.take_snapshot().await?;
                self.state().snapshot = Some(snap);
                0
            }
            Some(token) => {
                let (instance, id, offset) = parse_page(token).ok_or_else(invalid)?;
                let st = self.state();
                if instance != self.instance || st.snapshot.as_ref().is_none_or(|s| s.id != id) {
                    return Err(invalid());
                }
                offset
            }
        };
        let mut st = self.state();
        let generation = st.generation;
        let snap = st.snapshot.as_ref().ok_or_else(invalid)?;
        let end = offset
            .saturating_add(self.config.page_size.max(1))
            .min(snap.messages.len());
        let messages = snap.page(offset, end);
        let id = snap.id;
        if end < snap.messages.len() {
            Ok(SnapshotPage {
                messages,
                next_page: Some(page_text(self.instance, id, end)),
                delta_cursor: None,
            })
        } else {
            st.snapshot = None;
            Ok(SnapshotPage {
                messages,
                next_page: None,
                delta_cursor: Some(cursor_text(self.instance, generation)),
            })
        }
    }

    async fn do_changes(&self, cursor: OpaqueCursor) -> Result<ChangePage, ProviderError> {
        let (instance, generation) = parse_cursor(&cursor).ok_or_else(invalid)?;
        let folders: Vec<(FolderId, Folder)> = {
            let st = self.state();
            if instance != self.instance || generation != st.generation || !st.synced {
                return Err(invalid());
            }
            st.folders.iter().map(|(id, f)| (*id, f.clone())).collect()
        };
        let account = self.account.account();
        let mut changes = Vec::new();
        let mut updated: Vec<(FolderId, usize, Folder)> = Vec::new();
        self.record_writes();
        for (id, folder) in folders {
            let before = self.writes_so_far();
            let target = FolderTarget {
                account,
                folder: id,
                mailbox: folder.name.clone(),
            };
            let known: KnownMessages = folder
                .known
                .iter()
                .map(|(uid, k)| {
                    (
                        *uid,
                        crate::delta::KnownMessage {
                            flags: k.flags,
                            gm_msgid: k.gm_msgid,
                        },
                    )
                })
                .collect();
            let cursor = folder.cursor;
            let outcome = self
                .with_session(async |s| {
                    s.delta(&target, cursor.as_ref(), &known, DeltaStrategy::Auto)
                        .await
                })
                .await;
            let delta = match outcome {
                Ok(DeltaOutcome::Delta(d)) => d,
                // UIDVALIDITY changed or the folder is gone: a controlled snapshot (and a new enumeration).
                Ok(DeltaOutcome::UidValidityChanged { .. }) => {
                    self.state().synced = false;
                    return Err(invalid());
                }
                Err(e) if e.kind() == ProviderErrorKind::NotFound => {
                    self.state().synced = false;
                    return Err(invalid());
                }
                Err(e) => return Err(e),
            };
            let mut next = folder.known.clone();
            let uidvalidity = delta.cursor.uidvalidity;
            let new_uids = UidSet::from_uids(
                delta
                    .changes
                    .iter()
                    .filter(|c| c.new.is_some())
                    .map(|c| c.key.uid),
            );
            let blocks = self
                .thread_header_blocks(&target.mailbox, uidvalidity, &new_uids)
                .await?;
            for c in &delta.changes {
                let k = match (c.new, next.get(&c.key.uid)) {
                    (Some(n), _) => Known {
                        flags: c.flags,
                        size: n.size,
                        received_at: n.received_at,
                        gm_msgid: c.key.gm_msgid,
                        gm_thrid: n.gm_thrid,
                    },
                    (None, Some(old)) => Known {
                        flags: c.flags,
                        ..*old
                    },
                    // A change of a message this instance does not know: take a snapshot.
                    (None, None) => {
                        self.state().synced = false;
                        return Err(invalid());
                    }
                };
                next.insert(c.key.uid, k);
                let headers = blocks
                    .get(&c.key.uid)
                    .map(|b| thread_headers(b))
                    .unwrap_or_default();
                changes.push(RemoteChange::Upsert(remote(c.key, &k, headers)));
            }
            for v in &delta.vanished {
                next.remove(&v.uid);
                changes.push(RemoteChange::Vanished(ProviderKey::Imap(*v)));
            }
            updated.push((
                id,
                before,
                Folder {
                    cursor: Some(delta.cursor),
                    known: next,
                    ..folder
                },
            ));
        }
        let mut st = self.state();
        if st.generation != generation {
            return Err(invalid());
        }
        let writes = st.writes.take().unwrap_or_default();
        for (id, before, mut folder) in updated {
            for (key, write) in writes.iter().skip(before).filter(|(k, _)| k.folder == id) {
                folder.note(key, *write);
                changes.retain_mut(|c| match c {
                    RemoteChange::Upsert(m) if is_at(&m.key, key) => {
                        write.correct(&mut m.flags);
                        *write != Write::Gone
                    }
                    _ => true,
                });
            }
            if let Some(slot) = st.folders.get_mut(&id) {
                *slot = folder;
            }
        }
        st.generation += 1;
        Ok(ChangePage {
            changes,
            cursor: cursor_text(self.instance, st.generation),
            more: false,
        })
    }

    async fn do_fetch(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> Result<MessagePayload, ProviderError> {
        self.check(message.account())?;
        let key = *self.imap_key(message.key())?;
        let folder = self.folder(key.folder)?;
        let section = match fields {
            FetchFields::Headers => RawSection::Header,
            FetchFields::Full => RawSection::Full,
        };
        let found = self
            .with_session(async |s| {
                s.fetch_raw(&folder.name, key.uidvalidity, key.uid, section)
                    .await
            })
            .await?;
        let (flags, raw) = found.ok_or(err(ProviderErrorKind::NotFound))?;
        Ok(MessagePayload::new(message.key().clone(), flags, raw))
    }

    /// The envelope headers of `messages` (P20.08b): grouped by folder and epoch, one turn on the connection per group,
    /// so user work gets in between.
    async fn do_fetch_headers(
        &self,
        messages: &[ProviderRef],
    ) -> Result<Vec<Option<MessagePayload>>, ProviderError> {
        let mut groups: BTreeMap<(FolderId, NonZeroU32), Vec<(usize, NonZeroU32)>> =
            BTreeMap::new();
        for (i, message) in messages.iter().enumerate() {
            self.check(message.account())?;
            if let Ok(key) = self.imap_key(message.key()) {
                let group = groups.entry((key.folder, key.uidvalidity)).or_default();
                group.push((i, key.uid));
            }
        }
        let mut out: Vec<Option<MessagePayload>> = messages.iter().map(|_| None).collect();
        for ((folder, uidvalidity), wanted) in groups {
            let Ok(folder) = self.folder(folder) else {
                continue;
            };
            let uids: Vec<NonZeroU32> = wanted.iter().map(|(_, uid)| *uid).collect();
            let found = self
                .with_session(async |s| {
                    s.fetch_envelope_headers(&folder.name, uidvalidity, &uids)
                        .await
                })
                .await?;
            for (i, uid) in wanted {
                out[i] = found.get(&uid).map(|(flags, raw)| {
                    MessagePayload::new(messages[i].key().clone(), *flags, raw.clone())
                });
            }
        }
        Ok(out)
    }

    /// Server search, INBOX first, then the other folders in folder order, each newest UID first. A page that
    /// fills before every match was returned carries a `next_page` naming the folder and the UID it stopped
    /// at, so no match is dropped while the page claims to be the last (P8.30).
    async fn do_search(&self, query: ProviderQuery) -> Result<SearchPage, ProviderError> {
        let mut folders: Vec<(FolderId, MailboxName)> = {
            let st = self.state();
            let mut v: Vec<(FolderId, &Folder)> = st
                .folders
                .iter()
                .filter(|(id, _)| query.folder.is_none_or(|f| f == **id))
                .map(|(id, f)| (*id, f))
                .collect();
            // INBOX first, then the rest in folder order.
            v.sort_by_key(|(_, f)| !f.name.is_inbox());
            v.into_iter().map(|(id, f)| (id, f.name.clone())).collect()
        };
        if query.folder.is_some() && folders.is_empty() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        let resume = match &query.page {
            None => None,
            Some(token) => {
                let (folder, at) = parse_search_page(token).ok_or_else(invalid)?;
                let i = folders
                    .iter()
                    .position(|(id, _)| *id == folder)
                    .ok_or_else(invalid)?;
                folders.drain(..i);
                at
            }
        };
        let limit = usize::try_from(query.limit.max(1)).unwrap_or(usize::MAX);
        let account = self.account.account();
        let text = SearchQuery::Text(query.text.clone());
        let mut hits = Vec::new();
        let mut next_page = None;
        for (n, (id, name)) in folders.into_iter().enumerate() {
            if hits.len() >= limit {
                next_page = Some(search_page_text(id, None));
                break;
            }
            // The page token's position applies to its own folder only, and only in the same epoch: after a
            // UIDVALIDITY change the folder is searched again from the top.
            let at = if n == 0 { resume } else { None };
            let want = limit - hits.len();
            // Gmail keys carry `X-GM-MSGID`: taken from this instance's sync state when it knows the message,
            // else read from the server, so a hit's key equals the one sync stored even in a process that never
            // synced the account (the API's adapter has only the folder map) — the service looks hits up by
            // exact key and would drop one without it.
            let (epoch, cached): (Option<NonZeroU32>, BTreeMap<NonZeroU32, u64>) = self
                .state()
                .folders
                .get(&id)
                .map(|f| {
                    let known = f
                        .known
                        .iter()
                        .filter_map(|(uid, k)| k.gm_msgid.map(|g| (*uid, g)))
                        .collect();
                    (f.cursor.map(|c| c.uidvalidity), known)
                })
                .unwrap_or_default();
            let (found, gm) = self
                .with_session(async |s| {
                    let state = s.examine(&name).await?;
                    let below = at
                        .filter(|(uidvalidity, _)| *uidvalidity == state.uidvalidity)
                        .map(|(_, uid)| uid);
                    let found = s.search_below(&text, want, below).await?;
                    // The cache belongs to the epoch sync saw; after a UIDVALIDITY change nothing in it holds.
                    let fresh = epoch == Some(found.uidvalidity);
                    let mut gm: BTreeMap<NonZeroU32, u64> = BTreeMap::new();
                    let mut missing = Vec::new();
                    for uid in &found.uids {
                        match cached.get(uid).filter(|_| fresh) {
                            Some(g) => {
                                gm.insert(*uid, *g);
                            }
                            None => missing.push(*uid),
                        }
                    }
                    gm.extend(s.fetch_gm_msgids(&missing).await?);
                    Ok((found, gm))
                })
                .await?;
            for uid in found.uids.iter().rev() {
                hits.push(ProviderKey::Imap(ImapKey {
                    account,
                    folder: id,
                    uidvalidity: found.uidvalidity,
                    uid: *uid,
                    gm_msgid: gm.get(uid).copied(),
                }));
            }
            if found.truncated()
                && let Some(lowest) = found.uids.first()
            {
                next_page = Some(search_page_text(id, Some((found.uidvalidity, *lowest))));
                break;
            }
        }
        Ok(SearchPage { hits, next_page })
    }

    /// The key the message has now, when this adapter moved it since the caller read `key`.
    fn followed(&self, key: ImapKey) -> ImapKey {
        self.state()
            .moved
            .iter()
            .find(|(from, _)| place(from) == place(&key))
            .map_or(key, |(_, to)| *to)
    }

    fn remember_move(&self, from: ImapKey, to: ImapKey) {
        let mut st = self.state();
        st.moved.retain(|(k, _)| place(k) != place(&from));
        if st.moved.len() >= MOVES_KEPT {
            st.moved.pop_front();
        }
        st.moved.push_back((from, to));
    }

    async fn do_apply(&self, command: &ProviderCommand) -> Result<CommandOutcome, ProviderError> {
        if !command.target.is_consistent() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        self.check(command.target.account())?;
        let named = *self.imap_key(command.target.key())?;
        let outcome = self.apply_at(self.followed(named), command.action).await?;
        if let Some(ProviderKey::Imap(to)) = outcome.new_key {
            self.remember_move(named, to);
        }
        Ok(outcome)
    }

    async fn apply_at(
        &self,
        key: ImapKey,
        action: ProviderAction,
    ) -> Result<CommandOutcome, ProviderError> {
        let folder = self.folder(key.folder)?;
        // The desired state is always written: what the last sync read may be older than another client's change, and the
        // user's work runs before the delta (P20 review r1). A repeated store changes nothing.
        let set_flag = |flag: SystemFlag, value: bool| {
            let name = folder.name.clone();
            async move {
                self.with_session(async |s| {
                    let state = s.select(&name).await?;
                    if state.uidvalidity != key.uidvalidity {
                        return Err(ImapError::UidValidityMismatch);
                    }
                    s.set_flag(key.uidvalidity, &[key.uid], flag, value).await
                })
                .await
            }
        };
        let moved = |dest: MailboxName| {
            let name = folder.name.clone();
            async move {
                if dest == name {
                    // Already there only when it really is: a message that left since is never reported as moved.
                    let there = self
                        .with_session(async |s| {
                            if s.examine(&name).await?.uidvalidity != key.uidvalidity {
                                return Err(ImapError::UidValidityMismatch);
                            }
                            s.has_message(key.uid).await
                        })
                        .await?;
                    if !there {
                        return Err(err(ProviderErrorKind::NotFound));
                    }
                    return Ok(CommandOutcome {
                        applied: false,
                        new_key: None,
                    });
                }
                let outcome = self
                    .with_session(async |s| {
                        s.select(&name).await?;
                        s.move_messages(key.uidvalidity, &[key.uid], &dest).await
                    })
                    .await?;
                self.note_write(key, Write::Gone);
                Ok(self.moved_key(key, &dest, &outcome))
            }
        };
        match action {
            ProviderAction::SetSeen(v) => {
                set_flag(SystemFlag::Seen, v).await?;
                self.note_write(key, Write::Seen(v));
                Ok(CommandOutcome {
                    applied: true,
                    new_key: None,
                })
            }
            ProviderAction::SetFlagged(v) => {
                set_flag(SystemFlag::Flagged, v).await?;
                self.note_write(key, Write::Flagged(v));
                Ok(CommandOutcome {
                    applied: true,
                    new_key: None,
                })
            }
            ProviderAction::Move { to } => {
                let dest = self.folder(to)?.name;
                // In Trash and Spam the message has no other copy: it leaves them.
                let labelled =
                    !matches!(folder.special, Some(SpecialUse::Trash | SpecialUse::Junk));
                if dest.is_inbox() && !folder.name.is_inbox() && labelled {
                    self.back_to_inbox(key, &folder.name, &dest).await
                } else {
                    moved(dest).await
                }
            }
            ProviderAction::Trash => {
                let (_, trash) = self
                    .special(SpecialUse::Trash)
                    .ok_or(err(ProviderErrorKind::Unsupported))?;
                moved(trash).await
            }
            ProviderAction::Archive => self.archive(key, &folder.name).await,
            ProviderAction::SetLabel { .. } => Err(err(ProviderErrorKind::Unsupported)),
        }
    }

    /// Where the last sync saw the copy of the message `id` in the folder `name`. It may have left since.
    fn known_copy(&self, name: &MailboxName, id: u64) -> Option<(NonZeroU32, NonZeroU32)> {
        let st = self.state();
        let folder = st.folders.values().find(|f| &f.name == name)?;
        let uid = folder
            .known
            .iter()
            .rev()
            .find(|(_, k)| k.gm_msgid == Some(id))
            .map(|(uid, _)| *uid)?;
        Some((folder.cursor?.uidvalidity, uid))
    }

    /// Archive in one turn on the connection, so it keeps its place before a waiting listing (P20.06). On Gmail
    /// (ADR-0031) the INBOX copy moves, whatever copy `key` names, and a message without one is already archived. The
    /// new key is given only when `key` is the copy that moved.
    async fn archive(
        &self,
        key: ImapKey,
        named: &MailboxName,
    ) -> Result<CommandOutcome, ProviderError> {
        let inbox = MailboxName::new("INBOX");
        let inbox_id = self.folder_of_name(&inbox);
        let chosen = self.config.archive.as_ref();
        let (dest, moved) = self
            .with_session(async |s| {
                let boxes = s.list_mailboxes().await?;
                let target = archive_target(s.capabilities(), &boxes, chosen);
                let dest = match &target {
                    ArchiveTarget::Unavailable => return Err(ImapError::Unsupported),
                    ArchiveTarget::Folder(d) | ArchiveTarget::AllMail(d) => d.clone(),
                };
                if !s.capabilities().gmail() {
                    s.select(named).await?;
                    let moved = s.archive(key.uidvalidity, &[key.uid], &target).await?;
                    return Ok((dest, moved.map(|m| (key, m))));
                }
                if dest.is_inbox() {
                    return Ok((dest, None));
                }
                let folder = inbox_id.ok_or(ImapError::NoSuchMailbox)?;
                let id = gmail_id(s, named, &key).await?;
                let first = if named.is_inbox() {
                    Some((key.uidvalidity, key.uid))
                } else {
                    self.known_copy(&inbox, id)
                };
                let uidvalidity = s.select(&inbox).await?.uidvalidity;
                let copy = |uid| ImapKey {
                    folder,
                    uidvalidity,
                    uid,
                    gm_msgid: Some(id),
                    ..key
                };
                let mut tried = None;
                if let Some((_, uid)) = first.filter(|(e, _)| *e == uidvalidity) {
                    if let Some(m) = s.archive(uidvalidity, &[uid], &target).await?
                        && !m.mapping.is_empty()
                    {
                        return Ok((dest, Some((copy(uid), m))));
                    }
                    tried = Some(uid);
                }
                // `OK` without `COPYUID` is also the answer for a UID that is gone: INBOX itself is asked.
                match s.find_gmail_message(id).await? {
                    None => Ok((dest, None)),
                    // Still there: never reported as done.
                    Some(uid) if tried == Some(uid) => Err(ImapError::CommandRefused),
                    Some(uid) => {
                        let moved = s.archive(uidvalidity, &[uid], &target).await?;
                        Ok((dest, moved.map(|m| (copy(uid), m))))
                    }
                }
            })
            .await?;
        // A copy named in INBOX is not there any more, whether this call moved it or found it gone.
        if named.is_inbox() && dest != *named {
            self.note_write(key, Write::Gone);
        }
        let Some((copy, outcome)) = moved else {
            return Ok(CommandOutcome {
                applied: false,
                new_key: None,
            });
        };
        self.note_write(copy, Write::Gone);
        let moved = self.moved_key(copy, &dest, &outcome);
        Ok(CommandOutcome {
            new_key: moved.new_key.filter(|_| copy.folder == key.folder),
            ..moved
        })
    }

    /// A message that is not in Trash or Spam goes back to INBOX: a move, but on Gmail (ADR-0031) a copy from
    /// `\All`, so it keeps its All Mail copy and its other labels, and `key` stays valid. With `\All` hidden from
    /// IMAP the copy `key` names is the source.
    async fn back_to_inbox(
        &self,
        key: ImapKey,
        named: &MailboxName,
        inbox: &MailboxName,
    ) -> Result<CommandOutcome, ProviderError> {
        let source = self
            .special(SpecialUse::All)
            .map_or_else(|| named.clone(), |(_, name)| name);
        let moved = self
            .with_session(async |s| {
                if !s.capabilities().gmail() {
                    s.select(named).await?;
                    let moved = s.move_messages(key.uidvalidity, &[key.uid], inbox).await?;
                    return Ok(Some(moved));
                }
                let id = gmail_id(s, named, &key).await?;
                let first = if source == *named {
                    Some((key.uidvalidity, key.uid))
                } else {
                    self.known_copy(&source, id)
                };
                let epoch = s.select(&source).await?.uidvalidity;
                let mut tried = None;
                if let Some((_, uid)) = first.filter(|(e, _)| *e == epoch) {
                    if !s.copy(epoch, &[uid], inbox).await?.mapping.is_empty() {
                        return Ok(None);
                    }
                    tried = Some(uid);
                }
                // `OK` without `COPYUID` is also the answer for a UID that is gone.
                let uid = s
                    .find_gmail_message(id)
                    .await?
                    .ok_or(ImapError::NoSuchMailbox)?;
                if tried != Some(uid) {
                    s.copy(epoch, &[uid], inbox).await?;
                }
                Ok(None)
            })
            .await?;
        Ok(match moved {
            Some(outcome) => {
                self.note_write(key, Write::Gone);
                self.moved_key(key, inbox, &outcome)
            }
            None => CommandOutcome {
                applied: true,
                new_key: None,
            },
        })
    }

    fn moved_key(
        &self,
        key: ImapKey,
        dest: &MailboxName,
        outcome: &crate::mutate::MoveOutcome,
    ) -> CommandOutcome {
        let new_key = match (
            self.folder_of_name(dest),
            outcome.dest_uidvalidity,
            outcome.mapping.iter().find(|(src, _)| *src == key.uid),
        ) {
            (Some(folder), Some(uidvalidity), Some((_, uid))) => Some(ProviderKey::Imap(ImapKey {
                folder,
                uidvalidity,
                uid: *uid,
                ..key
            })),
            _ => None,
        };
        CommandOutcome {
            applied: true,
            new_key,
        }
    }

    async fn do_save_draft(
        &self,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> Result<ProviderKey, ProviderError> {
        let (folder, drafts) = self
            .special(SpecialUse::Drafts)
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let replaces = match replaces {
            None => None,
            Some(k) => {
                let k = self.imap_key(k)?;
                (k.folder == folder).then_some((k.uidvalidity, k.uid))
            }
        };
        let raw = draft.raw().to_vec();
        let message_id = mime::message_id(&raw);
        let (uidvalidity, uid) = self
            .with_session(async |s| {
                let saved = s.save_draft(&drafts, &raw, replaces).await?;
                if let Some(pair) = saved.appended {
                    return Ok(pair);
                }
                // No UIDPLUS: the newest copy with the draft's Message-ID.
                let id = message_id.as_deref().ok_or(ImapError::Unsupported)?;
                let state = s.examine(&drafts).await?;
                let uids = s.find_by_message_id(&drafts, id, None).await?;
                let uid = uids.into_iter().max().ok_or(ImapError::CommandRefused)?;
                Ok((state.uidvalidity, uid))
            })
            .await?;
        Ok(ProviderKey::Imap(ImapKey {
            account: self.account.account(),
            folder,
            uidvalidity,
            uid,
            gm_msgid: None,
        }))
    }

    async fn do_submit(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> Result<SubmissionOutcome, ProviderError> {
        if !draft.is_consistent() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        self.check(draft.account())?;
        let smtp = self
            .config
            .smtp
            .clone()
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let key = *self.imap_key(draft.key())?;
        let folder = self.folder(key.folder)?;
        let sent = self.special(SpecialUse::Sent);
        let client_appends = self.config.sent_copy == SentCopy::ClientAppends;
        let (fetched, sent_from) = self
            .with_session(async |s| {
                // What goes out is the draft as it is now, never one an open mailbox still shows after it was removed.
                s.selected = None;
                let fetched = s
                    .fetch_raw(&folder.name, key.uidvalidity, key.uid, RawSection::Full)
                    .await?;
                // A provider that keeps the copy itself files it at or after Sent's current UIDNEXT; taken
                // before the submission so the confirmation below reads only the new messages (best effort:
                // without it the whole of Sent is read).
                let mut sent_from = None;
                if !client_appends
                    && fetched.is_some()
                    && let Some((_, sent)) = &sent
                    && let Ok(state) = s.examine(sent).await
                {
                    sent_from = state.uidnext.and_then(NonZeroU32::new);
                }
                Ok((fetched, sent_from))
            })
            .await?;
        let (_, raw) = fetched.ok_or(err(ProviderErrorKind::NotFound))?;
        let envelope = draft_envelope(&raw)?;
        // P20.04 (ADR-0031): the mail carries an id of its own, on the wire and in its Sent copy.
        let head = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map_or(raw.as_slice(), |i| &raw[..i + 4]);
        let draft_id = mime::message_id(head).ok_or(err(ProviderErrorKind::Permanent))?;
        let outgoing_id = outgoing_message_id(operation, head, &draft_id)?;
        let raw = with_message_id(&raw, &outgoing_id)?;
        let message = OutgoingMessage::prepare(&raw).map_err(ProviderError::from)?;
        let mut smtp_session = SmtpSession::connect(
            &self.guard,
            &smtp,
            &self.config.trust,
            self.config.smtp_config.clone(),
        )
        .await?;
        match self.login.login().await? {
            Login::Password(c) => smtp_session.login(&c).await?,
            Login::XOAuth2(b) => smtp_session.login_xoauth2(&b).await?,
        }
        let submitted = smtp_session.submit(&envelope, &message).await?;
        smtp_session.quit().await;
        // After a definite accept: the sender's copy (exactly once) and the draft's removal, best effort — the
        // submission itself stands either way. The draft goes only once a Sent copy is confirmed (appended or
        // already there; for a provider that keeps it, found by Message-ID): without one — no mapped Sent, a
        // refused append, a provider copy not (yet) visible — the draft is the only sender-side copy and stays.
        let removed = self
            .with_session(async |s| {
                let Some((_, sent)) = &sent else {
                    return Ok(false);
                };
                let confirmed = if client_appends {
                    s.append_sent_copy(sent, &raw, &submitted.message_id, None)
                        .await?;
                    true
                } else {
                    !s.find_by_message_id(sent, &submitted.message_id, sent_from)
                        .await?
                        .is_empty()
                };
                if !confirmed {
                    return Ok(false);
                }
                let state = s.select(&folder.name).await?;
                if state.uidvalidity != key.uidvalidity {
                    return Ok(false);
                }
                let done = s.delete_permanently(key.uidvalidity, &[key.uid]).await?;
                Ok(done == DeleteOutcome::Expunged)
            })
            .await;
        if removed == Ok(true) {
            self.note_write(key, Write::Gone);
        }
        Ok(SubmissionOutcome::Accepted)
    }

    /// P20.04: removes the draft of a send whose Sent copy the sync found. Only the mapped Drafts folder, only the
    /// key's UIDVALIDITY, and only while the message at that UID carries the draft's own `message_id`.
    async fn do_remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> Result<(), ProviderError> {
        if !draft.is_consistent() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        let key = *self.imap_key(draft.key())?;
        let Some((_, drafts)) = self
            .special(SpecialUse::Drafts)
            .filter(|(id, _)| *id == key.folder)
        else {
            return Ok(());
        };
        let removed = self
            .with_session(async |s| {
                let found = s
                    .fetch_raw(&drafts, key.uidvalidity, key.uid, RawSection::Header)
                    .await?;
                let own = found.and_then(|(_, head)| mime::message_id(&head));
                if own
                    .is_none_or(|id| normalize_message_id(&id) != normalize_message_id(message_id))
                {
                    return Ok(false);
                }
                let state = s.select(&drafts).await?;
                if state.uidvalidity != key.uidvalidity {
                    return Ok(false);
                }
                let done = s.delete_permanently(key.uidvalidity, &[key.uid]).await?;
                Ok(done == DeleteOutcome::Expunged)
            })
            .await?;
        if removed {
            self.note_write(key, Write::Gone);
        }
        Ok(())
    }

    /// P12.21 (ADR-0027): submits a declared alias's one-time test message through the account's submission server
    /// (envelope sender = its `From`, recipients = its `To`/`Cc`). Nothing is appended to Sent or kept. A refusal of
    /// the sender — `MAIL FROM` or the final reply after the data with a 5xx — is `permission_denied`; every other
    /// failure keeps its taxonomy kind (a lost final reply is `ambiguous_submission`).
    async fn do_submit_sender_check(&self, message: &DraftMessage) -> Result<(), ProviderError> {
        let smtp = self
            .config
            .smtp
            .clone()
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let raw = message.raw();
        let envelope = draft_envelope(raw)?;
        let outgoing = OutgoingMessage::prepare(raw).map_err(ProviderError::from)?;
        let mut smtp_session = SmtpSession::connect(
            &self.guard,
            &smtp,
            &self.config.trust,
            self.config.smtp_config.clone(),
        )
        .await?;
        match self.login.login().await? {
            Login::Password(c) => smtp_session.login(&c).await?,
            Login::XOAuth2(b) => smtp_session.login_xoauth2(&b).await?,
        }
        let submitted = smtp_session.submit(&envelope, &outgoing).await;
        smtp_session.quit().await;
        submitted.map(|_| ()).map_err(sender_check_error)
    }

    async fn do_find(
        &self,
        folder: FolderId,
        message_id: &str,
    ) -> Result<Vec<ProviderKey>, ProviderError> {
        let f = self.folder(folder)?;
        let account = self.account.account();
        let (uidvalidity, uids) = self
            .with_session(async |s| {
                let state = s.examine(&f.name).await?;
                let uids = s.find_by_message_id(&f.name, message_id, None).await?;
                Ok((state.uidvalidity, uids))
            })
            .await?;
        Ok(uids
            .into_iter()
            .map(|uid| {
                ProviderKey::Imap(ImapKey {
                    account,
                    folder,
                    uidvalidity,
                    uid,
                    gm_msgid: f.known.get(&uid).and_then(|k| k.gm_msgid),
                })
            })
            .collect())
    }

    async fn do_capabilities(&self) -> Result<Capabilities, ProviderError> {
        let sent_copy = self.config.sent_copy;
        let mut caps = self
            .with_session(async |s| {
                let boxes = s.list_mailboxes().await?;
                Ok(s.domain_capabilities(Some(&boxes)))
            })
            .await?;
        caps.sent_copy = sent_copy;
        Ok(caps)
    }

    /// Message UIDs this instance knows in `folder` (tests and diagnostics).
    pub fn known_uids(&self, folder: FolderId) -> BTreeSet<NonZeroU32> {
        self.state()
            .folders
            .get(&folder)
            .map(|f| f.known.keys().copied().collect())
            .unwrap_or_default()
    }
}

impl<R: Resolve + 'static, L: LoginSource> ProviderAdapter for ImapAdapter<R, L> {
    async fn capabilities(&self, account: &AccountRef) -> provider_core::Result<Capabilities> {
        self.check(account)?;
        self.do_capabilities().await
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

    async fn fetch_headers(
        &self,
        messages: &[ProviderRef],
    ) -> provider_core::Result<Vec<Option<MessagePayload>>> {
        self.do_fetch_headers(messages).await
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
        key: OperationId,
    ) -> provider_core::Result<SubmissionOutcome> {
        self.do_submit(draft, key).await
    }

    async fn outgoing_message_id(
        &self,
        account: &AccountRef,
        operation: OperationId,
        draft_headers: &[u8],
        draft_id: &str,
    ) -> provider_core::Result<String> {
        self.check(account)?;
        Ok(outgoing_message_id(operation, draft_headers, draft_id)?)
    }

    async fn remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> provider_core::Result<()> {
        self.check(draft.account())?;
        self.do_remove_draft(draft, message_id).await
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

    async fn submit_sender_check(
        &self,
        account: &AccountRef,
        message: &DraftMessage,
    ) -> provider_core::Result<()> {
        self.check(account)?;
        self.do_submit_sender_check(message).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_cursors_round_trip_and_refuse_anything_else() {
        let c = cursor_text(0xdead_beef, 7);
        assert_eq!(parse_cursor(&c), Some((0xdead_beef, 7)));
        let p = page_text(1, 2, 3);
        assert_eq!(parse_page(&p), Some((1, 2, 3)));
        for bad in [
            "imapacct1.zz.1",
            "imapacct1.1",
            "imap1.1.2.3",
            "imapacct1.1.2.3",
        ] {
            assert_eq!(
                parse_cursor(&OpaqueCursor::new(bad).unwrap()),
                None,
                "{bad}"
            );
        }
        assert_eq!(parse_page(&c), None);
        assert_eq!(parse_cursor(&p), None);
    }

    #[test]
    fn two_instances_never_share_an_instance_id() {
        assert_ne!(instance_id(1), instance_id(2));
    }

    #[test]
    fn thread_headers_come_from_the_fetched_header_block() {
        let h = thread_headers(
            b"Message-ID: <a@x.test>\r\nIn-Reply-To: <b@x.test>\r\nReferences: <c@x.test>\r\n <b@x.test>\r\nSubject: =?UTF-8?Q?=C3=87ay?=\r\n\r\n",
        );
        assert_eq!(h.message_id.as_deref(), Some("a@x.test"));
        assert_eq!(h.in_reply_to, vec!["b@x.test".to_owned()]);
        assert_eq!(
            h.references,
            vec!["c@x.test".to_owned(), "b@x.test".to_owned()]
        );
        assert_eq!(h.subject.as_deref(), Some("Çay"));
        assert!(thread_headers(b"").is_empty());
    }

    #[test]
    fn a_draft_envelope_takes_from_and_every_recipient_including_bcc() {
        let raw = b"From: Ana <ana@x.test>\r\nTo: b@x.test, C <c@x.test>\r\nCc: d@x.test\r\nBcc: e@x.test\r\nMessage-ID: <m@x.test>\r\n\r\nhi\r\n";
        assert!(draft_envelope(raw).is_ok());
        let no_rcpt = b"From: ana@x.test\r\nMessage-ID: <m@x.test>\r\n\r\nhi\r\n";
        assert!(draft_envelope(no_rcpt).is_err());
        let no_from = b"To: b@x.test\r\nMessage-ID: <m@x.test>\r\n\r\nhi\r\n";
        assert_eq!(
            draft_envelope(no_from).unwrap_err().kind(),
            ProviderErrorKind::Permanent
        );
    }
}
