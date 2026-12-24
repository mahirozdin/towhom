// SPDX-License-Identifier: AGPL-3.0-only
//! Folder delta (P7.06, blueprint §7.5, ADR-0006): what changed in one mailbox since a [`FolderCursor`].
//!
//! * **QRESYNC** (RFC 7162 §3.2): `ENABLE QRESYNC`, then `EXAMINE box (QRESYNC (uidvalidity modseq known))`
//!   returns `VANISHED (EARLIER)` for expunged UIDs and one `FETCH` per changed or new message.
//!   Used while the answer to that one command stays small (500 known messages), else CONDSTORE.
//! * **CONDSTORE** (RFC 7162 §3.1): `EXAMINE box (CONDSTORE)`, then `UID FETCH 1:* (…) (CHANGEDSINCE m)`; in a
//!   folder of more than 500 messages the changed UIDs first (`UID SEARCH UID 1:* MODSEQ m+1`), then
//!   their flags in chunks (P20.07b).
//!   Expunges are found by count: when `EXISTS` = known + new, nothing vanished; otherwise the folder's UIDs
//!   are listed and compared with the known ones.
//! * **Full** (legacy IMAP4rev1, `NOMODSEQ`, or no cursor yet): every UID with its flags, compared with the
//!   known state.
//!
//! The engine checks UIDVALIDITY itself before trusting any resync (G-05: QRESYNC with a stale UIDVALIDITY
//! returns nothing): a change yields [`DeltaOutcome::UidValidityChanged`] with the new epoch's fingerprints
//! for the scoped re-map ([`crate::remap`]). Expunged keys are reported as tombstones (`vanished`); a UID
//! the caller never knew never becomes a tombstone, and a server-sent UID range is never expanded. Sequence
//! numbers are never kept. Everything here is read-only (`EXAMINE`, `BODY.PEEK`): no flag changes (I-07).
//! No body is read; the fingerprint reads only the `Message-ID` header field, transiently (I-06).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::num::NonZeroU32;

use domain::id::{FolderId, MailboxAccountId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{ImapKey, OpaqueCursor};

use crate::error::{ImapError, Result};
use crate::mailbox::{MailboxName, MailboxState};
use crate::parse::{Untagged, Value};
use crate::session::{ImapSession, refusal};
use crate::uidset::{MAX_FETCH_UIDS, UidSet};
use crate::wire::Arg;

/// UIDs per `UID SEARCH` window when listing a folder with more messages than this (one answer line per window,
/// far below [`crate::Limits::max_response`]).
const LIST_WINDOW: u32 = 20_000;
/// The same for the changed messages, which are asked on every delta: one command for all but huge folders (80,000 UIDs
/// of ten digits still fit the default [`crate::Limits::max_response`]).
const CHANGED_WINDOW: u32 = 80_000;
/// Most ranges per UID set sent in one command.
const MAX_SET_RANGES: usize = 400;

/// The provider cursor of one folder. Backend-only: never sent to a client (I-03, ADR-0006).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FolderCursor {
    /// The epoch the cursor belongs to.
    pub uidvalidity: NonZeroU32,
    /// CONDSTORE `HIGHESTMODSEQ` at the time of the delta (`None`: the next delta is a full compare).
    pub highest_modseq: Option<u64>,
    /// `UIDNEXT` at the time of the delta, when reported.
    pub uidnext: Option<u32>,
}

impl FolderCursor {
    /// Opaque form for the job record (`cursor_hint`), committed with the metadata.
    pub fn to_opaque(&self) -> OpaqueCursor {
        let opt = |v: Option<String>| v.unwrap_or_else(|| "-".into());
        OpaqueCursor::new(format!(
            "imap1.{}.{}.{}",
            self.uidvalidity,
            opt(self.highest_modseq.map(|m| m.to_string())),
            opt(self.uidnext.map(|n| n.to_string()))
        ))
        .expect("short ASCII cursor")
    }

    /// Parses [`Self::to_opaque`]; anything else is `None` (the caller resyncs).
    pub fn from_opaque(cursor: &OpaqueCursor) -> Option<Self> {
        let mut parts = cursor.expose().split('.');
        if parts.next()? != "imap1" {
            return None;
        }
        let uidvalidity = NonZeroU32::new(parts.next()?.parse().ok()?)?;
        let opt = |p: &str| -> Option<Option<String>> {
            if p == "-" {
                Some(None)
            } else if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) {
                Some(Some(p.to_owned()))
            } else {
                None
            }
        };
        let highest_modseq = match opt(parts.next()?)? {
            Some(m) => Some(m.parse().ok()?),
            None => None,
        };
        let uidnext = match opt(parts.next()?)? {
            Some(n) => Some(n.parse().ok()?),
            None => None,
        };
        if parts.next().is_some() {
            return None;
        }
        Some(Self {
            uidvalidity,
            highest_modseq,
            uidnext,
        })
    }
}

