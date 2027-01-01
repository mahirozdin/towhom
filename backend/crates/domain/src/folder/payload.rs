// SPDX-License-Identifier: AGPL-3.0-only
//! The changes of an operation as JSON text, as the server keeps them in the history (P25.03; `folder_operations`,
//! encrypted). The shape is the one of `contracts/folder-schema/examples/scenarios.v1.json`. It holds what the user
//! wrote, so it is never logged.

use super::operations::{Change, Entry, Place};
use super::{
    Decoder, DefinitionError, ErrorKind, FolderDefinition, MAX_JSON_DEPTH, Sender, err, sender,
    whole_second, window, write_except_row, write_list, write_sender, write_sender_entry,
};
use crate::id::{MessageId, UserFolderId};
use crate::mail::Timestamp;
use crate::strict_json::{
    Json, Path, Reader, as_arr, as_str, get, members, parse_instant, require, write_instant,
};
use std::collections::HashSet;
use std::fmt::Write as _;

/// The changes as JSON text; [`changes_from_json`] reads them back.
pub fn changes_to_json(changes: &[Change]) -> String {
    let mut out = String::from("{\"version\":1,\"changes\":");
    write_list(&mut out, changes, write_change);
    out.push('}');
    out
}

/// Reads changes the server stored. As [`FolderDefinition::parse_stored`], it checks neither grants nor counts.
pub fn changes_from_json(text: &str) -> Result<Vec<Change>, DefinitionError> {
    let root = Path::root();
    // Two objects and a list lie around a filter.
    let json = Reader::new(text, MAX_JSON_DEPTH + 4).document()?;
    let m = members(&json, &["version", "changes"], &root)?;
    if !matches!(require(m, "version", &root)?, Json::Num(Some(1), _)) {
        return Err(err(ErrorKind::InvalidValue, &root.key("version")));
    }
    let p = root.key("changes");
    as_arr(require(m, "changes", &root)?, &p)?
        .iter()
        .enumerate()
        .map(|(i, c)| read_change(c, &p.index(i)))
        .collect()
}

fn write_change(out: &mut String, change: &Change) {
    let open = |out: &mut String, kind: &str, folder: &UserFolderId| {
        let _ = write!(out, "{{\"{kind}\":{{\"folder\":\"{folder}\"");
    };
    match change {
        Change::Place { messages, to } => {
            out.push_str("{\"place\":{\"messages\":");
            write_ids(out, messages);
            match to {
                Place::Folder(f) => {
                    let _ = write!(out, ",\"to\":\"{f}\"");
                }
                Place::Primary => out.push_str(",\"to\":\"primary\""),
            }
        }
        Change::Add {
            folder,
            sender,
            after,
        } => {
            open(out, "add", folder);
            write_who(out, sender);
            write_time(out, "after", *after);
        }
        Change::Close {
            folder,
            sender,
            at,
            release,
        } => {
            open(out, "close", folder);
            write_who(out, sender);
            write_time(out, "at", *at);
            out.push_str(",\"release\":");
            write_ids(out, release);
        }
        Change::Create { folder, definition } => {
            open(out, "create", folder);
            out.push_str(",\"definition\":");
            out.push_str(&definition.to_canonical_json());
        }
        Change::Delete { folder, pinned } => {
            open(out, "delete", folder);
            let _ = write!(out, ",\"pinned\":{pinned}");
        }
        Change::Edit {
            folder,
            removed,
            added,
        } => {
            open(out, "edit", folder);
            out.push_str(",\"removed\":");
            write_list(out, removed, write_entry);
            out.push_str(",\"added\":");
            write_list(out, added, write_entry);
        }
        Change::Pause { folder, at } => {
            open(out, "pause", folder);
            write_time(out, "at", Some(*at));
        }
        Change::Resume { folder } => open(out, "resume", folder),
        Change::Pin { folder } => open(out, "pin", folder),
    }
    out.push_str("}}");
}

fn write_ids(out: &mut String, ids: &[MessageId]) {
    write_list(out, ids, |out, id| {
        let _ = write!(out, "\"{id}\"");
    });
}

fn write_who(out: &mut String, who: &Sender) {
    out.push_str(",\"sender\":");
    write_sender(out, who);
    out.push('}');
}

fn write_time(out: &mut String, key: &str, at: Option<Timestamp>) {
    if let Some(at) = at {
        let _ = write!(out, ",\"{key}\":\"");
        write_instant(out, whole_second(at));
        out.push('"');
    }
}

fn write_entry(out: &mut String, entry: &Entry) {
    match entry {
        Entry::Sender(e) => {
            out.push_str("{\"sender\":");
            write_sender_entry(out, e);
        }
        Entry::ExceptSender(e) => {
            out.push_str("{\"except_sender\":");
            write_sender_entry(out, e);
        }
        Entry::Card(c) => {
            out.push_str("{\"card\":");
            super::write_card(out, c);
        }
        Entry::ExceptRow(r) => {
            out.push_str("{\"except_row\":");
            write_except_row(out, r);
        }
    }
    out.push('}');
}

