// SPDX-License-Identifier: AGPL-3.0-only
//! IMAP response grammar (RFC 3501 §7 / RFC 9051 §7), the part the adapter reads: status responses with their
//! response codes, `CAPABILITY`, `LIST`/`XLIST`, `ENABLED`, `n EXISTS`, `n FETCH (…)`. Everything else is
//! accepted and ignored (servers push unsolicited `STATUS`/`LIST`/`FLAGS` lines at any time, G-05). A `STATUS` line
//! that cannot be read is ignored too.
//!
//! Input is one complete response as the [`crate::wire`] reader framed it: the line plus every literal it
//! announced (`{n}` / `{n+}` / `~{n}` followed by CRLF and exactly `n` octets).

use crate::error::{ImapError, Result};
use crate::uidset::UidSet;

/// One token of a response's data part.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Value {
    /// An atom (flags such as `\Seen`, numbers, keywords, `BODY[…]` section names).
    Atom(String),
    /// A quoted string or a literal, as raw octets.
    Str(Vec<u8>),
    /// `NIL`.
    Nil,
    /// A parenthesized list.
    List(Vec<Value>),
}

impl Value {
    pub(crate) fn as_atom(&self) -> Option<&str> {
        match self {
            Self::Atom(a) => Some(a),
            _ => None,
        }
    }

    /// An `astring`: atom or string, as octets.
    pub(crate) fn as_astring(&self) -> Option<Vec<u8>> {
        match self {
            Self::Atom(a) => Some(a.as_bytes().to_vec()),
            Self::Str(s) => Some(s.clone()),
            _ => None,
        }
    }

    pub(crate) fn as_number(&self) -> Option<u64> {
        let a = self.as_atom()?;
        if a.is_empty() || a.len() > 20 || !a.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        a.parse().ok()
    }
}

/// Status of a tagged or untagged status response.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Status {
    Ok,
    No,
    Bad,
    Bye,
    Preauth,
}

/// A response code (`[…]` after the status).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Code {
    Capability(Vec<String>),
    UidValidity(u32),
    UidNext(u32),
    HighestModseq(u64),
    NoModseq,
    AppendUid {
        uidvalidity: u32,
        uid: u32,
    },
    /// `COPYUID uidvalidity source-set dest-set` (RFC 4315 §3): both sets in server order, never merged or
    /// sorted (the n-th source UID became the n-th destination UID).
    CopyUid {
        uidvalidity: u32,
        source: Vec<(u32, u32)>,
        dest: Vec<(u32, u32)>,
    },
    /// Any other code, upper-cased keyword only (its arguments can carry server text).
    Other(String),
}

/// An untagged response the adapter interprets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Untagged {
    Status {
        status: Status,
        code: Option<Code>,
    },
    Capability(Vec<String>),
    /// `ENABLED cap…` (RFC 5161), upper-cased.
    Enabled(Vec<String>),
    /// `LIST` or `XLIST`: attributes, hierarchy delimiter, raw mailbox name.
    List {
        attributes: Vec<String>,
        delimiter: Option<u8>,
        name: Vec<u8>,
    },
    /// `STATUS mailbox (item n …)` (RFC 3501 §7.2.4): the raw mailbox name and the two items the adapter asks for.
    MailboxStatus {
        name: Vec<u8>,
        uidnext: Option<u32>,
        uidvalidity: Option<u32>,
    },
    Exists(u32),
    /// `n EXPUNGE`: a sequence number (transient); only a change hint.
    Expunge(u32),
    /// `VANISHED [(EARLIER)] uid-set` (QRESYNC, RFC 7162 §3.2.10): expunged UIDs, never expanded.
    Vanished {
        earlier: bool,
        uids: UidSet,
    },
    /// `n FETCH (…)`: the message sequence number (transient, never an id) and the item list.
    Fetch {
        seq: u32,
        items: Vec<Value>,
    },
    /// `SEARCH n…` (RFC 3501 §7.2.5; a trailing `(MODSEQ m)` is ignored). After `UID SEARCH` the numbers are
    /// UIDs.
    Search(UidSet),
    /// `ESEARCH [(TAG …)] [UID] [ALL set] [COUNT n] …` (RFC 4731, IMAP4rev2's search response).
    Esearch {
        uid: bool,
        all: Option<UidSet>,
        count: Option<u64>,
    },
    Other,
}

