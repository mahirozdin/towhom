// SPDX-License-Identifier: AGPL-3.0-only
//! What the definition contracts share ([`crate::smart_box`], [`crate::folder`]): a strict bounded JSON reader
//! (RFC 8259; duplicate keys and deep nesting refused), paths that hold no user value, UTC instants and the
//! caller's [`TenantScope`]. Private to the crate; each contract keeps its own codes and limits.

use crate::id::{MailboxAccountId, OrganizationId};
use crate::mail::Timestamp;
use std::collections::HashSet;
use std::fmt::Write as _;

/// The caller's tenant context: the owning organization and the mailbox accounts granted to the caller in it.
#[derive(Clone, Debug)]
pub struct TenantScope {
    organization: OrganizationId,
    accounts: HashSet<MailboxAccountId>,
}

impl TenantScope {
    /// A scope from the authenticated caller (never from the definition).
    pub fn new(
        organization: OrganizationId,
        accounts: impl IntoIterator<Item = MailboxAccountId>,
    ) -> Self {
        Self {
            organization,
            accounts: accounts.into_iter().collect(),
        }
    }

    /// The owning organization.
    pub fn organization(&self) -> OrganizationId {
        self.organization
    }

    /// Whether the caller may read this account.
    pub fn grants(&self, account: MailboxAccountId) -> bool {
        self.accounts.contains(&account)
    }
}

/// Where in a document: schema keys and indices only, never a user value.
#[derive(Clone, Debug)]
pub(crate) struct Path(String);

impl Path {
    pub(crate) fn root() -> Self {
        Self(String::new())
    }

    pub(crate) fn key(&self, k: &str) -> Self {
        Self(format!("{}/{k}", self.0))
    }

