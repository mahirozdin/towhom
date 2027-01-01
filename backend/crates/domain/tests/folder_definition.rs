// SPDX-License-Identifier: AGPL-3.0-only
//! P25.01 acceptance: the filter of a user's folder (`contracts/folder-schema/`, `domain::folder`).
//!
//! * `definitions.v1.json`, `matches.v1.json` and `scenarios.v1.json` run case for case; the client runs the same
//!   files (P25.02). Their expected values come from docs/product/folders.md, never from this code. A key the runner
//!   does not know fails the test, so no case is silently half read.
//! * The scenario runner holds the query of the product rules (Spam, Trash, Primary, pins): `domain::folder` says
//!   only what a filter lets in and what an operation changes.
//! * Schema limits, fields and error codes equal the Rust ones (drift test); errors and `Debug` hold no user value.
//! * Close (row 11, 12), undo in every order (row 14) and mutated texts with fixed seeds (row 17).

use domain::folder::{
    Card, Change, Entry, ErrorKind, ExceptRow, FIELDS, Facts, Folder, FolderDefinition,
    FolderState, MAX_ADDRESS_CHARS, MAX_CARDS, MAX_DEFINITION_BYTES, MAX_DOMAIN_CHARS, MAX_FOLDERS,
    MAX_JSON_DEPTH, MAX_NAME_CHARS, MAX_PINNED, MAX_ROWS, MAX_SENDERS, MAX_SIZE_BYTES, MAX_VALUES,
    Operation, Pin, Place, Refusal, Sender, SenderEntry, TenantScope, Verdict, apply,
    changes_from_json, changes_to_json, evaluate, folder_name, is_public_mail_domain,
    is_shared_ending, name_key, replay, undo,
};
use domain::id::{MailboxAccountId, MessageId, OperationId, UserFolderId, Uuid};
use domain::mail::Timestamp;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;

const ORG: &str = "0193d3c2-7a10-7000-8000-00000000a000";
const ACC: &str = "0193d3c2-7a10-7000-8000-000000000001";
const S: &str = "ayse@firma.example";
const M: &str = "mehmet@firma.example";

// ── Reading the files ─────────────────────────────────────────────────────────────────────────────────────────

fn file(name: &str) -> String {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/folder-schema");
    std::fs::read_to_string(dir.join(name)).expect("read contract file")
}

fn json_file(name: &str) -> Value {
    serde_json::from_str(&file(name)).expect("contract file is JSON")
}

fn arr(v: &Value) -> &Vec<Value> {
    v.as_array().unwrap_or_else(|| panic!("a list: {v}"))
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("a text: {v}"))
}

/// Fails on a key the runner does not read.
fn only(v: &Value, keys: &[&str]) {
    for k in v
        .as_object()
        .unwrap_or_else(|| panic!("an object: {v}"))
        .keys()
    {
        assert!(
            keys.contains(&k.as_str()),
            "the runner does not read {k}: {v}"
        );
    }
}

fn scope(accounts: &[&str]) -> TenantScope {
    TenantScope::new(
        ORG.parse().unwrap(),
        accounts
            .iter()
            .map(|a| a.parse::<MailboxAccountId>().unwrap()),
    )
}

fn parse(text: &str) -> Result<FolderDefinition, (ErrorKind, String)> {
    FolderDefinition::parse(text, &scope(&[ACC, "0193d3c2-7a10-7000-8000-000000000002"]))
        .map_err(|e| (e.kind(), e.path().to_owned()))
}

fn definition(v: &Value) -> FolderDefinition {
    parse(&v.to_string()).unwrap_or_else(|e| panic!("{e:?}: {v}"))
}

fn canonical(d: &FolderDefinition) -> Value {
    serde_json::from_str(&d.to_canonical_json()).expect("canonical form is JSON")
}