/// Which delta method to use.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum DeltaStrategy {
    /// The best the server offers: QRESYNC (while at most 500 messages are known: its report is one
    /// answer that cannot be split), else CONDSTORE, else a full compare.
    #[default]
    Auto,
    /// QRESYNC only (`unsupported` without it).
    Qresync,
    /// CONDSTORE only (`unsupported` without it).
    Condstore,
    /// Full compare (works everywhere).
    Full,
}

/// The method a delta actually used.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DeltaMode {
    /// QRESYNC resync in `EXAMINE`.
    Qresync,
    /// `CHANGEDSINCE` fetch.
    Condstore,
    /// Every UID and flag compared with the known state.
    Full,
}

/// What the backend knows about one message of the folder (current epoch).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct KnownMessage {
    /// Flags as last synced.
    pub flags: MessageFlags,
    /// Gmail `X-GM-MSGID`, when the key has one.
    pub gm_msgid: Option<u64>,
}

/// The known messages of the folder by UID.
pub type KnownMessages = BTreeMap<NonZeroU32, KnownMessage>;

/// Metadata of a message the backend did not know yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct NewMessage {
    /// `RFC822.SIZE`.
    pub size: u64,
    /// `INTERNALDATE` (server receive time).
    pub received_at: Timestamp,
    /// Gmail `X-GM-THRID`.
    pub gm_thrid: Option<u64>,
}

/// A new message or changed flags.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct MessageChange {
    /// The canonical key in the current epoch.
    pub key: ImapKey,
    /// Current flags.
    pub flags: MessageFlags,
    /// `MODSEQ` when the server reports it.
    pub modseq: Option<u64>,
    /// `Some` for a message the caller did not know.
    pub new: Option<NewMessage>,
}

/// One folder's changes since the cursor. The caller commits `changes`, `vanished` (tombstones) and
/// `cursor` in one transaction (`.claude/rules/sync-send.md`); replaying a delta is harmless.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderDelta {
    /// Method used.
    pub mode: DeltaMode,
    /// `EXAMINE` state.
    pub state: MailboxState,
    /// Changed and new messages, sorted by UID.
    pub changes: Vec<MessageChange>,
    /// Expunged known messages (tombstones), sorted by UID.
    pub vanished: Vec<ImapKey>,
    /// The cursor to commit with this delta.
    pub cursor: FolderCursor,
}

/// The identity evidence of one message for a UIDVALIDITY re-map. `Debug` hides the Message-ID.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Fingerprint {
    /// UID in the new epoch.
    pub uid: NonZeroU32,
    /// Gmail `X-GM-MSGID` (stable across epochs).
    pub gm_msgid: Option<u64>,
    /// The `Message-ID` header value (not unique on its own).
    pub message_id: Option<Vec<u8>>,
    /// `RFC822.SIZE`.
    pub size: u64,
    /// `INTERNALDATE`.
    pub received_at: Timestamp,
}

impl fmt::Debug for Fingerprint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Fingerprint")
            .field("uid", &self.uid)
            .field("gm_msgid", &self.gm_msgid)
            .field(
                "message_id",
                &self.message_id.as_ref().map(|_| "<redacted>"),
            )
            .field("size", &self.size)
            .field("received_at", &self.received_at)
            .finish()
    }
}

/// Result of [`ImapSession::delta`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeltaOutcome {
    /// Changes in the cursor's epoch (or a first full listing when there was no cursor).
    Delta(FolderDelta),
    /// UIDVALIDITY changed: every key of the old epoch is stale. Run [`crate::plan_remap`] with these
    /// fingerprints, the old keys and the folder's pending optimistic actions.
    UidValidityChanged {
        /// The cursor's epoch.
        previous: NonZeroU32,
        /// The new `EXAMINE` state.
        state: MailboxState,
        /// Every message of the new epoch.
        fingerprints: Vec<Fingerprint>,
        /// Cursor for the new epoch (no modseq: the first delta after the re-map is a full compare).
        cursor: FolderCursor,
    },
}

/// The folder a delta reads.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct FolderTarget {
    /// Mailbox account.
    pub account: MailboxAccountId,
    /// ToWhom folder id.
    pub folder: FolderId,
    /// Server-side name.
    pub mailbox: MailboxName,
}

