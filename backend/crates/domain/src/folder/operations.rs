// SPDX-License-Identifier: AGPL-3.0-only
//! What the user does with folders, as changes that can be taken back (ADR-0037, "Placement and operations", "Undo").
//!
//! The state is the start plus every operation that was not undone, in order. Undo takes one operation out of that
//! list, whatever came after it; it never goes back to an older copy, which would erase later changes. So an
//! operation holds what was done ("add this sender"), never a whole new filter.
//!
//! A sender in a list is a value with the times at which it counts. *Add* and *Close* work on those times, so "only
//! new mail" is the same change with a start, and the two sides of a filter never hold one value at one time.

use super::{
    Card, ErrorKind, ExceptRow, FolderDefinition, MAX_CARDS, MAX_DEFINITION_BYTES, MAX_PINNED,
    MAX_ROWS, MAX_SENDERS, Sender, SenderEntry, Window, whole_second,
};
use crate::id::{MessageId, OperationId, UserFolderId};
use crate::mail::Timestamp;
use std::collections::BTreeMap;

/// The one place a user gave a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Place {
    /// Only in this folder.
    Folder(UserFolderId),
    /// Only in Primary.
    Primary,
}

/// What operations change of a folder. Name, icon, order and switches are plain settings and not here.
#[derive(Clone, Debug, PartialEq)]
pub struct Folder {
    /// The filter.
    pub definition: FolderDefinition,
    /// The filter counts only mail received before this.
    pub paused_at: Option<Timestamp>,
}

/// A pinned folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pin {
    /// Which.
    pub folder: UserFolderId,
    /// The operation that set it; `None` when the pin button did.
    pub by: Option<OperationId>,
}

/// The folders, placements and pins of one user.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FolderState {
    /// The folders.
    pub folders: BTreeMap<UserFolderId, Folder>,
    /// Where the user put a message. Without an entry the filters decide.
    pub placements: BTreeMap<MessageId, Place>,
    /// The pinned folders, in the user's order.
    pub pins: Vec<Pin>,
}

/// One entry of a filter, as an edit names it.
#[derive(Clone, Debug, PartialEq)]
pub enum Entry {
    /// In the sender list.
    Sender(SenderEntry),
    /// In the sender list of "Except".
    ExceptSender(SenderEntry),
    /// A card; its ID names it.
    Card(Card),
    /// A row under "Except"; its ID names it.
    ExceptRow(ExceptRow),
}

/// One change of an operation.
#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    /// The messages are there and nowhere else, whatever the filters say.
    Place {
        /// Which messages.
        messages: Vec<MessageId>,
        /// Where to.
        to: Place,
    },
    /// The sender joins the sender list, from `after` on; the same value leaves "Except" for that time.
    Add {
        /// The folder.
        folder: UserFolderId,
        /// Who.
        sender: Sender,
        /// "Only new mail": from this moment on.
        after: Option<Timestamp>,
    },
    /// The filter does not take the sender any more, from `at` on. The inside of a card is never changed.
    Close {
        /// The folder.
        folder: UserFolderId,
        /// Who; for a domain also every address and subdomain under it.
        sender: Sender,
        /// "Only new mail": from this moment on.
        at: Option<Timestamp>,
        /// Messages of the sender that lie in this folder by hand and shall not any more.
        release: Vec<MessageId>,
    },
    /// A new folder.
    Create {
        /// Its ID, made by the client.
        folder: UserFolderId,
        /// Its filter.
        definition: FolderDefinition,
    },
    /// The folder goes, and with it the placements in it. No message is deleted.
    Delete {
        /// The folder.
        folder: UserFolderId,
        /// Whether it was pinned, so that an undo can pin it again.
        pinned: bool,
    },
    /// The filter editor was saved: the entries that differ ([`FolderDefinition::difference`]).
    Edit {
        /// The folder.
        folder: UserFolderId,
        /// Entries that go.
        removed: Vec<Entry>,
        /// New entries, and cards and rows with a new content.
        added: Vec<Entry>,
    },
    /// The filter counts only mail received before `at`.
    Pause {
        /// The folder.
        folder: UserFolderId,
        /// Since when.
        at: Timestamp,
    },
    /// The filter counts all mail again.
    Resume {
        /// The folder.
        folder: UserFolderId,
    },
    /// The folder is pinned, if a place is free.
    Pin {
        /// The folder.
        folder: UserFolderId,
    },
}

/// The changes a client may send as one operation, by their name in the contract. The others have endpoints of their
/// own (create, edit, delete).
pub const OPERATION_CHANGES: &[&str] = &["place", "add", "close", "pause", "resume", "pin"];
/// Most messages one operation names, in all of its changes together.
pub const MAX_OPERATION_MESSAGES: usize = 1_000;
/// Most changes of one operation.
pub const MAX_OPERATION_CHANGES: usize = 100;