/// One server response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Response {
    Continuation,
    Tagged {
        tag: String,
        status: Status,
        code: Option<Code>,
    },
    Untagged(Untagged),
}

struct Cursor<'a> {
    b: &'a [u8],
    i: usize,
}

const ATOM_STOP: &[u8] = b" ()\"{\r\n";

impl<'a> Cursor<'a> {
    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }

    fn eat(&mut self, c: u8) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn skip_spaces(&mut self) {
        while self.peek() == Some(b' ') {
            self.i += 1;
        }
    }

    fn at_end(&self) -> bool {
        matches!(&self.b[self.i..], b"" | b"\r\n" | b"\n")
    }

    /// An atom; `[…]` inside it (FETCH section names, `[Gmail]/…` mailbox atoms) is taken whole.
    fn atom(&mut self) -> Result<String> {
        let start = self.i;
        let mut depth = 0u32;
        while let Some(c) = self.peek() {
            if c < 0x20 && c != b'\t' || c == 0x7f {
                if depth > 0 || !matches!(c, b'\r' | b'\n') {
                    return Err(ImapError::Protocol);
                }
                break;
            }
            if depth == 0 && ATOM_STOP.contains(&c) {
                break;
            }
            match c {
                b'[' => depth += 1,
                b']' if depth > 0 => depth -= 1,
                _ => {}
            }
            self.i += 1;
        }
        if self.i == start || depth > 0 {
            return Err(ImapError::Protocol);
        }
        String::from_utf8(self.b[start..self.i].to_vec()).map_err(|_| ImapError::Protocol)
    }

    fn quoted(&mut self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        loop {
            match self.peek() {
                None | Some(b'\r') | Some(b'\n') => return Err(ImapError::Protocol),
                Some(b'"') => {
                    self.i += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.i += 1;
                    match self.peek() {
                        Some(c @ (b'"' | b'\\')) => out.push(c),
                        _ => return Err(ImapError::Protocol),
                    }
                    self.i += 1;
                }
                Some(c) => {
                    out.push(c);
                    self.i += 1;
                }
            }
        }
    }

    fn literal(&mut self) -> Result<Vec<u8>> {
        let start = self.i;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.i += 1;
        }
        let n: usize = std::str::from_utf8(&self.b[start..self.i])
            .ok()
            .and_then(|s| s.parse().ok())
            .ok_or(ImapError::Protocol)?;
        self.eat(b'+');
        if !(self.eat(b'}') && self.eat(b'\r') && self.eat(b'\n')) {
            return Err(ImapError::Protocol);
        }
        let end = self.i.checked_add(n).ok_or(ImapError::Protocol)?;
        let data = self.b.get(self.i..end).ok_or(ImapError::Protocol)?.to_vec();
        self.i = end;
        Ok(data)
    }

    fn value(&mut self, depth: u32) -> Result<Value> {
        if depth > 32 {
            return Err(ImapError::Protocol);
        }
        match self.peek() {
            Some(b'(') => {
                self.i += 1;
                let mut items = Vec::new();
                loop {
                    self.skip_spaces();
                    if self.eat(b')') {
                        return Ok(Value::List(items));
                    }
                    if self.at_end() {
                        return Err(ImapError::Protocol);
                    }
                    items.push(self.value(depth + 1)?);
                }
            }
            Some(b'"') => {
                self.i += 1;
                Ok(Value::Str(self.quoted()?))
            }
            Some(b'{') => {
                self.i += 1;
                Ok(Value::Str(self.literal()?))
            }
            Some(b'~') if self.b.get(self.i + 1) == Some(&b'{') => {
                self.i += 2;
                Ok(Value::Str(self.literal()?))
            }
            Some(_) => {
                let a = self.atom()?;
                if a.eq_ignore_ascii_case("NIL") {
                    Ok(Value::Nil)
                } else {
                    Ok(Value::Atom(a))
                }
            }
            None => Err(ImapError::Protocol),
        }
    }

    /// All remaining values up to the end of the response.
    fn values(&mut self) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        loop {
            self.skip_spaces();
            if self.at_end() {
                return Ok(out);
            }
            out.push(self.value(0)?);
        }
    }
}