/// The FETCH items the adapter reads.
#[derive(Clone, Debug, Default)]
pub(crate) struct FetchData {
    pub(crate) uid: Option<NonZeroU32>,
    pub(crate) flags: Option<MessageFlags>,
    pub(crate) modseq: Option<u64>,
    pub(crate) size: Option<u64>,
    pub(crate) received_at: Option<Timestamp>,
    pub(crate) gm_msgid: Option<u64>,
    pub(crate) gm_thrid: Option<u64>,
    pub(crate) message_id: Option<Vec<u8>>,
}

/// What [`ImapSession::listing_chunk`] reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ListingItems {
    /// The flags.
    Flags,
    /// Size, receive time and Gmail's ids.
    Metadata,
}

fn flags_of(v: &Value) -> Result<MessageFlags> {
    let Value::List(items) = v else {
        return Err(ImapError::Protocol);
    };
    let mut f = MessageFlags::default();
    for item in items {
        let a = item.as_atom().ok_or(ImapError::Protocol)?;
        if a.eq_ignore_ascii_case("\\Seen") {
            f.seen = true;
        } else if a.eq_ignore_ascii_case("\\Flagged") {
            f.flagged = true;
        } else if a.eq_ignore_ascii_case("\\Answered") {
            f.answered = true;
        } else if a.eq_ignore_ascii_case("\\Draft") {
            f.draft = true;
        }
    }
    Ok(f)
}

pub(crate) fn fetch_data(items: &[Value]) -> Result<FetchData> {
    if !items.len().is_multiple_of(2) {
        return Err(ImapError::Protocol);
    }
    let mut d = FetchData::default();
    for pair in items.chunks(2) {
        let [Value::Atom(name), value] = pair else {
            return Err(ImapError::Protocol);
        };
        let upper = name.to_ascii_uppercase();
        let number = || value.as_number().ok_or(ImapError::Protocol);
        match upper.as_str() {
            "UID" => {
                d.uid = Some(
                    u32::try_from(number()?)
                        .ok()
                        .and_then(NonZeroU32::new)
                        .ok_or(ImapError::Protocol)?,
                );
            }
            "FLAGS" => d.flags = Some(flags_of(value)?),
            "MODSEQ" => match value {
                Value::List(l) if l.len() == 1 => {
                    d.modseq = Some(l[0].as_number().ok_or(ImapError::Protocol)?);
                }
                _ => return Err(ImapError::Protocol),
            },
            "RFC822.SIZE" => d.size = Some(number()?),
            "INTERNALDATE" => match value {
                Value::Str(s) => {
                    d.received_at = Some(parse_internal_date(s).ok_or(ImapError::Protocol)?);
                }
                _ => return Err(ImapError::Protocol),
            },
            "X-GM-MSGID" => d.gm_msgid = Some(number()?),
            "X-GM-THRID" => d.gm_thrid = Some(number()?),
            _ if upper.starts_with("BODY[HEADER.FIELDS") => match value {
                Value::Str(s) => d.message_id = header_message_id(s),
                Value::Nil => {}
                _ => return Err(ImapError::Protocol),
            },
            _ => {}
        }
    }
    Ok(d)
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

/// `INTERNALDATE` (`" 7-Jul-1996 02:44:25 -0700"`, RFC 9051 `date-time`) in Unix milliseconds.
pub(crate) fn parse_internal_date(raw: &[u8]) -> Option<Timestamp> {
    let s = std::str::from_utf8(raw).ok()?.trim_start();
    let (date, rest) = s.split_once(' ')?;
    let (time, zone) = rest.split_once(' ')?;
    let mut dp = date.split('-');
    let day: i64 = dp.next()?.parse().ok()?;
    let month = match dp.next()?.to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = dp.next()?.parse().ok()?;
    if dp.next().is_some() || !(1..=31).contains(&day) || !(1..=9999).contains(&year) {
        return None;
    }
    let tp: Vec<i64> = time
        .split(':')
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    let [h, mi, sec] = tp.as_slice() else {
        return None;
    };
    if *h > 23 || *mi > 59 || *sec > 60 {
        return None;
    }
    let zb = zone.as_bytes();
    if zb.len() != 5 || !matches!(zb[0], b'+' | b'-') || !zb[1..].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let zh: i64 = zone[1..3].parse().ok()?;
    let zm: i64 = zone[3..5].parse().ok()?;
    let offset = (zh * 60 + zm) * 60 * if zb[0] == b'-' { -1 } else { 1 };
    let secs = days_from_civil(year, month, day) * 86_400 + h * 3600 + mi * 60 + sec - offset;
    Some(Timestamp(secs * 1000))
}

/// The `Message-ID` value from a `HEADER.FIELDS (MESSAGE-ID)` block (unfolded, trimmed); `None` when absent.
pub(crate) fn header_message_id(block: &[u8]) -> Option<Vec<u8>> {
    let mut unfolded: Vec<u8> = Vec::with_capacity(block.len());
    let mut i = 0;
    while i < block.len() {
        if block[i..].starts_with(b"\r\n") && matches!(block.get(i + 2), Some(b' ' | b'\t')) {
            i += 2;
            continue;
        }
        unfolded.push(block[i]);
        i += 1;
    }
    for line in unfolded.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|b| *b == b':') else {
            continue;
        };
        if !line[..colon]
            .trim_ascii()
            .eq_ignore_ascii_case(b"message-id")
        {
            continue;
        }
        let value = line[colon + 1..].trim_ascii();
        if value.is_empty() {
            return None;
        }
        return Some(value.to_vec());
    }
    None
}

