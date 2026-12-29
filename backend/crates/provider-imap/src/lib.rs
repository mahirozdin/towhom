// SPDX-License-Identifier: AGPL-3.0-only
//! `provider-imap`: IMAP/SMTP protocol adapter (I-04: IMAP/SMTP and JMAP only).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P7.05 (blueprint §7.5,
//! ADR-0006, `.claude/rules/sync-send.md`) adds the connection and identity layer:
//!
//! * **Connect** ([`ImapSession::connect`]): the user-supplied host goes through the SSRF guard (`egress`,
//!   P7.04) and the socket opens only to the pinned addresses. TLS only — implicit TLS (993) or STARTTLS —
//!   with certificate and name verification; [`Security`] has no plaintext variant. In STARTTLS mode a
//!   server that does not offer it, refuses it, injects bytes after its `OK` or greets with a plaintext
//!   `PREAUTH` is refused before any credential is written.
//! * **CAPABILITY** ([`ImapCapabilities`]): read over TLS (pre-TLS capabilities are discarded), re-read after
//!   login, mapped to the domain capability model. IMAP4rev1 and IMAP4rev2 servers are accepted.
//! * **Special-use LIST** ([`ImapSession::list_mailboxes`]): `LIST … RETURN (SPECIAL-USE)` (RFC 6154/5258),
//!   Gmail's `XLIST`, or plain `LIST` on legacy servers; mUTF-7 names are decoded for display only.
//! * **IDs** ([`ImapSession::examine`], [`ImapSession::fetch_keys`]): `EXAMINE` (read-only, I-07) gives the
//!   UIDVALIDITY; `UID FETCH (UID)` gives `(account, folder, UIDVALIDITY, UID)` keys, plus `X-GM-MSGID` when
//!   the server has `X-GM-EXT-1`. Sequence numbers are never kept.
//!
//! Responses are framed with size bounds and every command has a deadline ([`Limits`]). Errors are typed
//! codes without server text, hosts or credentials ([`ImapError`]); `Debug` of credentials and mailbox names
//! is redacted.
//!
//! P7.06 adds change tracking on top:
//!
//! * **Delta** ([`ImapSession::delta`]): QRESYNC (`VANISHED (EARLIER)` + changed `FETCH` in `EXAMINE`),
//!   CONDSTORE (`CHANGEDSINCE`, expunges by count then by UID list) or a full compare, chosen from the
//!   capabilities; tombstones for expunged known messages; [`FolderCursor`] committed with the changes.
//! * **UIDVALIDITY** change → [`DeltaOutcome::UidValidityChanged`] with fingerprints, and [`plan_remap`]
//!   re-maps that folder only and sends unmatched pending actions to review.
//! * **IDLE** ([`ImapSession::idle`]): bounded, ends on a change notice, a drop is an error; [`watch_folder`]
//!   reconnects with jittered [`Backoff`] and runs a delta first; [`plan_watch`] / [`PollScheduler`] poll
//!   the folders without IDLE.
//!
//! P7.07 adds mutations and search:
//!
//! * **Mutations** ([`ImapSession::select`] read-write, then [`ImapSession::set_flag`],
//!   [`ImapSession::move_messages`], [`ImapSession::copy`], [`ImapSession::archive`],
//!   [`ImapSession::delete_permanently`]): desired-state flags, `UID MOVE` or copy + safe delete with the
//!   `COPYUID` mapping, never a global `EXPUNGE`; every call is bound to the caller's UIDVALIDITY. Only human
//!   (or approved) actions use them; sync stays read-only (I-07).
//! * **Archive map** ([`archive_target`]): preset/user folder, Gmail's `\All` folder, `\Archive` folder.
//! * **APPEND** ([`ImapSession::append`]) with `APPENDUID`; **search** ([`ImapSession::search`]): structured
//!   `UID SEARCH` (values always IMAP strings, `CHARSET UTF-8` when needed, `SEARCH`/`ESEARCH`) or Gmail
//!   `X-GM-RAW`.
//!
//! P7.08 adds SMTP submission ([`smtp`]) and its IMAP side ([`sent`]):
//!
//! * **Submit** ([`SmtpSession::connect`], [`SmtpSession::login`], [`SmtpSession::submit`]): 587 STARTTLS
//!   or 465 implicit TLS through the SSRF guard, port 25 refused, `SIZE`/`8BITMIME`/`SMTPUTF8` checked
//!   before anything is sent; [`OutgoingMessage`] carries the stable [`stable_message_id`] and no `Bcc`
//!   field (blind recipients only in the [`Envelope`]); a lost reply after the end-of-data marker is
//!   [`SmtpError::Ambiguous`], never retried.
//! * **Reconcile** ([`ImapSession::reconcile_submission`]) by `Message-ID` header fetch, and the
//!   exactly-once Sent copy ([`ImapSession::append_sent_copy`]) for providers that keep none.
//!
//! P8.09 adds provider drafts ([`draft`]): [`ImapSession::save_draft`] appends to `\Drafts` (`\Draft` +
//! `\Seen`) and removes exactly the previous copy of an edited draft.
//!
//! P8.22 adds the canonical [`ProviderAdapter`](provider_core::ProviderAdapter) the worker drives ([`adapter`]:
//! [`ImapAdapter`] over one command connection plus one IDLE connection, snapshot/delta on the account's folder
//! map, actions, drafts and SMTP submission) and transient message reads ([`fetch`]).