fn status_of(word: &str) -> Option<Status> {
    match word.to_ascii_uppercase().as_str() {
        "OK" => Some(Status::Ok),
        "NO" => Some(Status::No),
        "BAD" => Some(Status::Bad),
        "BYE" => Some(Status::Bye),
        "PREAUTH" => Some(Status::Preauth),
        _ => None,
    }
}

fn upper_atoms(words: &[&[u8]]) -> Vec<String> {
    words
        .iter()
        .filter(|w| !w.is_empty())
        .filter_map(|w| std::str::from_utf8(w).ok())
        .map(str::to_ascii_uppercase)
        .collect()
}

fn number<T: std::str::FromStr>(word: Option<&&[u8]>) -> Result<T> {
    word.and_then(|w| std::str::from_utf8(w).ok())
        .filter(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|w| w.parse().ok())
        .ok_or(ImapError::Protocol)
}

/// Reads an optional `[code args]`; the text after it is free-form and ignored.
fn response_code(c: &mut Cursor<'_>) -> Result<Option<Code>> {
    c.skip_spaces();
    if !c.eat(b'[') {
        return Ok(None);
    }
    let start = c.i;
    while let Some(ch) = c.peek() {
        if ch == b']' || ch == b'\r' || ch == b'\n' {
            break;
        }
        c.i += 1;
    }
    if !c.eat(b']') {
        return Err(ImapError::Protocol);
    }
    let inner = &c.b[start..c.i - 1];
    let words: Vec<&[u8]> = inner
        .split(|b| *b == b' ')
        .filter(|w| !w.is_empty())
        .collect();
    let Some(first) = words.first() else {
        return Err(ImapError::Protocol);
    };
    let key = String::from_utf8_lossy(first).to_ascii_uppercase();
    Ok(Some(match key.as_str() {
        "CAPABILITY" => Code::Capability(upper_atoms(&words[1..])),
        "UIDVALIDITY" => Code::UidValidity(number(words.get(1))?),
        "UIDNEXT" => Code::UidNext(number(words.get(1))?),
        "HIGHESTMODSEQ" => Code::HighestModseq(number(words.get(1))?),
        "NOMODSEQ" => Code::NoModseq,
        "APPENDUID" => {
            // RFC 4315: `APPENDUID uidvalidity uid-set`; a MULTIAPPEND set starts with the first message's UID.
            let set = words.get(2).ok_or(ImapError::Protocol)?;
            let first_uid = set
                .split(|b| *b == b',' || *b == b':')
                .next()
                .ok_or(ImapError::Protocol)?;
            Code::AppendUid {
                uidvalidity: number(words.get(1))?,
                uid: number(Some(&first_uid))?,
            }
        }
        "COPYUID" => Code::CopyUid {
            uidvalidity: number(words.get(1))?,
            source: ordered_set(words.get(2))?,
            dest: ordered_set(words.get(3))?,
        },
        other => Code::Other(other.to_owned()),
    }))
}

