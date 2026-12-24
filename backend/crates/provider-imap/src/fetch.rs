// SPDX-License-Identifier: AGPL-3.0-only
//! Transient message reads for the worker adapter (P8.22; blueprint §8.2 scoped bodies, I-06, I-07).
//!
//! [`ImapSession::fetch_raw`] reads one message (header block or the whole message) by its canonical key in a
//! read-only `EXAMINE` with `BODY.PEEK` — never `\Seen`-setting — and refuses a key of another UIDVALIDITY epoch.
//! [`ImapSession::fetch_thread_headers`] reads the threading header fields (`Message-ID`, `In-Reply-To`,
//! `References`, `Subject`) of a batch of UIDs; [`ImapSession::fetch_gm_msgids`] Gmail's `X-GM-MSGID` of a
//! batch (search hits, P8.34). The bytes are handed to the caller and never stored here.

use std::collections::BTreeMap;
use std::num::NonZeroU32;

use domain::mail::MessageFlags;

use crate::delta::fetch_data;
use crate::error::{ImapError, Result};
use crate::mailbox::MailboxName;
use crate::parse::{Status, Untagged, Value};
use crate::session::{ImapSession, refusal};
use crate::uidset::UidSet;
use crate::wire::Arg;

/// How much of a message [`ImapSession::fetch_raw`] reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RawSection {
    /// `BODY.PEEK[HEADER]`: the header block.
    Header,
    /// `BODY.PEEK[]`: the whole message.
    Full,
}

/// The bytes of a `BODY[…]` item of one FETCH response, when present.
fn section_bytes(items: &[Value]) -> Option<Vec<u8>> {
    items.chunks(2).find_map(|pair| match pair {
        [Value::Atom(name), Value::Str(bytes)]
            if name.to_ascii_uppercase().starts_with("BODY[") =>
        {
            Some(bytes.clone())
        }
        _ => None,
    })
}

impl ImapSession {
    /// Reads message `uid` of `mailbox` read-only. `Ok(None)` when the mailbox is in another UIDVALIDITY epoch
    /// (the key is stale) or the UID no longer exists. Returns the flags at fetch time and the bytes.
    pub async fn fetch_raw(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        uid: NonZeroU32,
        section: RawSection,
    ) -> Result<Option<(MessageFlags, Vec<u8>)>> {
        self.require_auth()?;
        let state = self.examine(mailbox).await?;
        if state.uidvalidity != uidvalidity {
            return Ok(None);
        }
        let items = match section {
            RawSection::Header => "(UID FLAGS BODY.PEEK[HEADER])",
            RawSection::Full => "(UID FLAGS BODY.PEEK[])",
        };
        let set = uid.to_string();
        let done = self
            .command(&[Arg::Raw("UID FETCH"), Arg::Raw(&set), Arg::Raw(items)])
            .await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        for u in done.untagged {
            let Untagged::Fetch { items, .. } = u else {
                continue;
            };
            let data = fetch_data(&items)?;
            if data.uid != Some(uid) {
                continue;
            }
            let Some(bytes) = section_bytes(&items) else {
                continue;
            };
            return Ok(Some((data.flags.unwrap_or_default(), bytes)));
        }
        Ok(None)
    }

    /// The threading header block (`Message-ID`, `In-Reply-To`, `References`, `Subject`) of each of `uids` in
    /// `mailbox`, read-only. UIDs that no longer exist are absent; an empty map when the mailbox is in another
    /// UIDVALIDITY epoch.
    pub async fn fetch_thread_headers(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
    ) -> Result<BTreeMap<NonZeroU32, Vec<u8>>> {
        self.require_auth()?;
        let mut out = BTreeMap::new();
        if uids.is_empty() {
            return Ok(out);
        }
        let state = self.examine(mailbox).await?;
        if state.uidvalidity != uidvalidity {
            return Ok(out);
        }
        let set = UidSet::from_uids(uids.iter().copied());
        for chunk in set.fetch_chunks() {
            out.extend(self.thread_header_chunk(&chunk, &set).await?);
        }
        Ok(out)
    }

    /// One command of [`Self::fetch_thread_headers`] on the open mailbox: the messages of `chunk` (one of the
    /// [`UidSet::fetch_chunks`] of `wanted`).
    pub(crate) async fn thread_header_chunk(
        &mut self,
        chunk: &str,
        wanted: &UidSet,
    ) -> Result<BTreeMap<NonZeroU32, Vec<u8>>> {
        let mut out = BTreeMap::new();
        let done = self
            .command(&[
                Arg::Raw("UID FETCH"),
                Arg::Raw(chunk),
                Arg::Raw(
                    "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES SUBJECT)])",
                ),
            ])
            .await?;
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        for u in done.untagged {
            let Untagged::Fetch { items, .. } = u else {
                continue;
            };
            let data = fetch_data(&items)?;
            let Some(uid) = data.uid.filter(|u| wanted.contains(*u)) else {
                continue;
            };
            if let Some(bytes) = section_bytes(&items) {
                out.insert(uid, bytes);
            }
        }
        Ok(out)
    }

    /// Gmail's `X-GM-MSGID` of each of `uids` in the mailbox opened by [`ImapSession::examine`] (P8.34): the
    /// identity part a search result lacks when no sync ran in this process. Read-only (`UID` and `X-GM-MSGID`
    /// only, nothing that sets `\Seen`); UIDs that no longer exist are absent; an empty map on a server
    /// without `X-GM-EXT-1`.
    pub async fn fetch_gm_msgids(
        &mut self,
        uids: &[NonZeroU32],
    ) -> Result<BTreeMap<NonZeroU32, u64>> {
        self.require_auth()?;
        let mut out = BTreeMap::new();
        if uids.is_empty() || !self.caps.gmail() {
            return Ok(out);
        }
        let wanted: std::collections::BTreeSet<NonZeroU32> = uids.iter().copied().collect();
        let set = UidSet::from_uids(uids.iter().copied());
        for chunk in set.fetch_chunks() {
            let done = self
                .command(&[
                    Arg::Raw("UID FETCH"),
                    Arg::Raw(&chunk),
                    Arg::Raw("(UID X-GM-MSGID)"),
                ])
                .await?;
            if done.status != Status::Ok {
                return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
            }
            for u in done.untagged {
                let Untagged::Fetch { items, .. } = u else {
                    continue;
                };
                let data = fetch_data(&items)?;
                // An unsolicited FETCH (a flag change the server pushes) carries no UID: not an identity.
                if let (Some(uid), Some(gm)) =
                    (data.uid.filter(|u| wanted.contains(u)), data.gm_msgid)
                {
                    out.insert(uid, gm);
                }
            }
        }
        Ok(out)
    }
}