pub mod adapter;
pub mod capability;
pub mod delta;
pub mod draft;
pub mod error;
pub mod fetch;
#[cfg(test)]
mod fuzz_smoke;
mod gmail;
pub mod idle;
pub mod mailbox;
pub mod mutate;
mod parse;
pub mod remap;
pub mod search;
pub mod sent;
pub mod session;
pub mod smtp;
pub mod tls;
mod uidset;
pub mod unfinished;
pub mod watch;
mod wire;

pub use adapter::{AdapterConfig, ImapAdapter, ListedMailbox, Login, LoginSource};
pub use capability::ImapCapabilities;
pub use delta::{
    DeltaMode, DeltaOutcome, DeltaStrategy, Fingerprint, FolderCursor, FolderDelta, FolderTarget,
    KnownMessage, KnownMessages, MessageChange, NewMessage,
};
pub use draft::{DRAFT_FLAGS, DraftSaved, ReplacedDraft};
pub use error::{ImapError, Result};
pub use fetch::RawSection;
pub use idle::{Backoff, IdleEvent};
pub use mailbox::{Mailbox, MailboxName, MailboxState, SpecialUse};
pub use mutate::{
    ArchiveTarget, DeleteOutcome, MoveMethod, MoveOutcome, SystemFlag, archive_target,
};
pub use parse::decode_mutf7;
pub use remap::{PendingAction, RemapCandidate, RemapPlan, plan_remap};
pub use search::{SearchDate, SearchQuery, SearchResult};
pub use sent::{SentCopyOutcome, SubmissionResolution};
pub use session::{Credentials, ImapServer, ImapSession, OAuthBearer, Security, UidRange};
pub use smtp::{
    Envelope, OutgoingMessage, SmtpConfig, SmtpError, SmtpExtensions, SmtpServer, SmtpSession,
    SmtpStage, Submitted, stable_message_id,
};
pub use tls::TlsTrust;
pub use unfinished::UnfinishedMoves;
pub use watch::{
    FolderSink, PollScheduler, SessionFactory, WatchConfig, WatchError, WatchPlan, WatchReport,
    default_backoff, plan_watch, watch_folder,
};
pub use wire::Limits;

/// The certificate type [`TlsTrust`] takes (re-exported so callers need no direct rustls dependency).
pub use rustls::pki_types::CertificateDer;
