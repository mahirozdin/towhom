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
//! * **A folder that refuses to open** (P20.12) is unreadable, not empty, while the server still lists it: the page names
//!   it, what is known of it stays, and the next run reads it (after a snapshot as a whole). The other folders go on. The
//!   run fails as `transient` when that folder is Gmail's `\All` or no folder could be read.
//! * **Actions:** desired-state flags, move (`UID MOVE` or copy + safe delete), archive per [`archive_target`],
//!   trash; label membership is `unsupported` here. On Gmail (ADR-0031) archive moves the message's INBOX copy
//!   whatever copy the key names, and back to INBOX is a copy from `\All` (a move only from Trash and Spam).
//! * **Drafts and submission:** `APPEND` to `\Drafts`; a submission fetches the draft, gives it a `Message-ID` of
//!   its own (derived from the operation, P20.04: Gmail files no Sent copy of a mail that shares its draft's id;
//!   every other byte stays), submits it over SMTP
//!   (587 STARTTLS / 465 TLS through the SSRF guard), appends the sender's copy to Sent exactly once when the
//!   provider keeps none, and removes the draft only once a Sent copy is confirmed (appended, already there, or
//!   the provider's own copy found by Message-ID); otherwise the draft stays as the sender-side copy, until
//!   the sync finds the Sent copy and the worker calls [`ProviderAdapter::remove_draft`]. A copy that could not be
//!   appended then is appended later by [`ProviderAdapter::file_sent_copy`] (P20.20). A lost final SMTP reply is `ambiguous_submission`.
//!
//! Nothing here is persisted: payloads go to the caller (I-06); errors are taxonomy kinds only.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::Future;
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use domain::capability::SentCopy;
use domain::id::{FolderId, OperationId};
use domain::log;
use domain::mail::{MessageFlags, normalize_message_id};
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
use crate::gmail::{
    GmailCopy, INBOX_RANK, Known, KnownCopies, copies, draft_out_of_sight, holds_alone, label,
    outdated, rank, read_turn,
};
use crate::idle::IdleEvent;
use crate::mailbox::{Mailbox, MailboxName, SpecialUse};
use crate::mutate::{ArchiveTarget, DeleteOutcome, MoveOutcome, SystemFlag, archive_target};
use crate::search::SearchQuery;
use crate::sent::MessageIdScans;
use crate::session::{Credentials, ImapServer, ImapSession, OAuthBearer};
use crate::smtp::{
    Envelope, OutgoingMessage, SmtpConfig, SmtpError, SmtpServer, SmtpSession, SmtpStage,
    outgoing_message_id, with_message_id,
};
use crate::tls::TlsTrust;
use crate::uidset::UidSet;
use crate::unfinished::UnfinishedMoves;
use crate::wire::Limits;

/// How the account signs in, asked for every new connection and dropped after the login.
pub enum Login {
    /// Account or app password.
    Password(Credentials),
    /// OAuth 2.0 access token (XOAUTH2).
    XOAuth2(OAuthBearer),
}

/// One mailbox as [`ImapAdapter::list_folders`] gives it to the sync layer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListedMailbox {
    /// The mailbox name as the server spells it.
    pub id: OpaqueId,
    /// Display name.
    pub name: String,
    /// The names from the root to this mailbox ([`Mailbox::path`]).
    pub path: Option<Vec<String>>,
    /// Special use, when the server marks one.
    pub special_use: Option<SpecialUse>,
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
    /// The process's interrupted moves: the next adapter of the account finishes what this one could not.
    pub unfinished: UnfinishedMoves,
    /// Messages per snapshot page.
    pub page_size: usize,
    /// Length of one round of [`ImapAdapter::wait_for_change`] while the account is watched closely.
    pub short_round: Duration,
    /// How long the account goes without short rounds after the server throttled it.
    pub calm: Duration,
    /// How long the waiting connection may take to answer before it counts as lost.
    pub answer_within: Duration,
    /// How soon [`ImapAdapter::wait_for_change`] ends after it lost its connection.
    pub after_loss: Duration,
}

/// One round of the wait for new mail while the app is open (P21.17): some servers push a new message late but tell it
/// at once when asked. [TARGET]
pub const SHORT_ROUND: Duration = Duration::from_secs(5);
/// No short rounds for this long after a throttling answer. [TARGET]
pub const CALM_AFTER_THROTTLE: Duration = Duration::from_secs(300);
/// A waiting connection that does not answer `DONE` or `NOOP` for this long is lost (P23.06). [TARGET]
pub const ANSWER_WITHIN: Duration = Duration::from_secs(10);
/// A wait that lost its connection ends after this long, so that the next sync says whether the server is away (P23.06). [TARGET]
pub const AFTER_LOSS: Duration = Duration::from_secs(1);
/// Only one loss in this time ends a wait early: a server that drops every IDLE is not asked more often than others. [TARGET]
const LOSS_EVERY: Duration = Duration::from_secs(60);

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
            unfinished: UnfinishedMoves::default(),
            page_size: 500,
            short_round: SHORT_ROUND,
            calm: CALM_AFTER_THROTTLE,
            answer_within: ANSWER_WITHIN,
            after_loss: AFTER_LOSS,
        }
    }
}

/// One mapped folder.
#[derive(Clone, Debug)]
pub(crate) struct Folder {
    pub(crate) name: MailboxName,
    pub(crate) special: Option<SpecialUse>,
    pub(crate) cursor: Option<FolderCursor>,
    pub(crate) known: KnownCopies,
    /// The last snapshot could not read this folder (P20.12), so the store may lack what `known` holds: the next run
    /// that reads it reports every message, or asks for a snapshot when this instance never read the folder.
    pub(crate) behind: bool,
    /// Copies in `known` that this adapter took away after the folder was read. They count as there no more when the
    /// folder then refuses to open (P20.12).
    pub(crate) left: BTreeSet<NonZeroU32>,
}

impl Folder {
    /// Whether `key` names a message of this folder (`id`) in its epoch.
    fn names(&self, id: FolderId, key: &ImapKey) -> bool {
        key.folder == id && self.cursor.is_none_or(|c| c.uidvalidity == key.uidvalidity)
    }

    /// The cached flags follow a write: of the message `key` names, when this is its folder (`id`) and epoch, and on
    /// Gmail of its copy here (all copies share their flags).
    fn note(&mut self, id: FolderId, key: &ImapKey, write: Write) {
        let named = self.names(id, key).then_some(key.uid);
        let Some(uid) = key.gm_msgid.and_then(|gm| self.known.uid_of(gm)).or(named) else {
            return;
        };
        if let Some(known) = self.known.get_mut(uid) {
            write.correct(&mut known.flags);
        }
    }

    /// The copy in this folder (`id`) that `write` to `key` took away, when the folder was read before it.
    fn lost(&self, id: FolderId, key: &ImapKey, write: Write) -> Option<NonZeroU32> {
        let named = self.names(id, key).then_some(key.uid);
        match write {
            Write::Gone => named,
            Write::GoneBut(to) if to != Some(id) => {
                key.gm_msgid.and_then(|gm| self.known.uid_of(gm)).or(named)
            }
            _ => None,
        }
    }
}

#[derive(Debug, Default)]
struct State {
    /// The last list, and the one before it: a mailbox missing from one of them keeps its special use (P20.12).
    mailboxes: Vec<Mailbox>,
    mailboxes_before: Vec<Mailbox>,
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

/// How many matches a search reads of a folder that may hold the canonical copy of a Gmail hit. Beyond it a hit can carry
/// the key of another copy: the service finds no row for that key and says that the result is not complete.
const CANONICAL_LOOKUP: usize = 500;

/// A change this adapter made at the provider (P20.06).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Write {
    /// The message left its folder (moved, archived, deleted).
    Gone,
    /// The message left every folder except this one: on Gmail a move to Trash or Spam and a removed draft take the
    /// other copies along.
    GoneBut(Option<FolderId>),
    /// `\Seen` as written.
    Seen(bool),
    /// `\Flagged` as written.
    Flagged(bool),
}