    pub(crate) fn index(&self, i: usize) -> Self {
        Self(format!("{}/{i}", self.0))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

/// What is wrong with the shape of a document; each contract maps it to its own code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Shape {
    Syntax,
    JsonTooDeep,
    DuplicateKey,
    UnknownKey,
    MissingKey,
    WrongType,
}

#[derive(Clone, Debug)]
pub(crate) struct ShapeError {
    pub(crate) kind: Shape,
    pub(crate) path: Path,
}

fn err(kind: Shape, path: &Path) -> ShapeError {
    ShapeError {
        kind,
        path: path.clone(),
    }
}

// ── Strict bounded JSON reader (RFC 8259; duplicate keys and deep nesting rejected) ────────────────────────────

#[derive(Debug, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    /// Integer value when the literal has no fraction or exponent and fits `i64`; always the `f64`.
    Num(Option<i64>, f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

pub(crate) struct Reader<'a> {
    s: &'a [u8],
    i: usize,
    max_depth: usize,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(text: &'a str, max_depth: usize) -> Self {
        Self {
            s: text.as_bytes(),
            i: 0,
            max_depth,
        }
    }

    fn syntax(&self) -> ShapeError {
        err(Shape::Syntax, &Path::root())
    }

    pub(crate) fn document(mut self) -> Result<Json, ShapeError> {
        let v = self.value(0)?;
        self.ws();
        if self.i != self.s.len() {
            return Err(self.syntax());
        }
        Ok(v)
    }

    fn ws(&mut self) {
        while matches!(self.s.get(self.i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn lit(&mut self, word: &[u8], v: Json) -> Result<Json, ShapeError> {
        if self.s[self.i..].starts_with(word) {
            self.i += word.len();
            Ok(v)
        } else {
            Err(self.syntax())
        }
    }

    fn value(&mut self, depth: usize) -> Result<Json, ShapeError> {
        self.ws();
        match self.s.get(self.i) {
            Some(b'{') | Some(b'[') if depth >= self.max_depth => {
                Err(err(Shape::JsonTooDeep, &Path::root()))
            }
            Some(b'{') => self.object(depth + 1),
            Some(b'[') => self.array(depth + 1),
            Some(b'"') => self.string().map(Json::Str),
            Some(b't') => self.lit(b"true", Json::Bool(true)),
            Some(b'f') => self.lit(b"false", Json::Bool(false)),
            Some(b'n') => self.lit(b"null", Json::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => Err(self.syntax()),
        }
    }

    fn object(&mut self, depth: usize) -> Result<Json, ShapeError> {
        self.i += 1;
        let mut members: Vec<(String, Json)> = Vec::new();
        let mut seen = HashSet::new();
        self.ws();
        if self.s.get(self.i) == Some(&b'}') {
            self.i += 1;
            return Ok(Json::Obj(members));
        }
        loop {
            self.ws();
            if self.s.get(self.i) != Some(&b'"') {
                return Err(self.syntax());
            }
            let key = self.string()?;
            self.ws();
            if self.s.get(self.i) != Some(&b':') {
                return Err(self.syntax());
            }
            self.i += 1;
            let v = self.value(depth)?;
            if !seen.insert(key.clone()) {
                return Err(err(Shape::DuplicateKey, &Path::root()));
            }
            members.push((key, v));
            self.ws();
            match self.s.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b'}') => {
                    self.i += 1;
                    return Ok(Json::Obj(members));
                }
                _ => return Err(self.syntax()),
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<Json, ShapeError> {
        self.i += 1;
        let mut items = Vec::new();
        self.ws();
        if self.s.get(self.i) == Some(&b']') {
            self.i += 1;
            return Ok(Json::Arr(items));
        }
        loop {
            items.push(self.value(depth)?);
            self.ws();
            match self.s.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b']') => {
                    self.i += 1;
                    return Ok(Json::Arr(items));
                }
                _ => return Err(self.syntax()),
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, ShapeError> {
        let mut v = 0u32;
        for _ in 0..4 {
            let d = match self.s.get(self.i) {
                Some(c @ b'0'..=b'9') => c - b'0',
                Some(c @ b'a'..=b'f') => c - b'a' + 10,
                Some(c @ b'A'..=b'F') => c - b'A' + 10,
                _ => return Err(self.syntax()),
            };
            v = v * 16 + u32::from(d);
            self.i += 1;
        }
        Ok(v)
    }

    fn string(&mut self) -> Result<String, ShapeError> {
        self.i += 1;
        let mut out = String::new();
        loop {
            let start = self.i;
            while let Some(&c) = self.s.get(self.i) {
                if c == b'"' || c == b'\\' || c < 0x20 {
                    break;
                }
                self.i += 1;
            }
            // The input is a &str and we stop only at ASCII bytes, so this slice is on char boundaries.
            out.push_str(std::str::from_utf8(&self.s[start..self.i]).map_err(|_| self.syntax())?);
            match self.s.get(self.i) {
                Some(b'"') => {
                    self.i += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.i += 1;
                    let c = *self.s.get(self.i).ok_or_else(|| self.syntax())?;
                    self.i += 1;
                    match c {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hi = self.hex4()?;
                            let code = if (0xD800..0xDC00).contains(&hi) {
                                if self.s.get(self.i) != Some(&b'\\')
                                    || self.s.get(self.i + 1) != Some(&b'u')
                                {
                                    return Err(self.syntax());
                                }
                                self.i += 2;
                                let lo = self.hex4()?;
                                if !(0xDC00..0xE000).contains(&lo) {
                                    return Err(self.syntax());
                                }
                                0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00)
                            } else {
                                hi
                            };
                            out.push(char::from_u32(code).ok_or_else(|| self.syntax())?);
                        }
                        _ => return Err(self.syntax()),
                    }
                }
                _ => return Err(self.syntax()), // end of input or a raw control character
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.i;
        while matches!(self.s.get(self.i), Some(b'0'..=b'9')) {
            self.i += 1;
        }
        self.i - start
    }

    fn number(&mut self) -> Result<Json, ShapeError> {
        let start = self.i;
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        let int_start = self.i;
        let n = self.digits();
        if n == 0 || (n > 1 && self.s[int_start] == b'0') {
            return Err(self.syntax());
        }
        let mut integral = true;
        if self.s.get(self.i) == Some(&b'.') {
            self.i += 1;
            integral = false;
            if self.digits() == 0 {
                return Err(self.syntax());
            }
        }
        if matches!(self.s.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            integral = false;
            if matches!(self.s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if self.digits() == 0 {
                return Err(self.syntax());
            }
        }
        let lit = std::str::from_utf8(&self.s[start..self.i]).map_err(|_| self.syntax())?;
        let f: f64 = lit.parse().map_err(|_| self.syntax())?;
        if !f.is_finite() {
            return Err(self.syntax());
        }
        let int = if integral {
            lit.parse::<i64>().ok()
        } else {
            None
        };
        Ok(Json::Num(int, f))
    }
}

/// Object members by key, after checking that every key is allowed.
pub(crate) fn members<'j>(
    v: &'j Json,
    allowed: &[&str],
    path: &Path,
) -> Result<&'j [(String, Json)], ShapeError> {
    let Json::Obj(m) = v else {
        return Err(err(Shape::WrongType, path));
    };
    if m.iter().any(|(k, _)| !allowed.contains(&k.as_str())) {
        return Err(err(Shape::UnknownKey, path));
    }
    Ok(m)
}

pub(crate) fn get<'j>(m: &'j [(String, Json)], key: &str) -> Option<&'j Json> {
    m.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

pub(crate) fn require<'j>(
    m: &'j [(String, Json)],
    key: &str,
    path: &Path,
) -> Result<&'j Json, ShapeError> {
    get(m, key).ok_or_else(|| err(Shape::MissingKey, &path.key(key)))
}

pub(crate) fn as_str<'j>(v: &'j Json, path: &Path) -> Result<&'j str, ShapeError> {
    match v {
        Json::Str(s) => Ok(s),
        _ => Err(err(Shape::WrongType, path)),
    }
}

pub(crate) fn as_arr<'j>(v: &'j Json, path: &Path) -> Result<&'j [Json], ShapeError> {
    match v {
        Json::Arr(a) => Ok(a),
        _ => Err(err(Shape::WrongType, path)),
    }
}