/// Whether more messages than one `UID FETCH` may name can have arrived from UID `from` on.
fn many_arrivals(from: u32, state: &MailboxState) -> bool {
    state
        .uidnext
        .is_some_and(|next| next.saturating_sub(from) > MAX_FETCH_UIDS)
}

impl ImapSession {
    fn key(
        &self,
        target: &FolderTarget,
        uidvalidity: NonZeroU32,
        uid: NonZeroU32,
        gm: Option<u64>,
    ) -> ImapKey {
        ImapKey {
            account: target.account,
            folder: target.folder,
            uidvalidity,
            uid,
            gm_msgid: if self.caps.gmail() { gm } else { None },
        }
    }

    /// `UID FETCH set items [modifiers]`, returning the FETCH data with a UID inside `window` and every
    /// other untagged response.
    async fn uid_fetch(
        &mut self,
        set: &str,
        items: &str,
        modifiers: Option<&str>,
        window: (u32, u32),
    ) -> Result<(Vec<FetchData>, Vec<Untagged>)> {
        let mut args = vec![Arg::Raw("UID FETCH"), Arg::Raw(set), Arg::Raw(items)];
        if let Some(m) = modifiers {
            args.push(Arg::Raw(m));
        }
        let done = self.command(&args).await?;
        if done.status != crate::parse::Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        let mut data = Vec::new();
        let mut other = Vec::new();
        for u in done.untagged {
            match u {
                Untagged::Fetch { items, .. } => {
                    let d = fetch_data(&items)?;
                    // A FETCH without UID is an unsolicited flag update: not an identity.
                    if d.uid
                        .is_some_and(|uid| (window.0..=window.1).contains(&uid.get()))
                    {
                        data.push(d);
                    }
                }
                u => other.push(u),
            }
        }
        Ok((data, other))
    }

    /// The UIDs of the selected folder from `first` on, asked with `UID SEARCH` (P20.07b): one command while the
    /// folder holds at most [`LIST_WINDOW`] messages, however sparse its UIDs are, else one per UID window. With
    /// `since`, only the messages changed after that modseq ([`CHANGED_WINDOW`]). The last
    /// range is open-ended, so mail that arrived after `EXAMINE` is included; the `n:*` rule (it always names the
    /// newest message) is honoured by filtering each answer. More UIDs than one command may answer with
    /// ([`crate::Limits::max_untagged`]) are refused: a hostile range is never expanded.
    pub(crate) async fn list_uids(
        &mut self,
        first: NonZeroU32,
        since: Option<u64>,
        state: &MailboxState,
    ) -> Result<UidSet> {
        let mut out = UidSet::default();
        // The criterion names the lowest modseq that matches.
        let (window, changed) = match since {
            Some(m) => (CHANGED_WINDOW, format!(" MODSEQ {}", m.saturating_add(1))),
            None => (LIST_WINDOW, String::new()),
        };
        let end = if state.exists <= window {
            1
        } else {
            state.uidnext.unwrap_or(1)
        };
        let mut start = first.get();
        loop {
            let last = start.saturating_add(window - 1);
            let open = last >= end.saturating_sub(1);
            let set = if open {
                format!("{start}:*{changed}")
            } else {
                format!("{start}:{last}{changed}")
            };
            let done = self
                .command(&[Arg::Raw("UID SEARCH UID"), Arg::Raw(&set)])
                .await?;
            if done.status != crate::parse::Status::Ok {
                return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
            }
            let mut found = UidSet::default();
            for u in &done.untagged {
                match u {
                    Untagged::Search(set)
                    | Untagged::Esearch {
                        uid: true,
                        all: Some(set),
                        ..
                    } => found.extend(set),
                    _ => {}
                }
            }
            let found = found.within(start, if open { u32::MAX } else { last });
            if found.len() > self.limits.max_untagged as u64 {
                return Err(ImapError::ResponseTooLarge);
            }
            out.extend(&found);
            if open {
                return Ok(out);
            }
            start = last + 1;
        }
    }