impl Change {
    /// The folder it names; none for a place in Primary.
    pub fn folder(&self) -> Option<UserFolderId> {
        match self {
            Self::Place { to, .. } => match to {
                Place::Folder(f) => Some(*f),
                Place::Primary => None,
            },
            Self::Add { folder, .. }
            | Self::Close { folder, .. }
            | Self::Create { folder, .. }
            | Self::Delete { folder, .. }
            | Self::Edit { folder, .. }
            | Self::Pause { folder, .. }
            | Self::Resume { folder }
            | Self::Pin { folder } => Some(*folder),
        }
    }

    /// The messages it names.
    pub fn messages(&self) -> &[MessageId] {
        match self {
            Self::Place { messages, .. } => messages,
            Self::Close { release, .. } => release,
            _ => &[],
        }
    }

    /// The same list, to change it.
    pub fn messages_mut(&mut self) -> Option<&mut Vec<MessageId>> {
        match self {
            Self::Place { messages, .. } => Some(messages),
            Self::Close { release, .. } => Some(release),
            _ => None,
        }
    }

    /// The moment it counts from, to change it.
    pub fn time_mut(&mut self) -> Option<&mut Timestamp> {
        match self {
            Self::Add { after, .. } => after.as_mut(),
            Self::Close { at, .. } => at.as_mut(),
            Self::Pause { at, .. } => Some(at),
            _ => None,
        }
    }
}

/// One gesture of the user: all of its changes or none.
#[derive(Clone, Debug, PartialEq)]
pub struct Operation {
    /// Its ID.
    pub id: OperationId,
    /// The changes, in the order they apply.
    pub changes: Vec<Change>,
}

/// Why a new operation was refused as a whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// A change names a folder that is not there (any more).
    FolderNotFound,
    /// A new folder has the ID of another one.
    IdInUse,
    /// The operation would make a filter larger than a filter can be.
    Filter(ErrorKind),
}

impl Refusal {
    /// Stable snake_case code.
    pub fn code(self) -> &'static str {
        match self {
            Self::FolderNotFound => "folder_not_found",
            Self::IdInUse => "id_in_use",
            Self::Filter(kind) => kind.code(),
        }
    }
}

/// The result of a new operation.
#[derive(Clone, Debug, PartialEq)]
pub struct Applied {
    /// The state after it.
    pub state: FolderState,
    /// Folders the operation wanted to pin while all places were taken. The rest of it counts.
    pub not_pinned: Vec<UserFolderId>,
}

/// Applies a new operation: whole, or refused and nothing changed.
pub fn apply(state: &FolderState, operation: &Operation) -> Result<Applied, Refusal> {
    let mut next = state.clone();
    let mut not_pinned = Vec::new();
    for change in &operation.changes {
        match next.change(operation.id, change) {
            Step::Done => {}
            Step::Missing => return Err(Refusal::FolderNotFound),
            Step::Exists => return Err(Refusal::IdInUse),
            Step::NoPlace(folder) => not_pinned.push(folder),
        }
    }
    for (id, folder) in &next.folders {
        let before = state.folders.get(id).map(|f| &f.definition);
        if before != Some(&folder.definition) {
            folder
                .definition
                .check_growth(before)
                .map_err(Refusal::Filter)?;
        }
    }
    Ok(Applied {
        state: next,
        not_pinned,
    })
}

/// The start with the operations applied in order. A change that finds nothing to do, because an earlier operation
/// was undone, is skipped; nothing is refused, also not a filter that is now over a limit.
pub fn replay<'a>(
    start: &FolderState,
    operations: impl IntoIterator<Item = &'a Operation>,
) -> FolderState {
    let mut state = start.clone();
    for operation in operations {
        for change in &operation.changes {
            state.change(operation.id, change);
        }
    }
    state
}

/// The state without the operation `id`. `history` holds the operations that are not undone, oldest first, and
/// `current` the state now. An operation that is not in the history changes nothing.
///
/// Pins are also set by a button that is in no history, so they are not replayed: the pin goes only when this
/// operation set it, and a deleted folder that was pinned is pinned again while a place is free.
pub fn undo(
    start: &FolderState,
    history: &[Operation],
    id: OperationId,
    current: &FolderState,
) -> FolderState {
    let Some(at) = history.iter().position(|o| o.id == id) else {
        return current.clone();
    };
    let mut state = replay(start, history.iter().filter(|o| o.id != id));
    // A later operation that found the folder pinned already takes over the pin.
    let next_owner = |folder: UserFolderId| {
        let pins = |c: &Change| matches!(c, Change::Pin { folder: f } if *f == folder);
        let later = history[at + 1..].iter();
        later
            .into_iter()
            .find(|o| o.changes.iter().any(pins))
            .map(|o| o.id)
    };
    state.pins = current
        .pins
        .iter()
        .filter(|p| state.folders.contains_key(&p.folder))
        .filter_map(|p| match p.by {
            Some(by) if by == id => next_owner(p.folder).map(|by| Pin {
                folder: p.folder,
                by: Some(by),
            }),
            _ => Some(*p),
        })
        .collect();
    for change in &history[at].changes {
        if let Change::Delete {
            folder,
            pinned: true,
        } = change
        {
            state.pin(*folder, None);
        }
    }
    state
}

