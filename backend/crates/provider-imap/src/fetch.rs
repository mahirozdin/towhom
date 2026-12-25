// SPDX-License-Identifier: AGPL-3.0-only
//! Transient message reads for the worker adapter (P8.22; blueprint §8.2 scoped bodies, I-06, I-07).
//!
//! [`ImapSession::fetch_raw`] reads one message (header block or the whole message) by its canonical key with
//! `BODY.PEEK` — never `\Seen`-setting — and refuses a key of another UIDVALIDITY epoch. It opens the mailbox
//! read-only (`EXAMINE`) unless the connection still has it open (P20.08).
//! [`ImapSession::fetch_envelope_headers`] reads the envelope header fields of many messages in one command.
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

/// The FETCH items of an envelope header read (P20.08, ADR-0032).
const ENVELOPE_ITEMS: &str =
    "(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SENDER TO CC BCC REPLY-TO SUBJECT DATE)])";

impl ImapSession {
    /// Reads message `uid` of `mailbox` without changing it. `Ok(None)` when the mailbox is in another UIDVALIDITY
    /// epoch (the key is stale) or the UID no longer exists. Returns the flags at fetch time and the bytes. A
    /// mailbox this connection still has open is not opened again (P20.08a, [`Self::fetch_sections`]).
    pub async fn fetch_raw(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        uid: NonZeroU32,
        section: RawSection,
    ) -> Result<Option<(MessageFlags, Vec<u8>)>> {
        let items = match section {
            RawSection::Header => "(UID FLAGS BODY.PEEK[HEADER])",
            RawSection::Full => "(UID FLAGS BODY.PEEK[])",
        };
        let set = UidSet::from_uids([uid]);
        let mut found = self
            .fetch_sections(mailbox, uidvalidity, &set, items)
            .await?;
        Ok(found.remove(&uid))
    }

    /// The flags and the envelope header fields (addresses, subject, date) of each of `uids` in `mailbox` (P20.08b):
    /// at most one `EXAMINE` and one `UID FETCH` per 500 messages while every message is there. A message that is gone
    /// or whose fields the server does not answer is absent.
    pub async fn fetch_envelope_headers(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
    ) -> Result<BTreeMap<NonZeroU32, (MessageFlags, Vec<u8>)>> {
        let set = UidSet::from_uids(uids.iter().copied());
        self.fetch_sections(mailbox, uidvalidity, &set, ENVELOPE_ITEMS)
            .await
    }

    /// `items` (one body section) of the messages `uids` of `mailbox` in the epoch `uidvalidity`; nothing in another
    /// epoch. A mailbox that is open in that epoch is read as it is. When a message is not found there, the mailbox is
    /// opened again once and the missing ones are asked for once more: a session may not see new mail yet.
    async fn fetch_sections(
        &mut self,
        mailbox: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &UidSet,
        items: &str,
    ) -> Result<BTreeMap<NonZeroU32, (MessageFlags, Vec<u8>)>> {
        self.require_auth()?;
        let mut out = BTreeMap::new();
        let open = matches!(&self.selected, Some((name, state))
            if name == mailbox && state.uidvalidity == uidvalidity);
        if open {
            match self.fetch_open(uids, items).await {
                Ok(found) => out = found,
                // The server may refuse a message that was expunged under this session.
                Err(ImapError::CommandRefused) => {}
                Err(e) => return Err(e),
            }
            if out.len() as u64 >= uids.len() {
                return Ok(out);
            }
        }
        if self.examine(mailbox).await?.uidvalidity != uidvalidity {
            return Ok(BTreeMap::new());
        }
        let missing = uids.without(out.keys().copied());
        out.extend(self.fetch_open(&missing, items).await?);
        Ok(out)
    }

    /// `items` of the messages `uids` of the open mailbox.
    async fn fetch_open(
        &mut self,
        uids: &UidSet,
        items: &str,
    ) -> Result<BTreeMap<NonZeroU32, (MessageFlags, Vec<u8>)>> {
        let mut out = BTreeMap::new();
        for chunk in uids.fetch_chunks() {
            let done = self
                .command(&[Arg::Raw("UID FETCH"), Arg::Raw(&chunk), Arg::Raw(items)])
                .await?;
            if done.status != Status::Ok {
                return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
            }
            for u in done.untagged {
                let Untagged::Fetch { items, .. } = u else {
                    continue;
                };
                let data = fetch_data(&items)?;
                let Some(uid) = data.uid.filter(|u| uids.contains(*u)) else {
                    continue;
                };
                if let Some(bytes) = section_bytes(&items) {
                    out.insert(uid, (data.flags.unwrap_or_default(), bytes));
                }
            }
        }
        Ok(out)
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