/// A UID set kept in the order the server wrote it (`304,319:320`); `*` is not valid here, UID 0 is invalid.
/// Each range is normalized to ascending order.
fn ordered_set(word: Option<&&[u8]>) -> Result<Vec<(u32, u32)>> {
    let text = word
        .and_then(|w| std::str::from_utf8(w).ok())
        .ok_or(ImapError::Protocol)?;
    let mut out = Vec::new();
    for part in text.split(',') {
        if out.len() >= 100_000 {
            return Err(ImapError::ResponseTooLarge);
        }
        let one = |s: &str| -> Result<u32> {
            if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ImapError::Protocol);
            }
            match s.parse::<u32>() {
                Ok(0) | Err(_) => Err(ImapError::Protocol),
                Ok(n) => Ok(n),
            }
        };
        let (a, b) = match part.split_once(':') {
            Some((a, b)) => (one(a)?, one(b)?),
            None => {
                let n = one(part)?;
                (n, n)
            }
        };
        out.push((a.min(b), a.max(b)));
    }
    Ok(out)
}

fn search_response(values: Vec<Value>) -> Result<Untagged> {
    let mut uids = Vec::new();
    for v in values {
        match v {
            // `(MODSEQ n)` (CONDSTORE) or another extension's list: not a UID.
            Value::List(_) => {}
            Value::Atom(_) => {
                let n = v
                    .as_number()
                    .and_then(|n| u32::try_from(n).ok())
                    .and_then(std::num::NonZeroU32::new)
                    .ok_or(ImapError::Protocol)?;
                if uids.len() >= 1_000_000 {
                    return Err(ImapError::ResponseTooLarge);
                }
                uids.push(n);
            }
            _ => return Err(ImapError::Protocol),
        }
    }
    Ok(Untagged::Search(UidSet::from_uids(uids)))
}

fn esearch_response(values: Vec<Value>) -> Result<Untagged> {
    let mut it = values.into_iter().peekable();
    if matches!(it.peek(), Some(Value::List(_))) {
        it.next(); // `(TAG "…")` correlator
    }
    let mut uid = false;
    if it
        .peek()
        .and_then(Value::as_atom)
        .is_some_and(|a| a.eq_ignore_ascii_case("UID"))
    {
        uid = true;
        it.next();
    }
    let mut all = None;
    let mut count = None;
    while let Some(name) = it.next() {
        let name = name
            .as_atom()
            .ok_or(ImapError::Protocol)?
            .to_ascii_uppercase();
        let value = it.next().ok_or(ImapError::Protocol)?;
        match name.as_str() {
            "ALL" => all = Some(UidSet::parse(value.as_atom().ok_or(ImapError::Protocol)?)?),
            "COUNT" => count = Some(value.as_number().ok_or(ImapError::Protocol)?),
            // MIN, MAX, MODSEQ, PARTIAL …: not used.
            _ => {}
        }
    }
    Ok(Untagged::Esearch { uid, all, count })
}

fn list_response(c: &mut Cursor<'_>) -> Result<Untagged> {
    let values = c.values()?;
    let mut it = values.into_iter();
    let Some(Value::List(attrs)) = it.next() else {
        return Err(ImapError::Protocol);
    };
    let attributes = attrs
        .iter()
        .map(|a| a.as_atom().map(str::to_owned).ok_or(ImapError::Protocol))
        .collect::<Result<Vec<_>>>()?;
    let delimiter = match it.next() {
        Some(Value::Nil) => None,
        Some(Value::Str(d)) if d.len() == 1 => Some(d[0]),
        // Quoted-char escapes were already resolved; anything else is not a delimiter.
        _ => return Err(ImapError::Protocol),
    };
    let name = it
        .next()
        .and_then(|v| v.as_astring())
        .ok_or(ImapError::Protocol)?;
    // A trailing LIST-EXTENDED item list (`("CHILDINFO" ("SUBSCRIBED"))`, `OLDNAME`) is ignored.
    Ok(Untagged::List {
        attributes,
        delimiter,
        name,
    })
}

