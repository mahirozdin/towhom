// SPDX-License-Identifier: AGPL-3.0-only
//! Mutations of one mailbox opened read-write with [`ImapSession::select`] (P7.07, blueprint §7.5,
//! `.claude/rules/sync-send.md`): desired-state flags, `MOVE`/`UIDPLUS`, copy + safe delete, archive and
//! permanent delete — never a global `EXPUNGE`.
//!
//! These are the primitives a **human** action (or an approved agent action, I-08) is executed with by the
//! action worker. Classification, virtual boxes, Screener and snooze never call them (I-07, ADR-0019).
//!
//! * Every call names the UIDVALIDITY its UIDs belong to; a different epoch in the selected mailbox is
//!   [`ImapError::UidValidityMismatch`] and nothing is sent (a UID of an old epoch may name another message).
//! * Flags are a desired state (`+FLAGS.SILENT` / `-FLAGS.SILENT`, never a toggle), so a replay is harmless.
//! * Move: `UID MOVE` when the server has `MOVE` (RFC 6851); otherwise `UID COPY`, `\Deleted` on exactly the
//!   copied UIDs and `UID EXPUNGE` of exactly those UIDs when the server has `UIDPLUS` (RFC 4315). Without
//!   `UIDPLUS` the source copies stay flagged `\Deleted` (another client's or the server's expunge removes
//!   them): a plain `EXPUNGE` would also remove messages someone else marked, so it is never sent.
//! * A move without `MOVE` that is asked for again (the connection was lost between the copy and the removal) does not
//!   copy again: the destination is asked first for an identical message, which then is the copy (P20 review r2).
//! * The new UIDs come from `COPYUID` (both sets in server order); without it the caller re-identifies the
//!   copies in the next delta (`mapping` is empty and [`MoveOutcome::dest_uidvalidity`] is `None`).
//! * Archive ([`archive_target`]): a folder chosen by the preset or the user, else on Gmail the `\All` folder,
//!   else the `\Archive` special-use folder; with none of them archive is unavailable. On Gmail it is always a
//!   `UID MOVE` out of INBOX (ADR-0031): a label store is answered `OK` and changes nothing there, and what
//!   `\Deleted` + `EXPUNGE` does depends on an account setting, so without `MOVE` archive is unavailable.

use std::num::NonZeroU32;

use crate::capability::ImapCapabilities;
use crate::error::{ImapError, Result};
use crate::fetch::RawSection;
use crate::mailbox::{Mailbox, MailboxName, MailboxState, SpecialUse};
use crate::parse::{Code, Status, Untagged};
use crate::search::SearchQuery;
use crate::session::{ImapSession, refusal};
use crate::uidset::UidSet;
use crate::wire::Arg;

/// Ranges per command (keeps every command line far below server limits).
const CHUNK_RANGES: usize = 200;
/// The newest messages of one size that are compared when looking for an earlier copy.
const COPIES_COMPARED: usize = 20;
/// What a FETCH response holds beside the message, at most.
const FETCH_OVERHEAD: u64 = 4096;

/// A system flag the user can set or clear.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SystemFlag {
    /// `\Seen` (read).
    Seen,
    /// `\Flagged` (starred).
    Flagged,
    /// `\Answered`.
    Answered,
    /// `\Draft`.
    Draft,
}

impl SystemFlag {
    fn atom(self) -> &'static str {
        match self {
            Self::Seen => "\\Seen",
            Self::Flagged => "\\Flagged",
            Self::Answered => "\\Answered",
            Self::Draft => "\\Draft",
        }
    }
}

/// How a move was carried out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveMethod {
    /// Atomic `UID MOVE` (RFC 6851).
    Move,
    /// `UID COPY` + `\Deleted` + `UID EXPUNGE` of exactly the copied UIDs (UIDPLUS).
    CopyExpunge,
    /// `UID COPY` only (a copy; the source is unchanged).
    Copy,
    /// `UID COPY` + `\Deleted` on exactly the copied UIDs, not expunged (no UIDPLUS: a plain `EXPUNGE`
    /// would remove other messages marked `\Deleted`).
    CopyMarkDeleted,
}