    /// `UID FETCH` of `uids` in chunks ([`UidSet::fetch_chunks`]); only the messages asked for are returned. A
    /// message expunged meanwhile is absent.
    pub(crate) async fn fetch_uids(
        &mut self,
        uids: &UidSet,
        items: &str,
        modifiers: Option<&str>,
    ) -> Result<(Vec<FetchData>, Vec<Untagged>)> {
        let mut out = Vec::new();
        let mut other = Vec::new();
        for chunk in uids.fetch_chunks() {
            let (data, more) = self
                .uid_fetch(&chunk, items, modifiers, (1, u32::MAX))
                .await?;
            out.extend(
                data.into_iter()
                    .filter(|d| d.uid.is_some_and(|u| uids.contains(u))),
            );
            other.extend(more);
        }
        Ok((out, other))
    }

    /// Lists the messages of the selected folder from UID `first` on with `items`: the UIDs first
    /// ([`Self::list_uids`]), then a fetch in chunks.
    pub(crate) async fn list_from(
        &mut self,
        items: &str,
        first: NonZeroU32,
        state: &MailboxState,
    ) -> Result<Vec<FetchData>> {
        let uids = self.list_uids(first, None, state).await?;
        let (mut out, _) = self.fetch_uids(&uids, items, None).await?;
        out.sort_by_key(|d| d.uid);
        out.dedup_by_key(|d| d.uid);
        Ok(out)
    }

    /// The messages from UID `from` on that changed after modseq `since` (arrivals). One command while at most
    /// [`MAX_FETCH_UIDS`] UIDs can have arrived, else the UIDs first and a fetch in chunks.
    async fn arrivals(
        &mut self,
        from: u32,
        items: &str,
        since: u64,
        state: &MailboxState,
    ) -> Result<(Vec<FetchData>, Vec<Untagged>)> {
        let changed = format!("(CHANGEDSINCE {since})");
        if !many_arrivals(from, state) {
            let set = format!("{from}:*");
            return self
                .uid_fetch(&set, items, Some(&changed), (from, u32::MAX))
                .await;
        }
        let first = NonZeroU32::new(from).ok_or(ImapError::Protocol)?;
        let uids = self.list_uids(first, None, state).await?;
        self.fetch_uids(&uids, items, Some(&changed)).await
    }

    /// Every message of the selected folder that changed after modseq `since`, arrivals included. One command while the
    /// folder holds at most [`MAX_FETCH_UIDS`] messages, else the changed UIDs first and a fetch in chunks. A server
    /// that refuses the `MODSEQ` search key gets every UID in chunks: slower, but each command stays bounded.
    async fn changed(
        &mut self,
        items: &str,
        since: u64,
        state: &MailboxState,
    ) -> Result<(Vec<FetchData>, Vec<Untagged>)> {
        let modifier = format!("(CHANGEDSINCE {since})");
        if state.exists <= MAX_FETCH_UIDS {
            return self
                .uid_fetch("1:*", items, Some(&modifier), (1, u32::MAX))
                .await;
        }
        let uids = match self.list_uids(NonZeroU32::MIN, Some(since), state).await {
            Err(ImapError::CommandRefused | ImapError::CommandRejected) => {
                self.list_uids(NonZeroU32::MIN, None, state).await?
            }
            uids => uids?,
        };
        self.fetch_uids(&uids, items, Some(&modifier)).await
    }

    /// Every message of the selected folder with its re-map evidence (UID, size, internal date, the
    /// `Message-ID` header via `BODY.PEEK` — never `\Seen`-setting — and `X-GM-MSGID` on Gmail).
    pub(crate) async fn fingerprints(&mut self, state: &MailboxState) -> Result<Vec<Fingerprint>> {
        let items = if self.caps.gmail() {
            "(UID RFC822.SIZE INTERNALDATE X-GM-MSGID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
        } else {
            "(UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
        };
        let gmail = self.caps.gmail();
        self.list_from(items, NonZeroU32::MIN, state)
            .await?
            .into_iter()
            .map(|d| {
                Ok(Fingerprint {
                    uid: d.uid.ok_or(ImapError::Protocol)?,
                    gm_msgid: if gmail { d.gm_msgid } else { None },
                    message_id: d.message_id,
                    size: d.size.ok_or(ImapError::Protocol)?,
                    received_at: d.received_at.ok_or(ImapError::Protocol)?,
                })
            })
            .collect()
    }

    /// Opens `mailbox` read-only unless this connection still has it open in the epoch `uidvalidity` (P20.06): user
    /// work may have opened another mailbox between two steps of a listing.
    pub(crate) async fn reopen(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
    ) -> Result<()> {
        self.require_auth()?;
        let epoch = match &self.selected {
            Some((name, state)) if name == mailbox => state.uidvalidity,
            _ => self.examine(mailbox).await?.uidvalidity,
        };
        if epoch == uidvalidity {
            Ok(())
        } else {
            Err(ImapError::UidValidityMismatch)
        }
    }

