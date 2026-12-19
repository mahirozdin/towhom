// SPDX-License-Identifier: AGPL-3.0-only
//! `provider-jmap`: JMAP protocol adapter (I-04: IMAP/SMTP and JMAP only).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P8.01 (blueprint §7.6,
//! ADR-0006, `.claude/rules/sync-send.md`):
//!
//! * **Guarded discovery** ([`JmapClient::connect`]): `/.well-known/jmap` or a session URL, `https` only,
//!   every URL (start, redirect hop, `apiUrl`, download/upload/EventSource template after expansion) through
//!   the SSRF guard (`egress`) and connected only to the pinned addresses; TLS with certificate and name
//!   verification. Redirects stay within the origin (credentials never follow elsewhere) and are bounded.
//! * **Methods** ([`mail`]): `Mailbox/get`, `Email/query`, `Email/get` (metadata only), `Thread/get`,
//!   `*/changes`, `Email/queryChanges`; states are opaque. `cannotCalculateChanges` (and `invalidArguments`
//!   / `tooManyChanges` on a changes call) is [`ChangesOutcome::SnapshotRequired`]: a controlled snapshot.
//! * **Limits** ([`Limits`], [`CoreLimits`]): `maxCallsInRequest`, `maxObjectsInGet`/`InSet`,
//!   `maxSizeRequest`, `maxSizeUpload` are checked before sending; `maxConcurrentRequests`/`Upload` are
//!   semaphores; the `limit` request error and `429` are `rate_limited` with `Retry-After`. Responses,
//!   events and blobs have byte and time bounds.
//! * **Writes** ([`JmapClient::set_emails`]): desired-state patches (keywords, mailbox membership) under
//!   `ifInState`; `stateMismatch` is [`SetOutcome::StateMismatch`] with nothing applied.
//! * **Drafts** ([`JmapClient::save_draft`], P8.09): upload + `Email/import` into Drafts (`$draft`, `$seen`),
//!   then `Email/set` destroy of the previous copy of an edited draft in the same request.
//! * **Push** ([`JmapClient::event_source`]): EventSource as a wake-up hint only.
//! * **Blobs** ([`JmapClient::download_blob`], [`JmapClient::upload_blob`]): streamed, never stored (I-06).
//!
//! * **Adapter** ([`JmapAdapter`], P8.22): the canonical `ProviderAdapter` the worker drives (anchored snapshot,
//!   `Email/changes` delta, `ifInState` actions, drafts, `EmailSubmission/set`, EventSource notices).
//!
//! Errors are typed codes without server text, URLs, ids or credentials ([`JmapError`]); `Debug` of
//! credentials, sessions, emails and filters is redacted.

pub mod adapter;
pub mod blob;
pub mod client;
pub mod error;
pub mod http;
pub mod mail;
pub mod push;
pub mod session;

pub use adapter::{JmapAdapter, ListedMailbox, MAX_HEADER_BYTES, MAX_MESSAGE_BYTES};
pub use blob::UploadedBlob;
pub use client::{Invocation, JmapClient, MethodResponse, response_for};
pub use error::{JmapError, MethodErrorType, Result};
pub use http::{JmapAuth, TlsTrust};
pub use mail::{
    Changes, ChangesOutcome, DataType, EMAIL_METADATA, EmailAddress, EmailFilter, EmailPatch,
    EmailQuery, EmailSet, EmailsPage, JmapEmail, JmapMailbox, QueryChanges, QueryChangesOutcome,
    QueryPage, SavedDraft, SetOutcome, SetResult, keyword,
};
pub use push::{EventSource, PushEvent, StateChange};
pub use session::{CoreLimits, JmapServer, JmapSession, Limits, expand_template};

/// The certificate type [`TlsTrust`] takes (re-exported so callers need no direct rustls dependency).
pub use rustls::pki_types::CertificateDer;