/// `None` when the line is not of the form RFC 3501 gives it.
fn mailbox_status(c: &mut Cursor<'_>) -> Option<Untagged> {
    let values = c.values().ok()?;
    let [name, Value::List(items)] = values.as_slice() else {
        return None;
    };
    let item = |wanted: &str| {
        items
            .as_chunks::<2>()
            .0
            .iter()
            .find(|p| {
                p[0].as_atom()
                    .is_some_and(|a| a.eq_ignore_ascii_case(wanted))
            })
            .and_then(|p| u32::try_from(p[1].as_number()?).ok())
    };
    Some(Untagged::MailboxStatus {
        name: name.as_astring()?,
        uidnext: item("UIDNEXT"),
        uidvalidity: item("UIDVALIDITY"),
    })
}

fn untagged(c: &mut Cursor<'_>) -> Result<Untagged> {
    let first = c.atom()?;
    if let Some(status) = status_of(&first) {
        let code = response_code(c)?;
        return Ok(Untagged::Status { status, code });
    }
    let upper = first.to_ascii_uppercase();
    match upper.as_str() {
        "CAPABILITY" => {
            let mut caps = Vec::new();
            for v in c.values()? {
                caps.push(v.as_atom().ok_or(ImapError::Protocol)?.to_ascii_uppercase());
            }
            Ok(Untagged::Capability(caps))
        }
        "ENABLED" => {
            let mut caps = Vec::new();
            for v in c.values()? {
                caps.push(v.as_atom().ok_or(ImapError::Protocol)?.to_ascii_uppercase());
            }
            Ok(Untagged::Enabled(caps))
        }
        "LIST" | "XLIST" => {
            c.skip_spaces();
            list_response(c)
        }
        "STATUS" => Ok(mailbox_status(c).unwrap_or(Untagged::Other)),
        "SEARCH" => search_response(c.values()?),
        "ESEARCH" => esearch_response(c.values()?),
        "VANISHED" => {
            let values = c.values()?;
            let (earlier, set) = match values.as_slice() {
                [Value::List(tag), Value::Atom(set)] => {
                    let earlier = matches!(tag.as_slice(), [Value::Atom(t)] if t.eq_ignore_ascii_case("EARLIER"));
                    if !earlier {
                        return Err(ImapError::Protocol);
                    }
                    (true, set)
                }
                [Value::Atom(set)] => (false, set),
                _ => return Err(ImapError::Protocol),
            };
            Ok(Untagged::Vanished {
                earlier,
                uids: UidSet::parse(set)?,
            })
        }
        _ if first.bytes().all(|b| b.is_ascii_digit()) => {
            let n: u32 = first.parse().map_err(|_| ImapError::Protocol)?;
            c.skip_spaces();
            let what = c.atom()?.to_ascii_uppercase();
            match what.as_str() {
                "EXISTS" => Ok(Untagged::Exists(n)),
                "EXPUNGE" => Ok(Untagged::Expunge(n)),
                "FETCH" => {
                    c.skip_spaces();
                    match c.value(0)? {
                        Value::List(items) => Ok(Untagged::Fetch { seq: n, items }),
                        _ => Err(ImapError::Protocol),
                    }
                }
                _ => Ok(Untagged::Other),
            }
        }
        _ => Ok(Untagged::Other),
    }
}

/// Parses one framed response.
pub(crate) fn parse_response(b: &[u8]) -> Result<Response> {
    let mut c = Cursor { b, i: 0 };
    if c.eat(b'+') {
        return Ok(Response::Continuation);
    }
    if c.eat(b'*') {
        if !c.eat(b' ') {
            return Err(ImapError::Protocol);
        }
        return untagged(&mut c).map(Response::Untagged);
    }
    let tag = c.atom()?;
    if !c.eat(b' ') {
        return Err(ImapError::Protocol);
    }
    let word = c.atom()?;
    let status = match status_of(&word) {
        Some(s @ (Status::Ok | Status::No | Status::Bad)) => s,
        _ => return Err(ImapError::Protocol),
    };
    let code = response_code(&mut c)?;
    Ok(Response::Tagged { tag, status, code })
}