    /// The first step of a folder's first listing (P20.06): the cursor to commit with it and the UIDs to fetch with
    /// [`Self::listing_chunk`]. The commands are those of [`Self::delta`] without a cursor.
    pub(crate) async fn begin_listing(
        &mut self,
        mailbox: &MailboxName,
    ) -> Result<(FolderCursor, UidSet)> {
        self.require_auth()?;
        let qresync = self.caps.has("QRESYNC");
        let modseqs = qresync || self.caps.has("CONDSTORE");
        let enabled = qresync && self.enable_qresync().await?;
        let params = (modseqs && !enabled).then_some("(CONDSTORE)");
        let (state, _) = self.examine_with(mailbox, params).await?;
        let uids = self.list_uids(NonZeroU32::MIN, None, &state).await?;
        let cursor = FolderCursor {
            uidvalidity: state.uidvalidity,
            highest_modseq: state.highest_modseq.filter(|_| modseqs),
            uidnext: state.uidnext,
        };
        Ok((cursor, uids))
    }

    /// One command of a first listing: `items` of the messages in `chunk` (one of [`UidSet::fetch_chunks`]).
    pub(crate) async fn listing_chunk(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        chunk: &str,
        items: ListingItems,
    ) -> Result<Vec<FetchData>> {
        self.reopen(mailbox, uidvalidity).await?;
        let items = match (items, self.caps.gmail()) {
            (ListingItems::Flags, false) => "(UID FLAGS)",
            (ListingItems::Flags, true) => "(UID FLAGS X-GM-MSGID)",
            (ListingItems::Metadata, false) => "(UID RFC822.SIZE INTERNALDATE)",
            (ListingItems::Metadata, true) => {
                "(UID RFC822.SIZE INTERNALDATE X-GM-MSGID X-GM-THRID)"
            }
        };
        let (data, _) = self.uid_fetch(chunk, items, None, (1, u32::MAX)).await?;
        Ok(data)
    }

    async fn enable_qresync(&mut self) -> Result<bool> {
        if self.qresync_enabled {
            return Ok(true);
        }
        let done = self.command(&[Arg::Raw("ENABLE QRESYNC")]).await?;
        if done.status != crate::parse::Status::Ok {
            return Ok(false);
        }
        self.qresync_enabled = done
            .untagged
            .iter()
            .any(|u| matches!(u, Untagged::Enabled(e) if e.iter().any(|x| x == "QRESYNC")));
        Ok(self.qresync_enabled)
    }