pub(crate) fn write_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `YYYY-MM-DDTHH:MM:SS[.f{1,9}]Z`, years 1970..=9999; sub-millisecond digits are truncated.
pub(crate) fn parse_instant(s: &str) -> Option<Timestamp> {
    let b = s.as_bytes();
    if b.len() < 20 || b[b.len() - 1] != b'Z' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = b.get(r)?;
        if part.iter().all(u8::is_ascii_digit) {
            std::str::from_utf8(part).ok()?.parse().ok()
        } else {
            None
        }
    };
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let mut ms = 0;
    let rest = &b[19..b.len() - 1];
    if !rest.is_empty() {
        let frac = rest.strip_prefix(b".")?;
        if frac.is_empty() || frac.len() > 9 || !frac.iter().all(u8::is_ascii_digit) {
            return None;
        }
        for (i, c) in frac.iter().take(3).enumerate() {
            ms += i64::from(c - b'0') * [100, 10, 1][i];
        }
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let month_days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1970..=9999).contains(&y)
        || !(1..=12).contains(&mo)
        || d < 1
        || d > month_days[(mo - 1) as usize]
        || h > 23
        || mi > 59
        || sec > 59
    {
        return None;
    }
    let days = days_from_civil(y, mo, d);
    Some(Timestamp(
        ((days * 24 + h) * 60 + mi) * 60_000 + sec * 1000 + ms,
    ))
}

pub(crate) fn write_instant(out: &mut String, t: Timestamp) {
    let ms = t.0.rem_euclid(1000);
    let secs = t.0.div_euclid(1000);
    let (y, mo, d) = civil_from_days(secs.div_euclid(86_400));
    let s = secs.rem_euclid(86_400);
    let _ = write!(
        out,
        "{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}",
        s / 3600,
        s / 60 % 60,
        s % 60
    );
    if ms != 0 {
        let _ = write!(out, ".{ms:03}");
    }
    out.push('Z');
}