/// Result of a move or copy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MoveOutcome {
    /// How it was done.
    pub method: MoveMethod,
    /// The destination's UIDVALIDITY from `COPYUID`; `None` when the server did not report it.
    pub dest_uidvalidity: Option<NonZeroU32>,
    /// `(source UID, destination UID)` pairs from `COPYUID`, sorted by source UID; source UIDs that no longer
    /// existed are simply absent. Empty without `COPYUID`.
    pub mapping: Vec<(NonZeroU32, NonZeroU32)>,
}

/// Result of a permanent delete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeleteOutcome {
    /// `\Deleted` + `UID EXPUNGE` of exactly these UIDs.
    Expunged,
    /// Flagged `\Deleted` only (no UIDPLUS); the messages disappear on the next server-side expunge.
    MarkedDeleted,
}

/// Where archive puts a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ArchiveTarget {
    /// Gmail: `UID MOVE` from INBOX to this mailbox, the one with the `\All` special use (its name is localized).
    AllMail(MailboxName),
    /// Move to this folder.
    Folder(MailboxName),
    /// No archive folder and no label model: the UI offers no archive for this account.
    Unavailable,
}

/// Chooses the archive behaviour: `chosen` (from the provider preset or the user's setting) when it is a
/// selectable mailbox of the account; else on Gmail the `\All` folder; else the `\Archive` special-use folder;
/// else [`ArchiveTarget::Unavailable`]. A chosen folder that does not exist (renamed, deleted) is not
/// silently replaced by another folder: the result is `Unavailable` until the setting is fixed. Gmail without
/// `MOVE`, or with `\All` hidden from IMAP and nothing chosen, has no archive.
pub fn archive_target(
    caps: &ImapCapabilities,
    mailboxes: &[Mailbox],
    chosen: Option<&MailboxName>,
) -> ArchiveTarget {
    if caps.gmail() && !caps.has("MOVE") {
        return ArchiveTarget::Unavailable;
    }
    if let Some(name) = chosen {
        return if mailboxes.iter().any(|m| m.selectable() && m.name() == name) {
            ArchiveTarget::Folder(name.clone())
        } else {
            ArchiveTarget::Unavailable
        };
    }
    let special = |wanted: SpecialUse| {
        mailboxes
            .iter()
            .find(|m| m.selectable() && m.special_use() == Some(wanted))
            .map(|m| m.name().clone())
    };
    if caps.gmail() {
        special(SpecialUse::All).map(ArchiveTarget::AllMail)
    } else {
        special(SpecialUse::Archive).map(ArchiveTarget::Folder)
    }
    .unwrap_or(ArchiveTarget::Unavailable)
}

/// Expands `COPYUID` sets in order, bounded by `max` UIDs (the number of UIDs the command named).
pub(crate) fn expand(ranges: &[(u32, u32)], max: u64) -> Result<Vec<NonZeroU32>> {
    let total: u64 = ranges
        .iter()
        .map(|(a, b)| u64::from(*b) - u64::from(*a) + 1)
        .sum();
    if total > max {
        return Err(ImapError::Protocol);
    }
    let mut out = Vec::with_capacity(usize::try_from(total).unwrap_or(0));
    for (a, b) in ranges {
        for u in *a..=*b {
            out.push(NonZeroU32::new(u).ok_or(ImapError::Protocol)?);
        }
    }
    Ok(out)
}

/// `(UIDVALIDITY, source ranges, destination ranges)` of a `COPYUID` code.
type CopyUid<'a> = (u32, &'a [(u32, u32)], &'a [(u32, u32)]);

/// Collects `COPYUID` from a command's untagged `OK` lines (MOVE) and its tagged code (COPY).
fn copyuid<'a>(untagged: &'a [Untagged], tagged: &'a Option<Code>) -> Option<CopyUid<'a>> {
    let from = |c: &'a Code| match c {
        Code::CopyUid {
            uidvalidity,
            source,
            dest,
        } => Some((*uidvalidity, source.as_slice(), dest.as_slice())),
        _ => None,
    };
    tagged.as_ref().and_then(from).or_else(|| {
        untagged.iter().find_map(|u| match u {
            Untagged::Status {
                status: Status::Ok,
                code: Some(c),
            } => from(c),
            _ => None,
        })
    })
}