    /// What changed in `target` since `cursor` (`None`: first listing). `known` is the backend's state of
    /// the folder in the cursor's epoch; it decides which messages are new and which keys become tombstones.
    pub async fn delta(
        &mut self,
        target: &FolderTarget,
        cursor: Option<&FolderCursor>,
        known: &KnownMessages,
        strategy: DeltaStrategy,
    ) -> Result<DeltaOutcome> {
        self.require_auth()?;
        let has_q = self.caps.has("QRESYNC");
        let has_c = self.caps.has("CONDSTORE") || has_q;
        let since = cursor.and_then(|c| c.highest_modseq.map(|m| (c.uidvalidity, m)));
        // The QRESYNC report is part of the EXAMINE answer, one line per changed message, so it cannot be split. It is
        // bounded only by the known UIDs sent along (P20.07b).
        let known_set = UidSet::from_uids(known.keys().copied());
        let names_known = !known_set.is_empty() && known_set.range_count() <= MAX_SET_RANGES;
        let small_report =
            since.is_none() || (names_known && known_set.len() <= u64::from(MAX_FETCH_UIDS));
        let mut mode = match strategy {
            DeltaStrategy::Auto if has_q && small_report => DeltaMode::Qresync,
            DeltaStrategy::Auto if has_c => DeltaMode::Condstore,
            DeltaStrategy::Auto | DeltaStrategy::Full => DeltaMode::Full,
            DeltaStrategy::Qresync if has_q => DeltaMode::Qresync,
            DeltaStrategy::Condstore if has_c => DeltaMode::Condstore,
            DeltaStrategy::Qresync | DeltaStrategy::Condstore => {
                return Err(ImapError::Unsupported);
            }
        };
        if mode == DeltaMode::Qresync && !self.enable_qresync().await? {
            if strategy == DeltaStrategy::Qresync {
                return Err(ImapError::Unsupported);
            }
            mode = DeltaMode::Condstore;
        }
        let params = match (mode, since) {
            (DeltaMode::Qresync, Some((uv, m))) => {
                let mut p = format!("(QRESYNC ({uv} {m}");
                if names_known {
                    p.push(' ');
                    p.push_str(&known_set.chunks(MAX_SET_RANGES)[0]);
                }
                p.push_str("))");
                Some(p)
            }
            (DeltaMode::Condstore, _) => Some("(CONDSTORE)".to_owned()),
            _ => None,
        };
        let (state, untagged) = self
            .examine_with(&target.mailbox, params.as_deref())
            .await?;
        let new_cursor = FolderCursor {
            uidvalidity: state.uidvalidity,
            highest_modseq: if mode == DeltaMode::Full {
                None
            } else {
                state.highest_modseq
            },
            uidnext: state.uidnext,
        };

        if let Some(c) = cursor
            && c.uidvalidity != state.uidvalidity
        {
            let fingerprints = self.fingerprints(&state).await?;
            return Ok(DeltaOutcome::UidValidityChanged {
                previous: c.uidvalidity,
                state,
                fingerprints,
                cursor: FolderCursor {
                    highest_modseq: None,
                    ..new_cursor
                },
            });
        }

        // Incremental only with a modseq on both sides that did not go backwards (it never does within
        // one epoch; a server that resets it gets a full compare).
        let incremental = match (since, state.highest_modseq) {
            (Some((_, old)), Some(now)) if mode != DeltaMode::Full && now >= old => Some(old),
            _ => None,
        };
        // Where the arrivals since the cursor start.
        let from = cursor
            .and_then(|c| c.uidnext)
            .or_else(|| known.keys().next_back().map(|u| u.get().saturating_add(1)))
            .unwrap_or(1)
            .max(1);
        let gmail = self.caps.gmail();
        let gm_items = if gmail { " X-GM-MSGID" } else { "" };
        let mut vanished_set = UidSet::default();
        let mut seen: Vec<FetchData> = Vec::new();
        let mut server_uids: Option<UidSet> = None;
        let used_mode;

        match (mode, incremental) {
            (DeltaMode::Qresync, Some(m)) => {
                used_mode = DeltaMode::Qresync;
                for u in untagged {
                    match u {
                        Untagged::Fetch { items, .. } => {
                            let d = fetch_data(&items)?;
                            if d.uid.is_some() {
                                if d.flags.is_none() {
                                    return Err(ImapError::Protocol);
                                }
                                seen.push(d);
                            }
                        }
                        Untagged::Vanished { uids, .. } => vanished_set.extend(&uids),
                        _ => {}
                    }
                }
                // A server may limit the resync report to the known UIDs (Stalwart does), so arrivals
                // since the cursor's UIDNEXT are fetched explicitly (duplicates with the report are fine).
                let items = format!("(UID FLAGS MODSEQ{gm_items})");
                let (arrived, other) = self.arrivals(from, &items, m, &state).await?;
                for u in other {
                    if let Untagged::Vanished { uids, .. } = u {
                        vanished_set.extend(&uids);
                    }
                }
                seen.extend(arrived);
            }
            (DeltaMode::Condstore, Some(m)) => {
                used_mode = DeltaMode::Condstore;
                let items = format!("(UID FLAGS MODSEQ{gm_items})");
                let (data, other) = self.changed(&items, m, &state).await?;
                let mut expunged_during = false;
                let mut exists = state.exists;
                for u in other {
                    match u {
                        Untagged::Exists(n) => exists = n,
                        Untagged::Expunge(_) => expunged_during = true,
                        Untagged::Vanished { uids, .. } => {
                            expunged_during = true;
                            vanished_set.extend(&uids);
                        }
                        _ => {}
                    }
                }
                let new_count = data
                    .iter()
                    .filter(|d| d.uid.is_some_and(|u| !known.contains_key(&u)))
                    .count();
                seen = data;
                if expunged_during || exists as usize != known.len() + new_count {
                    server_uids = Some(self.list_uids(NonZeroU32::MIN, None, &state).await?);
                }
            }
            _ => {
                used_mode = DeltaMode::Full;
                let items = format!("(UID FLAGS{gm_items})");
                let all = self.list_from(&items, NonZeroU32::MIN, &state).await?;
                server_uids = Some(UidSet::from_uids(all.iter().filter_map(|d| d.uid)));
                seen = all
                    .into_iter()
                    .filter(|d| {
                        let uid = d.uid.expect("listed with UID");
                        known.get(&uid).is_none_or(|k| Some(k.flags) != d.flags)
                    })
                    .collect();
            }
        }

        // Tombstones: known UIDs the server reports as vanished or no longer lists.
        let vanished: Vec<ImapKey> = known
            .iter()
            .filter(|(uid, _)| {
                vanished_set.contains(**uid)
                    || server_uids.as_ref().is_some_and(|s| !s.contains(**uid))
            })
            .map(|(uid, k)| self.key(target, state.uidvalidity, *uid, k.gm_msgid))
            .collect();
        let gone: BTreeSet<NonZeroU32> = vanished.iter().map(|k| k.uid).collect();

        let mut changes: BTreeMap<NonZeroU32, MessageChange> = BTreeMap::new();
        // Later reports of the same UID win (the arrivals fetch comes after the resync report).
        for d in seen {
            let uid = d.uid.expect("filtered");
            if gone.contains(&uid) || vanished_set.contains(uid) {
                continue;
            }
            let flags = d.flags.ok_or(ImapError::Protocol)?;
            let gm = d
                .gm_msgid
                .or_else(|| known.get(&uid).and_then(|k| k.gm_msgid));
            changes.insert(
                uid,
                MessageChange {
                    key: self.key(target, state.uidvalidity, uid, gm),
                    flags,
                    modseq: d.modseq,
                    new: None,
                },
            );
        }

        // Metadata of the messages the backend does not know yet.
        let new_uids =
            UidSet::from_uids(changes.keys().copied().filter(|u| !known.contains_key(u)));
        if !new_uids.is_empty() {
            let items = if gmail {
                "(UID RFC822.SIZE INTERNALDATE X-GM-MSGID X-GM-THRID)"
            } else {
                "(UID RFC822.SIZE INTERNALDATE)"
            };
            let (data, _) = self.fetch_uids(&new_uids, items, None).await?;
            let meta: BTreeMap<NonZeroU32, FetchData> = data
                .into_iter()
                .filter_map(|d| d.uid.map(|uid| (uid, d)))
                .collect();
            changes.retain(|uid, change| {
                if known.contains_key(uid) {
                    return true;
                }
                // Expunged between the two commands: nothing to add (it was never known, so no tombstone).
                let Some(d) = meta.get(uid) else { return false };
                let (Some(size), Some(received_at)) = (d.size, d.received_at) else {
                    return false;
                };
                if gmail && change.key.gm_msgid.is_none() {
                    change.key.gm_msgid = d.gm_msgid;
                }
                change.new = Some(NewMessage {
                    size,
                    received_at,
                    gm_thrid: if gmail { d.gm_thrid } else { None },
                });
                true
            });
        }

        Ok(DeltaOutcome::Delta(FolderDelta {
            mode: used_mode,
            state,
            changes: changes.into_values().collect(),
            vanished,
            cursor: new_cursor,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_date() {
        // 1996-07-17 09:44:25 UTC.
        assert_eq!(
            parse_internal_date(b"17-Jul-1996 02:44:25 -0700"),
            Some(Timestamp(837_596_665_000))
        );
        assert_eq!(
            parse_internal_date(b" 9-Dec-2026 10:00:00 +0000"),
            parse_internal_date(b"09-Dec-2026 13:00:00 +0300")
        );
        assert_eq!(
            parse_internal_date(b"01-Jan-1970 00:00:00 +0000"),
            Some(Timestamp(0))
        );
        for bad in [
            &b"32-Jan-2026 00:00:00 +0000"[..],
            b"01-Foo-2026 00:00:00 +0000",
            b"01-Jan-2026 24:00:00 +0000",
            b"01-Jan-2026 00:00:00 0000",
            b"garbage",
        ] {
            assert_eq!(parse_internal_date(bad), None);
        }
    }

    #[test]
    fn message_id_header() {
        assert_eq!(
            header_message_id(b"Message-ID: <a@b.test>\r\n\r\n").as_deref(),
            Some(&b"<a@b.test>"[..])
        );
        assert_eq!(
            header_message_id(b"message-id:\r\n  <folded@b.test>\r\n\r\n").as_deref(),
            Some(&b"<folded@b.test>"[..])
        );
        assert_eq!(header_message_id(b"\r\n"), None);
        assert_eq!(header_message_id(b"Message-ID:   \r\n\r\n"), None);
    }

    #[test]
    fn cursor_round_trip() {
        let c = FolderCursor {
            uidvalidity: NonZeroU32::new(77).unwrap(),
            highest_modseq: Some(12_345),
            uidnext: None,
        };
        assert_eq!(c.to_opaque().expose(), "imap1.77.12345.-");
        assert_eq!(FolderCursor::from_opaque(&c.to_opaque()), Some(c));
        for bad in [
            "imap1.0.1.1",
            "imap2.1.1.1",
            "imap1.1.x.1",
            "imap1.1.1",
            "imap1.1.1.1.1",
            "imap1.1..1",
        ] {
            assert_eq!(
                FolderCursor::from_opaque(&OpaqueCursor::new(bad).unwrap()),
                None,
                "{bad}"
            );
        }
    }
}