/// Decodes a modified-UTF-7 mailbox name (RFC 3501 §5.1.3). `None` when the name is not valid mUTF-7; the
/// caller then shows the raw name.
pub fn decode_mutf7(raw: &[u8]) -> Option<String> {
    fn b64(c: u8) -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b',' => 63,
            _ => return None,
        } as u32)
    }
    let mut out = String::new();
    let mut i = 0;
    while i < raw.len() {
        let c = raw[i];
        if !(0x20..=0x7e).contains(&c) {
            return None;
        }
        if c != b'&' {
            out.push(c as char);
            i += 1;
            continue;
        }
        let end = raw[i + 1..].iter().position(|b| *b == b'-')? + i + 1;
        let chunk = &raw[i + 1..end];
        i = end + 1;
        if chunk.is_empty() {
            out.push('&');
            continue;
        }
        let mut bits = 0u32;
        let mut nbits = 0;
        let mut units = Vec::new();
        for &ch in chunk {
            bits = (bits << 6) | b64(ch)?;
            nbits += 6;
            if nbits >= 16 {
                nbits -= 16;
                units.push(((bits >> nbits) & 0xffff) as u16);
            }
        }
        // Leftover bits must be zero padding shorter than one 6-bit group.
        if nbits >= 6 || bits & ((1 << nbits) - 1) != 0 || units.is_empty() {
            return None;
        }
        let s = String::from_utf16(&units).ok()?;
        // RFC 3501: printable US-ASCII must not be base64-encoded.
        if s.chars().any(|ch| (' '..='~').contains(&ch)) {
            return None;
        }
        out.push_str(&s);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn untag(s: &str) -> Untagged {
        match parse_response(s.as_bytes()).expect("parse") {
            Response::Untagged(u) => u,
            other => panic!("not untagged: {other:?}"),
        }
    }

    #[test]
    fn greeting_with_capability_code() {
        let u = untag("* OK [CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN] Dovecot ready.\r\n");
        assert_eq!(
            u,
            Untagged::Status {
                status: Status::Ok,
                code: Some(Code::Capability(vec![
                    "IMAP4REV1".into(),
                    "STARTTLS".into(),
                    "AUTH=PLAIN".into()
                ]))
            }
        );
    }

    #[test]
    fn tagged_codes() {
        assert_eq!(
            parse_response(b"A3 OK [APPENDUID 38505 3955] APPEND completed\r\n").unwrap(),
            Response::Tagged {
                tag: "A3".into(),
                status: Status::Ok,
                code: Some(Code::AppendUid {
                    uidvalidity: 38505,
                    uid: 3955
                })
            }
        );
        assert_eq!(
            parse_response(b"a1 NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n")
                .unwrap(),
            Response::Tagged {
                tag: "a1".into(),
                status: Status::No,
                code: Some(Code::Other("AUTHENTICATIONFAILED".into()))
            }
        );
        assert_eq!(
            untag("* OK [UIDVALIDITY 3857529045] UIDs valid\r\n"),
            Untagged::Status {
                status: Status::Ok,
                code: Some(Code::UidValidity(3_857_529_045))
            }
        );
        assert!(parse_response(b"* OK [UIDVALIDITY x] bad\r\n").is_err());
        assert!(parse_response(b"* OK [UIDVALIDITY 99999999999] too big\r\n").is_err());
        assert!(parse_response(b"A1 MAYBE\r\n").is_err());
    }

    #[test]
    fn list_variants() {
        assert_eq!(
            untag("* LIST (\\HasNoChildren \\Drafts) \"/\" \"Drafts\"\r\n"),
            Untagged::List {
                attributes: vec!["\\HasNoChildren".into(), "\\Drafts".into()],
                delimiter: Some(b'/'),
                name: b"Drafts".to_vec()
            }
        );
        // Atom name with brackets (Gmail), NIL delimiter, literal name, escaped quote delimiter.
        assert_eq!(
            untag("* LIST (\\Noselect) \"/\" [Gmail]\r\n"),
            Untagged::List {
                attributes: vec!["\\Noselect".into()],
                delimiter: Some(b'/'),
                name: b"[Gmail]".to_vec()
            }
        );
        assert_eq!(
            untag("* LIST () NIL {9}\r\nOld \"Box\"\r\n"),
            Untagged::List {
                attributes: vec![],
                delimiter: None,
                name: b"Old \"Box\"".to_vec()
            }
        );
        assert_eq!(
            untag("* LIST () \"\\\\\" Inbox\\Sub\r\n"),
            Untagged::List {
                attributes: vec![],
                delimiter: Some(b'\\'),
                name: b"Inbox\\Sub".to_vec()
            }
        );
        // LIST-EXTENDED trailing items are ignored.
        assert!(matches!(
            untag("* LIST (\\Subscribed) \".\" \"Foo\" (\"CHILDINFO\" (\"SUBSCRIBED\"))\r\n"),
            Untagged::List { .. }
        ));
        assert!(parse_response(b"* LIST \"/\" Drafts\r\n").is_err());
        assert!(parse_response(b"* LIST () \"//\" Drafts\r\n").is_err());
        assert!(parse_response(b"* LIST () \"/\" {99}\r\nshort\r\n").is_err());
    }

    #[test]
    fn fetch_and_unsolicited() {
        let u = untag(
            "* 12 FETCH (X-GM-MSGID 1278455344230334865 UID 37 FLAGS (\\Seen) BODY[HEADER.FIELDS (MESSAGE-ID)] {5}\r\nab\r\nc)\r\n",
        );
        let Untagged::Fetch { seq, items } = u else {
            panic!("fetch")
        };
        assert_eq!(seq, 12);
        assert_eq!(items[1].as_number(), Some(1_278_455_344_230_334_865));
        assert_eq!(items[3].as_number(), Some(37));
        assert_eq!(items[7], Value::Str(b"ab\r\nc".to_vec()));
        assert_eq!(untag("* 4 EXISTS\r\n"), Untagged::Exists(4));
        let status = |name: &str, uidnext, uidvalidity| Untagged::MailboxStatus {
            name: name.into(),
            uidnext,
            uidvalidity,
        };
        assert_eq!(
            untag("* STATUS \"Sent\" (MESSAGES 2)\r\n"),
            status("Sent", None, None)
        );
        assert_eq!(
            untag("* STATUS {4}\r\nSent (UIDNEXT 41 UIDVALIDITY 12)\r\n"),
            status("Sent", Some(41), Some(12))
        );
        for odd in [
            "",
            " Sent",
            " (UIDNEXT 4) Sent",
            " Sent (UIDNEXT",
            " Sent \"x",
        ] {
            assert_eq!(
                untag(&format!("* STATUS{odd}\r\n")),
                Untagged::Other,
                "{odd}"
            );
        }
        assert_eq!(untag("* 3 EXPUNGE\r\n"), Untagged::Expunge(3));
        assert!(parse_response(b"*  junk\x01\r\n").is_err());
    }

    #[test]
    fn vanished() {
        let Untagged::Vanished { earlier, uids } = untag("* VANISHED (EARLIER) 41,43:116\r\n")
        else {
            panic!("vanished")
        };
        assert!(earlier);
        assert!(uids.contains(std::num::NonZeroU32::new(50).unwrap()));
        assert!(!uids.contains(std::num::NonZeroU32::new(42).unwrap()));
        assert!(matches!(
            untag("* VANISHED 7\r\n"),
            Untagged::Vanished { earlier: false, .. }
        ));
        assert!(parse_response(b"* VANISHED (LATER) 7\r\n").is_err());
        assert!(parse_response(b"* VANISHED 0\r\n").is_err());
        assert!(parse_response(b"* VANISHED\r\n").is_err());
        assert_eq!(
            untag("* ENABLED qresync CONDSTORE\r\n"),
            Untagged::Enabled(vec!["QRESYNC".into(), "CONDSTORE".into()])
        );
    }

    #[test]
    fn copyuid_keeps_server_order() {
        let Ok(Response::Tagged {
            code:
                Some(Code::CopyUid {
                    uidvalidity,
                    source,
                    dest,
                }),
            ..
        }) = parse_response(b"A3 OK [COPYUID 38505 304,319:320,9 3956:3958,4000] Done\r\n")
        else {
            panic!("copyuid")
        };
        assert_eq!(uidvalidity, 38505);
        assert_eq!(source, vec![(304, 304), (319, 320), (9, 9)]);
        assert_eq!(dest, vec![(3956, 3958), (4000, 4000)]);
        // MOVE reports it in an untagged OK before the expunges (RFC 6851 §4.3).
        assert!(matches!(
            untag("* OK [COPYUID 7 1:2 5:6] Moved\r\n"),
            Untagged::Status {
                status: Status::Ok,
                code: Some(Code::CopyUid { .. })
            }
        ));
        for bad in [
            "A1 OK [COPYUID 1 0 5] x\r\n",
            "A1 OK [COPYUID 1 1:* 5] x\r\n",
            "A1 OK [COPYUID 1 1] x\r\n",
            "A1 OK [COPYUID x 1 2] x\r\n",
        ] {
            assert!(parse_response(bad.as_bytes()).is_err(), "{bad}");
        }
    }

    #[test]
    fn search_and_esearch() {
        let nz = |n| std::num::NonZeroU32::new(n).unwrap();
        let Untagged::Search(set) = untag("* SEARCH 2 84 882 84 (MODSEQ 917162500)\r\n") else {
            panic!("search")
        };
        assert_eq!(set.chunks(10), ["2,84,882"]);
        assert_eq!(untag("* SEARCH\r\n"), Untagged::Search(UidSet::default()));
        assert!(parse_response(b"* SEARCH 0\r\n").is_err());
        assert!(parse_response(b"* SEARCH 1 \"x\"\r\n").is_err());
        let Untagged::Esearch { uid, all, count } =
            untag("* ESEARCH (TAG \"T0005\") UID ALL 4:5,7 COUNT 3\r\n")
        else {
            panic!("esearch")
        };
        assert!(uid);
        assert_eq!(count, Some(3));
        let all = all.unwrap();
        assert!(all.contains(nz(5)) && !all.contains(nz(6)));
        assert_eq!(
            untag("* ESEARCH (TAG \"T0006\") UID\r\n"),
            Untagged::Esearch {
                uid: true,
                all: None,
                count: None
            }
        );
        assert!(parse_response(b"* ESEARCH UID ALL\r\n").is_err());
    }

    #[test]
    fn mutf7() {
        assert_eq!(decode_mutf7(b"Entw&APw-rfe").as_deref(), Some("Entwürfe"));
        assert_eq!(
            decode_mutf7(b"Gel&APY-schte Elemente").as_deref(),
            Some("Gelöschte Elemente")
        );
        assert_eq!(
            decode_mutf7(b"Taslaklar &- Not").as_deref(),
            Some("Taslaklar & Not")
        );
        assert_eq!(decode_mutf7(b"&ZeVnLIqe-").as_deref(), Some("日本語"));
        assert_eq!(decode_mutf7(b"&AV8-ablon").as_deref(), Some("şablon"));
        assert_eq!(decode_mutf7(b"&-"), Some("&".into()));
        assert_eq!(decode_mutf7(b"bad&"), None);
        assert_eq!(
            decode_mutf7(b"&AGE-"),
            None,
            "printable ASCII must not be encoded"
        );
        assert_eq!(decode_mutf7(b"&A!-"), None);
        assert_eq!(decode_mutf7("ü".as_bytes()), None);
    }
}