enum Step {
    Done,
    /// The folder is not there.
    Missing,
    /// The new folder is there already.
    Exists,
    /// All places for pins are taken.
    NoPlace(UserFolderId),
}

impl FolderState {
    /// Does one change, or nothing when it says why not.
    fn change(&mut self, by: OperationId, change: &Change) -> Step {
        let folder = match change {
            Change::Place { messages, to } => {
                if matches!(to, Place::Folder(f) if !self.folders.contains_key(f)) {
                    return Step::Missing;
                }
                self.placements.extend(messages.iter().map(|m| (*m, *to)));
                return Step::Done;
            }
            Change::Create { folder, definition } => {
                if self.folders.contains_key(folder) {
                    return Step::Exists;
                }
                let new = Folder {
                    definition: definition.clone(),
                    paused_at: None,
                };
                self.folders.insert(*folder, new);
                return Step::Done;
            }
            Change::Delete { folder, .. } => {
                if self.folders.remove(folder).is_none() {
                    return Step::Missing;
                }
                self.placements.retain(|_, p| *p != Place::Folder(*folder));
                self.pins.retain(|p| p.folder != *folder);
                return Step::Done;
            }
            Change::Pin { folder } => {
                return match (
                    self.folders.contains_key(folder),
                    self.pin(*folder, Some(by)),
                ) {
                    (false, _) => Step::Missing,
                    (true, false) => Step::NoPlace(*folder),
                    (true, true) => Step::Done,
                };
            }
            Change::Add { folder, .. }
            | Change::Close { folder, .. }
            | Change::Edit { folder, .. }
            | Change::Pause { folder, .. }
            | Change::Resume { folder } => folder,
        };
        let Some(row) = self.folders.get_mut(folder) else {
            return Step::Missing;
        };
        match change {
            Change::Add { sender, after, .. } => {
                row.definition.add(sender, from(*after));
            }
            Change::Close {
                sender,
                at,
                release,
                ..
            } => {
                row.definition.close(sender, from(*at));
                for m in release {
                    if self.placements.get(m) == Some(&Place::Folder(*folder)) {
                        self.placements.remove(m);
                    }
                }
            }
            Change::Edit { removed, added, .. } => row.definition.edit(removed, added),
            Change::Pause { at, .. } => {
                row.paused_at.get_or_insert(whole_second(*at));
            }
            Change::Resume { .. } => row.paused_at = None,
            Change::Place { .. }
            | Change::Create { .. }
            | Change::Delete { .. }
            | Change::Pin { .. } => {}
        }
        Step::Done
    }

    /// Whether the folder is pinned afterwards.
    fn pin(&mut self, folder: UserFolderId, by: Option<OperationId>) -> bool {
        if self.pins.iter().any(|p| p.folder == folder) {
            return true;
        }
        let free = self.pins.len() < MAX_PINNED && self.folders.contains_key(&folder);
        if free {
            self.pins.push(Pin { folder, by });
        }
        free
    }
}

/// From a moment on, or always.
fn from(at: Option<Timestamp>) -> Window {
    Window {
        after: at.map(whole_second),
        before: None,
    }
}

/// Takes the time `w` away from every entry `which` names. What is left keeps its place in the list.
fn take_out(list: &mut Vec<SenderEntry>, w: Window, which: impl Fn(&Sender) -> bool) {
    if !list
        .iter()
        .any(|e| e.window.overlaps(w) && which(&e.sender))
    {
        return;
    }
    *list = std::mem::take(list)
        .into_iter()
        .flat_map(|e| {
            let parts: Vec<_> = if which(&e.sender) {
                e.window.without(w).collect()
            } else {
                vec![e.window]
            };
            parts.into_iter().map(move |window| SenderEntry {
                sender: e.sender.clone(),
                window,
            })
        })
        .collect();
}