/// The one key of an object, and its value.
fn single<'j>(v: &'j Json, path: &Path) -> Result<(&'j str, &'j Json), DefinitionError> {
    match v {
        Json::Obj(m) => match m.as_slice() {
            [(key, value)] => Ok((key, value)),
            [] => Err(err(ErrorKind::MissingKey, path)),
            _ => Err(err(ErrorKind::UnknownKey, path)),
        },
        _ => Err(err(ErrorKind::WrongType, path)),
    }
}

fn read_change(v: &Json, path: &Path) -> Result<Change, DefinitionError> {
    let (kind, body) = single(v, path)?;
    let p = path.key(kind);
    let keys: &[&str] = match kind {
        "place" => &["messages", "to"],
        "add" => &["folder", "sender", "after"],
        "close" => &["folder", "sender", "at", "release"],
        "create" => &["folder", "definition"],
        "delete" => &["folder", "pinned"],
        "edit" => &["folder", "removed", "added"],
        "pause" => &["folder", "at"],
        "resume" | "pin" => &["folder"],
        _ => return Err(err(ErrorKind::UnknownKey, &p)),
    };
    let m = members(body, keys, &p)?;
    let who = || {
        let sp = p.key("sender");
        sender(
            members(require(m, "sender", &p)?, &["kind", "value"], &sp)?,
            &sp,
        )
    };
    let time = |key: &str| {
        let Some(v) = get(m, key) else {
            return Ok(None);
        };
        let tp = p.key(key);
        match parse_instant(as_str(v, &tp)?) {
            Some(t) => Ok(Some(t)),
            None => Err(err(ErrorKind::InvalidValue, &tp)),
        }
    };
    let messages = |key: &str| -> Result<Vec<MessageId>, DefinitionError> {
        let mp = p.key(key);
        as_arr(require(m, key, &p)?, &mp)?
            .iter()
            .map(|id| read_id(id, &mp))
            .collect()
    };
    if kind == "place" {
        let to = require(m, "to", &p)?;
        return Ok(Change::Place {
            messages: messages("messages")?,
            to: match to {
                Json::Str(s) if s == "primary" => Place::Primary,
                _ => Place::Folder(read_id(to, &p.key("to"))?),
            },
        });
    }
    let folder: UserFolderId = read_id(require(m, "folder", &p)?, &p.key("folder"))?;
    let entries = |key: &str| -> Result<Vec<Entry>, DefinitionError> {
        let ep = p.key(key);
        as_arr(require(m, key, &p)?, &ep)?
            .iter()
            .enumerate()
            .map(|(i, e)| read_entry(e, &ep.index(i)))
            .collect()
    };
    Ok(match kind {
        "add" => Change::Add {
            folder,
            sender: who()?,
            after: time("after")?,
        },
        "close" => Change::Close {
            folder,
            sender: who()?,
            at: time("at")?,
            release: messages("release")?,
        },
        "create" => Change::Create {
            folder,
            definition: FolderDefinition::from_stored_json(require(m, "definition", &p)?)?,
        },
        "delete" => match require(m, "pinned", &p)? {
            Json::Bool(pinned) => Change::Delete {
                folder,
                pinned: *pinned,
            },
            _ => return Err(err(ErrorKind::WrongType, &p.key("pinned"))),
        },
        "edit" => Change::Edit {
            folder,
            removed: entries("removed")?,
            added: entries("added")?,
        },
        "pause" => Change::Pause {
            folder,
            at: time("at")?.ok_or_else(|| err(ErrorKind::MissingKey, &p.key("at")))?,
        },
        "resume" => Change::Resume { folder },
        _ => Change::Pin { folder },
    })
}

fn read_id<T: std::str::FromStr>(v: &Json, path: &Path) -> Result<T, DefinitionError> {
    as_str(v, path)?
        .parse()
        .map_err(|_| err(ErrorKind::InvalidValue, path))
}

fn read_entry(v: &Json, path: &Path) -> Result<Entry, DefinitionError> {
    let (kind, body) = single(v, path)?;
    let p = path.key(kind);
    let stored = Decoder { scope: None };
    let in_list = || -> Result<_, DefinitionError> {
        let m = members(body, &["kind", "value", "after", "before"], &p)?;
        Ok(super::SenderEntry {
            sender: sender(m, &p)?,
            window: window(m, &p)?,
        })
    };
    Ok(match kind {
        "sender" => Entry::Sender(in_list()?),
        "except_sender" => Entry::ExceptSender(in_list()?),
        "card" => Entry::Card(stored.card(body, &mut HashSet::new(), &p)?),
        "except_row" => Entry::ExceptRow(stored.except_row(body, &mut HashSet::new(), &p)?),
        _ => return Err(err(ErrorKind::UnknownKey, &p)),
    })
}
