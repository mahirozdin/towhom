// SPDX-License-Identifier: AGPL-3.0-only
//! Moves without `MOVE` that were interrupted between the copy and the removal (P20 root cause).
//!
//! `UID COPY`, `\Deleted` and `UID EXPUNGE` are three commands. When the connection is lost in between, the caller asks
//! for the same move again, and a second copy would stay in the destination. What the destination holds cannot tell
//! whether this happened: an equal message there may be another record with flags of its own, and taking it for the copy
//! would remove the source without a copy. So only a copy this process has reason to believe it made counts:
//!
//! * [`UnfinishedMoves`] remembers a copy from before `UID COPY` until the source is removed: first the UID the
//!   destination would give next (`STATUS`), then the UID `COPYUID` reported.
//! * A move with nothing remembered copies at once. The destination is neither opened nor searched for it, so a folder
//!   the user may only insert into (RFC 4314 `i` without `r`) takes mail.
//! * A move asked for again looks at the remembered place only. A reported copy counts while it is there, not marked
//!   `\Deleted`, with the size and the flags of the source. When the answer to the copy was lost (or had no `COPYUID`),
//!   a message counts that arrived since and also has the same bytes. In doubt the message is copied again: a second
//!   copy is repairable, a lost message is not.
//!
//! The notes live in memory only (names and UIDs, nothing of a message, I-06). After a restart, or in another process, an
//! interrupted move is copied again.

use std::collections::VecDeque;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use domain::id::MailboxAccountId;

use crate::adapter::broken;
use crate::error::{ImapError, Result};
use crate::fetch::RawSection;
use crate::mailbox::MailboxName;
use crate::mutate::MoveOutcome;
use crate::parse::{Status, Untagged};
use crate::search::SearchQuery;
use crate::session::{ImapSession, UidRange};
use crate::uidset::UidSet;
use crate::wire::Arg;

/// How many interrupted moves are remembered; the oldest is forgotten first (it would be copied again).
const NOTES_KEPT: usize = 1024;
/// The newest messages of the source's size that are compared with it.
const COPIES_COMPARED: usize = 20;
/// What a FETCH response holds beside the message, at most.
const FETCH_OVERHEAD: u64 = 4096;

/// Where a message was moved from and to.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Route {
    account: Option<MailboxAccountId>,
    source: MailboxName,
    uidvalidity: NonZeroU32,
    uid: NonZeroU32,
    dest: MailboxName,
}

/// Where the copy of an interrupted move can be, in the destination's epoch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Place {
    /// `COPYUID` named it.
    At(NonZeroU32, NonZeroU32),
    /// The copy was asked for when this was the next UID; it may not have been made.
    From(NonZeroU32, NonZeroU32),
}

/// The interrupted moves of a process (module docs). Clones share the notes: a connector hands the same ones to every
/// adapter it opens, because a lost connection may cost the adapter too.
#[derive(Clone, Default)]
pub struct UnfinishedMoves {
    account: Option<MailboxAccountId>,
    notes: Arc<Mutex<VecDeque<(Route, Place)>>>,
}

impl std::fmt::Debug for UnfinishedMoves {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UnfinishedMoves").finish_non_exhaustive()
    }
}

