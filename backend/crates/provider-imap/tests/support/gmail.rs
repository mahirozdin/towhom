// SPDX-License-Identifier: AGPL-3.0-only
//! A Gmail account for the scripted server (P20.11): one message is in several folders, as observed on a live account
//! (docs/quality/live-gmail-2026-12-24.md):
//!
//! * every message outside Trash and Spam is in `\All`; flags are shared by all copies;
//! * `UID MOVE` to Trash or Spam removes every other copy; back from there the labels return and the All Mail UID is new;
//! * `UID MOVE` out of INBOX removes only that label; `UID COPY` adds one.
//!
//! The server has no CONDSTORE, so every delta compares the whole folder.

use std::collections::BTreeMap;

pub const INBOX: &str = "INBOX";
/// "Tüm Postalar" as the server names it (modified UTF-7).
pub const ALL: &str = "[Gmail]/T&APw-m Postalar";
pub const TRASH: &str = "[Gmail]/Trash";
pub const SPAM: &str = "[Gmail]/Spam";
pub const DRAFTS: &str = "[Gmail]/Drafts";
pub const SENT: &str = "[Gmail]/Sent Mail";
pub const STARRED: &str = "[Gmail]/Starred";
pub const IMPORTANT: &str = "[Gmail]/Important";
/// "İş" as the server names it.
pub const LABEL: &str = "&ATABXw-";

pub const CAPS: &str = "IMAP4rev1 IDLE X-GM-EXT-1 UIDPLUS MOVE SPECIAL-USE LIST-EXTENDED";

/// `(name, LIST attribute, X-GM-LABELS value)`; the UIDVALIDITY is 11 + the position.
pub const FOLDERS: [(&str, &str, &str); 9] = [
    (INBOX, "", "\\Inbox"),
    (ALL, "\\All ", ""),
    (TRASH, "\\Trash ", ""),
    (SPAM, "\\Junk ", ""),
    (DRAFTS, "\\Drafts ", ""),
    (SENT, "\\Sent ", "\\Sent"),
    (STARRED, "\\Flagged ", "\\Starred"),
    (IMPORTANT, "\\Important ", "\\Important"),
    (LABEL, "", LABEL),
];

pub fn epoch(folder: &str) -> u32 {
    let i = FOLDERS.iter().position(|(f, ..)| *f == folder).unwrap();
    11 + i as u32
}

#[derive(Clone, Debug)]
pub struct Mail {
    pub id: u64,
    pub text: String,
    pub seen: bool,
    /// Folder → UID.
    pub copies: BTreeMap<&'static str, u32>,
    /// The labels it had when it went to Trash or Spam.
    before: Vec<&'static str>,
}

#[derive(Clone, Debug, Default)]
pub struct GmailBox {
    pub mails: Vec<Mail>,
    /// Folders that are not listed (hidden from IMAP).
    pub hidden: Vec<&'static str>,
    /// `EXAMINE` / `SELECT` of these answers `NO [NONEXISTENT]`.
    pub refused: Vec<&'static str>,
    /// Each runs once, when a session leaves this folder for another one (another client acts during the run).
    pub meanwhile: Vec<(&'static str, Change)>,
    next: BTreeMap<&'static str, u32>,
}

/// What another client does.
#[derive(Clone, Debug)]
pub enum Change {
    /// A new message with this id lands in these folders and in All Mail.
    Arrive(u64, Vec<&'static str>),
    Trash(u64),
}

fn alone(folder: &str) -> bool {
    folder == TRASH || folder == SPAM
}

fn name(folder: &str) -> &'static str {
    FOLDERS
        .iter()
        .find(|(f, ..)| f.eq_ignore_ascii_case(folder))
        .unwrap()
        .0
}

impl GmailBox {
    fn uid(&mut self, folder: &'static str) -> u32 {
        let next = self.next.entry(folder).or_insert(epoch(folder) * 10);
        *next += 1;
        *next
    }