impl Write {
    fn correct(self, flags: &mut MessageFlags) {
        match self {
            Self::Gone | Self::GoneBut(_) => {}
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
    /// Folders that refused to open for it.
    unreadable: Vec<FolderId>,
    /// Listed messages that left their folder since; left out when their page is served. They keep their place in
    /// `messages`, because a page token is an offset.
    gone: BTreeSet<(FolderId, NonZeroU32, NonZeroU32)>,
}

impl Snapshot {
    fn note(&mut self, key: &ImapKey, write: Write) {
        let same = |m: &RemoteMessage| match &m.key {
            ProviderKey::Imap(k) => {
                place(k) == place(key) || (k.gm_msgid.is_some() && k.gm_msgid == key.gm_msgid)
            }
            ProviderKey::Jmap(_) => false,
        };
        let Some(m) = self.messages.iter_mut().find(|m| same(m)) else {
            return;
        };
        let ProviderKey::Imap(served) = &m.key else {
            return;
        };
        match write {
            Write::Gone if place(served) != place(key) => m.locations.retain(|f| *f != key.folder),
            Write::Gone | Write::GoneBut(_) => {
                self.gone.insert(place(served));
            }
            _ => write.correct(&mut m.flags),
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
    /// Somebody has the app open: [`Self::wait_for_change`] waits in short rounds.
    closely: tokio::sync::watch::Sender<bool>,
    /// The server throttled this account: no short rounds before this time.
    calm_until: StdMutex<Option<Instant>>,
    /// When a lost connection last ended a wait early.
    lost_at: StdMutex<Option<Instant>>,
    /// A short round found a change: the next delta serves INBOX on a page of its own first.
    inbox_first: AtomicBool,
    /// Counts the calls of [`Self::end_wait`].
    ended_waits: tokio::sync::watch::Sender<u64>,
    /// The task whose command is on the command connection now.
    commanding: StdMutex<Option<tokio::task::Id>>,
}

/// Clears [`ImapAdapter::commanding`] when the command ended or was given up.
struct Commanding<'a>(&'a StdMutex<Option<tokio::task::Id>>);

impl Drop for Commanding<'_> {
    fn drop(&mut self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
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
pub(crate) fn broken(e: &ImapError) -> bool {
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

/// `call`, or [`ImapError::Timeout`] after `limit`: the connection is then given up, so nothing of the cut call is read later.
async fn answered<T>(
    limit: Duration,
    call: impl Future<Output = Result<T, ImapError>>,
) -> Result<T, ImapError> {
    tokio::time::timeout(limit, call)
        .await
        .unwrap_or(Err(ImapError::Timeout))
}

/// Tells a server that refuses to open one mailbox (the inner error) from a failure of the connection or the account.
fn opened<T>(r: Result<T, ImapError>) -> Result<Result<T, ImapError>, ImapError> {
    match r {
        Err(e @ (ImapError::MailboxUnavailable | ImapError::PermissionDenied)) => Ok(Err(e)),
        r => r.map(Ok),
    }
}

/// The folders one run could not open (P20.12).
#[derive(Default)]
struct Refused {
    folders: BTreeSet<FolderId>,
    first: Option<ImapError>,
    /// The mailboxes as the server lists them now, asked at the first refusal.
    listed: Option<Vec<Mailbox>>,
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

/// The mail that goes out for the draft `raw` under `operation`, and its `Message-ID` (P20.04, ADR-0031): it carries an
/// id of its own, on the wire and in its Sent copy; every other byte stays.
fn mail_of_draft(raw: &[u8], operation: OperationId) -> Result<(Vec<u8>, String), ProviderError> {
    let head = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map_or(raw, |i| &raw[..i + 4]);
    let draft_id = mime::message_id(head).ok_or(err(ProviderErrorKind::Permanent))?;
    let id = outgoing_message_id(operation, head, &draft_id)?;
    Ok((with_message_id(raw, &id)?, id))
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

/// The one message that `copies` (the canonical one first) are; `None` without a copy.
fn merged(copies: &[GmailCopy], headers: ThreadHeaders) -> Option<RemoteMessage> {
    let first = copies.first()?;
    let locations: BTreeSet<FolderId> = copies.iter().map(|c| c.key.folder).collect();
    Some(RemoteMessage {
        locations: locations.into_iter().collect(),
        ..remote(first.key, &first.known, headers)
    })
}

/// Moves (`copy`: copies) the Gmail message `id` from `source` to `dest`: at `first` (epoch and UID) when that still
/// names it, else where the server finds it. Returns the epoch, the UID it had and the answer; `None`: it is not in
/// `source`, nothing was sent for it.
async fn transfer_gmail(
    s: &mut ImapSession,
    source: &MailboxName,
    first: Option<(NonZeroU32, NonZeroU32)>,
    id: u64,
    dest: &MailboxName,
    copy: bool,
) -> Result<Option<(NonZeroU32, NonZeroU32, MoveOutcome)>, ImapError> {
    let epoch = s.select(source).await?.uidvalidity;
    let mut tried = None;
    if let Some((_, uid)) = first.filter(|(e, _)| *e == epoch) {
        let done = if copy {
            s.copy(epoch, &[uid], dest).await?
        } else {
            s.move_messages(epoch, &[uid], dest).await?
        };
        if !done.mapping.is_empty() {
            return Ok(Some((epoch, uid, done)));
        }
        tried = Some((uid, done));
    }
    // `OK` without `COPYUID` is also the answer for a UID that is gone: the folder itself is asked.
    let Some(uid) = s.find_gmail_message(id).await? else {
        return Ok(None);
    };
    match tried {
        Some((at, done)) if at == uid && copy => Ok(Some((epoch, uid, done))),
        // Still there: never reported as done.
        Some((at, _)) if at == uid => Err(ImapError::CommandRefused),
        _ if copy => Ok(Some((epoch, uid, s.copy(epoch, &[uid], dest).await?))),
        _ => Ok(Some((
            epoch,
            uid,
            s.move_messages(epoch, &[uid], dest).await?,
        ))),
    }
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
            closely: tokio::sync::watch::Sender::new(false),
            calm_until: StdMutex::new(None),
            lost_at: StdMutex::new(None),
            inbox_first: AtomicBool::new(false),
            ended_waits: tokio::sync::watch::Sender::new(0),
            commanding: StdMutex::new(None),
        }
    }

    /// Ticks once per IMAP command the server answered, on every connection of this adapter.
    pub fn progress(&self) -> Progress {
        self.progress.clone()
    }

    /// Whether somebody has the app open (P21.17): [`Self::wait_for_change`] then asks the server every
    /// [`AdapterConfig::short_round`] instead of only listening. A running wait follows at once.
    pub fn watch_closely(&self, on: bool) {
        self.closely
            .send_if_modified(|held| std::mem::replace(held, on) != on);
    }

    /// Ends a running [`Self::wait_for_change`] soon and in order (`Ok(false)`), so that its connection stays usable
    /// (P22.45). Without a running wait it does nothing.
    pub fn end_wait(&self) {
        self.ended_waits.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// Whether the calling task has a command on the command connection (or opens that connection): given up now, it
    /// would take the connection with it (P22.45).
    pub fn commanding(&self) -> bool {
        let held = *self.commanding.lock().unwrap_or_else(|e| e.into_inner());
        held.is_some() && held == tokio::task::try_id()
    }

    /// Until when the server's last throttling answer keeps this account from short rounds.
    pub fn throttled_until(&self) -> Option<Instant> {
        *self.calm_until.lock().unwrap_or_else(|e| e.into_inner())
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
        s.unfinished = self.config.unfinished.of(self.account.account());
        let mut refused = self.refused.lock().await;
        if *refused {
            return Err(err(ProviderErrorKind::Unauthorized));
        }
        let signed_in = match self.login.login().await? {
            Login::Password(c) => s.login(&c).await,
            Login::XOAuth2(b) => s.login_xoauth2(&b).await,
        };
        if let Err(e) = &signed_in {
            self.note_throttled(e);
        }
        *refused = signed_in
            .as_ref()
            .is_err_and(|e| e.kind() == ProviderErrorKind::Unauthorized);
        signed_in?;
        drop(refused);
        Ok(s)
    }

    /// Runs `f` on the command connection (opened on demand; dropped when it broke). While `f` runs the connection is not in
    /// its place: a caller that gives up halfway (the client of the request went away) drops it together with the rest of the
    /// answer, which the next command would take for its own (P20.36).
    async fn with_session<T>(
        &self,
        f: impl AsyncFnOnce(&mut ImapSession) -> Result<T, ImapError>,
    ) -> Result<T, ProviderError> {
        let mut guard = self.session.lock().await;
        *self.commanding.lock().unwrap_or_else(|e| e.into_inner()) = tokio::task::try_id();
        let _commanding = Commanding(&self.commanding);
        let mut session = match guard.take() {
            Some(session) => session,
            None => Box::pin(self.open()).await?,
        };
        let done = Box::pin(f(&mut session)).await;
        if !done.as_ref().is_err_and(broken) {
            *guard = Some(session);
        }
        done.map_err(|e| {
            self.note_throttled(&e);
            e.into()
        })
    }

    /// Whether the command connection still answers (P20.31), asked with a `NOOP`; opened when there is none.
    pub async fn check_connection(&self) -> Result<(), ProviderError> {
        self.with_session(async |s| s.ping().await).await
    }

    /// The account's selectable mailboxes as folders for the sync layer. A name that is not valid UTF-8 is left out.
    pub async fn list_folders(
        &self,
        account: &AccountRef,
    ) -> Result<Vec<ListedMailbox>, ProviderError> {
        self.check(account)?;
        let boxes = self.mailboxes().await?;
        let mut out = Vec::new();
        for m in boxes.iter().filter(|m| m.selectable()) {
            let Ok(name) = std::str::from_utf8(m.name().as_bytes()) else {
                continue;
            };
            let Ok(id) = OpaqueId::new(name) else {
                continue;
            };
            out.push(ListedMailbox {
                id,
                name: m.display_name(),
                path: m.path(),
                special_use: m.special_use(),
            });
        }
        let mut st = self.state();
        st.mailboxes_before = std::mem::replace(&mut st.mailboxes, boxes);
        drop(st);
        Ok(out)
    }

    /// What the server lists. An answer without INBOX, whose name is reserved (RFC 3501 §5.1), is not the whole list
    /// (P20.12): a temporary error.
    async fn mailboxes(&self) -> Result<Vec<Mailbox>, ProviderError> {
        let boxes = self
            .with_session(async |s| s.list_mailboxes().await)
            .await?;
        if boxes.iter().any(|m| m.name().is_inbox()) {
            Ok(boxes)
        } else {
            Err(err(ProviderErrorKind::Transient))
        }
    }

    /// The server refused to open `folder` (P20.12): `true` and noted when it still lists the folder, `false` when the
    /// folder is gone. `Err` when the folder is Gmail's `\All`: without it every key would change (ADR-0031), so the run
    /// is tried again as a whole.
    async fn refused(
        &self,
        run: &mut Refused,
        (id, folder): (FolderId, &Folder),
        gmail: bool,
        e: ImapError,
    ) -> Result<bool, ProviderError> {
        if gmail && folder.special == Some(SpecialUse::All) {
            return Err(err(ProviderErrorKind::Transient));
        }
        let listed = match &mut run.listed {
            Some(l) => l,
            none => none.insert(self.mailboxes().await?),
        };
        let there = listed
            .iter()
            .any(|m| m.selectable() && *m.name() == folder.name);
        if there {
            run.folders.insert(id);
            run.first.get_or_insert(e);
        }
        Ok(there)
    }

    /// The folder map after enumeration: provider mailbox name → ToWhom folder. A changed map invalidates the
    /// in-memory delta state (the next delta is a controlled snapshot).
    pub fn use_folder_map<'a>(&self, map: impl IntoIterator<Item = (&'a str, FolderId)>) {
        let mailboxes: Vec<Mailbox> = {
            let st = self.state();
            let both = st.mailboxes.iter().chain(&st.mailboxes_before);
            both.cloned().collect()
        };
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
                    behind: previous.is_some_and(|f| f.behind),
                    left: previous.map(|f| f.left.clone()).unwrap_or_default(),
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

    /// Waits at most `max` for a change notice on INBOX (a second connection). Opening that connection is a notice
    /// itself: the server does not repeat what changed between the last delta and the open. `false` on timeout, on a
    /// server without IDLE (after waiting `max`: the caller polls) and on a failure (the connection is dropped). `Err`
    /// only for a refused sign-in, at once: waiting does not heal it.
    ///
    /// Usually one IDLE. While the account is watched ([`Self::watch_closely`], P21.17) the wait is cut into rounds of
    /// [`AdapterConfig::short_round`], an IDLE and then one `NOOP`, because a server may push new mail much later than
    /// it tells it. A throttling answer keeps the connection and ends the rounds for [`AdapterConfig::calm`].
    ///
    /// [`Self::end_wait`] ends any of this early.
    pub async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        let deadline = tokio::time::Instant::now() + max;
        let before = *self.ended_waits.borrow();
        let is_over = || *self.ended_waits.borrow() != before;
        // The sender lives in `self`, so this only ends with a call.
        let over = async || {
            let _ = self
                .ended_waits
                .subscribe()
                .wait_for(|n| *n != before)
                .await;
        };
        let rest = async |until| {
            tokio::select! {
                () = tokio::time::sleep_until(until) => {}
                () = over() => {}
            }
        };
        let mut guard = self.idle.lock().await;
        if guard.is_none() {
            let opened = async {
                let mut s = self.open().await?;
                s.examine(&MailboxName::new(b"INBOX".to_vec()))
                    .await
                    .inspect_err(|e| self.note_throttled(e))?;
                Ok::<_, ProviderError>(s)
            }
            .await;
            match opened {
                Ok(s) => {
                    let idles = s.supports_idle();
                    *guard = Some(s);
                    if idles {
                        return Ok(true);
                    }
                }
                Err(e) if e.sign_in_refused() => return Err(e),
                Err(_) => {
                    drop(guard);
                    rest(deadline).await;
                    return Ok(false);
                }
            }
        }
        let Some(s) = guard.as_mut() else {
            return Ok(false);
        };
        if !s.supports_idle() {
            drop(guard);
            rest(deadline).await;
            return Ok(false);
        }
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            let short = self.short_rounds();
            let waited = if short {
                self.short_round(s, left, over()).await
            } else {
                let cut = async {
                    tokio::select! {
                        () = self.short_rounds_begin() => {}
                        () = over() => {}
                    }
                };
                let idle = Box::pin(s.idle_until(left, cut));
                answered(left + self.config.answer_within, idle).await
            };
            match waited {
                Ok(IdleEvent::Changed) => {
                    if short {
                        self.inbox_first.store(true, Ordering::SeqCst);
                    }
                    return Ok(true);
                }
                Ok(IdleEvent::Timeout) => {
                    // A long IDLE that the server ended by itself is over; one cut for a watcher goes on in rounds.
                    let on = short || self.short_rounds();
                    if !on || is_over() || tokio::time::Instant::now() >= deadline {
                        return Ok(false);
                    }
                }
                Err(e) => {
                    self.note_throttled(&e);
                    if e != ImapError::Throttled {
                        *guard = None;
                    } else if short && !is_over() {
                        continue;
                    }
                    drop(guard);
                    let until = if broken(&e) {
                        self.after_loss(&e, deadline)
                    } else {
                        deadline
                    };
                    rest(until).await;
                    return Ok(false);
                }
            }
        }
    }

    /// When a wait ends whose connection was lost (`e`): soon, because the caller then syncs and learns whether the server
    /// is away (P23.06), but at `deadline` when another loss ended a wait early in the last [`LOSS_EVERY`]. A silent
    /// server left the command connection as dead: the next call opens a new one instead of waiting on the old one.
    fn after_loss(&self, e: &ImapError, deadline: tokio::time::Instant) -> tokio::time::Instant {
        if *e == ImapError::Timeout
            && let Ok(mut session) = self.session.try_lock()
        {
            *session = None;
        }
        let mut lost_at = self.lost_at.lock().unwrap_or_else(|e| e.into_inner());
        if lost_at.is_some_and(|t| t.elapsed() < LOSS_EVERY) {
            return deadline;
        }
        *lost_at = Some(Instant::now());
        deadline.min(tokio::time::Instant::now() + self.config.after_loss)
    }

    /// One round of a closely watched wait, at most `left` long and only until `over`. The last one needs no `NOOP`: the
    /// caller polls next.
    async fn short_round(
        &self,
        s: &mut ImapSession,
        left: Duration,
        over: impl Future<Output = ()>,
    ) -> Result<IdleEvent, ImapError> {
        let round = self.config.short_round.min(left);
        let end = tokio::time::Instant::now() + round;
        let within = self.config.answer_within;
        let mut over = std::pin::pin!(over);
        let mut stopped = false;
        let stop = async {
            over.as_mut().await;
            stopped = true;
        };
        let event = answered(round + within, Box::pin(s.idle_until(round, stop))).await?;
        if event == IdleEvent::Changed || stopped {
            return Ok(event);
        }
        // Also when the server ended the IDLE early: never more than one question per round.
        tokio::select! {
            () = tokio::time::sleep_until(end) => {}
            () = over => return Ok(IdleEvent::Timeout),
        }
        if round == left {
            return Ok(IdleEvent::Timeout);
        }
        answered(within, Box::pin(s.noop())).await
    }

    fn short_rounds(&self) -> bool {
        *self.closely.borrow() && self.throttled_until().is_none_or(|t| t <= Instant::now())
    }

    /// Resolves when short rounds are due: the account is watched and the server has had its rest.
    async fn short_rounds_begin(&self) {
        if let Some(until) = self.throttled_until() {
            tokio::time::sleep_until(until.into()).await;
        }
        // The sender lives in `self`, so this only ends with a watcher.
        let _ = self.closely.subscribe().wait_for(|on| *on).await;
    }

    /// The server asked for patience: no short rounds for [`AdapterConfig::calm`].
    fn note_throttled(&self, e: &ImapError) {
        if *e == ImapError::Throttled {
            log::emit(&log::Event::new(log::Level::Warn, "provider.throttled"));
            *self.calm_until.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(Instant::now() + self.config.calm);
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

    /// Whether the account's server is Gmail.
    async fn gmail(&self) -> Result<bool, ProviderError> {
        self.with_session(async |s| Ok(s.capabilities().gmail()))
            .await
    }

    /// Remembers a write the provider accepted, so that a page read before it does not undo it. Only the same epoch's
    /// cache entry is touched. A message that left its folder stays known: the next delta reports it
    /// as vanished.
    fn note_write(&self, mut key: ImapKey, write: Write) {
        let mut st = self.state();
        if key.gm_msgid.is_none() {
            // The key of a saved draft does not carry the id.
            key.gm_msgid = st
                .folders
                .get(&key.folder)
                .filter(|f| f.cursor.is_some_and(|c| c.uidvalidity == key.uidvalidity))
                .and_then(|f| f.known.get(key.uid)?.gm_msgid);
        }
        if let Some(writes) = st.writes.as_mut() {
            writes.push((key, write));
        }
        if let Some(snapshot) = st.snapshot.as_mut() {
            snapshot.note(&key, write);
        }
        for (id, folder) in &mut st.folders {
            folder.note(*id, &key, write);
            if let Some(uid) = folder.lost(*id, &key, write) {
                folder.left.insert(uid);
            }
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

    /// Every message of `mailbox`, one command group per turn on the connection (P20.06). The inner error: see [`opened`].
    async fn list_folder(
        &self,
        mailbox: &MailboxName,
    ) -> Result<Result<(FolderCursor, KnownCopies), ImapError>, ProviderError> {
        let (cursor, uids) = match self
            .with_session(async |s| opened(s.begin_listing(mailbox).await))
            .await?
        {
            Ok(begun) => begun,
            Err(e) => return Ok(Err(e)),
        };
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
        let mut known = KnownCopies::default();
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
        Ok(Ok((cursor, known)))
    }

    /// The mapped folders in the order one run reads them (on Gmail see [`read_turn`]).
    fn folders_to_read(&self, gmail: bool) -> Vec<(FolderId, Folder)> {
        let mut folders: Vec<(FolderId, Folder)> = self
            .state()
            .folders
            .iter()
            .map(|(id, f)| (*id, f.clone()))
            .collect();
        if gmail {
            folders.sort_by_key(|(_, f)| read_turn(f));
        }
        folders
    }

    /// The threading headers of Gmail messages, read once per message from the copy `keys` name.
    async fn gmail_headers(
        &self,
        keys: &[ImapKey],
    ) -> Result<BTreeMap<u64, ThreadHeaders>, ProviderError> {
        let mut by_folder: BTreeMap<(FolderId, NonZeroU32), BTreeMap<NonZeroU32, u64>> =
            BTreeMap::new();
        for key in keys {
            if let Some(gm) = key.gm_msgid {
                by_folder
                    .entry((key.folder, key.uidvalidity))
                    .or_default()
                    .insert(key.uid, gm);
            }
        }
        let mut out = BTreeMap::new();
        for ((folder, uidvalidity), wanted) in by_folder {
            let name = self.folder(folder)?.name;
            let uids = UidSet::from_uids(wanted.keys().copied());
            let blocks = self.thread_header_blocks(&name, uidvalidity, &uids).await?;
            out.extend(
                blocks
                    .iter()
                    .filter_map(|(uid, b)| Some((*wanted.get(uid)?, thread_headers(b)))),
            );
        }
        Ok(out)
    }

    /// Lists every mapped folder for a snapshot; commits the cursors and known UIDs.
    async fn take_snapshot(&self) -> Result<Snapshot, ProviderError> {
        let gmail = self.gmail().await?;
        let account = self.account.account();
        // What was known before, and each folder read with the number of writes made before that.
        let mut old: BTreeMap<FolderId, Folder> = BTreeMap::new();
        let mut before: BTreeMap<FolderId, usize> = BTreeMap::new();
        let mut listed: BTreeMap<FolderId, Folder> = BTreeMap::new();
        let mut messages: Vec<RemoteMessage> = Vec::new();
        let mut refused = Refused::default();
        self.record_writes();
        for (id, folder) in self.folders_to_read(gmail) {
            let writes = self.writes_so_far();
            let (cursor, known) = match self.list_folder(&folder.name).await {
                Ok(Ok(l)) => l,
                Ok(Err(e)) => {
                    if self.refused(&mut refused, (id, &folder), gmail, e).await? {
                        // What was known stays, or a deletion would be missed; the epoch stays with it.
                        let unread = Folder {
                            cursor: folder.cursor.map(|c| FolderCursor {
                                highest_modseq: None,
                                uidnext: None,
                                ..c
                            }),
                            behind: true,
                            ..folder.clone()
                        };
                        // Its state was copied before the first write of this run.
                        before.insert(id, 0);
                        listed.insert(id, unread);
                        old.insert(id, folder);
                    }
                    continue;
                }
                // Without All Mail every key would change (ADR-0031): the run is tried again as a whole.
                Err(e)
                    if e.kind() == ProviderErrorKind::NotFound
                        && gmail
                        && folder.special == Some(SpecialUse::All) =>
                {
                    return Err(err(ProviderErrorKind::Transient));
                }
                // A folder that went away since the enumeration: the next enumeration tombstones it.
                Err(e) if e.kind() == ProviderErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let uidvalidity = cursor.uidvalidity;
            // Threading headers: only for UIDs this instance has not read before in the same epoch. Those of a Gmail
            // message are read once, below.
            let same_epoch = folder.cursor.is_some_and(|c| c.uidvalidity == uidvalidity);
            let own: Vec<(NonZeroU32, Known)> = known
                .iter()
                .filter(|(_, k)| k.gm_msgid.is_none())
                .map(|(uid, k)| (uid, *k))
                .collect();
            let wanted = UidSet::from_uids(
                own.iter()
                    .map(|(uid, _)| *uid)
                    .filter(|u| !(same_epoch && folder.known.get(*u).is_some())),
            );
            let blocks = self
                .thread_header_blocks(&folder.name, uidvalidity, &wanted)
                .await?;
            for (uid, k) in &own {
                let key = ImapKey {
                    account,
                    folder: id,
                    uidvalidity,
                    uid: *uid,
                    gm_msgid: None,
                };
                let headers = blocks
                    .get(uid)
                    .map(|b| thread_headers(b))
                    .unwrap_or_default();
                messages.push(remote(key, k, headers));
            }
            before.insert(id, writes);
            listed.insert(
                id,
                Folder {
                    cursor: Some(cursor),
                    known,
                    behind: false,
                    left: BTreeSet::new(),
                    ..folder.clone()
                },
            );
            old.insert(id, folder);
        }
        if let Some(e) = refused.first
            && refused.folders.len() == listed.len()
        {
            return Err(e.into());
        }
        // A message remembered only from a folder that could not be read is not reported: its row stays as it is.
        let ids: BTreeSet<u64> = listed
            .iter()
            .filter(|(id, _)| !refused.folders.contains(id))
            .flat_map(|(_, f)| f.known.gmail_ids())
            .collect();
        let none = BTreeSet::new();
        let unread: Vec<ImapKey> = ids
            .iter()
            .filter_map(|id| {
                let key = copies(account, &listed, &none, *id).first()?.key;
                let was = copies(account, &old, &none, *id);
                (was.first().map(|c| c.key) != Some(key)).then_some(key)
            })
            .collect();
        let mut headers = self.gmail_headers(&unread).await?;

        let mut st = self.state();
        st.next_snapshot += 1;
        let mut snapshot = Snapshot {
            id: st.next_snapshot,
            messages,
            unreadable: refused.folders.iter().copied().collect(),
            gone: BTreeSet::new(),
        };
        let writes = st.writes.take().unwrap_or_default();
        let mut gone = BTreeSet::new();
        for (id, folder) in &mut listed {
            for (key, write) in writes.iter().skip(before[id]) {
                folder.left.extend(folder.lost(*id, key, *write));
                folder.note(*id, key, *write);
                if key.folder == *id {
                    snapshot.note(key, *write);
                }
            }
            gone.extend(folder.left.iter().map(|uid| (*id, *uid)));
        }
        // The Gmail messages come after the writes: a copy that left meanwhile is no location any more.
        for id in &ids {
            gone.extend(outdated(&listed, &refused.folders, *id));
            let found = copies(account, &listed, &gone, *id);
            if !draft_out_of_sight(&listed, &refused.folders, &found) {
                let headers = headers.remove(id).unwrap_or_default();
                snapshot.messages.extend(merged(&found, headers));
            }
        }
        snapshot.messages.sort_by(|a, b| {
            b.received_at
                .cmp(&a.received_at)
                .then_with(|| a.key.cmp(&b.key))
        });
        for (id, folder) in listed {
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
                let snap = Box::pin(self.take_snapshot()).await?;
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
        let unreadable = snap.unreadable.clone();
        if end < snap.messages.len() {
            Ok(SnapshotPage {
                messages,
                next_page: Some(page_text(self.instance, id, end)),
                delta_cursor: None,
                unreadable,
            })
        } else {
            st.snapshot = None;
            Ok(SnapshotPage {
                messages,
                next_page: None,
                delta_cursor: Some(cursor_text(self.instance, generation)),
                unreadable,
            })
        }
    }

    /// One delta page over every mapped folder. After a short round found something (P21.17) an extra page comes first
    /// (`more`): INBOX alone, so new mail is stored before the other folders are read. On Gmail it also reads the folders
    /// that can name a message's canonical key (All Mail, Drafts, Trash, Spam), and the full page that follows reads all
    /// again, so no page gives a message the key of a mere label.
    async fn do_changes(&self, cursor: OpaqueCursor) -> Result<ChangePage, ProviderError> {
        let (instance, generation) = parse_cursor(&cursor).ok_or_else(invalid)?;
        let current =
            |st: &State| instance == self.instance && generation == st.generation && st.synced;
        if !current(&self.state()) {
            return Err(invalid());
        }
        let gmail = self.gmail().await?;
        let account = self.account.account();
        let mut changes = Vec::new();
        // The Gmail messages with a change in any folder: reported once each, after every folder was read.
        let mut touched: BTreeSet<u64> = BTreeSet::new();
        let mut old: BTreeMap<FolderId, Folder> = BTreeMap::new();
        let mut before: BTreeMap<FolderId, usize> = BTreeMap::new();
        let mut updated: BTreeMap<FolderId, Folder> = BTreeMap::new();
        let mut refused = Refused::default();
        self.record_writes();
        let folders = self.folders_to_read(gmail);
        let quick = self.inbox_first.load(Ordering::SeqCst)
            && folders.iter().any(|(_, f)| f.name.is_inbox());
        for (id, folder) in folders {
            if quick && !folder.name.is_inbox() && !(gmail && rank(&folder) < INBOX_RANK) {
                // Left for the next page: its cursor and what is known of it stay.
                before.insert(id, 0);
                updated.insert(id, folder.clone());
                old.insert(id, folder);
                continue;
            }
            let writes = self.writes_so_far();
            let target = FolderTarget {
                account,
                folder: id,
                mailbox: folder.name.clone(),
            };
            // Of a folder that the last snapshot could not read, every message is reported.
            let known: KnownMessages = folder
                .known
                .iter()
                .filter(|_| !folder.behind)
                .map(|(uid, k)| {
                    (
                        uid,
                        crate::delta::KnownMessage {
                            flags: k.flags,
                            gm_msgid: k.gm_msgid,
                        },
                    )
                })
                .collect();
            let cursor = folder.cursor;
            // The store kept its rows and locations here when the snapshot could not read the folder, and this instance
            // never read it: only a snapshot takes back those that left meanwhile.
            let unknown = folder.behind && cursor.is_none();
            let outcome = self
                .with_session(async |s| {
                    if unknown {
                        return Ok(opened(s.examine(&target.mailbox).await)?.map(|_| None));
                    }
                    let delta = s.delta(&target, cursor.as_ref(), &known, DeltaStrategy::Auto);
                    Ok(opened(delta.await)?.map(Some))
                })
                .await;
            let mut delta = match outcome {
                Ok(Ok(Some(DeltaOutcome::Delta(d)))) => d,
                Ok(Err(e)) => {
                    if !self.refused(&mut refused, (id, &folder), gmail, e).await? {
                        self.state().synced = false;
                        return Err(invalid());
                    }
                    // Skipped: its cursor and what is known of it stay for the next run.
                    before.insert(id, 0);
                    updated.insert(id, folder.clone());
                    old.insert(id, folder);
                    continue;
                }
                // Readable again (see above), UIDVALIDITY changed or the folder is gone: a controlled snapshot (and a new
                // enumeration).
                Ok(Ok(None | Some(DeltaOutcome::UidValidityChanged { .. }))) => {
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
            if folder.behind {
                let there: BTreeSet<NonZeroU32> = delta.changes.iter().map(|c| c.key.uid).collect();
                let gone = folder.known.iter().filter(|(uid, _)| !there.contains(uid));
                delta.vanished.extend(gone.map(|(uid, k)| ImapKey {
                    account,
                    folder: id,
                    uidvalidity,
                    uid,
                    gm_msgid: k.gm_msgid,
                }));
            }
            let new_uids = UidSet::from_uids(
                delta
                    .changes
                    .iter()
                    .filter(|c| c.new.is_some() && c.key.gm_msgid.is_none())
                    .map(|c| c.key.uid),
            );
            let blocks = self
                .thread_header_blocks(&target.mailbox, uidvalidity, &new_uids)
                .await?;
            for c in &delta.changes {
                let k = match (c.new, next.get(c.key.uid)) {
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
                if let Some(gm) = c.key.gm_msgid {
                    touched.insert(gm);
                    continue;
                }
                let headers = blocks
                    .get(&c.key.uid)
                    .map(|b| thread_headers(b))
                    .unwrap_or_default();
                changes.push(RemoteChange::Upsert(remote(c.key, &k, headers)));
            }
            for v in &delta.vanished {
                next.remove(v.uid);
                match v.gm_msgid {
                    Some(gm) => {
                        touched.insert(gm);
                    }
                    None => changes.push(RemoteChange::Vanished(ProviderKey::Imap(*v))),
                }
            }
            before.insert(id, writes);
            updated.insert(
                id,
                Folder {
                    cursor: Some(delta.cursor),
                    known: next,
                    behind: false,
                    left: BTreeSet::new(),
                    ..folder.clone()
                },
            );
            old.insert(id, folder);
        }
        if let Some(e) = refused.first
            && refused.folders.len() == updated.len()
        {
            return Err(e.into());
        }
        let none = BTreeSet::new();
        // The canonical key each changed Gmail message had until now.
        let was: BTreeMap<u64, ImapKey> = touched
            .iter()
            .filter_map(|id| Some((*id, copies(account, &old, &none, *id).first()?.key)))
            .collect();
        let unread: Vec<ImapKey> = touched
            .iter()
            .filter_map(|id| Some(copies(account, &updated, &none, *id).first()?.key))
            .filter(|key| key.gm_msgid.and_then(|id| was.get(&id)) != Some(key))
            .collect();
        let mut headers = self.gmail_headers(&unread).await?;

        let mut st = self.state();
        if st.generation != generation {
            return Err(invalid());
        }
        let writes = st.writes.take().unwrap_or_default();
        let mut gone = BTreeSet::new();
        for (id, folder) in &mut updated {
            for (key, write) in writes.iter().skip(before[id]) {
                folder.left.extend(folder.lost(*id, key, *write));
                folder.note(*id, key, *write);
                if key.folder != *id {
                    continue;
                }
                changes.retain_mut(|c| match c {
                    RemoteChange::Upsert(m) if is_at(&m.key, key) => {
                        write.correct(&mut m.flags);
                        !matches!(write, Write::Gone | Write::GoneBut(_))
                    }
                    _ => true,
                });
            }
            gone.extend(folder.left.iter().map(|uid| (*id, *uid)));
        }
        for id in touched {
            gone.extend(outdated(&updated, &refused.folders, id));
            let found = copies(account, &updated, &gone, id);
            if draft_out_of_sight(&updated, &refused.folders, &found) {
                continue;
            }
            let now = merged(&found, headers.remove(&id).unwrap_or_default());
            // The old key goes first: a message never has two live rows.
            if let Some(key) = was.get(&id).map(|k| ProviderKey::Imap(*k))
                && now.as_ref().is_none_or(|m| m.key != key)
            {
                changes.push(RemoteChange::Vanished(key));
            }
            changes.extend(now.map(RemoteChange::Upsert));
        }
        for (id, folder) in updated {
            if let Some(slot) = st.folders.get_mut(&id) {
                *slot = folder;
            }
        }
        st.generation += 1;
        if quick {
            self.inbox_first.store(false, Ordering::SeqCst);
        }
        Ok(ChangePage {
            changes,
            cursor: cursor_text(self.instance, st.generation),
            more: quick,
            unreadable: refused.folders.into_iter().collect(),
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

    /// The folders a search reads, in page order, each with the label its messages must carry.
    ///
    /// On Gmail (P20.11) no label is searched on its own: All Mail holds every message once, only Drafts, Trash and Spam
    /// are searched beside it, and a folder filter is a label condition there. With `\All` hidden from IMAP the folders
    /// are searched in the order of the canonical copy. Elsewhere INBOX comes first, then the folders in folder order.
    #[allow(clippy::type_complexity)]
    fn search_folders(
        &self,
        filter: Option<FolderId>,
        gmail: bool,
    ) -> Result<Vec<(FolderId, MailboxName, Option<Vec<u8>>)>, ProviderError> {
        let st = self.state();
        let wanted = match filter {
            Some(id) => Some((
                id,
                st.folders
                    .get(&id)
                    .ok_or(err(ProviderErrorKind::NotFound))?,
            )),
            None => None,
        };
        let all = st
            .folders
            .iter()
            .find(|(_, f)| gmail && f.special == Some(SpecialUse::All));
        if let (Some((id, all)), Some((_, folder))) = (all, wanted)
            && rank(folder) > rank(all)
            && !holds_alone(folder.special)
        {
            return Ok(vec![(*id, all.name.clone(), Some(label(folder)))]);
        }
        let mut v: Vec<(FolderId, &Folder)> = st
            .folders
            .iter()
            .filter(|(id, f)| match filter {
                Some(wanted) => wanted == **id,
                None => all.is_none() || rank(f) <= 2,
            })
            .map(|(id, f)| (*id, f))
            .collect();
        if gmail {
            v.sort_by_key(|(_, f)| rank(f));
        } else {
            v.sort_by_key(|(_, f)| !f.name.is_inbox());
        }
        Ok(v.into_iter()
            .map(|(id, f)| (id, f.name.clone(), None))
            .collect())
    }

    /// The folders whose copy of a Gmail message found in `folder` would be the canonical one, best first: Drafts for All Mail, none
    /// for the others while All Mail is visible, else every folder that ranks before it.
    fn better_folders(&self, folder: FolderId) -> Vec<(FolderId, MailboxName)> {
        let st = self.state();
        let Some(own) = st.folders.get(&folder) else {
            return Vec::new();
        };
        let all = st
            .folders
            .values()
            .any(|f| f.special == Some(SpecialUse::All));
        if all && own.special != Some(SpecialUse::All) {
            return Vec::new();
        }
        let mut better: Vec<_> = st
            .folders
            .iter()
            .filter(|(id, f)| (rank(f), **id) < (rank(own), folder))
            .collect();
        better.sort_by_key(|(_, f)| rank(f));
        better
            .into_iter()
            .map(|(id, f)| (*id, f.name.clone()))
            .collect()
    }

    /// One folder's matches, newest last, with their keys: the newest `limit` below `at` (all without it). Gmail keys
    /// carry `X-GM-MSGID`: taken from this instance's sync state when it knows the message, else read from the server,
    /// so a hit's key equals the one sync stored even in a process that never synced the account (the API's adapter
    /// has only the folder map): the service looks hits up by exact key and would drop one without it.
    async fn search_folder(
        &self,
        id: FolderId,
        name: &MailboxName,
        query: &SearchQuery,
        limit: usize,
        at: Option<(NonZeroU32, NonZeroU32)>,
    ) -> Result<(Vec<ImapKey>, bool), ProviderError> {
        let account = self.account.account();
        let (found, gm) = self
            .with_session(async |s| {
                let state = s.examine(name).await?;
                // The position belongs to its own epoch: after a UIDVALIDITY change the folder is searched from the top.
                let below = at
                    .filter(|(uidvalidity, _)| *uidvalidity == state.uidvalidity)
                    .map(|(_, uid)| uid);
                let found = s.search_below(query, limit, below).await?;
                let mut gm: BTreeMap<NonZeroU32, u64> = BTreeMap::new();
                {
                    let st = self.state();
                    // The cache belongs to the epoch sync saw; after a UIDVALIDITY change nothing in it holds.
                    let cached = st
                        .folders
                        .get(&id)
                        .filter(|f| f.cursor.is_some_and(|c| c.uidvalidity == found.uidvalidity));
                    if let Some(f) = cached {
                        gm.extend(
                            found
                                .uids
                                .iter()
                                .filter_map(|uid| Some((*uid, f.known.get(*uid)?.gm_msgid?))),
                        );
                    }
                }
                let missing: Vec<NonZeroU32> = found
                    .uids
                    .iter()
                    .filter(|uid| !gm.contains_key(uid))
                    .copied()
                    .collect();
                gm.extend(s.fetch_gm_msgids(&missing).await?);
                Ok((found, gm))
            })
            .await?;
        let keys = found
            .uids
            .iter()
            .map(|uid| ImapKey {
                account,
                folder: id,
                uidvalidity: found.uidvalidity,
                uid: *uid,
                gm_msgid: gm.get(uid).copied(),
            })
            .collect();
        Ok((keys, found.truncated()))
    }

    /// Server search over [`Self::search_folders`], each newest UID first. A page that fills before every match was
    /// returned carries a `next_page` naming the folder and the UID it stopped at, so no match is dropped while the
    /// page claims to be the last (P8.30).
    ///
    /// A Gmail message is one hit under its canonical key (P20.11). A hit whose canonical copy is in a better folder
    /// ([`Self::better_folders`], asked with the same text) is left out, because that folder is searched itself, or
    /// gets that key when a folder filter keeps it from being searched. A page can therefore hold fewer hits than asked.
    async fn do_search(&self, query: ProviderQuery) -> Result<SearchPage, ProviderError> {
        let gmail = self.gmail().await?;
        let mut folders = self.search_folders(query.folder, gmail)?;
        let resume = match &query.page {
            None => None,
            Some(token) => {
                let (folder, at) = parse_search_page(token).ok_or_else(invalid)?;
                let i = folders
                    .iter()
                    .position(|(id, ..)| *id == folder)
                    .ok_or_else(invalid)?;
                folders.drain(..i);
                at
            }
        };
        let limit = usize::try_from(query.limit.max(1)).unwrap_or(usize::MAX);
        let text = SearchQuery::Text(query.text.clone());
        let mut hits = Vec::new();
        let mut next_page = None;
        // The canonical key of the Gmail messages found so far, and the folders searched for it.
        let mut canonical: BTreeMap<u64, ImapKey> = BTreeMap::new();
        let mut searched: BTreeSet<FolderId> = BTreeSet::new();
        for (n, (id, name, label)) in folders.into_iter().enumerate() {
            if hits.len() >= limit {
                next_page = Some(search_page_text(id, None));
                break;
            }
            // The page token's position applies to its own folder only.
            let at = if n == 0 { resume } else { None };
            let criteria = match label {
                Some(label) => SearchQuery::And(vec![text.clone(), SearchQuery::GmailLabel(label)]),
                None => text.clone(),
            };
            let (found, truncated) = self
                .search_folder(id, &name, &criteria, limit - hits.len(), at)
                .await?;
            if found.iter().any(|k| k.gm_msgid.is_some()) {
                for (better, name) in self.better_folders(id) {
                    if searched.insert(better) {
                        let (keys, _) = self
                            .search_folder(better, &name, &text, CANONICAL_LOOKUP, None)
                            .await?;
                        for key in keys {
                            if let Some(gm) = key.gm_msgid {
                                canonical.entry(gm).or_insert(key);
                            }
                        }
                    }
                }
            }
            if at.is_none() && !truncated && query.folder.is_none() {
                searched.insert(id);
            }
            let lowest = found.first().map(|k| (k.uidvalidity, k.uid));
            for key in found.into_iter().rev() {
                match key.gm_msgid.and_then(|gm| canonical.get(&gm)) {
                    Some(better) if query.folder.is_some() => {
                        hits.push(ProviderKey::Imap(*better));
                    }
                    Some(_) => {}
                    None => {
                        if let Some(gm) = key.gm_msgid {
                            canonical.insert(gm, key);
                        }
                        hits.push(ProviderKey::Imap(key));
                    }
                }
            }
            if truncated && let Some(at) = lowest {
                next_page = Some(search_page_text(id, Some(at)));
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
        let mut outcome = self.apply_at(self.followed(named), command.action).await?;
        if let Some(ProviderKey::Imap(to)) = outcome.new_key {
            self.remember_move(named, to);
        }
        if let (ProviderAction::Move { to }, Some(label)) = (command.action, command.from)
            && self.gmail().await?
            && self.take_label(self.followed(named), label, to).await?
        {
            outcome.applied = true;
        }
        Ok(outcome)
    }

    /// P22.33: after a move to `to`, takes the Gmail message that `key` names out of `label` with the command that archives:
    /// `UID MOVE` from there to All Mail. The message reached `to` first, so a failure here leaves a label too many, never
    /// too few. `false`: it did not have the label. INBOX, Trash and Spam are left with the move itself.
    async fn take_label(
        &self,
        key: ImapKey,
        label: FolderId,
        to: FolderId,
    ) -> Result<bool, ProviderError> {
        let source = self.folder(label)?;
        if holds_alone(self.folder(to)?.special)
            || holds_alone(source.special)
            || source.name.is_inbox()
        {
            return Ok(false);
        }
        let all = self.special(SpecialUse::All);
        let (Some((_, all)), None | Some(SpecialUse::Important | SpecialUse::Archive)) =
            (all, source.special)
        else {
            return Err(err(ProviderErrorKind::Unsupported));
        };
        let named = self.folder(key.folder)?;
        let moved = self
            .with_session(async |s| {
                if !s.capabilities().has("MOVE") {
                    return Err(ImapError::Unsupported);
                }
                let gm = gmail_id(s, &named.name, &key).await?;
                let first = self.known_copy(label, gm);
                let moved = transfer_gmail(s, &source.name, first, gm, &all, false).await?;
                Ok(moved.map(|(uidvalidity, uid, _)| ImapKey {
                    folder: label,
                    uidvalidity,
                    uid,
                    gm_msgid: Some(gm),
                    ..key
                }))
            })
            .await?;
        if let Some(copy) = moved {
            self.note_write(copy, Write::Gone);
        }
        Ok(moved.is_some())
    }

    async fn apply_at(
        &self,
        key: ImapKey,
        action: ProviderAction,
    ) -> Result<CommandOutcome, ProviderError> {
        let folder = self.folder(key.folder)?;
        if let ProviderAction::Move { .. } | ProviderAction::Trash = action {
            let to = match action {
                ProviderAction::Move { to } => to,
                _ => {
                    self.special(SpecialUse::Trash)
                        .ok_or(err(ProviderErrorKind::Unsupported))?
                        .0
                }
            };
            // All Mail holds every message outside Trash and Spam: a key there does not say that INBOX has no copy.
            let there = to == key.folder && folder.special != Some(SpecialUse::All);
            if !there && self.gmail().await? {
                return self.move_gmail(key, &folder, to).await;
            }
        }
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
                Ok(CommandOutcome {
                    applied: true,
                    new_key: self.arrived(key, &dest, &outcome).map(ProviderKey::Imap),
                })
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
            ProviderAction::Move { to } => moved(self.folder(to)?.name).await,
            ProviderAction::Trash => {
                let (_, trash) = self
                    .special(SpecialUse::Trash)
                    .ok_or(err(ProviderErrorKind::Unsupported))?;
                moved(trash).await
            }
            ProviderAction::Archive => self.archive(key, &folder).await,
            ProviderAction::SetLabel { .. } => Err(err(ProviderErrorKind::Unsupported)),
        }
    }

    /// Where the last sync saw the copy of the Gmail message `id` in `folder`. It may have left since.
    fn known_copy(&self, folder: FolderId, id: u64) -> Option<(NonZeroU32, NonZeroU32)> {
        let st = self.state();
        let folder = st.folders.get(&folder)?;
        Some((folder.cursor?.uidvalidity, folder.known.uid_of(id)?))
    }

    /// Archive in one turn on the connection, so it keeps its place before a waiting listing (P20.06). On Gmail
    /// (ADR-0031) the INBOX copy moves, whatever copy `key` names, and a message without one is already archived. The
    /// new key is given only when `key` is the copy that moved.
    async fn archive(&self, key: ImapKey, named: &Folder) -> Result<CommandOutcome, ProviderError> {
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
                    s.select(&named.name).await?;
                    let moved = s.archive(key.uidvalidity, &[key.uid], &target).await?;
                    return Ok((dest, moved.map(|m| (key, None, m))));
                }
                if dest.is_inbox() {
                    return Ok((dest, None));
                }
                let folder = inbox_id.ok_or(ImapError::NoSuchMailbox)?;
                let id = gmail_id(s, &named.name, &key).await?;
                let first = if named.name.is_inbox() {
                    Some((key.uidvalidity, key.uid))
                } else {
                    self.known_copy(folder, id)
                };
                let moved = transfer_gmail(s, &inbox, first, id, &dest, false).await?;
                let moved = moved.map(|(uidvalidity, uid, m)| {
                    let copy = ImapKey {
                        folder,
                        uidvalidity,
                        uid,
                        gm_msgid: Some(id),
                        ..key
                    };
                    (copy, Some(id), m)
                });
                Ok((dest, moved))
            })
            .await?;
        // A copy named in INBOX is not there any more, whether this call moved it or found it gone.
        if named.name.is_inbox() && dest != named.name {
            self.note_write(key, Write::Gone);
        }
        let Some((copy, gm, outcome)) = moved else {
            return Ok(CommandOutcome {
                applied: false,
                new_key: None,
            });
        };
        self.note_write(copy, Write::Gone);
        let arrived = self.arrived(copy, &dest, &outcome);
        let new_key = match gm {
            Some(_) if copy.folder != key.folder => None,
            Some(id) => {
                self.canonical_after(key, named, id, Some(copy), arrived)
                    .await
            }
            None => arrived,
        };
        Ok(CommandOutcome {
            applied: true,
            new_key: new_key.map(ProviderKey::Imap),
        })
    }

    /// Move, delete and back to INBOX on Gmail (P20.11, ADR-0031), whatever copy `key` names. Out of Trash and Spam the
    /// message is moved. Trash and Spam get the INBOX copy, else the All Mail one, and Gmail removes the others. INBOX
    /// gets a copy from All Mail. Another label gets the INBOX copy, else a copy from All Mail: the other labels stay.
    /// All Mail gets the INBOX copy, also when `key` already names the one there.
    /// With `\All` hidden from IMAP the copy `key` names stands in for the one in All Mail.
    ///
    /// Only `UID MOVE` takes a copy away: what `\Deleted` and `EXPUNGE` do depends on an account setting.
    async fn move_gmail(
        &self,
        key: ImapKey,
        named: &Folder,
        to: FolderId,
    ) -> Result<CommandOutcome, ProviderError> {
        let dest = self.folder(to)?;
        let alone = holds_alone(dest.special);
        let keeps_key = holds_alone(named.special) || named.special == Some(SpecialUse::Drafts);
        let (home, home_name) = self
            .special(SpecialUse::All)
            .filter(|_| !keeps_key)
            .unwrap_or_else(|| (key.folder, named.name.clone()));
        // (folder, name, copy instead of move)
        let mut sources = Vec::new();
        if holds_alone(named.special) {
            sources.push((key.folder, named.name.clone(), false));
        } else {
            let inbox = MailboxName::new("INBOX");
            if !dest.name.is_inbox()
                && let Some(id) = self.folder_of_name(&inbox)
            {
                sources.push((id, inbox, false));
            }
            if home != to && sources.iter().all(|(id, ..)| *id != home) {
                sources.push((home, home_name, !alone));
            }
        }
        let (gm, moved) = self
            .with_session(async |s| {
                if sources.iter().any(|(.., copy)| !copy) && !s.capabilities().has("MOVE") {
                    return Err(ImapError::Unsupported);
                }
                let gm = gmail_id(s, &named.name, &key).await?;
                for (folder, name, copy) in &sources {
                    let first = if *folder == key.folder {
                        Some((key.uidvalidity, key.uid))
                    } else {
                        self.known_copy(*folder, gm)
                    };
                    if let Some((uidvalidity, uid, done)) =
                        transfer_gmail(s, name, first, gm, &dest.name, *copy).await?
                    {
                        let source = ImapKey {
                            folder: *folder,
                            uidvalidity,
                            uid,
                            gm_msgid: Some(gm),
                            ..key
                        };
                        return Ok((gm, Some((source, done, *copy))));
                    }
                }
                // In none of them: done only when it is in the folder it should go to.
                s.examine(&dest.name).await?;
                let there = s.find_gmail_message(gm).await?;
                there.map(|_| (gm, None)).ok_or(ImapError::NoSuchMailbox)
            })
            .await?;
        let key_with_id = ImapKey {
            gm_msgid: Some(gm),
            ..key
        };
        if alone {
            self.note_write(key_with_id, Write::GoneBut(Some(to)));
        } else if let Some((source, _, false)) = &moved {
            self.note_write(*source, Write::Gone);
        } else if moved.is_none() && named.name.is_inbox() {
            self.note_write(key_with_id, Write::Gone);
        }
        let Some((source, outcome, copied)) = moved else {
            return Ok(CommandOutcome {
                applied: false,
                new_key: None,
            });
        };
        let arrived = self.arrived(source, &dest.name, &outcome);
        let left = (!copied).then_some(source);
        Ok(CommandOutcome {
            applied: true,
            new_key: self
                .canonical_after(key, named, gm, left, arrived)
                .await
                .map(ProviderKey::Imap),
        })
    }

    /// The canonical key of the Gmail message `id` after the copy `left` became the copy `arrived`; `None` when it still
    /// is `key`, or when it is not known for sure (the next sync decides then).
    async fn canonical_after(
        &self,
        key: ImapKey,
        named: &Folder,
        id: u64,
        left: Option<ImapKey>,
        arrived: Option<ImapKey>,
    ) -> Option<ImapKey> {
        let arrived = arrived?;
        let special = self.folder(arrived.folder).ok()?.special;
        let new = if holds_alone(special) {
            arrived
        } else if named.special == Some(SpecialUse::Drafts) {
            return None;
        } else if special == Some(SpecialUse::All) {
            arrived
        } else if let Some((all, name)) = self.special(SpecialUse::All) {
            if !holds_alone(named.special) {
                return None;
            }
            // Back from Trash or Spam: its All Mail copy has a new UID. The move is done, so a failure here only
            // leaves the row to the next sync.
            let (uidvalidity, uid) = self
                .with_session(async |s| {
                    let epoch = s.examine(&name).await?.uidvalidity;
                    Ok(s.find_gmail_message(id).await?.map(|uid| (epoch, uid)))
                })
                .await
                .ok()??;
            ImapKey {
                folder: all,
                uidvalidity,
                uid,
                gm_msgid: Some(id),
                ..key
            }
        } else {
            // No All Mail: the labels decide, and only a finished listing knows them all.
            let st = self.state();
            if !st.synced {
                return None;
            }
            let gone = left.map(|k| (k.folder, k.uid)).into_iter().collect();
            copies(key.account, &st.folders, &gone, id)
                .into_iter()
                .map(|c| c.key)
                .filter(|k| k.folder != arrived.folder)
                .chain([arrived])
                .min_by_key(|k| (st.folders.get(&k.folder).map(rank), k.folder))?
        };
        (place(&new) != place(&key)).then_some(new)
    }

    /// Where the copy `key` names arrived in `dest`, when the server said so (`COPYUID`).
    fn arrived(&self, key: ImapKey, dest: &MailboxName, outcome: &MoveOutcome) -> Option<ImapKey> {
        let (_, uid) = outcome.mapping.iter().find(|(src, _)| *src == key.uid)?;
        Some(ImapKey {
            folder: self.folder_of_name(dest)?,
            uidvalidity: outcome.dest_uidvalidity?,
            uid: *uid,
            ..key
        })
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
        accepted: &(dyn Fn() + Send + Sync),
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
        let (raw, _) = mail_of_draft(&raw, operation)?;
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
        // The user is told now (P22.45): whatever follows is ours to do.
        accepted();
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
            self.note_write(key, Write::GoneBut(None));
        }
        // Courtesy: a server that does not say goodbye holds nothing up.
        let _ = tokio::time::timeout(self.config.answer_within, smtp_session.quit()).await;
        Ok(SubmissionOutcome::Accepted)
    }

    /// P20.20: the Sent copy that [`Self::do_submit`] could not append after the accept: the same bytes, unless Sent
    /// holds that `Message-ID` by now.
    async fn do_file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> Result<(), ProviderError> {
        if !draft.is_consistent() {
            return Err(err(ProviderErrorKind::NotFound));
        }
        if self.config.sent_copy != SentCopy::ClientAppends {
            return Ok(());
        }
        let key = *self.imap_key(draft.key())?;
        let folder = self.folder(key.folder)?;
        let (_, sent) = self
            .special(SpecialUse::Sent)
            .ok_or(err(ProviderErrorKind::Unsupported))?;
        let fetched = self
            .with_session(async |s| {
                // As in the submission: never a draft that only an open mailbox still shows.
                s.selected = None;
                s.fetch_raw(&folder.name, key.uidvalidity, key.uid, RawSection::Full)
                    .await
            })
            .await?;
        let (_, raw) = fetched.ok_or(err(ProviderErrorKind::NotFound))?;
        let (mail, id) = mail_of_draft(&raw, operation)?;
        self.with_session(async |s| s.append_sent_copy(&sent, &mail, &id, None).await)
            .await?;
        Ok(())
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
            self.note_write(key, Write::GoneBut(None));
        }
        Ok(())
    }

    /// P12.21 (ADR-0027): submits a declared alias's one-time test message through the account's submission server
    /// (envelope sender = its `From`, recipients = its `To`/`Cc`). Nothing is appended to Sent or kept. A refusal of
    /// the sender — `MAIL FROM` or the final reply after the data with a 5xx — is `permission_denied`; every other
    /// failure keeps its taxonomy kind (a lost final reply is `ambiguous_submission`).
    /// P21.06: what the servers announce, without a sign-in at the submission server.
    async fn do_message_limit(&self) -> Result<Option<u64>, ProviderError> {
        let append = self
            .with_session(async |s| Ok(s.capabilities().append_limit()))
            .await?;
        let Some(smtp) = self.config.smtp.clone() else {
            return Ok(append);
        };
        let config = self.config.smtp_config.clone();
        let session = SmtpSession::connect(&self.guard, &smtp, &self.config.trust, config).await?;
        let size = session.extensions().size_limit();
        session.quit().await;
        Ok([append, size].into_iter().flatten().min())
    }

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
                    gm_msgid: f.known.get(uid).and_then(|k| k.gm_msgid),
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
            .map(|f| f.known.iter().map(|(uid, _)| uid).collect())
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
        // Boxed, like the other long ones here: the worker nests its futures deep, and they lie on one thread's stack.
        Box::pin(self.do_bootstrap(page)).await
    }

    async fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> provider_core::Result<ChangePage> {
        self.check(account)?;
        Box::pin(self.do_changes(cursor)).await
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
        Box::pin(self.do_search(query)).await
    }

    async fn apply(&self, command: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        Box::pin(self.do_apply(command)).await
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
        self.do_submit(draft, key, &|| ()).await
    }

    async fn submit_telling(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
        accepted: &(dyn Fn() + Send + Sync),
    ) -> provider_core::Result<SubmissionOutcome> {
        self.do_submit(draft, key, accepted).await
    }

    async fn message_limit(&self, account: &AccountRef) -> provider_core::Result<Option<u64>> {
        self.check(account)?;
        self.do_message_limit().await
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

    async fn file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> provider_core::Result<()> {
        self.check(draft.account())?;
        self.do_file_sent_copy(draft, operation).await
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