impl ImapSession {
    /// Opens `name` read-write (`SELECT`) for mutations. Only an action worker executing a human-initiated
    /// (or approved) action does this; sync, delta and IDLE use read-only `EXAMINE` (I-07).
    pub async fn select(&mut self, name: &MailboxName) -> Result<MailboxState> {
        let (state, _) = self.open_mailbox("SELECT", name, None).await?;
        if !self.writable {
            return Err(ImapError::PermissionDenied);
        }
        Ok(state)
    }

    /// The selected mailbox, checked: opened read-write and in the caller's UIDVALIDITY epoch.
    fn writable_mailbox(&self, uidvalidity: NonZeroU32) -> Result<MailboxName> {
        self.require_auth()?;
        let (name, state) = self.selected.as_ref().ok_or(ImapError::NotSelected)?;
        if !self.writable {
            return Err(ImapError::NotSelected);
        }
        if state.uidvalidity != uidvalidity {
            return Err(ImapError::UidValidityMismatch);
        }
        Ok(name.clone())
    }

    async fn uid_command(
        &mut self,
        verb: &str,
        set: &str,
        rest: &[Arg<'_>],
    ) -> Result<crate::session::Done> {
        let mut args = vec![Arg::Raw(verb), Arg::Raw(set)];
        args.extend_from_slice(rest);
        let done = self.command(&args).await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        Ok(done)
    }

    async fn store(&mut self, set: &UidSet, item: &str) -> Result<()> {
        for chunk in set.chunks(CHUNK_RANGES) {
            self.uid_command("UID STORE", &chunk, &[Arg::Raw(item)])
                .await?;
        }
        Ok(())
    }

    /// Sets (`value = true`) or clears `flag` on `uids` — a desired state, so replays are harmless.
    pub async fn set_flag(
        &mut self,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        flag: SystemFlag,
        value: bool,
    ) -> Result<()> {
        self.writable_mailbox(uidvalidity)?;
        let set = UidSet::from_uids(uids.iter().copied());
        if set.is_empty() {
            return Ok(());
        }
        let sign = if value { '+' } else { '-' };
        self.store(&set, &format!("{sign}FLAGS.SILENT ({})", flag.atom()))
            .await
    }

    /// Copies `uids` to `dest` (`UID COPY`); the source is unchanged.
    pub async fn copy(
        &mut self,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        dest: &MailboxName,
    ) -> Result<MoveOutcome> {
        self.writable_mailbox(uidvalidity)?;
        let set = UidSet::from_uids(uids.iter().copied());
        self.transfer("UID COPY", &set, dest, MoveMethod::Copy)
            .await
    }

    async fn transfer(
        &mut self,
        verb: &str,
        set: &UidSet,
        dest: &MailboxName,
        method: MoveMethod,
    ) -> Result<MoveOutcome> {
        let mut outcome = MoveOutcome {
            method,
            dest_uidvalidity: None,
            mapping: Vec::new(),
        };
        let mut complete = true;
        for chunk in set.chunks(CHUNK_RANGES) {
            let named = UidSet::parse(&chunk)?.len();
            let done = self
                .uid_command(verb, &chunk, &[Arg::Str(dest.as_bytes())])
                .await
                .map_err(|e| match e {
                    // `[TRYCREATE]`: the destination does not exist (RFC 3501 §6.4.7).
                    ImapError::CommandRefused => ImapError::NoSuchMailbox,
                    other => other,
                })?;
            match copyuid(&done.untagged, &done.code) {
                Some((uv, source, dest_set)) if complete => {
                    let src = expand(source, named)?;
                    let dst = expand(dest_set, named)?;
                    let uv = NonZeroU32::new(uv).ok_or(ImapError::Protocol)?;
                    if src.len() != dst.len() || outcome.dest_uidvalidity.is_some_and(|v| v != uv) {
                        return Err(ImapError::Protocol);
                    }
                    outcome.dest_uidvalidity = Some(uv);
                    outcome.mapping.extend(src.into_iter().zip(dst));
                }
                _ => complete = false,
            }
        }
        if !complete {
            // A partial mapping would look complete to the caller: report none.
            outcome.dest_uidvalidity = None;
            outcome.mapping.clear();
        }
        outcome.mapping.sort_by_key(|(s, _)| *s);
        outcome.mapping.dedup_by_key(|(s, _)| *s);
        Ok(outcome)
    }

    /// Moves `uids` to `dest`: `UID MOVE` when available, else copy + safe delete (see the module docs).
    /// Moving to the selected mailbox itself is refused ([`ImapError::InvalidRequest`]).
    pub async fn move_messages(
        &mut self,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        dest: &MailboxName,
    ) -> Result<MoveOutcome> {
        let source = self.writable_mailbox(uidvalidity)?;
        if &source == dest {
            return Err(ImapError::InvalidRequest);
        }
        let set = UidSet::from_uids(uids.iter().copied());
        let has_move = self.caps.has("MOVE");
        let uidplus = self.caps.has("UIDPLUS");
        if set.is_empty() {
            return Ok(MoveOutcome {
                method: if has_move {
                    MoveMethod::Move
                } else if uidplus {
                    MoveMethod::CopyExpunge
                } else {
                    MoveMethod::CopyMarkDeleted
                },
                dest_uidvalidity: None,
                mapping: Vec::new(),
            });
        }
        if has_move {
            return self
                .transfer("UID MOVE", &set, dest, MoveMethod::Move)
                .await;
        }
        let method = if uidplus {
            MoveMethod::CopyExpunge
        } else {
            MoveMethod::CopyMarkDeleted
        };
        // The copy completed (tagged OK) before anything is marked: a failure up to here leaves the source
        // untouched; a failure after it leaves both copies, never neither. The next try finds that copy.
        let (epoch, copied) = self.copied_before(&source, uidvalidity, &set, dest).await?;
        let fresh = set.without(copied.iter().map(|(s, _)| *s));
        let mut outcome = MoveOutcome {
            method,
            dest_uidvalidity: epoch,
            mapping: Vec::new(),
        };
        if !fresh.is_empty() {
            outcome = self.transfer("UID COPY", &fresh, dest, method).await?;
        }
        // When the server did not say where the others went, the mapping stays empty: a partial one would look complete.
        if outcome.dest_uidvalidity == epoch {
            outcome.mapping.extend(copied);
            outcome.mapping.sort_by_key(|(s, _)| *s);
        }
        self.remove(&set, uidplus).await?;
        Ok(outcome)
    }

    /// The messages of `set` that `dest` already holds, as `(source UID, destination UID)` with the epoch of `dest`:
    /// an earlier move copied them and was lost before it removed them. Only an identical message counts, not one with
    /// the same `Message-ID` (the revisions of a draft share it), and not one marked `\Deleted`. One too large to be
    /// read whole is not looked for. The source is selected again afterwards.
    async fn copied_before(
        &mut self,
        source: &MailboxName,
        uidvalidity: NonZeroU32,
        set: &UidSet,
        dest: &MailboxName,
    ) -> Result<(Option<NonZeroU32>, Vec<(NonZeroU32, NonZeroU32)>)> {
        let (sizes, _) = self.fetch_uids(set, "(UID RFC822.SIZE)", None).await?;
        let mut epoch = None;
        let mut copied = Vec::new();
        for d in sizes {
            let (Some(uid), Some(size)) = (d.uid, d.size) else {
                continue;
            };
            if size == 0 || size + FETCH_OVERHEAD > self.limits.max_response as u64 {
                continue;
            }
            match self.identical(source, uidvalidity, (uid, size), dest).await {
                Ok(Some((e, copy))) => {
                    epoch = Some(e);
                    copied.push((uid, copy));
                }
                Ok(None) => {}
                // A destination that cannot be opened or searched: the copy itself says what is wrong with it.
                Err(
                    ImapError::NoSuchMailbox
                    | ImapError::MailboxUnavailable
                    | ImapError::CommandRefused
                    | ImapError::CommandRejected,
                ) => {}
                Err(e) => return Err(e),
            }
        }
        if !self.writable {
            self.select(source).await?;
            self.writable_mailbox(uidvalidity)?;
        }
        Ok((epoch, copied))
    }

    /// The newest message of `dest` with the bytes of `source`'s message `uid` of `size` octets, with the epoch of
    /// `dest`.
    async fn identical(
        &mut self,
        source: &MailboxName,
        uidvalidity: NonZeroU32,
        (uid, size): (NonZeroU32, u64),
        dest: &MailboxName,
    ) -> Result<Option<(NonZeroU32, NonZeroU32)>> {
        let Some((below, above)) = u32::try_from(size)
            .ok()
            .and_then(|n| Some((n.checked_sub(1)?, n.checked_add(1)?)))
        else {
            return Ok(None);
        };
        let epoch = self.examine(dest).await?.uidvalidity;
        let same_size = SearchQuery::And(vec![
            SearchQuery::Undeleted,
            SearchQuery::Larger(below),
            SearchQuery::Smaller(above),
        ]);
        let found = self.search(&same_size, COPIES_COMPARED).await?;
        if found.uids.is_empty() {
            return Ok(None);
        }
        let Some((_, wanted)) = self
            .fetch_raw(source, uidvalidity, uid, RawSection::Full)
            .await?
        else {
            return Ok(None);
        };
        for copy in found.uids.into_iter().rev() {
            let there = self.fetch_raw(dest, epoch, copy, RawSection::Full).await?;
            if there.is_some_and(|(_, raw)| raw == wanted) {
                return Ok(Some((epoch, copy)));
            }
        }
        Ok(None)
    }

    /// `\Deleted` on exactly `set`, then `UID EXPUNGE` of exactly `set` when the server has UIDPLUS.
    async fn remove(&mut self, set: &UidSet, uidplus: bool) -> Result<DeleteOutcome> {
        self.store(set, "+FLAGS.SILENT (\\Deleted)").await?;
        if !uidplus {
            return Ok(DeleteOutcome::MarkedDeleted);
        }
        for chunk in set.chunks(CHUNK_RANGES) {
            self.uid_command("UID EXPUNGE", &chunk, &[]).await?;
        }
        Ok(DeleteOutcome::Expunged)
    }

    /// Permanently deletes `uids` from the selected mailbox (the user emptied Trash or chose "delete
    /// forever"; a plain delete is a move to Trash). Never a global `EXPUNGE`.
    pub async fn delete_permanently(
        &mut self,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
    ) -> Result<DeleteOutcome> {
        self.writable_mailbox(uidvalidity)?;
        let set = UidSet::from_uids(uids.iter().copied());
        let uidplus = self.caps.has("UIDPLUS");
        if set.is_empty() {
            return Ok(if uidplus {
                DeleteOutcome::Expunged
            } else {
                DeleteOutcome::MarkedDeleted
            });
        }
        self.remove(&set, uidplus).await
    }

    /// Archives `uids` of the selected mailbox per `target` (from [`archive_target`]) and returns the move
    /// outcome. Archiving a message that is already in the archive folder is a no-op (`None`). On Gmail only
    /// `UID MOVE` is used; without `MOVE` nothing is sent.
    pub async fn archive(
        &mut self,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        target: &ArchiveTarget,
    ) -> Result<Option<MoveOutcome>> {
        let source = self.writable_mailbox(uidvalidity)?;
        match target {
            ArchiveTarget::Unavailable => Err(ImapError::InvalidRequest),
            ArchiveTarget::Folder(dest) if *dest == source => Ok(None),
            ArchiveTarget::Folder(_) if self.caps.gmail() && !self.caps.has("MOVE") => {
                Err(ImapError::Unsupported)
            }
            ArchiveTarget::AllMail(_) if !self.caps.gmail() || !self.caps.has("MOVE") => {
                Err(ImapError::Unsupported)
            }
            // The copy that leaves is the one in INBOX.
            ArchiveTarget::AllMail(_) if !source.is_inbox() => Err(ImapError::NotSelected),
            ArchiveTarget::Folder(dest) | ArchiveTarget::AllMail(dest) => {
                self.move_messages(uidvalidity, uids, dest).await.map(Some)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nz(n: u32) -> NonZeroU32 {
        NonZeroU32::new(n).unwrap()
    }

    #[test]
    fn expand_keeps_order_and_bound() {
        assert_eq!(
            expand(&[(304, 304), (319, 320), (9, 9)], 4).unwrap(),
            [304, 319, 320, 9].map(nz)
        );
        assert_eq!(expand(&[(1, 5)], 4), Err(ImapError::Protocol));
        assert_eq!(expand(&[(1, u32::MAX)], 10), Err(ImapError::Protocol));
    }

    #[test]
    fn flag_atoms() {
        assert_eq!(SystemFlag::Seen.atom(), "\\Seen");
        assert_eq!(SystemFlag::Flagged.atom(), "\\Flagged");
    }
}