/// Adds the time `w` to the sender: joined with the entries it touches, at the place of the first of them.
fn put_in(list: &mut Vec<SenderEntry>, sender: &Sender, w: Window) {
    let mut window = w;
    let mut place = None;
    let mut i = 0;
    while i < list.len() {
        if list[i].sender == *sender && list[i].window.touches(w) {
            window = window.join(list[i].window);
            if place.is_some() {
                list.remove(i);
                continue;
            }
            place = Some(i);
        }
        i += 1;
    }
    match place {
        Some(i) => list[i].window = window,
        None => list.push(SenderEntry {
            sender: sender.clone(),
            window,
        }),
    }
}

/// Writes an entry over the one with the same ID, or at the end.
fn write_over<T: Clone>(list: &mut Vec<T>, new: &T, same: impl Fn(&T) -> bool) {
    match list.iter_mut().find(|e| same(e)) {
        Some(e) => *e = new.clone(),
        None => list.push(new.clone()),
    }
}

impl FolderDefinition {
    fn add(&mut self, sender: &Sender, w: Window) {
        put_in(&mut self.senders, sender, w);
        take_out(&mut self.except_senders, w, |s| s == sender);
    }

    fn except(&mut self, sender: &Sender, w: Window) {
        put_in(&mut self.except_senders, sender, w);
        take_out(&mut self.senders, w, |s| s == sender);
    }

    fn close(&mut self, sender: &Sender, w: Window) {
        take_out(&mut self.senders, w, |s| sender.covers(s));
        if self.takes_sender(sender, w) {
            self.except(sender, w);
        }
    }

    fn edit(&mut self, removed: &[Entry], added: &[Entry]) {
        for entry in removed {
            match entry {
                Entry::Sender(e) => take_out(&mut self.senders, e.window, |s| *s == e.sender),
                Entry::ExceptSender(e) => {
                    take_out(&mut self.except_senders, e.window, |s| *s == e.sender);
                }
                Entry::Card(c) => self.cards.retain(|o| o.id != c.id),
                Entry::ExceptRow(r) => self.except_rows.retain(|o| o.id != r.id),
            }
        }
        for entry in added {
            match entry {
                Entry::Sender(e) => self.add(&e.sender, e.window),
                Entry::ExceptSender(e) => self.except(&e.sender, e.window),
                Entry::Card(c) => write_over(&mut self.cards, c, |o| o.id == c.id),
                Entry::ExceptRow(r) => write_over(&mut self.except_rows, r, |o| o.id == r.id),
            }
        }
    }

    /// The entries that make `new` out of this filter: `(removed, added)` of [`Change::Edit`].
    pub fn difference(&self, new: &Self) -> (Vec<Entry>, Vec<Entry>) {
        fn not_in<T: PartialEq + Clone>(
            list: &[T],
            other: &[T],
            wrap: fn(T) -> Entry,
        ) -> Vec<Entry> {
            let only = list.iter().filter(|e| !other.contains(e));
            only.cloned().map(wrap).collect()
        }
        let mut removed = not_in(&self.senders, &new.senders, Entry::Sender);
        removed.extend(not_in(
            &self.except_senders,
            &new.except_senders,
            Entry::ExceptSender,
        ));
        // A card or row whose ID is still there is written over, not removed, so it keeps its place.
        let cards = self.cards.iter();
        removed.extend(
            cards
                .filter(|c| !new.cards.iter().any(|n| n.id == c.id))
                .cloned()
                .map(Entry::Card),
        );
        let rows = self.except_rows.iter();
        removed.extend(
            rows.filter(|r| !new.except_rows.iter().any(|n| n.id == r.id))
                .cloned()
                .map(Entry::ExceptRow),
        );
        let mut added = not_in(&new.senders, &self.senders, Entry::Sender);
        added.extend(not_in(&new.cards, &self.cards, Entry::Card));
        added.extend(not_in(
            &new.except_senders,
            &self.except_senders,
            Entry::ExceptSender,
        ));
        added.extend(not_in(
            &new.except_rows,
            &self.except_rows,
            Entry::ExceptRow,
        ));
        (removed, added)
    }

    /// The limits a new operation keeps. A filter that is over one after an undo may still shrink or stay.
    fn check_growth(&self, before: Option<&Self>) -> Result<(), ErrorKind> {
        let grew = |size: fn(&Self) -> usize, max: usize| {
            let now = size(self);
            now > max && now > before.map_or(0, size)
        };
        if grew(|d| d.senders.len() + d.except_senders.len(), MAX_SENDERS) {
            Err(ErrorKind::TooManySenders)
        } else if grew(|d| d.cards.len(), MAX_CARDS) {
            Err(ErrorKind::TooManyCards)
        } else if grew(|d| d.except_rows.len(), MAX_ROWS) {
            Err(ErrorKind::TooManyRows)
        } else if grew(|d| d.to_canonical_json().len(), MAX_DEFINITION_BYTES) {
            Err(ErrorKind::TooLarge)
        } else {
            Ok(())
        }
    }
}