impl UnfinishedMoves {
    /// The same notes, read and written for `account` only.
    pub(crate) fn of(&self, account: MailboxAccountId) -> Self {
        Self {
            account: Some(account),
            notes: self.notes.clone(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, VecDeque<(Route, Place)>> {
        self.notes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn place(&self, route: &Route) -> Option<Place> {
        let notes = self.lock();
        notes.iter().find(|(r, _)| r == route).map(|(_, p)| *p)
    }

    fn put(&self, route: Route, place: Place) {
        let mut notes = self.lock();
        notes.retain(|(r, _)| *r != route);
        if notes.len() >= NOTES_KEPT {
            notes.pop_front();
        }
        notes.push_back((route, place));
    }

    fn forget(&self, routes: &[Route]) {
        self.lock().retain(|(r, _)| !routes.contains(r));
    }

    /// A copy for `routes` goes to their destination: another one that was never reported there can no longer be told
    /// from it.
    fn blur(&self, routes: &[Route]) {
        let unsure = |r: &Route, p: &Place| {
            matches!(p, Place::From(..))
                && !routes.contains(r)
                && routes
                    .iter()
                    .any(|m| m.account == r.account && m.dest == r.dest)
        };
        self.lock().retain(|(r, p)| !unsure(r, p));
    }
}

/// The copies found of messages whose earlier move was interrupted.
#[derive(Debug, Default)]
pub(crate) struct Found {
    /// The epoch of the destination.
    pub(crate) uidvalidity: Option<NonZeroU32>,
    /// `(source UID, destination UID)`.
    pub(crate) copies: Vec<(NonZeroU32, NonZeroU32)>,
}

impl ImapSession {
    fn routes(
        &self,
        source: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        dest: &MailboxName,
    ) -> Vec<Route> {
        let route = |uid: &NonZeroU32| Route {
            account: self.unfinished.account,
            source: source.clone(),
            uidvalidity,
            uid: *uid,
            dest: dest.clone(),
        };
        uids.iter().map(route).collect()
    }

    /// The copies in `dest` that an interrupted move of `uids` (of `source`, which is open read-write and is again
    /// afterwards) left there. Without a note about them nothing is sent. An answer of the server that keeps the
    /// destination from being looked at is no failure: the copy command says what is wrong with it.
    pub(crate) async fn copies_left(
        &mut self,
        source: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        dest: &MailboxName,
    ) -> Result<Found> {
        let mut routes = self.routes(source, uidvalidity, uids, dest);
        routes.retain(|r| self.unfinished.place(r).is_some());
        if routes.is_empty() {
            return Ok(Found::default());
        }
        let mut found = Found::default();
        match self.look(&routes, &mut found).await {
            // A session that ended for another reason than its connection would end so each time: not asked again.
            Err(e) if broken(&e) => {
                if !e.connection_lost() {
                    self.unfinished.forget(&routes);
                }
                return Err(e);
            }
            Ok(()) | Err(_) => {}
        }
        if self.select(source).await?.uidvalidity != uidvalidity {
            return Err(ImapError::UidValidityMismatch);
        }
        Ok(found)
    }

    async fn look(&mut self, routes: &[Route], found: &mut Found) -> Result<()> {
        const ITEMS: &str = "(UID FLAGS RFC822.SIZE)";
        let set = UidSet::from_uids(routes.iter().map(|r| r.uid));
        let (sources, _) = self.fetch_uids(&set, ITEMS, None).await?;
        for route in routes {
            let (Some(place), dest) = (self.unfinished.place(route), &route.dest) else {
                continue;
            };
            let source = sources.iter().find(|d| d.uid == Some(route.uid));
            let epoch = self.examine(dest).await?.uidvalidity;
            let copy = match place {
                Place::At(e, uid) if e == epoch => {
                    let there = SearchQuery::And(vec![
                        SearchQuery::Uids(UidRange {
                            first: uid,
                            last: Some(uid),
                        }),
                        SearchQuery::Undeleted,
                    ]);
                    if !self.search(&there, 1).await?.uids.contains(&uid) {
                        continue;
                    }
                    let (copy, _) = self
                        .fetch_uids(&UidSet::from_uids([uid]), ITEMS, None)
                        .await?;
                    // A source that is gone was removed by the earlier try, whose answer was lost.
                    let same = copy
                        .iter()
                        .any(|c| source.is_none_or(|s| (c.size, c.flags) == (s.size, s.flags)));
                    same.then_some(uid)
                }
                Place::From(e, first) if e == epoch => match source.and_then(|s| s.size) {
                    Some(size) => {
                        let taken: Vec<_> = found.copies.iter().map(|(_, c)| *c).collect();
                        self.arrived_since(route, size, (epoch, first), &taken)
                            .await?
                    }
                    None => None,
                },
                _ => None,
            };
            if let Some(copy) = copy {
                found.uidvalidity = Some(epoch);
                found.copies.push((route.uid, copy));
            }
        }
        Ok(())
    }

    /// The message with the bytes and the flags of `route`'s source (`size` octets) that arrived in the open
    /// destination at UID `first` or later. One too large to be read whole is not looked for.
    async fn arrived_since(
        &mut self,
        route: &Route,
        size: u64,
        (epoch, first): (NonZeroU32, NonZeroU32),
        taken: &[NonZeroU32],
    ) -> Result<Option<NonZeroU32>> {
        let bounds = u32::try_from(size)
            .ok()
            .and_then(|n| Some((n.checked_sub(1)?, n.checked_add(1)?)));
        let Some((below, above)) = bounds else {
            return Ok(None);
        };
        if size.saturating_add(FETCH_OVERHEAD) > self.limits.max_response as u64 {
            return Ok(None);
        }
        let query = SearchQuery::And(vec![
            SearchQuery::Uids(UidRange { first, last: None }),
            SearchQuery::Undeleted,
            SearchQuery::Larger(below),
            SearchQuery::Smaller(above),
        ]);
        let mut there = self.search(&query, COPIES_COMPARED).await?.uids;
        // `n:*` also names the newest message when its UID is lower (RFC 9051 §6.4.8).
        there.retain(|u| *u >= first && !taken.contains(u));
        if there.is_empty() {
            return Ok(None);
        }
        let wanted = self
            .fetch_raw(
                &route.source,
                route.uidvalidity,
                route.uid,
                RawSection::Full,
            )
            .await?;
        if wanted.is_none() {
            return Ok(None);
        }
        for uid in there {
            if self
                .fetch_raw(&route.dest, epoch, uid, RawSection::Full)
                .await?
                == wanted
            {
                return Ok(Some(uid));
            }
        }
        Ok(None)
    }

    /// `UID COPY` of `uids` from the open `source` to `dest` by `copy`, remembered until [`Self::move_finished`]. An
    /// answer that refuses the copy leaves nothing to remember.
    pub(crate) async fn remembered_copy(
        &mut self,
        source: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        dest: &MailboxName,
        copy: impl AsyncFnOnce(&mut Self) -> Result<MoveOutcome>,
    ) -> Result<MoveOutcome> {
        let routes = self.routes(source, uidvalidity, uids, dest);
        self.unfinished.forget(&routes);
        self.unfinished.blur(&routes);
        if let Some((epoch, next)) = self.next_uid(dest).await? {
            for r in &routes {
                self.unfinished.put(r.clone(), Place::From(epoch, next));
            }
        }
        let outcome = match copy(self).await {
            Ok(outcome) => outcome,
            Err(e) => {
                if !broken(&e) {
                    self.unfinished.forget(&routes);
                }
                return Err(e);
            }
        };
        // Another session of the account may have asked for one meanwhile.
        self.unfinished.blur(&routes);
        if let Some(epoch) = outcome.dest_uidvalidity {
            for r in &routes {
                match outcome.mapping.iter().find(|(from, _)| *from == r.uid) {
                    Some((_, to)) => self.unfinished.put(r.clone(), Place::At(epoch, *to)),
                    // It was not in the source any more: there is no copy.
                    None => self.unfinished.forget(std::slice::from_ref(r)),
                }
            }
        }
        Ok(outcome)
    }

    /// The move of `uids` is complete: the source is removed.
    pub(crate) fn move_finished(
        &self,
        source: &MailboxName,
        uidvalidity: NonZeroU32,
        uids: &[NonZeroU32],
        dest: &MailboxName,
    ) {
        let routes = self.routes(source, uidvalidity, uids, dest);
        self.unfinished.forget(&routes);
    }

    /// The epoch of `dest` and the UID its next message gets, asked without opening it. `None` when the server does not
    /// say, e.g. for a folder the user may not read.
    async fn next_uid(&mut self, dest: &MailboxName) -> Result<Option<(NonZeroU32, NonZeroU32)>> {
        let done = self
            .command(&[
                Arg::Raw("STATUS"),
                Arg::Str(dest.as_bytes()),
                Arg::Raw("(UIDNEXT UIDVALIDITY)"),
            ])
            .await?;
        if done.status != Status::Ok {
            return Ok(None);
        }
        Ok(done.untagged.iter().find_map(|u| match u {
            Untagged::MailboxStatus {
                name,
                uidnext: Some(next),
                uidvalidity: Some(epoch),
            } if name == dest.as_bytes() => {
                Some((NonZeroU32::new(*epoch)?, NonZeroU32::new(*next)?))
            }
            _ => None,
        }))
    }
}