/// `YYYY-MM-DDTHH:MM:SS[.fff]Z` → milliseconds, by the calendar of the test, not of the crate.
fn time(v: &Value) -> Timestamp {
    let s = string(v);
    let n = |r: std::ops::Range<usize>| s[r].parse::<i64>().unwrap();
    let leap = |y: i64| (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let year = n(0..4);
    let mut days: i64 = (1970..year).map(|y| 365 + i64::from(leap(y))).sum();
    let months = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for (m, len) in (1..n(5..7)).zip(months) {
        days += len + i64::from(m == 2 && leap(year));
    }
    days += n(8..10) - 1;
    let ms = if s.len() > 20 { n(20..23) } else { 0 };
    Timestamp((((days * 24 + n(11..13)) * 60 + n(14..16)) * 60 + n(17..19)) * 1000 + ms)
}

/// The text of a case: a text, or parts where `{repeat, count, join}` stands for many.
fn case_text(v: &Value) -> String {
    let Value::Array(parts) = v else {
        return string(v).to_owned();
    };
    parts
        .iter()
        .map(|p| match p {
            Value::String(s) => s.clone(),
            _ => {
                only(p, &["repeat", "count", "join"]);
                let one = string(&p["repeat"]);
                (0..p["count"].as_u64().unwrap())
                    .map(|i| {
                        one.replace("{i:02}", &format!("{i:02}"))
                            .replace("{i}", &i.to_string())
                    })
                    .collect::<Vec<_>>()
                    .join(string(&p["join"]))
            }
        })
        .collect()
}

// ── definitions.v1.json ───────────────────────────────────────────────────────────────────────────────────────

#[test]
fn definitions_are_accepted_or_refused_as_in_the_file() {
    let file = json_file("examples/definitions.v1.json");
    only(
        &file,
        &[
            "version",
            "description",
            "format",
            "accounts",
            "names",
            "cases",
        ],
    );
    let granted: Vec<&str> = arr(&file["accounts"]["granted"])
        .iter()
        .map(string)
        .collect();
    let scope = scope(&granted);
    let mut wrong = Vec::new();
    for c in arr(&file["cases"]) {
        only(
            c,
            &[
                "name",
                "definition",
                "text",
                "accepted",
                "refused",
                "path",
                "client",
            ],
        );
        let name = string(&c["name"]);
        let text = match c.get("text") {
            Some(t) => case_text(t),
            None => c["definition"].to_string(),
        };
        let got = FolderDefinition::parse(&text, &scope);
        let same = match (&got, c.get("refused")) {
            (Err(e), Some(code)) => {
                e.kind().code() == string(code) && e.path() == string(&c["path"])
            }
            (Ok(d), None) => {
                let want = match &c["accepted"] {
                    Value::Bool(true) => serde_json::from_str(&text).unwrap(),
                    other => other.clone(),
                };
                let again = FolderDefinition::parse(&d.to_canonical_json(), &scope);
                canonical(d) == want && again.as_ref() == Ok(d)
            }
            _ => false,
        };
        if !same {
            let shown = got.map(|d| d.to_canonical_json().chars().take(300).collect::<String>());
            wrong.push(format!("{name}: {shown:?}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn names_are_the_same_or_different_as_in_the_file() {
    for c in arr(&json_file("examples/definitions.v1.json")["names"]) {
        only(c, &["a", "b", "same"]);
        assert_eq!(
            name_key(string(&c["a"])) == name_key(string(&c["b"])),
            c["same"].as_bool().unwrap(),
            "{c}"
        );
    }
    assert_eq!(name_key("  Yeni\u{a0}\t KLASÖR "), "yeni klasör");
}

#[test]
fn canonical_text_has_a_fixed_order_of_keys() {
    let id = "0193d3c2-7a10-7000-8000-00000000c001";
    let text = format!(
        r#"{{"except":{{"rows":[{{"any":["a \"b\" \\"],"field":"subject","before":"2026-12-29T09:20:00Z","id":"{id}"}}],"senders":[]}},"cards":[],"senders":[{{"after":"2024-02-29T23:59:59Z","value":"{S}","kind":"address"}}],"version":1}}"#
    );
    assert_eq!(
        parse(&text).unwrap().to_canonical_json(),
        format!(
            r#"{{"version":1,"senders":[{{"kind":"address","value":"{S}","after":"2024-02-29T23:59:59Z"}}],"cards":[],"except":{{"senders":[],"rows":[{{"id":"{id}","before":"2026-12-29T09:20:00Z","field":"subject","any":["a \"b\" \\"]}}]}}}}"#
        )
    );
}

#[test]
fn a_text_that_grows_over_the_limit_in_its_canonical_form_is_refused() {
    // "ü" has two bytes, its ASCII form "xn--tda" seven. What was accepted must be accepted again.
    let text = |n: usize| {
        let one = |i| {
            format!(
                r#"{{"kind":"domain","value":"{i}{}.example"}}"#,
                ".ü".repeat(16)
            )
        };
        format!(
            r#"{{"version":1,"senders":[{}],"cards":[],"except":{{"senders":[],"rows":[]}}}}"#,
            (0..n).map(one).collect::<Vec<_>>().join(",")
        )
    };
    let long = text(MAX_SENDERS);
    assert!(long.len() < MAX_DEFINITION_BYTES);
    assert_eq!(
        parse(&long).unwrap_err(),
        (ErrorKind::TooLarge, String::new())
    );
    let short = parse(&text(300)).unwrap().to_canonical_json();
    assert!(short.len() > text(300).len() && short.len() <= MAX_DEFINITION_BYTES);
}

#[test]
fn a_stored_definition_opens_without_its_grant_and_over_the_limits() {
    let foreign = r#"{"version":1,"senders":[],"cards":[{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{"field":"account","any":["0193d3c2-7a10-7000-8000-0000000000b1"]}]}],"except":{"senders":[],"rows":[]}}"#;
    assert_eq!(parse(foreign).unwrap_err().0, ErrorKind::AccountNotGranted);
    let stored = FolderDefinition::parse_stored(foreign).unwrap();
    assert_eq!(stored.to_canonical_json(), foreign);
    let many = (0..=MAX_SENDERS)
        .map(|i| format!(r#"{{"kind":"address","value":"a{i}@firma.example"}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let many = format!(
        r#"{{"version":1,"senders":[{many}],"cards":[],"except":{{"senders":[],"rows":[]}}}}"#
    );
    assert_eq!(parse(&many).unwrap_err().0, ErrorKind::TooManySenders);
    assert_eq!(
        FolderDefinition::parse_stored(&many)
            .unwrap()
            .senders()
            .len(),
        MAX_SENDERS + 1
    );
    assert!(FolderDefinition::parse_stored(r#"{"version":1}"#).is_err());
}

// ── matches.v1.json ───────────────────────────────────────────────────────────────────────────────────────────

fn facts(m: &Value, defaults: &Value) -> Facts {
    let get = |k: &str| m.get(k).or_else(|| defaults.get(k));
    let mut f = Facts::new(
        string(get("account").unwrap()).parse().unwrap(),
        time(get("received_at").unwrap()),
    );
    if let Some(v) = m.get("from") {
        f = f.with_from(string(v));
    }
    if let Some(v) = m.get("to_cc") {
        f = f.with_to_cc(arr(v).iter().map(string));
    }
    if let Some(v) = m.get("subject") {
        f = f.with_subject(string(v));
    }
    if let Some(v) = m.get("has_attachment") {
        f = f.with_attachment(v.as_bool().unwrap());
    }
    if let Some(v) = m.get("size") {
        f = f.with_size(v.as_u64().unwrap());
    }
    f
}

#[test]
fn messages_match_as_in_the_file() {
    let file = json_file("examples/matches.v1.json");
    only(
        &file,
        &[
            "version",
            "description",
            "format",
            "defaults",
            "accounts",
            "cases",
        ],
    );
    let mut wrong = Vec::new();
    for c in arr(&file["cases"]) {
        only(c, &["name", "definition", "paused_at", "messages"]);
        let d = definition(&c["definition"]);
        for m in arr(&c["messages"]) {
            only(
                m,
                &[
                    "from",
                    "to_cc",
                    "subject",
                    "has_attachment",
                    "size",
                    "account",
                    "received_at",
                    "expect",
                    "by",
                ],
            );
            let got = evaluate(
                &d,
                c.get("paused_at").map(time),
                &facts(m, &file["defaults"]),
            );
            let (word, by) = match &got {
                Verdict::In(by) => ("in", Some(by.to_string())),
                Verdict::Out(by) => ("out", by.as_ref().map(ToString::to_string)),
            };
            if word != string(&m["expect"]) || by.as_deref() != m["by"].as_str() {
                wrong.push(format!("{}: {m} gave {word} by {by:?}", c["name"]));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

// ── scenarios.v1.json ─────────────────────────────────────────────────────────────────────────────────────────

/// Test names → IDs, the same for the same name.
#[derive(Default)]
struct Ids(HashMap<String, Uuid>);

impl Ids {
    fn get(&mut self, kind: &str, name: &str) -> Uuid {
        let next = self.0.len() as u128 + 1;
        *self
            .0
            .entry(format!("{kind}:{name}"))
            .or_insert_with(|| Uuid::v7(1_700_000_000_000, next))
    }
    fn folder(&mut self, name: &str) -> UserFolderId {
        UserFolderId::from_uuid(self.get("folder", name))
    }
    fn message(&mut self, name: &str) -> MessageId {
        MessageId::from_uuid(self.get("message", name))
    }
    fn operation(&mut self, name: &str) -> OperationId {
        OperationId::from_uuid(self.get("operation", name))
    }
    fn place(&mut self, name: &str) -> Place {
        match name {
            "primary" => Place::Primary,
            f => Place::Folder(self.folder(f)),
        }
    }
}

fn sender(v: &Value) -> Sender {
    only(v, &["kind", "value", "after", "before"]);
    match string(&v["kind"]) {
        "address" => Sender::address(string(&v["value"])).unwrap(),
        "domain" => Sender::domain(string(&v["value"])).unwrap(),
        k => panic!("kind {k}"),
    }
}

fn sender_entry(v: &Value) -> SenderEntry {
    SenderEntry::new(
        sender(v),
        v.get("after").map(time),
        v.get("before").map(time),
    )
    .unwrap()
}

fn card_of(v: &Value) -> Card {
    let d = definition(
        &json!({"version":1,"senders":[],"cards":[v],"except":{"senders":[],"rows":[]}}),
    );
    d.cards()[0].clone()
}

fn except_row_of(v: &Value) -> ExceptRow {
    let d = definition(
        &json!({"version":1,"senders":[],"cards":[],"except":{"senders":[],"rows":[v]}}),
    );
    d.except_rows()[0].clone()
}

fn entry(v: &Value) -> Entry {
    let (k, e) = v.as_object().unwrap().iter().next().unwrap();
    match k.as_str() {
        "sender" => Entry::Sender(sender_entry(e)),
        "except_sender" => Entry::ExceptSender(sender_entry(e)),
        "card" => Entry::Card(card_of(e)),
        "except_row" => Entry::ExceptRow(except_row_of(e)),
        k => panic!("entry {k}"),
    }
}

fn change(v: &Value, ids: &mut Ids) -> Change {
    let (k, c) = v.as_object().unwrap().iter().next().unwrap();
    let messages = |v: &Value, ids: &mut Ids| -> Vec<MessageId> {
        arr(v).iter().map(|m| ids.message(string(m))).collect()
    };
    if k == "place" {
        only(c, &["messages", "to"]);
        return Change::Place {
            messages: messages(&c["messages"], ids),
            to: ids.place(string(&c["to"])),
        };
    }
    let folder = ids.folder(string(&c["folder"]));
    match k.as_str() {
        "add" => {
            only(c, &["folder", "sender", "after"]);
            Change::Add {
                folder,
                sender: sender(&c["sender"]),
                after: c.get("after").map(time),
            }
        }
        "close" => {
            only(c, &["folder", "sender", "at", "release"]);
            Change::Close {
                folder,
                sender: sender(&c["sender"]),
                at: c.get("at").map(time),
                release: messages(&c["release"], ids),
            }
        }
        "create" => {
            only(c, &["folder", "definition"]);
            Change::Create {
                folder,
                definition: definition(&c["definition"]),
            }
        }
        "delete" => {
            only(c, &["folder", "pinned"]);
            Change::Delete {
                folder,
                pinned: c["pinned"].as_bool().unwrap(),
            }
        }
        "edit" => {
            only(c, &["folder", "removed", "added"]);
            Change::Edit {
                folder,
                removed: arr(&c["removed"]).iter().map(entry).collect(),
                added: arr(&c["added"]).iter().map(entry).collect(),
            }
        }
        "pause" => {
            only(c, &["folder", "at"]);
            Change::Pause {
                folder,
                at: time(&c["at"]),
            }
        }
        "resume" => Change::Resume { folder },
        "pin" => Change::Pin { folder },
        k => panic!("change {k}"),
    }
}

fn operation(v: &Value, ids: &mut Ids) -> Operation {
    only(v, &["id", "changes"]);
    Operation {
        id: ids.operation(string(&v["id"])),
        changes: arr(&v["changes"]).iter().map(|c| change(c, ids)).collect(),
    }
}

/// Where a message is seen: the rules of docs/product/folders.md, "What a folder can contain".
fn places(
    state: &FolderState,
    names: &[(String, UserFolderId)],
    id: MessageId,
    m: &Value,
    mailbox: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    let placed = state.placements.get(&id);
    if matches!(mailbox, "inbox" | "archive") {
        let f = facts(m, &json!({ "account": ACC }));
        let mut in_pinned = false;
        for (name, folder) in names {
            let Some(row) = state.folders.get(folder) else {
                continue;
            };
            let here = match placed {
                Some(p) => *p == Place::Folder(*folder),
                None => matches!(evaluate(&row.definition, row.paused_at, &f), Verdict::In(_)),
            };
            if here {
                out.push(name.clone());
                in_pinned |= state.pins.iter().any(|p| p.folder == *folder);
            }
        }
        let primary = match placed {
            Some(p) => *p == Place::Primary,
            None => !in_pinned,
        };
        if primary && mailbox == "inbox" {
            out.push("primary".into());
        }
    }
    match mailbox {
        "inbox" => out.push("all_inbox".into()),
        "spam" | "trash" => out.push(mailbox.into()),
        "archive" | "sent" => {}
        other => panic!("mailbox {other}"),
    }
    out
}

struct Scenario<'a> {
    case: &'a Value,
    ids: Ids,
    names: Vec<(String, UserFolderId)>,
    mailbox: BTreeMap<String, String>,
    start: FolderState,
}

impl<'a> Scenario<'a> {
    fn open(case: &'a Value) -> Self {
        only(
            case,
            &["name", "title", "folders", "messages", "before", "steps"],
        );
        let mut ids = Ids::default();
        let names: Vec<_> = ["A", "B", "C"]
            .map(|n| (n.to_owned(), ids.folder(n)))
            .to_vec();
        let mut start = FolderState::default();
        for (n, f) in case["folders"].as_object().unwrap() {
            only(f, &["definition", "paused_at"]);
            start.folders.insert(
                ids.folder(n),
                Folder {
                    definition: definition(&f["definition"]),
                    paused_at: f.get("paused_at").map(time),
                },
            );
        }
        for (m, to) in case["before"]["placed"].as_object().unwrap() {
            let to = ids.place(string(to));
            start.placements.insert(ids.message(m), to);
        }
        for p in arr(&case["before"]["pinned"]) {
            let folder = ids.folder(string(p));
            start.pins.push(Pin { folder, by: None });
        }
        let mut mailbox = BTreeMap::new();
        for (n, m) in case["messages"].as_object().unwrap() {
            only(m, &["from", "subject", "received_at", "mailbox"]);
            mailbox.insert(n.clone(), string(&m["mailbox"]).to_owned());
        }
        Self {
            case,
            ids,
            names,
            mailbox,
            start,
        }
    }

    /// The state in the form of the file.
    fn shown(&mut self, state: &FolderState) -> Value {
        let mut whereabouts = serde_json::Map::new();
        let mut placed = serde_json::Map::new();
        let name_of = |id: UserFolderId, names: &[(String, UserFolderId)]| {
            names.iter().find(|(_, f)| *f == id).unwrap().0.clone()
        };
        for (n, m) in self.case["messages"].as_object().unwrap() {
            let id = self.ids.message(n);
            let at = places(state, &self.names, id, m, &self.mailbox[n]);
            whereabouts.insert(n.clone(), json!(at));
            match state.placements.get(&id) {
                Some(Place::Primary) => placed.insert(n.clone(), json!("primary")),
                Some(Place::Folder(f)) => placed.insert(n.clone(), json!(name_of(*f, &self.names))),
                None => None,
            };
        }
        let pinned: Vec<_> = state
            .pins
            .iter()
            .map(|p| name_of(p.folder, &self.names))
            .collect();
        let filters: serde_json::Map<_, _> = state
            .folders
            .iter()
            .map(|(id, f)| (name_of(*id, &self.names), canonical(&f.definition)))
            .collect();
        json!({"where": whereabouts, "placed": placed, "pinned": pinned, "filters": filters})
    }
}

#[test]
fn every_scenario_gives_the_columns_of_the_table() {
    let file = json_file("examples/scenarios.v1.json");
    let mut wrong = Vec::new();
    let mut rows = BTreeSet::new();
    for case in arr(&file["cases"]) {
        let name = string(&case["name"]);
        rows.insert(name.split(',').next().unwrap().to_owned());
        let mut s = Scenario::open(case);
        let mut now = s.start.clone();
        let mut history: Vec<Operation> = Vec::new();
        let mut check = |s: &mut Scenario, at: &str, now: &FolderState, want: &Value| {
            only(want, &["where", "placed", "pinned", "filters"]);
            let got = s.shown(now);
            for part in ["where", "placed", "pinned", "filters"] {
                if got[part] != want[part] {
                    wrong.push(format!(
                        "{name}, {at}, {part}:\n  got  {}\n  want {}",
                        got[part], want[part]
                    ));
                }
            }
        };
        check(&mut s, "before", &now, &case["before"]);
        for (i, step) in arr(&case["steps"]).iter().enumerate() {
            only(
                step,
                &[
                    "operation",
                    "undo",
                    "unpin",
                    "mailbox",
                    "refused",
                    "waits",
                    "after",
                ],
            );
            if let Some(op) = step.get("operation") {
                let op = operation(op, &mut s.ids);
                let result = apply(&now, &op);
                match (step.get("refused"), step.get("waits")) {
                    (Some(code), None) => {
                        assert_eq!(result.unwrap_err().code(), string(code), "{name}")
                    }
                    (None, Some(_)) => {} // the save got 409 before it reached the reducer
                    _ => {
                        let applied = result.unwrap_or_else(|e| panic!("{name}: {}", e.code()));
                        assert!(applied.not_pinned.is_empty(), "{name}");
                        now = applied.state;
                        history.push(op);
                    }
                }
            } else if let Some(op) = step.get("undo") {
                let id = s.ids.operation(string(op));
                now = undo(&s.start, &history, id, &now);
                history.retain(|o| o.id != id);
                assert_eq!(undo(&s.start, &history, id, &now), now, "{name}: twice");
            } else if let Some(f) = step.get("unpin") {
                let folder = s.ids.folder(string(f));
                now.pins.retain(|p| p.folder != folder);
            } else {
                for (m, to) in step["mailbox"].as_object().unwrap() {
                    s.mailbox.insert(m.clone(), string(to).to_owned());
                }
            }
            check(&mut s, &format!("step {}", i + 1), &now, &step["after"]);
        }
    }
    assert!(
        wrong.is_empty(),
        "{} wrong\n{}",
        wrong.len(),
        wrong.join("\n")
    );
    for row in [
        "1a", "1b", "2a", "2b", "3", "4a", "4b", "4b′", "4c", "4d", "5a", "5b", "6", "7", "8a",
        "8b", "9", "10a", "10b", "10c", "10d", "11a", "11b", "12a", "12b", "12c",
    ] {
        assert!(rows.contains(row), "no case for row {row}");
    }
}

// ── Close, limits, pins ───────────────────────────────────────────────────────────────────────────────────────

fn addr(s: &str) -> Sender {
    Sender::address(s).unwrap()
}

fn dom(s: &str) -> Sender {
    Sender::domain(s).unwrap()
}

/// A definition from the parts of its text.
fn def(senders: Value, cards: Value, except_senders: Value) -> FolderDefinition {
    definition(
        &json!({"version":1,"senders":senders,"cards":cards,"except":{"senders":except_senders,"rows":[]}}),
    )
}

fn one_folder(d: FolderDefinition) -> (FolderState, UserFolderId) {
    let id = Ids::default().folder("A");
    let mut s = FolderState::default();
    s.folders.insert(
        id,
        Folder {
            definition: d,
            paused_at: None,
        },
    );
    (s, id)
}

fn op(n: u128, changes: Vec<Change>) -> Operation {
    Operation {
        id: OperationId::from_uuid(Uuid::v7(1_700_000_000_001, n)),
        changes,
    }
}

fn close(folder: UserFolderId, sender: Sender, at: Option<Timestamp>) -> Change {
    Change::Close {
        folder,
        sender,
        at,
        release: vec![],
    }
}

fn after_close(d: FolderDefinition, who: Sender, at: Option<Timestamp>) -> Value {
    let (s, a) = one_folder(d);
    let done = apply(&s, &op(1, vec![close(a, who, at)])).unwrap();
    canonical(&done.state.folders[&a].definition)
}

fn a(v: &str) -> Value {
    json!({"kind":"address","value":v})
}

fn d(v: &str) -> Value {
    json!({"kind":"domain","value":v})
}

fn card(n: u32, rows: Value) -> Value {
    json!({"id": format!("0193d3c2-7a10-7000-8000-{:012x}", 0xc000 + n), "rows": rows})
}

#[test]
fn close_removes_the_entry_and_adds_an_exception_only_when_needed() {
    let from = |v: Value| json!({"field":"from","any":[v]});
    let bill = json!({"field":"subject","any":["fatura"]});
    let none = json!([]);
    let check = |before: (Value, Value, Value), who: Sender, senders: Value, except: Value| {
        let cards = before.1.clone();
        let label = format!("{before:?}");
        let got = after_close(def(before.0, before.1, before.2), who, None);
        assert_eq!(got["senders"], senders, "{label}");
        assert_eq!(got["cards"], cards, "the inside of a card stays: {label}");
        assert_eq!(got["except"]["senders"], except, "{label}");
    };
    // Row 11.
    check(
        (json!([a(S)]), none.clone(), none.clone()),
        addr(S),
        none.clone(),
        none.clone(),
    );
    check(
        (json!([d("firma.example")]), none.clone(), none.clone()),
        addr(S),
        json!([d("firma.example")]),
        json!([a(S)]),
    );
    check(
        (none.clone(), json!([card(1, json!([bill]))]), none.clone()),
        addr(S),
        none.clone(),
        json!([a(S)]),
    );
    check(
        (
            none.clone(),
            json!([card(1, json!([from(d("other.example")), bill]))]),
            none.clone(),
        ),
        addr(S),
        none.clone(),
        none.clone(),
    );
    // Row 12.
    check(
        (
            json!([
                d("firma.example"),
                a(S),
                d("mail.firma.example"),
                a("x@mail.firma.example"),
                d("limanenerji.example"),
                a("a@benimfirma.example")
            ]),
            none.clone(),
            none.clone(),
        ),
        dom("firma.example"),
        json!([d("limanenerji.example"), a("a@benimfirma.example")]),
        none.clone(),
    );
    // A subdomain of a listed domain; a card that names an address of the closed domain.
    check(
        (json!([d("firma.example")]), none.clone(), none.clone()),
        dom("mail.firma.example"),
        json!([d("firma.example")]),
        json!([d("mail.firma.example")]),
    );
    check(
        (
            none.clone(),
            json!([card(1, json!([from(a(S)), bill]))]),
            none.clone(),
        ),
        dom("firma.example"),
        none.clone(),
        json!([d("firma.example")]),
    );
    // Already kept out: by the same exception, or by one for a longer domain.
    check(
        (json!([d("firma.example")]), none.clone(), json!([a(S)])),
        addr(S),
        json!([d("firma.example")]),
        json!([a(S)]),
    );
    check(
        (
            json!([d("firma.example")]),
            none.clone(),
            json!([d("mail.firma.example")]),
        ),
        addr("x@mail.firma.example"),
        json!([d("firma.example")]),
        json!([d("mail.firma.example")]),
    );
    // The exception for the domain no longer yields to the address that left the list: a card is kept out too.
    check(
        (
            json!([a(S)]),
            json!([card(1, json!([bill]))]),
            json!([d("firma.example")]),
        ),
        addr(S),
        none.clone(),
        json!([d("firma.example")]),
    );
}

#[test]
fn close_from_a_moment_on_leaves_earlier_mail_and_adds_no_exception_in_vain() {
    let t = "2026-12-29T09:20:00Z";
    let at = Some(Timestamp(time(&json!(t)).0 + 999)); // a part of a second is cut
    let dated = |v: &str, k: &str, when: &str| json!({"kind":"address","value":v,k:when});
    let got = after_close(def(json!([a(S)]), json!([]), json!([])), addr(S), at);
    assert_eq!(got["senders"], json!([dated(S, "before", t)]));
    assert_eq!(got["except"]["senders"], json!([]));
    // An entry that starts later goes as a whole; one that ended stays.
    let got = after_close(
        def(
            json!([
                dated(S, "before", "2026-11-01T00:00:00Z"),
                dated(S, "after", "2027-01-01T00:00:00Z")
            ]),
            json!([]),
            json!([]),
        ),
        addr(S),
        at,
    );
    assert_eq!(
        got["senders"],
        json!([dated(S, "before", "2026-11-01T00:00:00Z")])
    );
    // A domain that ended before T can take nobody after T: no exception. One that starts later can.
    let ended = json!({"kind":"domain","value":"firma.example","before":"2026-12-01T00:00:00Z"});
    let got = after_close(def(json!([ended]), json!([]), json!([])), addr(S), at);
    assert_eq!(got["except"]["senders"], json!([]));
    let starts = json!({"kind":"domain","value":"firma.example","after":"2027-02-01T00:00:00Z"});
    let got = after_close(def(json!([starts]), json!([]), json!([])), addr(S), at);
    assert_eq!(got["except"]["senders"], json!([dated(S, "after", t)]));
}

#[test]
fn add_joins_times_and_takes_the_value_out_of_except() {
    let t = "2026-12-29T09:20:00Z";
    let (s, f) = one_folder(def(
        json!([{"kind":"address","value":S,"before":t}, d("limanenerji.example")]),
        json!([]),
        json!([a(M), {"kind":"address","value":S,"after":t}]),
    ));
    let add = |who: Sender, after| Change::Add {
        folder: f,
        sender: who,
        after,
    };
    // From T on: the entry becomes whole, the exception is gone; M leaves Except only from T on.
    let done = apply(
        &s,
        &op(
            1,
            vec![
                add(addr(S), Some(time(&json!(t)))),
                add(addr(M), Some(time(&json!(t)))),
            ],
        ),
    )
    .unwrap();
    let got = canonical(&done.state.folders[&f].definition);
    assert_eq!(
        got["senders"],
        json!([a(S), d("limanenerji.example"), {"kind":"address","value":M,"after":t}])
    );
    assert_eq!(
        got["except"]["senders"],
        json!([{"kind":"address","value":M,"before":t}])
    );
    // Adding what is there changes nothing.
    let again = apply(&done.state, &op(2, vec![add(addr(S), None)])).unwrap();
    assert_eq!(again.state, done.state);
}

#[test]
fn a_full_filter_refuses_the_whole_operation_but_never_an_undo() {
    let full: Vec<Value> = (0..MAX_SENDERS)
        .map(|i| a(&format!("a{i}@firma.example")))
        .collect();
    let (s, f) = one_folder(def(json!(full), json!([]), json!([])));
    let m = Ids::default().message("x");
    let more = op(
        1,
        vec![
            Change::Place {
                messages: vec![m],
                to: Place::Primary,
            },
            Change::Add {
                folder: f,
                sender: addr(S),
                after: None,
            },
        ],
    );
    assert_eq!(
        apply(&s, &more).unwrap_err(),
        Refusal::Filter(ErrorKind::TooManySenders)
    );
    // One leaves, another comes, the first operation is undone: 501, readable, and it can shrink again.
    let first = op(2, vec![close(f, addr("a0@firma.example"), None)]);
    let one = apply(&s, &first).unwrap().state;
    let two = apply(&one, &more).unwrap().state;
    let back = undo(&s, &[first.clone(), more], first.id, &two);
    let d = &back.folders[&f].definition;
    assert_eq!(d.senders().len(), MAX_SENDERS + 1);
    assert_eq!(
        &FolderDefinition::parse_stored(&d.to_canonical_json()).unwrap(),
        d
    );
    assert!(
        apply(
            &back,
            &op(3, vec![close(f, addr("a1@firma.example"), None)])
        )
        .is_ok()
    );
    // The bytes count as well.
    let text = "a".repeat(MAX_DEFINITION_BYTES - 250);
    let (s, f) = one_folder(def(
        json!([]),
        json!([card(1, json!([{"field":"subject","any":[text]}]))]),
        json!([]),
    ));
    let adds = (0..5)
        .map(|i| Change::Add {
            folder: f,
            sender: addr(&format!("a{i}@firma.example")),
            after: None,
        })
        .collect();
    assert_eq!(
        apply(&s, &op(4, adds)).unwrap_err(),
        Refusal::Filter(ErrorKind::TooLarge)
    );
}

#[test]
fn an_operation_is_whole_or_refused() {
    let (s, f) = one_folder(def(json!([a(S)]), json!([]), json!([])));
    let mut ids = Ids::default();
    let (x, y) = (ids.message("x"), ids.message("y"));
    let gone = UserFolderId::from_uuid(Uuid::v7(1, 1));
    for last in [
        Change::Place {
            messages: vec![y],
            to: Place::Folder(gone),
        },
        close(gone, addr(S), None),
        Change::Pin { folder: gone },
        Change::Pause {
            folder: gone,
            at: Timestamp(0),
        },
    ] {
        let first = Change::Place {
            messages: vec![x],
            to: Place::Primary,
        };
        assert_eq!(
            apply(&s, &op(1, vec![first, last])).unwrap_err(),
            Refusal::FolderNotFound
        );
    }
    let again = Change::Create {
        folder: f,
        definition: FolderDefinition::empty(),
    };
    assert_eq!(
        apply(&s, &op(1, vec![again])).unwrap_err(),
        Refusal::IdInUse
    );
}

#[test]
fn the_ninth_pin_changes_nothing_and_undo_takes_only_its_own_pin() {
    let mut ids = Ids::default();
    let mut s = FolderState::default();
    let folders: Vec<_> = (0..10).map(|i| ids.folder(&format!("f{i}"))).collect();
    for f in &folders {
        s.folders.insert(
            *f,
            Folder {
                definition: FolderDefinition::empty(),
                paused_at: None,
            },
        );
    }
    s.pins = folders[..7]
        .iter()
        .map(|f| Pin {
            folder: *f,
            by: None,
        })
        .collect();
    let start = s.clone();
    let x = ids.message("x");
    let eighth = op(1, vec![Change::Pin { folder: folders[7] }]);
    let ninth = op(
        2,
        vec![
            Change::Place {
                messages: vec![x],
                to: Place::Folder(folders[8]),
            },
            Change::Pin { folder: folders[8] },
        ],
    );
    let one = apply(&s, &eighth).unwrap();
    assert_eq!(
        (one.state.pins.len(), one.not_pinned.len()),
        (MAX_PINNED, 0)
    );
    let two = apply(&one.state, &ninth).unwrap();
    assert_eq!(two.not_pinned, vec![folders[8]]);
    assert_eq!(two.state.pins, one.state.pins);
    assert_eq!(two.state.placements[&x], Place::Folder(folders[8]));
    let history = [eighth.clone(), ninth.clone()];
    assert_eq!(undo(&start, &history, ninth.id, &two.state), one.state);
    // Undoing the first frees a place; the ninth was told "not pinned" and stays so.
    assert_eq!(
        undo(&start, &history, eighth.id, &two.state).pins,
        start.pins
    );
    // The pin button clears `by`: the pin is the user's own now and stays.
    let mut own = one.state.clone();
    own.pins[7].by = None;
    assert_eq!(undo(&start, &history[..1], eighth.id, &own).pins, own.pins);
    // A folder that comes back while 8 others are pinned comes back unpinned.
    let delete = op(
        3,
        vec![Change::Delete {
            folder: folders[0],
            pinned: true,
        }],
    );
    let mut without = apply(&start, &delete).unwrap().state;
    assert_eq!(without.pins.len(), 6);
    let back = undo(&start, std::slice::from_ref(&delete), delete.id, &without);
    assert!(back.pins.iter().any(|p| p.folder == folders[0]));
    without.pins.extend(folders[7..9].iter().map(|f| Pin {
        folder: *f,
        by: None,
    }));
    let back = undo(&start, std::slice::from_ref(&delete), delete.id, &without);
    assert!(back.folders.contains_key(&folders[0]));
    assert_eq!(back.pins, without.pins);
}

#[test]
fn undo_in_every_order_is_the_state_without_the_undone_ones() {
    let mut ids = Ids::default();
    let (fa, fb, fc) = (ids.folder("A"), ids.folder("B"), ids.folder("C"));
    let (x, e) = (ids.message("x"), ids.message("e"));
    let mut start = FolderState::default();
    for (id, d0) in [
        (
            fa,
            def(json!([d("firma.example"), a(S)]), json!([]), json!([])),
        ),
        (fb, FolderDefinition::empty()),
        (
            fc,
            def(
                json!([]),
                json!([card(1, json!([{"field":"subject","any":["fatura"]}]))]),
                json!([]),
            ),
        ),
    ] {
        start.folders.insert(
            id,
            Folder {
                definition: d0,
                paused_at: None,
            },
        );
    }
    start.placements.insert(e, Place::Folder(fa));
    let mv = |n, m, from, to, who: Sender, at: Option<Timestamp>, release| {
        op(
            n,
            vec![
                Change::Place {
                    messages: vec![m],
                    to: Place::Folder(to),
                },
                Change::Add {
                    folder: to,
                    sender: who.clone(),
                    after: at,
                },
                Change::Close {
                    folder: from,
                    sender: who,
                    at,
                    release,
                },
            ],
        )
    };
    let t = Some(time(&json!("2026-12-29T09:20:00Z")));
    let ops = [
        mv(1, x, fa, fb, addr(S), None, vec![e]),
        mv(2, x, fb, fc, addr(S), t, vec![]),
        mv(3, x, fc, fa, dom("firma.example"), None, vec![]),
        op(
            4,
            vec![Change::Edit {
                folder: fb,
                removed: vec![Entry::Sender(
                    SenderEntry::new(addr(S), None, None).unwrap(),
                )],
                added: vec![Entry::Sender(SenderEntry::new(addr(S), t, None).unwrap())],
            }],
        ),
    ];
    // Every ordered choice of up to three operations, and every order of undoing a part of them.
    let mut checked = 0;
    for i in 0..4 {
        for j in 0..4 {
            for k in 0..=4 {
                if i == j || k == i || k == j {
                    continue;
                }
                let history: Vec<_> = [i, j, k]
                    .iter()
                    .filter(|n| **n < 4)
                    .map(|n| ops[*n].clone())
                    .collect();
                let mut now = start.clone();
                for o in &history {
                    now = apply(&now, o).unwrap().state;
                }
                assert_eq!(
                    now,
                    replay(&start, &history),
                    "replay is apply without refusals"
                );
                for first in 0..history.len() {
                    for second in 0..history.len() {
                        let (mut rest, mut state) = (history.clone(), now.clone());
                        for id in [history[first].id, history[second].id] {
                            state = undo(&start, &rest, id, &state);
                            rest.retain(|o| o.id != id);
                            let mut never = start.clone();
                            for o in &rest {
                                never = apply(&never, o).unwrap().state;
                            }
                            assert_eq!(state, never);
                            checked += 1;
                        }
                    }
                }
            }
        }
    }
    assert!(checked > 100);
    // By hand, not by a second run: S goes A → B → C; the first is undone, then the second.
    let two: Vec<_> = vec![ops[0].clone(), mv(2, x, fb, fc, addr(S), None, vec![])];
    let now = replay(&start, &two);
    let one = undo(&start, &two, two[0].id, &now);
    assert_eq!(
        canonical(&one.folders[&fa].definition)["senders"],
        json!([d("firma.example"), a(S)])
    );
    assert_eq!(
        canonical(&one.folders[&fc].definition)["senders"],
        json!([a(S)])
    );
    assert_eq!(
        (one.placements[&x], one.placements[&e]),
        (Place::Folder(fc), Place::Folder(fa))
    );
    assert_eq!(undo(&start, &two[1..], two[1].id, &one), start);
    // An entry the user edited is the user's: undoing the move that made it keeps the edited one.
    let edited = [ops[0].clone(), ops[3].clone()];
    let left = undo(&start, &edited, ops[0].id, &replay(&start, &edited));
    assert_eq!(
        canonical(&left.folders[&fb].definition)["senders"],
        json!([{"kind":"address","value":S,"after":"2026-12-29T09:20:00Z"}])
    );
}

#[test]
fn a_change_without_its_folder_is_skipped_in_a_replay() {
    let mut ids = Ids::default();
    let (f, x) = (ids.folder("new"), ids.message("x"));
    let create = op(
        1,
        vec![Change::Create {
            folder: f,
            definition: FolderDefinition::empty(),
        }],
    );
    let fill = op(
        2,
        vec![
            Change::Place {
                messages: vec![x],
                to: Place::Folder(f),
            },
            Change::Add {
                folder: f,
                sender: addr(S),
                after: None,
            },
            Change::Pin { folder: f },
        ],
    );
    let start = FolderState::default();
    let history = [create.clone(), fill];
    let now = replay(&start, &history);
    assert_eq!(now.placements[&x], Place::Folder(f));
    assert_eq!(undo(&start, &history, create.id, &now), start);
}

#[test]
fn the_difference_of_two_definitions_makes_one_from_the_other() {
    let t = "2026-12-29T09:20:00Z";
    let bill = |w: &str| json!([{"field":"subject","any":[w]}]);
    let old = def(
        json!([a(S), d("limanenerji.example")]),
        json!([card(1, bill("fatura")), card(2, bill("makbuz"))]),
        json!([a(M)]),
    );
    let new = def(
        json!([{"kind":"address","value":S,"after":t}, d("limanenerji.example"), a(M)]),
        json!([card(1, bill("fatura no")), card(3, bill("belge"))]),
        json!([a("x@firma.example")]),
    );
    let (removed, added) = old.difference(&new);
    assert_eq!(
        (removed.len(), added.len()),
        (3, 5),
        "S and M removed, card 2 removed; S, M, x, card 1 and 3 written"
    );
    let (s, f) = one_folder(old.clone());
    let edit = op(
        1,
        vec![Change::Edit {
            folder: f,
            removed,
            added,
        }],
    );
    let got = apply(&s, &edit).unwrap().state;
    let sorted = |d: &FolderDefinition| {
        let mut v = canonical(d);
        for p in ["/senders", "/cards", "/except/senders"] {
            v.pointer_mut(p)
                .unwrap()
                .as_array_mut()
                .unwrap()
                .sort_by_key(ToString::to_string);
        }
        v
    };
    assert_eq!(sorted(&got.folders[&f].definition), sorted(&new));
    let (removed, added) = old.difference(&old);
    assert!(removed.is_empty() && added.is_empty());
}

// ── Public domains, schema, privacy ───────────────────────────────────────────────────────────────────────────

#[test]
fn public_domains_and_shared_endings_come_from_the_contract() {
    for public in [
        "gmail.com",
        "googlemail.com",
        "outlook.com",
        "hotmail.com",
        "live.com",
        "icloud.com",
        "yahoo.com",
        "GMAIL.com",
    ] {
        assert!(is_public_mail_domain(public), "{public}");
    }
    for own in ["firma.example", "mail.gmail.com.example", "com.tr"] {
        assert!(!is_public_mail_domain(own), "{own}");
    }
    for ending in ["com.tr", "co.uk", "COM.TR", "com", "anything.ck", "公司.cn"] {
        assert!(is_shared_ending(ending), "{ending}");
    }
    for own in [
        "firma.com.tr",
        "firma.example",
        "www.ck",
        "a.b.ck",
        "firma.co.uk",
    ] {
        assert!(!is_shared_ending(own), "{own}");
    }
    let file = json_file("public-mail-domains.v1.json");
    for part in ["public_mail_domains", "shared_endings"] {
        assert!(!string(&file[part]["origin"]).is_empty());
        let list: Vec<_> = arr(&file[part]["domains"]).iter().map(string).collect();
        assert!(
            list.is_sorted() && list.windows(2).all(|w| w[0] != w[1]),
            "{part}"
        );
        assert!(
            list.iter()
                .all(|d| d.is_ascii() && d.contains('.') && *d == d.to_lowercase())
        );
    }
}

#[test]
fn schema_file_matches_the_rust_limits_fields_and_codes() {
    let schema = json_file("folder-definition.v1.schema.json");
    let limits = [
        ("max_definition_bytes", MAX_DEFINITION_BYTES as u64),
        ("max_json_depth", MAX_JSON_DEPTH as u64),
        ("max_senders", MAX_SENDERS as u64),
        ("max_cards", MAX_CARDS as u64),
        ("max_rows", MAX_ROWS as u64),
        ("max_values", MAX_VALUES as u64),
        ("max_size_bytes", MAX_SIZE_BYTES),
        ("max_address_chars", MAX_ADDRESS_CHARS as u64),
        ("max_domain_chars", MAX_DOMAIN_CHARS as u64),
        ("max_folders", MAX_FOLDERS as u64),
        ("max_name_chars", MAX_NAME_CHARS as u64),
        ("max_pinned", MAX_PINNED as u64),
    ];
    let written = schema["x-towhom-limits"].as_object().unwrap();
    assert_eq!(written.len(), limits.len());
    for (k, v) in limits {
        assert_eq!(written[k].as_u64(), Some(v), "{k}");
    }
    let defs = &schema["$defs"];
    let max = |v: &Value| v["maxItems"].as_u64().unwrap() as usize;
    assert_eq!(max(&defs["sender_list"]), MAX_SENDERS);
    assert_eq!(max(&schema["properties"]["cards"]), MAX_CARDS);
    assert_eq!(max(&defs["card"]["properties"]["rows"]), MAX_ROWS);
    assert_eq!(
        max(&schema["properties"]["except"]["properties"]["rows"]),
        MAX_ROWS
    );
    for list in ["people", "texts", "accounts"] {
        assert_eq!(max(&defs[list]), MAX_VALUES, "{list}");
    }
    assert_eq!(defs["bytes"]["maximum"].as_u64(), Some(MAX_SIZE_BYTES));
    let fields = |v: &Value| -> Vec<String> {
        arr(&v["oneOf"])
            .iter()
            .map(|r| string(&r["properties"]["field"]["const"]).to_owned())
            .collect()
    };
    assert_eq!(fields(&defs["row"]), FIELDS);
    assert_eq!(
        fields(&defs["except_row"]),
        FIELDS[1..],
        "every field but from"
    );
    let codes: Vec<_> = arr(&schema["x-towhom-error-codes"])
        .iter()
        .map(string)
        .collect();
    assert_eq!(
        codes,
        ErrorKind::ALL.iter().map(|k| k.code()).collect::<Vec<_>>()
    );
    let refused: BTreeSet<_> = arr(&json_file("examples/definitions.v1.json")["cases"])
        .iter()
        .filter_map(|c| c.get("refused").map(|r| string(r).to_owned()))
        .collect();
    assert_eq!(
        refused,
        codes.iter().map(|c| (*c).to_owned()).collect(),
        "every code has a case"
    );
    let text = file("folder-definition.v1.schema.json");
    for banned in [
        "\"pattern\"",
        "\"regex\"",
        "\"sql\"",
        "\"script\"",
        "patternProperties",
    ] {
        assert!(!text.contains(banned), "schema contains {banned}");
    }
}

#[test]
fn errors_and_debug_never_echo_user_text() {
    let canary = "canary-7f3a";
    let whole = |senders: &str, rows: &str, extra: &str| {
        format!(
            r#"{{"version":1,"senders":[{senders}],"cards":[{{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{rows}]}}],"except":{{"senders":[],"rows":[]}}{extra}}}"#
        )
    };
    let good = r#"{"field":"subject","any":["canary-7f3a"]}"#;
    for text in [
        whole(
            &format!(r#"{{"kind":"domain","value":"{canary}"}}"#),
            good,
            "",
        ),
        whole(
            &format!(r#"{{"kind":"address","value":"{canary}"}}"#),
            good,
            "",
        ),
        whole("", &format!(r#"{{"field":"{canary}"}}"#), ""),
        whole("", good, &format!(r#","{canary}":1"#)),
        whole("", r#"{"field":"account","any":["canary-7f3a"]}"#, ""),
    ] {
        let e = FolderDefinition::parse(&text, &scope(&[ACC])).unwrap_err();
        assert!(!format!("{e} {e:?}").contains(canary), "{e}");
    }
    let d = FolderDefinition::parse(
        &whole(
            &format!(r#"{{"kind":"address","value":"{canary}@firma.example"}}"#),
            good,
            "",
        ),
        &scope(&[ACC]),
    )
    .unwrap();
    let f = facts(
        &json!({"from": format!("{canary}@firma.example"), "subject": canary, "to_cc": [format!("{canary}@firma.example")]}),
        &json!({"account": ACC, "received_at": "2026-12-29T08:00:00Z"}),
    );
    let (s, id) = one_folder(d.clone());
    let who = addr(&format!("{canary}@firma.example"));
    let shown = format!(
        "{d:?} {f:?} {s:?} {:?} {:?}",
        evaluate(&d, None, &f),
        op(1, vec![close(id, who, None)])
    );
    assert!(!shown.contains(canary), "{shown}");
}

// ── Fuzz ──────────────────────────────────────────────────────────────────────────────────────────────────────

/// SplitMix64: deterministic; a failure names its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

#[test]
fn fuzz_mutated_texts_never_panic_and_accepted_ones_come_back_unchanged() {
    let tokens: &[&[u8]] = &[
        b"{",
        b"}",
        b"[",
        b"]",
        b",",
        b":",
        b"\"",
        b"\\",
        b"\\u0301",
        b"\\ud83d",
        b"0",
        b"-",
        b"1e9",
        b"null",
        b"true",
        b"\"regex\"",
        b"\"from\"",
        b"\"domain\"",
        b"\"before\":",
        b"\xff",
        b"\x00",
        b" ",
        b".",
        b"@",
        b"xn--",
        "ş".as_bytes(),
        "İ".as_bytes(),
        "H\u{331}".as_bytes(),
        "\u{fe0f}".as_bytes(),
        "ς".as_bytes(),
        "ｘ".as_bytes(),
        "\u{feff}".as_bytes(),
    ];
    let seeds: Vec<String> = ["examples/definitions.v1.json", "examples/matches.v1.json"]
        .iter()
        .flat_map(|f| arr(&json_file(f)["cases"]).clone())
        .filter(|c| c.get("refused").is_none())
        .filter_map(|c| c.get("definition").map(ToString::to_string))
        .collect();
    assert!(seeds.len() > 30);
    let scope = scope(&[ACC, "0193d3c2-7a10-7000-8000-000000000002"]);
    let (mut accepted, mut changed) = (0, 0);
    for case in 0..10_000u64 {
        let mut r = Rng(case.wrapping_mul(0x2545_f491_4f6c_dd1d));
        let seed = &seeds[r.below(seeds.len())];
        let mut bytes = seed.clone().into_bytes();
        for _ in 0..1 + r.below(3) {
            // Every second change goes into a value, or nearly every text would only be broken JSON.
            let values: Vec<usize> = (0..bytes.len())
                .filter(|i| {
                    bytes[..*i].ends_with(b"\"value\":\"") || bytes[..*i].ends_with(b"\"any\":[\"")
                })
                .collect();
            let at = if values.is_empty() || r.below(2) == 0 {
                r.below(bytes.len() + 1)
            } else {
                (values[r.below(values.len())] + r.below(12)).min(bytes.len())
            };
            match r.below(4) {
                0 if at < bytes.len() => bytes[at] = r.next() as u8,
                1 if at < bytes.len() => {
                    let end = (at + 1 + r.below(4)).min(bytes.len());
                    bytes.drain(at..end);
                }
                _ => bytes
                    .splice(at..at, tokens[r.below(tokens.len())].iter().copied())
                    .for_each(drop),
            }
        }
        let Ok(d) = FolderDefinition::parse_bytes(&bytes, &scope) else {
            continue;
        };
        accepted += 1;
        changed += usize::from(bytes != seed.as_bytes());
        serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|e| panic!("case {case}: {e}"));
        let text = d.to_canonical_json();
        let again = FolderDefinition::parse(&text, &scope)
            .unwrap_or_else(|e| panic!("case {case}: {e}\n{text}"));
        assert_eq!(again, d, "case {case}");
        assert_eq!(again.to_canonical_json(), text, "case {case}");
        let f = Facts::new(ACC.parse().unwrap(), Timestamp(0))
            .with_from(S)
            .with_subject("Fatura");
        let _ = evaluate(&d, None, &f);
    }
    assert!(
        accepted > 300 && changed > 300,
        "{accepted} accepted, {changed} changed"
    );
}

// ── Kept on the server (P25.03) ───────────────────────────────────────────────────────────────────────────────

#[test]
fn changes_come_back_from_their_text() {
    // Every operation of the scenarios, so every kind of change and entry the product knows.
    let file = json_file("examples/scenarios.v1.json");
    let mut ids = Ids::default();
    let mut kinds = BTreeSet::new();
    let mut all = Vec::new();
    for case in arr(&file["cases"]) {
        for step in arr(&case["steps"]) {
            if let Some(o) = step.get("operation") {
                all.extend(operation(o, &mut ids).changes);
            }
        }
    }
    let (f, m) = (ids.folder("A"), ids.message("x"));
    let t = time(&json!("2026-12-29T09:20:00Z"));
    let c = card_of(&card(
        1,
        json!([{"field":"subject","any":["a \"quoted\" text"]}]),
    ));
    let r = except_row_of(
        &json!({"id":"0193d3c2-7a10-7000-8000-00000000c0ff","field":"size","larger_than":5,"before":"2026-12-29T09:20:00Z"}),
    );
    let e = SenderEntry::new(addr(S), Some(t), None).unwrap();
    all.extend([
        Change::Place {
            messages: vec![m],
            to: Place::Primary,
        },
        Change::Place {
            messages: vec![m],
            to: Place::Folder(f),
        },
        Change::Add {
            folder: f,
            sender: dom("firma.example"),
            after: Some(t),
        },
        Change::Close {
            folder: f,
            sender: addr(S),
            at: Some(t),
            release: vec![m],
        },
        Change::Create {
            folder: f,
            definition: def(json!([a(S)]), json!([]), json!([])),
        },
        Change::Delete {
            folder: f,
            pinned: true,
        },
        Change::Edit {
            folder: f,
            removed: vec![Entry::Sender(e.clone()), Entry::Card(c.clone())],
            added: vec![Entry::ExceptSender(e), Entry::ExceptRow(r), Entry::Card(c)],
        },
        Change::Pause { folder: f, at: t },
        Change::Resume { folder: f },
        Change::Pin { folder: f },
    ]);
    for one in &all {
        let text = changes_to_json(std::slice::from_ref(one));
        let v: Value = serde_json::from_str(&text).expect("JSON");
        let change = &v["changes"][0];
        kinds.insert(change.as_object().unwrap().keys().next().unwrap().clone());
    }
    assert_eq!(changes_from_json(&changes_to_json(&all)).unwrap(), all);
    assert_eq!(kinds.len(), 9, "{kinds:?}");
    for bad in [
        r#"{"version":2,"changes":[]}"#,
        r#"{"version":1,"changes":[{}]}"#,
        r#"{"version":1,"changes":[{"send":{"folder":"0193d3c2-7a10-7000-8000-00000000a000"}}]}"#,
        r#"{"version":1,"changes":[{"pin":{"folder":"A"}}]}"#,
        r#"{"version":1,"changes":[{"pause":{"folder":"0193d3c2-7a10-7000-8000-00000000a000"}}]}"#,
    ] {
        assert!(changes_from_json(bad).is_err(), "{bad}");
    }
}

/// Acceptance row 10 of P25.03.
#[test]
fn a_folder_name_has_1_to_80_characters_and_no_control_character() {
    let long = "ş".repeat(80);
    for (text, kept) in [
        ("Faturalar", Some("Faturalar")),
        ("  İşler  ", Some("İşler")),
        (long.as_str(), Some(long.as_str())),
        ("📁 Aile", Some("📁 Aile")),
        ("\u{200f}شغل", Some("\u{200f}شغل")),
        ("", None),
        (" \t\u{a0}\u{feff} ", None),
        (&"ş".repeat(81), None),
        ("a\nb", None),
        ("a\0b", None),
    ] {
        assert_eq!(folder_name(text).as_deref(), kept, "{text:?}");
    }
}