    /// A message with a copy in each of `folders` (All Mail is added).
    pub fn add(&mut self, id: u64, text: &str, folders: &[&'static str]) {
        self.mails.push(Mail {
            id,
            text: text.to_owned(),
            seen: false,
            copies: BTreeMap::new(),
            before: Vec::new(),
        });
        for f in folders {
            self.put(id, f);
        }
    }

    pub fn mail(&mut self, id: u64) -> &mut Mail {
        self.mails.iter_mut().find(|m| m.id == id).unwrap()
    }

    /// Adds a copy as Gmail does: Trash and Spam replace all others.
    pub fn put(&mut self, id: u64, folder: &'static str) -> u32 {
        let was = self.mail(id).copies.clone();
        if alone(folder) {
            let mail = self.mail(id);
            if !was.keys().any(|f| alone(f)) {
                mail.before = was.keys().copied().filter(|f| *f != INBOX).collect();
            }
            mail.copies.clear();
        } else {
            let mut also = vec![ALL];
            if was.keys().any(|f| alone(f)) {
                let mail = self.mail(id);
                mail.copies.clear();
                also.append(&mut mail.before.clone());
            }
            for f in also {
                if f != folder && !self.mail(id).copies.contains_key(f) {
                    let uid = self.uid(f);
                    self.mail(id).copies.insert(f, uid);
                }
            }
        }
        if let Some(uid) = self.mail(id).copies.get(folder) {
            return *uid;
        }
        let uid = self.uid(folder);
        self.mail(id).copies.insert(folder, uid);
        uid
    }

    pub fn take(&mut self, id: u64, folder: &str) {
        self.mail(id).copies.remove(folder);
    }

    fn copies_in(&self, folder: &str) -> Vec<(u32, &Mail)> {
        let mut v: Vec<(u32, &Mail)> = self
            .mails
            .iter()
            .filter_map(|m| Some((*m.copies.get(folder)?, m)))
            .collect();
        v.sort_by_key(|(uid, _)| *uid);
        v
    }

    /// The whole answer to one command (`<tag>` stands for its tag); `None`: not a mailbox command.
    pub fn answer(
        &mut self,
        selected: &mut Option<&'static str>,
        line: &str,
        literals: &[Vec<u8>],
    ) -> Option<String> {
        if line.starts_with("LIST") {
            let list: String = FOLDERS
                .iter()
                .filter(|(f, ..)| !self.hidden.contains(f))
                .map(|(f, special, _)| {
                    format!("* LIST ({special}\\HasNoChildren) \"/\" \"{f}\"\r\n")
                })
                .collect();
            return Some(format!("{list}<tag> OK Success\r\n"));
        }
        if let Some(rest) = line
            .strip_prefix("EXAMINE ")
            .or(line.strip_prefix("SELECT "))
        {
            let folder = name(rest.split('"').nth(1).unwrap());
            if self.refused.contains(&folder) {
                return Some("<tag> NO [NONEXISTENT] Unknown Mailbox\r\n".into());
            }
            if let Some(i) = self
                .meanwhile
                .iter()
                .position(|(f, _)| Some(*f) == *selected && *f != folder)
            {
                match self.meanwhile.remove(i).1 {
                    Change::Arrive(id, folders) => self.add(id, "yeni", &folders),
                    Change::Trash(id) => {
                        self.put(id, TRASH);
                    }
                }
            }
            *selected = Some(folder);
            let mode = if line.starts_with("SELECT") {
                "READ-WRITE"
            } else {
                "READ-ONLY"
            };
            let out = format!(
                "* {} EXISTS\r\n* OK [UIDVALIDITY {}] ok\r\n<tag> OK [{mode}] Success\r\n",
                self.copies_in(folder).len(),
                epoch(folder),
            );
            return Some(out);
        }
        let folder = (*selected)?;
        if let Some(criteria) = line.strip_prefix("UID SEARCH ") {
            let found: String = self
                .copies_in(folder)
                .iter()
                .filter(|(uid, m)| matches(*uid, m, criteria, literals))
                .map(|(uid, _)| format!(" {uid}"))
                .collect();
            return Some(format!("* SEARCH{found}\r\n<tag> OK Success\r\n"));
        }
        if let Some(rest) = line.strip_prefix("UID FETCH ") {
            let (set, items) = rest.split_once(' ')?;
            let out: String = self
                .copies_in(folder)
                .iter()
                .enumerate()
                .filter(|(_, (uid, _))| in_set(*uid, set))
                .map(|(i, (uid, m))| fetched(i + 1, *uid, m, items))
                .collect();
            return Some(format!("{out}<tag> OK Success\r\n"));
        }
        if let Some(rest) = line.strip_prefix("UID STORE ") {
            let (set, item) = rest.split_once(' ')?;
            let ids = self.ids(folder, set);
            assert!(item.contains("\\Seen"), "{line}");
            for (_, id) in ids {
                self.mail(id).seen = item.starts_with('+');
            }
            return Some("<tag> OK Success\r\n".into());
        }
        let (moved, rest) = match line.strip_prefix("UID MOVE ") {
            Some(rest) => (true, rest),
            None => (false, line.strip_prefix("UID COPY ")?),
        };
        let (set, dest) = rest.split_once(' ')?;
        let dest = name(dest.trim_matches('"'));
        let mut code = String::new();
        for (uid, id) in self.ids(folder, set) {
            let new = self.put(id, dest);
            if moved {
                self.take(id, folder);
            }
            code = format!("[COPYUID {} {uid} {new}] ", epoch(dest));
        }
        Some(format!("<tag> OK {code}Success\r\n"))
    }

    fn ids(&self, folder: &str, set: &str) -> Vec<(u32, u64)> {
        self.copies_in(folder)
            .iter()
            .filter(|(uid, _)| in_set(*uid, set))
            .map(|(uid, m)| (*uid, m.id))
            .collect()
    }
}

fn in_set(uid: u32, set: &str) -> bool {
    set.split(',').any(|part| {
        let (a, b) = part.split_once(':').unwrap_or((part, part));
        let end = if b == "*" {
            u32::MAX
        } else {
            b.parse().unwrap()
        };
        (a.parse().unwrap()..=end).contains(&uid)
    })
}

/// `UID <set>`, `X-GM-MSGID <id>`, or `TEXT` (a quoted string or the literal) with an optional `X-GM-LABELS`.
fn matches(uid: u32, m: &Mail, criteria: &str, literals: &[Vec<u8>]) -> bool {
    if let Some(set) = criteria.strip_prefix("UID ") {
        return in_set(uid, set);
    }
    if let Some(id) = criteria.strip_prefix("X-GM-MSGID ") {
        return m.id.to_string() == id;
    }
    let (_, after) = criteria.split_once("TEXT ").unwrap();
    let text = match after.strip_prefix('"') {
        Some(quoted) => quoted.split('"').next().unwrap().to_owned(),
        None => {
            assert!(criteria.starts_with("CHARSET UTF-8 "), "{criteria}");
            String::from_utf8(literals[0].clone()).unwrap()
        }
    };
    let label = criteria.split_once("X-GM-LABELS \"").map(|(_, l)| {
        let l = l.split('"').next().unwrap().replace("\\\\", "\\");
        let known = FOLDERS.iter().find(|(_, _, label)| *label == l);
        known.unwrap_or_else(|| panic!("label {l}")).0
    });
    m.text.contains(&text) && label.is_none_or(|f| m.copies.contains_key(f))
}

fn fetched(seq: usize, uid: u32, m: &Mail, items: &str) -> String {
    let mut line = format!("* {seq} FETCH (UID {uid}");
    if items.contains("FLAGS") {
        let draft = m.copies.contains_key(DRAFTS);
        line += match (m.seen, draft) {
            (true, true) => " FLAGS (\\Seen \\Draft)",
            (true, false) => " FLAGS (\\Seen)",
            (false, true) => " FLAGS (\\Draft)",
            (false, false) => " FLAGS ()",
        };
    }
    if items.contains("X-GM-MSGID") {
        line += &format!(" X-GM-MSGID {}", m.id);
    }
    if items.contains("X-GM-THRID") {
        line += &format!(" X-GM-THRID {}", m.id);
    }
    if items.contains("INTERNALDATE") {
        let day = m.id % 28 + 1;
        line += &format!(" RFC822.SIZE 100 INTERNALDATE \"{day:02}-Nov-2026 10:00:00 +0000\"");
    }
    if items.contains("BODY.PEEK[HEADER.FIELDS") {
        let h = format!("Message-ID: <m{}@example.test>\r\n\r\n", m.id);
        line += &format!(" BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{h}", h.len());
    }
    line + ")\r\n"
}
