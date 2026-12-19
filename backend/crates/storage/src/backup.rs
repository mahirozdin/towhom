// SPDX-License-Identifier: AGPL-3.0-only
//! Encrypted backup and restore of the metadata database (P16.02; ADR-0015, I-06, I-10; blueprint §9.2, §15.2).
//!
//! * **What a backup holds.** Every `public` table at one consistent snapshot (`REPEATABLE READ, READ ONLY`):
//!   metadata, the vault rows (`provider_secrets`, `byok_secrets`, still sealed under the KMS/file KEK: they are
//!   copied as ciphertext and never opened here) and billing. The database never holds a body, raw MIME,
//!   attachment, prompt or embedding (I-06), so neither does a backup. SQLx's bookkeeping table is not copied: the
//!   manifest records the schema version and the state of every sequence instead, and a restore needs a binary
//!   of the same schema version.
//! * **Replay set.** Next to the rows, every backup and every `tombstones` export carries the deletion tombstones
//!   (`deleted_at` of every table that has it), the revocations (`revoked_at` with `revoke_reason`, `disabled_at`
//!   with `connection_state`) and the live ID sets of the hard-deleted tables ([`HARD_DELETE_TABLES`]: mailbox
//!   accounts are removed on disconnect, vault rows on disconnect/revoke, webhook endpoints on delete with their
//!   delivery log). A restore re-applies the replay sets
//!   of newer exports: a tombstone or revocation made after the backup is set again, and a restored account or
//!   secret that a newer live set no longer lists is deleted (the account with the disconnect cascade), so a
//!   deleted secret never comes back (ADR-0015, `.claude/rules/credentials.md`). A replay set older than the
//!   backup is refused: its live sets would delete rows created in between.
//! * **Deletion requests (P17.04).** The replay set also carries every `deletion_jobs` row: a request made after
//!   the backup is inserted again (its original `requested_at`, so the 30-day deadline keeps counting) and a
//!   restored open request takes the newer state, so a restore never loses an erase a user asked for. A user's
//!   request in an organization the restore lacks moves into one the user still belongs to (personal first; a
//!   removed membership when the user has no live one; a user without any membership row keeps the request's own
//!   organization as a tombstoned placeholder, P17.17). The erase itself needs no replay: what it deleted comes back as deleted through the tombstones, revocations and live
//!   sets above.
//! * **Consent records (P17 review r1).** The replay set also carries every `consent_records` row (append-only;
//!   the newest record of a user and purpose wins): a record made after the backup — a telemetry withdrawal, say —
//!   is inserted again with its ID, time and idempotency digest, so a restore never re-enables a consent the user
//!   withdrew. A record whose organization or user the restore lacks has nothing to apply to and is skipped. The
//!   set lists every record, so a restored record it no longer lists — deleted by an account erase after the
//!   backup or an older replay set — is deleted again (P17 review r2).
//! * **Encryption.** A 256-bit operator key that never enters the database ([`BackupKey`], hex in a 0600 file).
//!   The file is a 48-byte header (magic, format version, kind, key ID = HMAC of the key, random 16-byte nonce
//!   prefix) followed by XChaCha20-Poly1305 chunks of at most 1 MiB: nonce = prefix ‖ chunk counter, associated
//!   data = header ‖ last-chunk flag. A wrong key, a flipped bit, a reordered, dropped or appended chunk and a
//!   truncated file all fail authentication; nothing is applied from an unauthenticated chunk.
//! * **Roles.** A backup must see every row: it needs a superuser or `BYPASSRLS` role (forced RLS would silently
//!   hide every tenant row from any other role, so that is refused, never a partial backup). A restore loads rows
//!   with triggers and foreign-key checks paused (`session_replication_role = replica`, superuser only) into a
//!   freshly migrated, empty database, then re-applies the replay sets with every trigger back on (a tombstone is
//!   final, revision bumps), all in one transaction: a failure leaves the target empty.
//! * **Output.** Summaries carry counts only, never an ID, a value or a row (blueprint §18.3).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io::{self, Read, Write};
use std::pin::Pin;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use futures_core::Stream;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use sqlx::postgres::{PgConnection, PgPool};
use sqlx::{AssertSqlSafe, Connection, Row};
use zeroize::Zeroizing;

use crate::vault;

/// Magic bytes at the start of every backup and replay file.
pub const MAGIC: &[u8; 8] = b"TOWHOMBK";
/// File format version.
pub const FORMAT_VERSION: u8 = 1;
/// Length of the plaintext header.
pub const HEADER_LEN: usize = 48;
/// Largest plaintext chunk.
pub const CHUNK: usize = 1 << 20;
/// Tables whose rows are deleted outright (no tombstone): a restore keeps only the IDs a newer live set lists.
pub const HARD_DELETE_TABLES: &[&str] = &[
    "mailbox_accounts",
    "provider_secrets",
    "byok_secrets",
    "webhook_endpoints",
];
/// Revocation columns and the column that must change with them (when the table has it).
pub const REVOCATION_COLUMNS: &[(&str, &str)] = &[
    ("revoked_at", "revoke_reason"),
    ("disabled_at", "connection_state"),
];
/// SQLx's migration bookkeeping table: never copied (the manifest records the schema version).
const BOOKKEEPING: &str = "_sqlx_migrations";
const TAG_LEN: usize = 16;
const LAST_FLAG: u32 = 0x8000_0000;

/// What a file holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// Every table plus the replay set.
    Full,
    /// The replay set only (`towhom-backup tombstones`).
    Replay,
}

impl Kind {
    fn byte(self) -> u8 {
        match self {
            Kind::Full => 1,
            Kind::Replay => 2,
        }
    }

    fn from_byte(b: u8) -> Option<Self> {
        match b {
            1 => Some(Kind::Full),
            2 => Some(Kind::Replay),
            _ => None,
        }
    }

    /// `full` or `replay`.
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Full => "full",
            Kind::Replay => "replay",
        }
    }
}

/// A backup or restore failure. Messages carry no row data, ID or key material.
#[derive(Debug)]
pub enum BackupError {
    /// A database error (message only; no row values).
    Database(String),
    /// Reading or writing the file.
    Io(io::ErrorKind),
    /// The connected role may not do this (see the module docs).
    Permission(&'static str),
    /// The key file is not 64 hex digits, or randomness was unavailable.
    Key(&'static str),
    /// The file was written with another key.
    WrongKey,
    /// Not a backup file, or it fails authentication (tampered, truncated, reordered, appended).
    Corrupt(&'static str),
    /// The schema has something this format cannot copy faithfully.
    Unsupported(String),
    /// The target or the file has another schema version or table layout.
    Schema(String),
    /// The target already holds rows (restore needs a fresh, empty database).
    TargetNotEmpty(String),
    /// A replay set captured before the backup.
    StaleReplay,
}

impl fmt::Display for BackupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BackupError::Database(m) => write!(f, "database: {m}"),
            BackupError::Io(k) => write!(f, "file: {k}"),
            BackupError::Permission(m) => write!(f, "permission: {m}"),
            BackupError::Key(m) => write!(f, "key: {m}"),
            BackupError::WrongKey => f.write_str("the file was written with another backup key"),
            BackupError::Corrupt(m) => write!(f, "not a valid backup file: {m}"),
            BackupError::Unsupported(m) => write!(f, "unsupported schema: {m}"),
            BackupError::Schema(m) => write!(f, "schema mismatch: {m}"),
            BackupError::TargetNotEmpty(t) => {
                write!(f, "target table {t} is not empty: restore into a fresh database")
            }
            BackupError::StaleReplay => f.write_str(
                "a replay file was captured before the backup: its live sets would delete newer rows",
            ),
        }
    }
}

impl std::error::Error for BackupError {}

impl From<sqlx::Error> for BackupError {
    fn from(e: sqlx::Error) -> Self {
        BackupError::Database(e.to_string())
    }
}

impl From<io::Error> for BackupError {
    fn from(e: io::Error) -> Self {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            BackupError::Corrupt("truncated")
        } else {
            BackupError::Io(e.kind())
        }
    }
}

impl From<sqlx::migrate::MigrateError> for BackupError {
    fn from(e: sqlx::migrate::MigrateError) -> Self {
        BackupError::Schema(format!("migrations: {e}"))
    }
}

/// The 256-bit backup key. Lives in an operator file or secret store, never in the database.
pub struct BackupKey(Zeroizing<[u8; 32]>);

impl BackupKey {
    /// A new random key.
    pub fn generate() -> Result<Self, BackupError> {
        let mut k = Zeroizing::new([0u8; 32]);
        getrandom::fill(k.as_mut_slice()).map_err(|_| BackupError::Key("no randomness"))?;
        Ok(BackupKey(k))
    }

    /// Parses 64 hex digits (surrounding whitespace ignored).
    pub fn from_hex(text: &str) -> Result<Self, BackupError> {
        let t = text.trim().as_bytes();
        if t.len() != 64 {
            return Err(BackupError::Key("expected 64 hex digits"));
        }
        let mut k = Zeroizing::new([0u8; 32]);
        for (i, pair) in t.chunks(2).enumerate() {
            let hi = hex_val(pair[0]).ok_or(BackupError::Key("expected 64 hex digits"))?;
            let lo = hex_val(pair[1]).ok_or(BackupError::Key("expected 64 hex digits"))?;
            k[i] = (hi << 4) | lo;
        }
        Ok(BackupKey(k))
    }

    /// The key as 64 lower-case hex digits plus a newline (the key file's content).
    pub fn to_hex(&self) -> Zeroizing<String> {
        let mut s = Zeroizing::new(String::with_capacity(65));
        for b in self.0.iter() {
            s.push(char::from(b"0123456789abcdef"[usize::from(b >> 4)]));
            s.push(char::from(b"0123456789abcdef"[usize::from(b & 15)]));
        }
        s.push('\n');
        s
    }

    fn id(&self) -> [u8; 8] {
        let mut mac = <Hmac<Sha256> as hmac::KeyInit>::new_from_slice(self.0.as_slice())
            .expect("HMAC takes any key length");
        mac.update(b"towhom-backup key id v1");
        let tag = mac.finalize().into_bytes();
        let mut id = [0u8; 8];
        id.copy_from_slice(&tag[..8]);
        id
    }

    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new_from_slice(self.0.as_slice()).expect("32-byte key")
    }
}

fn hex_val(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Sealed chunk stream.

struct Sealer<W: Write> {
    out: W,
    cipher: XChaCha20Poly1305,
    header: [u8; HEADER_LEN],
    counter: u64,
    buf: Vec<u8>,
}

impl<W: Write> Sealer<W> {
    fn new(mut out: W, key: &BackupKey, kind: Kind) -> Result<Self, BackupError> {
        let mut header = [0u8; HEADER_LEN];
        header[..8].copy_from_slice(MAGIC);
        header[8] = FORMAT_VERSION;
        header[9] = kind.byte();
        header[10..18].copy_from_slice(&key.id());
        getrandom::fill(&mut header[18..34]).map_err(|_| BackupError::Key("no randomness"))?;
        out.write_all(&header)?;
        Ok(Sealer {
            out,
            cipher: key.cipher(),
            header,
            counter: 0,
            buf: Vec::with_capacity(CHUNK + 1),
        })
    }

    fn write(&mut self, mut data: &[u8]) -> Result<(), BackupError> {
        while !data.is_empty() {
            let room = CHUNK + 1 - self.buf.len();
            let n = room.min(data.len());
            self.buf.extend_from_slice(&data[..n]);
            data = &data[n..];
            // More than one chunk buffered: the first chunk is certainly not the last one.
            if self.buf.len() > CHUNK {
                let rest = self.buf.split_off(CHUNK);
                let chunk = std::mem::replace(&mut self.buf, rest);
                self.seal(&chunk, false)?;
            }
        }
        Ok(())
    }

    fn seal(&mut self, plain: &[u8], last: bool) -> Result<(), BackupError> {
        let nonce = chunk_nonce(&self.header, self.counter);
        let aad = chunk_aad(&self.header, last);
        let sealed = self
            .cipher
            .encrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .map_err(|_| BackupError::Key("encryption failed"))?;
        let len =
            u32::try_from(sealed.len()).map_err(|_| BackupError::Corrupt("chunk too large"))?;
        let word = if last { len | LAST_FLAG } else { len };
        self.out.write_all(&word.to_be_bytes())?;
        self.out.write_all(&sealed)?;
        self.counter += 1;
        Ok(())
    }

    fn finish(mut self) -> Result<W, BackupError> {
        let chunk = std::mem::take(&mut self.buf);
        self.seal(&chunk, true)?;
        self.out.flush()?;
        Ok(self.out)
    }
}

fn chunk_nonce(header: &[u8; HEADER_LEN], counter: u64) -> [u8; 24] {
    let mut n = [0u8; 24];
    n[..16].copy_from_slice(&header[18..34]);
    n[16..].copy_from_slice(&counter.to_be_bytes());
    n
}

fn chunk_aad(header: &[u8; HEADER_LEN], last: bool) -> [u8; HEADER_LEN + 1] {
    let mut a = [0u8; HEADER_LEN + 1];
    a[..HEADER_LEN].copy_from_slice(header);
    a[HEADER_LEN] = u8::from(last);
    a
}

struct Opener<R: Read> {
    input: R,
    cipher: XChaCha20Poly1305,
    header: [u8; HEADER_LEN],
    kind: Kind,
    counter: u64,
    buf: Vec<u8>,
    pos: usize,
    last_seen: bool,
}

impl<R: Read> Opener<R> {
    fn new(mut input: R, key: &BackupKey) -> Result<Self, BackupError> {
        let mut header = [0u8; HEADER_LEN];
        input
            .read_exact(&mut header)
            .map_err(|_| BackupError::Corrupt("no backup header"))?;
        if &header[..8] != MAGIC {
            return Err(BackupError::Corrupt("not a ToWhom backup file"));
        }
        if header[8] != FORMAT_VERSION {
            return Err(BackupError::Corrupt("unknown format version"));
        }
        let kind = Kind::from_byte(header[9]).ok_or(BackupError::Corrupt("unknown file kind"))?;
        if header[34..].iter().any(|b| *b != 0) {
            return Err(BackupError::Corrupt("reserved header bytes set"));
        }
        if header[10..18] != key.id() {
            return Err(BackupError::WrongKey);
        }
        Ok(Opener {
            input,
            cipher: key.cipher(),
            header,
            kind,
            counter: 0,
            buf: Vec::new(),
            pos: 0,
            last_seen: false,
        })
    }

    /// Decrypts the next chunk into the buffer. `false` after the last chunk.
    fn fill(&mut self) -> Result<bool, BackupError> {
        if self.last_seen {
            return Ok(false);
        }
        let mut word = [0u8; 4];
        self.input
            .read_exact(&mut word)
            .map_err(|_| BackupError::Corrupt("truncated"))?;
        let word = u32::from_be_bytes(word);
        let last = word & LAST_FLAG != 0;
        let len = (word & !LAST_FLAG) as usize;
        if !(TAG_LEN..=CHUNK + TAG_LEN).contains(&len) {
            return Err(BackupError::Corrupt("bad chunk length"));
        }
        let mut sealed = vec![0u8; len];
        self.input
            .read_exact(&mut sealed)
            .map_err(|_| BackupError::Corrupt("truncated"))?;
        let nonce = chunk_nonce(&self.header, self.counter);
        let aad = chunk_aad(&self.header, last);
        let plain = self
            .cipher
            .decrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: &sealed,
                    aad: &aad,
                },
            )
            .map_err(|_| BackupError::Corrupt("authentication failed"))?;
        self.counter += 1;
        self.last_seen = last;
        self.buf = plain;
        self.pos = 0;
        Ok(true)
    }

    fn read_plain(&mut self, out: &mut [u8]) -> Result<(), BackupError> {
        let mut done = 0;
        while done < out.len() {
            if self.pos == self.buf.len() && !self.fill()? {
                return Err(BackupError::Corrupt("truncated"));
            }
            let n = (self.buf.len() - self.pos).min(out.len() - done);
            out[done..done + n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
            self.pos += n;
            done += n;
        }
        Ok(())
    }

    fn frame(&mut self) -> Result<Frame, BackupError> {
        let mut head = [0u8; 3];
        self.read_plain(&mut head)?;
        let name_len = usize::from(u16::from_be_bytes([head[1], head[2]]));
        let mut name = vec![0u8; name_len];
        self.read_plain(&mut name)?;
        let mut len = [0u8; 4];
        self.read_plain(&mut len)?;
        let len = u32::from_be_bytes(len) as usize;
        if len > CHUNK * 2 {
            return Err(BackupError::Corrupt("frame too large"));
        }
        let mut data = vec![0u8; len];
        self.read_plain(&mut data)?;
        Ok(Frame {
            tag: head[0],
            name: String::from_utf8(name).map_err(|_| BackupError::Corrupt("frame name"))?,
            data,
        })
    }

    /// After the end frame: nothing may follow, inside or after the last chunk.
    fn finish(mut self) -> Result<(), BackupError> {
        if self.pos != self.buf.len() {
            return Err(BackupError::Corrupt("data after the end frame"));
        }
        while self.fill()? {
            if !self.buf.is_empty() {
                return Err(BackupError::Corrupt("data after the end frame"));
            }
        }
        let mut probe = [0u8; 1];
        match self.input.read(&mut probe)? {
            0 => Ok(()),
            _ => Err(BackupError::Corrupt("bytes after the last chunk")),
        }
    }
}

struct Frame {
    tag: u8,
    name: String,
    data: Vec<u8>,
}

const F_MANIFEST: u8 = b'M';
const F_DATA: u8 = b'D';
const F_TABLE_END: u8 = b'E';
const F_REPLAY: u8 = b'T';
const F_END: u8 = b'Z';

fn put_frame<W: Write>(
    s: &mut Sealer<W>,
    tag: u8,
    name: &str,
    data: &[u8],
) -> Result<(), BackupError> {
    let name_len =
        u16::try_from(name.len()).map_err(|_| BackupError::Corrupt("frame name too long"))?;
    let len = u32::try_from(data.len()).map_err(|_| BackupError::Corrupt("frame too large"))?;
    s.write(&[tag])?;
    s.write(&name_len.to_be_bytes())?;
    s.write(name.as_bytes())?;
    s.write(&len.to_be_bytes())?;
    s.write(data)
}

// ---------------------------------------------------------------------------------------------------------------
// Manifest and replay set.

/// What a file says about itself.
#[derive(Clone, Debug)]
pub struct Manifest {
    /// Full backup or replay set.
    pub kind: Kind,
    /// Latest applied migration version of the source database.
    pub schema_version: i64,
    /// Snapshot time (PostgreSQL `now()` of the snapshot transaction, UTC text).
    pub captured_at: String,
    /// Snapshot time in microseconds since the Unix epoch (ordering of backups and replay sets).
    pub captured_us: i64,
    /// Copied tables and their columns, in copy order (empty for a replay file).
    pub tables: Vec<(String, Vec<String>)>,
    /// Sequences of `public` with `(last_value, is_called)` at the snapshot (empty for a replay file).
    pub sequences: Vec<(String, i64, bool)>,
}

impl Manifest {
    fn encode(&self) -> String {
        let mut s = format!(
            "towhom-backup {FORMAT_VERSION}\nkind {}\nschema_version {}\ncaptured_at {}\ncaptured_us {}\n",
            self.kind.as_str(),
            self.schema_version,
            self.captured_at,
            self.captured_us
        );
        for (t, cols) in &self.tables {
            s.push_str(&format!("table {t} {}\n", cols.join(",")));
        }
        for (q, last, called) in &self.sequences {
            s.push_str(&format!("sequence {q} {last} {called}\n"));
        }
        s
    }

    fn decode(kind: Kind, data: &[u8]) -> Result<Self, BackupError> {
        let text = std::str::from_utf8(data).map_err(|_| BackupError::Corrupt("manifest"))?;
        let bad = || BackupError::Corrupt("manifest");
        let mut m = Manifest {
            kind,
            schema_version: 0,
            captured_at: String::new(),
            captured_us: 0,
            tables: Vec::new(),
            sequences: Vec::new(),
        };
        let mut lines = text.lines();
        if lines.next() != Some(&format!("towhom-backup {FORMAT_VERSION}")[..]) {
            return Err(bad());
        }
        for line in lines {
            let (k, v) = line.split_once(' ').ok_or_else(bad)?;
            match k {
                "kind" if v == kind.as_str() => {}
                "schema_version" => m.schema_version = v.parse().map_err(|_| bad())?,
                "captured_at" => m.captured_at = v.to_owned(),
                "captured_us" => m.captured_us = v.parse().map_err(|_| bad())?,
                "table" => {
                    let (t, cols) = v.split_once(' ').ok_or_else(bad)?;
                    if !is_ident(t) {
                        return Err(bad());
                    }
                    let cols: Vec<String> = cols.split(',').map(str::to_owned).collect();
                    if cols.iter().any(|c| !is_ident(c)) {
                        return Err(bad());
                    }
                    m.tables.push((t.to_owned(), cols));
                }
                "sequence" => {
                    let mut p = v.split(' ');
                    let (Some(q), Some(last), Some(called), None) =
                        (p.next(), p.next(), p.next(), p.next())
                    else {
                        return Err(bad());
                    };
                    if !is_ident(q) {
                        return Err(bad());
                    }
                    m.sequences.push((
                        q.to_owned(),
                        last.parse().map_err(|_| bad())?,
                        called.parse().map_err(|_| bad())?,
                    ));
                }
                _ => return Err(bad()),
            }
        }
        if m.schema_version == 0 || m.captured_us == 0 {
            return Err(bad());
        }
        Ok(m)
    }
}

/// Lower-case SQL identifier as the migrations write them (`[a-z_][a-z0-9_]*`): safe to quote into SQL.
fn is_ident(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some('a'..='z' | '_'))
        && chars.all(|c| matches!(c, 'a'..='z' | '0'..='9' | '_'))
        && s.len() <= 63
}

/// `(table, revocation column, companion column or "")`.
pub type RevocationKey = (String, String, String);
/// `(id, timestamp, companion value or "")`.
pub type Revocation = (String, String, String);

/// A `deletion_jobs` row carried by a replay set (P17.04): text forms, `""` for SQL NULL.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DeletionRequest {
    /// Job ID.
    pub id: String,
    /// Organization of the request.
    pub organization_id: String,
    /// Requesting user (`""` = none).
    pub requested_by: String,
    /// `user`, `mailbox_account` or `organization`.
    pub target_kind: String,
    /// Target ID.
    pub target_id: String,
    /// Job state.
    pub state: String,
    /// When it was requested (the deadline counts from here).
    pub requested_at: String,
    /// When it completed (`""` = not yet).
    pub completed_at: String,
}

/// A `consent_records` row carried by a replay set (P17 review r1): text forms, `""` for SQL NULL.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConsentRecord {
    /// Record ID.
    pub id: String,
    /// Organization of the record.
    pub organization_id: String,
    /// The user whose choice it is.
    pub user_id: String,
    /// Consent purpose (e.g. `product_telemetry`).
    pub purpose: String,
    /// Version of the consent text.
    pub policy_version: String,
    /// `granted` or `withdrawn`.
    pub status: String,
    /// When it was recorded (the newest record wins).
    pub recorded_at: String,
    /// Hex SHA-256 of the request's idempotency key (`""` = none).
    pub idempotency_digest: String,
}

/// Tombstones, revocations, live ID sets, deletion requests and consent records captured at one snapshot (see the
/// module docs).
#[derive(Clone, Debug, Default)]
pub struct ReplaySet {
    /// Snapshot time in microseconds since the Unix epoch.
    pub captured_us: i64,
    /// Schema version of the source database.
    pub schema_version: i64,
    /// `table → [(id, deleted_at)]`.
    pub deleted: BTreeMap<String, Vec<(String, String)>>,
    /// `(table, column, companion column or "") → [(id, timestamp, companion value)]`.
    pub revoked: BTreeMap<RevocationKey, Vec<Revocation>>,
    /// `table → live IDs` for [`HARD_DELETE_TABLES`].
    pub live: BTreeMap<String, BTreeSet<String>>,
    /// Every `deletion_jobs` row, by ID.
    pub requests: Vec<DeletionRequest>,
    /// Every `consent_records` row, by ID.
    pub consents: Vec<ConsentRecord>,
    /// Whether [`Self::consents`] is the complete set of the snapshot (P17 review r2): then a restored consent
    /// record it does not list was deleted after the backup (an account erase) and the restore deletes it too. A
    /// replay set written before consent records were carried does not list them and deletes nothing.
    pub consents_listed: bool,
}

impl ReplaySet {
    /// Number of tombstones.
    pub fn tombstones(&self) -> usize {
        self.deleted.values().map(Vec::len).sum()
    }

    /// Number of revocations.
    pub fn revocations(&self) -> usize {
        self.revoked.values().map(Vec::len).sum()
    }

    /// Number of live IDs across the hard-delete tables.
    pub fn live_ids(&self) -> usize {
        self.live.values().map(BTreeSet::len).sum()
    }

    /// Number of deletion requests.
    pub fn requests(&self) -> usize {
        self.requests.len()
    }

    /// Number of consent records.
    pub fn consents(&self) -> usize {
        self.consents.len()
    }

    fn encode(&self) -> Vec<u8> {
        let mut s = String::new();
        for (t, rows) in &self.deleted {
            for (id, at) in rows {
                s.push_str(&format!("deleted\t{t}\t{id}\t{at}\n"));
            }
        }
        for ((t, col, comp), rows) in &self.revoked {
            for (id, at, val) in rows {
                s.push_str(&format!("revoked\t{t}\t{col}\t{comp}\t{id}\t{at}\t{val}\n"));
            }
        }
        for (t, ids) in &self.live {
            s.push_str(&format!("live\t{t}\n"));
            for id in ids {
                s.push_str(&format!("id\t{t}\t{id}\n"));
            }
        }
        for r in &self.requests {
            s.push_str(&format!(
                "request\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
                r.id,
                r.organization_id,
                r.requested_by,
                r.target_kind,
                r.target_id,
                r.state,
                r.requested_at,
                r.completed_at
            ));
        }
        if self.consents_listed {
            s.push_str("consents\n");
        }
        for c in &self.consents {
            s.push_str(&format!(
                "consent\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
                c.id,
                c.organization_id,
                c.user_id,
                c.purpose,
                c.policy_version,
                c.status,
                c.recorded_at,
                c.idempotency_digest
            ));
        }
        s.into_bytes()
    }

    fn decode_into(&mut self, data: &[u8]) -> Result<(), BackupError> {
        let text = std::str::from_utf8(data).map_err(|_| BackupError::Corrupt("replay set"))?;
        let bad = || BackupError::Corrupt("replay set");
        for line in text.lines() {
            let f: Vec<&str> = line.split('\t').collect();
            match f.as_slice() {
                ["deleted", t, id, at] if is_ident(t) => self
                    .deleted
                    .entry((*t).to_owned())
                    .or_default()
                    .push(((*id).to_owned(), (*at).to_owned())),
                ["revoked", t, col, comp, id, at, val]
                    if is_ident(t)
                        && REVOCATION_COLUMNS
                            .iter()
                            .any(|(c, k)| c == col && (comp.is_empty() || k == comp)) =>
                {
                    self.revoked
                        .entry(((*t).to_owned(), (*col).to_owned(), (*comp).to_owned()))
                        .or_default()
                        .push(((*id).to_owned(), (*at).to_owned(), (*val).to_owned()))
                }
                ["consents"] => self.consents_listed = true,
                ["live", t] if HARD_DELETE_TABLES.contains(t) => {
                    self.live.entry((*t).to_owned()).or_default();
                }
                ["id", t, id] => self
                    .live
                    .get_mut(*t)
                    .ok_or_else(bad)?
                    .insert((*id).to_owned())
                    .then_some(())
                    .ok_or_else(bad)?,
                ["request", id, org, by, kind, target, state, at, done] => {
                    self.requests.push(DeletionRequest {
                        id: (*id).to_owned(),
                        organization_id: (*org).to_owned(),
                        requested_by: (*by).to_owned(),
                        target_kind: (*kind).to_owned(),
                        target_id: (*target).to_owned(),
                        state: (*state).to_owned(),
                        requested_at: (*at).to_owned(),
                        completed_at: (*done).to_owned(),
                    })
                }
                [
                    "consent",
                    id,
                    org,
                    user,
                    purpose,
                    version,
                    status,
                    at,
                    digest,
                ] => self.consents.push(ConsentRecord {
                    id: (*id).to_owned(),
                    organization_id: (*org).to_owned(),
                    user_id: (*user).to_owned(),
                    purpose: (*purpose).to_owned(),
                    policy_version: (*version).to_owned(),
                    status: (*status).to_owned(),
                    recorded_at: (*at).to_owned(),
                    idempotency_digest: (*digest).to_owned(),
                }),
                _ => return Err(bad()),
            }
        }
        Ok(())
    }
}

/// What [`create`], [`export_replay`] and [`inspect`] report: counts only.
#[derive(Clone, Debug)]
pub struct Summary {
    /// The manifest.
    pub manifest: Manifest,
    /// Rows per copied table.
    pub rows: BTreeMap<String, u64>,
    /// Tombstones in the replay set.
    pub tombstones: usize,
    /// Revocations in the replay set.
    pub revocations: usize,
    /// Live IDs in the replay set.
    pub live_ids: usize,
    /// Deletion requests in the replay set.
    pub requests: usize,
    /// Consent records in the replay set.
    pub consents: usize,
}

impl Summary {
    /// Total copied rows.
    pub fn total_rows(&self) -> u64 {
        self.rows.values().sum()
    }
}

impl fmt::Display for Summary {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} backup, schema {}, captured {}: {} tables, {} rows; replay set: {} tombstones, {} revocations, {} live IDs, \
             {} deletion requests, {} consent records",
            self.manifest.kind.as_str(),
            self.manifest.schema_version,
            self.manifest.captured_at,
            self.manifest.tables.len(),
            self.total_rows(),
            self.tombstones,
            self.revocations,
            self.live_ids,
            self.requests,
            self.consents
        )
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Database side.

/// Session settings that make the text form of every value unambiguous and identical on both ends.
const SESSION_SETTINGS: &[&str] = &[
    "SET LOCAL TimeZone = 'UTC'",
    "SET LOCAL DateStyle = 'ISO, YMD'",
    "SET LOCAL IntervalStyle = 'postgres'",
    "SET LOCAL extra_float_digits = 1",
    "SET LOCAL bytea_output = 'hex'",
];

async fn settings(conn: &mut PgConnection) -> Result<(), BackupError> {
    for s in SESSION_SETTINGS {
        sqlx::query(*s).execute(&mut *conn).await?;
    }
    Ok(())
}

async fn require_reader(conn: &mut PgConnection) -> Result<(), BackupError> {
    let ok: Option<bool> = sqlx::query_scalar(
        "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user",
    )
    .fetch_optional(&mut *conn)
    .await?;
    if ok == Some(true) {
        Ok(())
    } else {
        Err(BackupError::Permission(
            "a backup needs a superuser or BYPASSRLS role: forced row-level security hides tenant rows from \
             any other role",
        ))
    }
}

async fn require_superuser(conn: &mut PgConnection) -> Result<(), BackupError> {
    let ok: Option<bool> =
        sqlx::query_scalar("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
            .fetch_optional(&mut *conn)
            .await?;
    if ok == Some(true) {
        Ok(())
    } else {
        Err(BackupError::Permission(
            "a restore needs a superuser role (rows are loaded with triggers paused)",
        ))
    }
}

async fn schema_version(conn: &mut PgConnection) -> Result<i64, BackupError> {
    let exists: bool =
        sqlx::query_scalar("SELECT to_regclass('public._sqlx_migrations') IS NOT NULL")
            .fetch_one(&mut *conn)
            .await?;
    if !exists {
        return Ok(0);
    }
    let v: Option<i64> =
        sqlx::query_scalar("SELECT max(version) FROM public._sqlx_migrations WHERE success")
            .fetch_one(&mut *conn)
            .await?;
    Ok(v.unwrap_or(0))
}

/// Latest migration version this binary embeds.
pub fn embedded_schema_version() -> i64 {
    crate::MIGRATOR
        .iter()
        .filter(|m| m.migration_type.is_up_migration())
        .map(|m| m.version)
        .max()
        .unwrap_or(0)
}

/// Every copyable table of `public` with its stored columns, in name order. Refuses what this format cannot copy
/// faithfully (partitioned or foreign tables, large objects) instead of producing a partial backup.
async fn tables(conn: &mut PgConnection) -> Result<Vec<(String, Vec<String>)>, BackupError> {
    let odd: Vec<String> = sqlx::query_scalar(
        "SELECT relname::text || ' (' || relkind::text || ')' FROM pg_class
          WHERE relnamespace = 'public'::regnamespace AND relkind IN ('p', 'f')
          ORDER BY relname",
    )
    .fetch_all(&mut *conn)
    .await?;
    if !odd.is_empty() {
        return Err(BackupError::Unsupported(format!(
            "partitioned or foreign tables in public: {}",
            odd.join(", ")
        )));
    }
    let large_objects: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_largeobject_metadata")
        .fetch_one(&mut *conn)
        .await?;
    if large_objects > 0 {
        return Err(BackupError::Unsupported("large objects".into()));
    }
    let rows = sqlx::query(
        "SELECT c.relname::text, array_agg(a.attname::text ORDER BY a.attnum)
           FROM pg_class c
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> $1
          GROUP BY c.relname
          ORDER BY c.relname",
    )
    .bind(BOOKKEEPING)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let t: String = r.try_get(0)?;
        let cols: Vec<String> = r.try_get(1)?;
        if !is_ident(&t) || cols.iter().any(|c| !is_ident(c)) {
            return Err(BackupError::Unsupported(format!(
                "identifier outside [a-z0-9_] in table {t}"
            )));
        }
        out.push((t, cols));
    }
    Ok(out)
}

/// Every sequence of `public` with its state at the snapshot.
async fn sequences(conn: &mut PgConnection) -> Result<Vec<(String, i64, bool)>, BackupError> {
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT relname::text FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'S'
          ORDER BY relname",
    )
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(names.len());
    for q in names {
        if !is_ident(&q) {
            return Err(BackupError::Unsupported(format!(
                "identifier outside [a-z0-9_] in sequence {q}"
            )));
        }
        let (last, called): (i64, bool) = sqlx::query_as(AssertSqlSafe(format!(
            "SELECT last_value, is_called FROM public.\"{q}\""
        )))
        .fetch_one(&mut *conn)
        .await?;
        out.push((q, last, called));
    }
    Ok(out)
}

fn has(tables: &[(String, Vec<String>)], table: &str, column: &str) -> bool {
    tables
        .iter()
        .any(|(t, cols)| t == table && cols.iter().any(|c| c == column))
}

async fn require_uuid_id(conn: &mut PgConnection, table: &str) -> Result<(), BackupError> {
    let ty: Option<String> = sqlx::query_scalar(
        "SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a
          WHERE a.attrelid = to_regclass('public.' || quote_ident($1)) AND a.attname = 'id' AND NOT a.attisdropped",
    )
    .bind(table)
    .fetch_optional(&mut *conn)
    .await?;
    if ty.as_deref() == Some("uuid") {
        Ok(())
    } else {
        Err(BackupError::Unsupported(format!(
            "{table} has tombstones or revocations but no uuid id column"
        )))
    }
}

fn clean(v: String) -> Result<String, BackupError> {
    if v.contains(['\t', '\n', '\r']) {
        Err(BackupError::Unsupported(
            "control character in a replay value".into(),
        ))
    } else {
        Ok(v)
    }
}

/// The replay set of the snapshot `conn` is in.
async fn collect_replay(
    conn: &mut PgConnection,
    tables: &[(String, Vec<String>)],
    captured_us: i64,
    schema_version: i64,
) -> Result<ReplaySet, BackupError> {
    let mut set = ReplaySet {
        captured_us,
        schema_version,
        ..ReplaySet::default()
    };
    for (t, _) in tables.iter().filter(|(t, _)| has(tables, t, "deleted_at")) {
        require_uuid_id(conn, t).await?;
        let rows: Vec<(String, String)> = sqlx::query_as(AssertSqlSafe(format!(
            "SELECT id::text, deleted_at::text FROM public.\"{t}\" WHERE deleted_at IS NOT NULL ORDER BY id"
        )))
        .fetch_all(&mut *conn)
        .await?;
        if !rows.is_empty() {
            let rows = rows
                .into_iter()
                .map(|(i, a)| Ok((clean(i)?, clean(a)?)))
                .collect::<Result<_, BackupError>>()?;
            set.deleted.insert(t.clone(), rows);
        }
    }
    for (col, companion) in REVOCATION_COLUMNS {
        for (t, _) in tables.iter().filter(|(t, _)| has(tables, t, col)) {
            require_uuid_id(conn, t).await?;
            let comp = if has(tables, t, companion) {
                *companion
            } else {
                ""
            };
            let comp_expr = if comp.is_empty() {
                "''".to_owned()
            } else {
                format!("coalesce(\"{comp}\"::text, '')")
            };
            let rows: Vec<(String, String, String)> = sqlx::query_as(AssertSqlSafe(format!(
                "SELECT id::text, \"{col}\"::text, {comp_expr} FROM public.\"{t}\"
                  WHERE \"{col}\" IS NOT NULL ORDER BY id"
            )))
            .fetch_all(&mut *conn)
            .await?;
            if !rows.is_empty() {
                let rows = rows
                    .into_iter()
                    .map(|(i, a, v)| Ok((clean(i)?, clean(a)?, clean(v)?)))
                    .collect::<Result<_, BackupError>>()?;
                set.revoked
                    .insert((t.clone(), (*col).to_owned(), comp.to_owned()), rows);
            }
        }
    }
    for t in HARD_DELETE_TABLES {
        if !tables.iter().any(|(n, _)| n == t) {
            return Err(BackupError::Unsupported(format!(
                "hard-delete table {t} is missing"
            )));
        }
        let ids: Vec<String> = match *t {
            "provider_secrets" => vault::backup_live_ids(conn).await?,
            "byok_secrets" => vault::byok::backup_live_ids(conn).await?,
            _ => {
                require_uuid_id(conn, t).await?;
                sqlx::query_scalar(AssertSqlSafe(format!(
                    "SELECT id::text FROM public.\"{t}\" ORDER BY id"
                )))
                .fetch_all(&mut *conn)
                .await?
            }
        };
        set.live.insert((*t).to_owned(), ids.into_iter().collect());
    }
    if !tables.iter().any(|(n, _)| n == "deletion_jobs") {
        return Err(BackupError::Unsupported(
            "table deletion_jobs is missing".into(),
        ));
    }
    let rows = sqlx::query(
        "SELECT id::text, organization_id::text, coalesce(requested_by::text, ''), target_kind, target_id::text,
                state, requested_at::text, coalesce(completed_at::text, '')
           FROM deletion_jobs ORDER BY id",
    )
    .fetch_all(&mut *conn)
    .await?;
    for row in rows {
        let field =
            |i: usize| -> Result<String, BackupError> { clean(row.try_get::<String, _>(i)?) };
        set.requests.push(DeletionRequest {
            id: field(0)?,
            organization_id: field(1)?,
            requested_by: field(2)?,
            target_kind: field(3)?,
            target_id: field(4)?,
            state: field(5)?,
            requested_at: field(6)?,
            completed_at: field(7)?,
        });
    }
    if !tables.iter().any(|(n, _)| n == "consent_records") {
        return Err(BackupError::Unsupported(
            "table consent_records is missing".into(),
        ));
    }
    set.consents_listed = true;
    let rows = sqlx::query(
        "SELECT id::text, organization_id::text, user_id::text, purpose, policy_version, status, recorded_at::text,
                coalesce(encode(idempotency_digest, 'hex'), '')
           FROM consent_records ORDER BY id",
    )
    .fetch_all(&mut *conn)
    .await?;
    for row in rows {
        let field =
            |i: usize| -> Result<String, BackupError> { clean(row.try_get::<String, _>(i)?) };
        set.consents.push(ConsentRecord {
            id: field(0)?,
            organization_id: field(1)?,
            user_id: field(2)?,
            purpose: field(3)?,
            policy_version: field(4)?,
            status: field(5)?,
            recorded_at: field(6)?,
            idempotency_digest: field(7)?,
        });
    }
    Ok(set)
}

async fn next_item<S: Stream + Unpin>(stream: &mut S) -> Option<S::Item> {
    std::future::poll_fn(|cx| Pin::new(&mut *stream).poll_next(cx)).await
}

/// Writes a full encrypted backup of `pool`'s database to `out`.
pub async fn create<W: Write>(
    pool: &PgPool,
    key: &BackupKey,
    out: W,
) -> Result<Summary, BackupError> {
    write_file(pool, key, out, Kind::Full).await
}

/// Writes the replay set only (tombstones, revocations, live sets): small and cheap, meant to run often.
pub async fn export_replay<W: Write>(
    pool: &PgPool,
    key: &BackupKey,
    out: W,
) -> Result<Summary, BackupError> {
    write_file(pool, key, out, Kind::Replay).await
}

async fn write_file<W: Write>(
    pool: &PgPool,
    key: &BackupKey,
    out: W,
    kind: Kind,
) -> Result<Summary, BackupError> {
    let mut conn = pool.acquire().await?;
    require_reader(&mut conn).await?;
    let mut tx = conn.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    settings(&mut tx).await?;
    let version = schema_version(&mut tx).await?;
    if version == 0 {
        return Err(BackupError::Schema(
            "the source database has no migrations".into(),
        ));
    }
    let (captured_at, captured_us): (String, i64) =
        sqlx::query_as("SELECT now()::text, (extract(epoch FROM now()) * 1000000)::bigint")
            .fetch_one(&mut *tx)
            .await?;
    let all = tables(&mut tx).await?;
    let manifest = Manifest {
        kind,
        schema_version: version,
        captured_at,
        captured_us,
        tables: if kind == Kind::Full {
            all.clone()
        } else {
            Vec::new()
        },
        sequences: if kind == Kind::Full {
            sequences(&mut tx).await?
        } else {
            Vec::new()
        },
    };
    let mut sealer = Sealer::new(out, key, kind)?;
    put_frame(
        &mut sealer,
        F_MANIFEST,
        "manifest",
        manifest.encode().as_bytes(),
    )?;
    let mut rows = BTreeMap::new();
    if kind == Kind::Full {
        for (t, cols) in &all {
            let list = quoted(cols);
            let mut n: u64 = 0;
            {
                let mut stream = tx
                    .copy_out_raw(&format!(
                        "COPY (SELECT {list} FROM public.\"{t}\") TO STDOUT"
                    ))
                    .await?;
                while let Some(chunk) = next_item(&mut stream).await {
                    let chunk = chunk?;
                    // Text COPY escapes newlines inside values: one '\n' per row.
                    n += chunk.iter().filter(|b| **b == b'\n').count() as u64;
                    for part in chunk.chunks(CHUNK) {
                        put_frame(&mut sealer, F_DATA, t, part)?;
                    }
                }
            }
            put_frame(&mut sealer, F_TABLE_END, t, n.to_string().as_bytes())?;
            rows.insert(t.clone(), n);
        }
    }
    let replay = collect_replay(&mut tx, &all, captured_us, version).await?;
    put_replay(&mut sealer, &replay)?;
    put_frame(&mut sealer, F_END, "end", b"")?;
    sealer.finish()?;
    tx.commit().await?;
    Ok(Summary {
        manifest,
        rows,
        tombstones: replay.tombstones(),
        revocations: replay.revocations(),
        live_ids: replay.live_ids(),
        requests: replay.requests(),
        consents: replay.consents(),
    })
}

/// Writes the replay set as `F_REPLAY` frames of at most [`CHUNK`] bytes. A frame boundary may fall inside a
/// line: readers join every replay frame before decoding ([`ReplaySet::decode_into`] runs once on the whole text).
fn put_replay<W: Write>(sealer: &mut Sealer<W>, replay: &ReplaySet) -> Result<(), BackupError> {
    for part in replay.encode().chunks(CHUNK) {
        put_frame(sealer, F_REPLAY, "replay", part)?;
    }
    Ok(())
}

fn quoted(cols: &[String]) -> String {
    cols.iter()
        .map(|c| format!("\"{c}\""))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Reads frames up to the manifest; every file starts with it.
fn open_manifest<R: Read>(key: &BackupKey, input: R) -> Result<(Opener<R>, Manifest), BackupError> {
    let mut opener = Opener::new(input, key)?;
    let first = opener.frame()?;
    if first.tag != F_MANIFEST {
        return Err(BackupError::Corrupt("manifest missing"));
    }
    let manifest = Manifest::decode(opener.kind, &first.data)?;
    Ok((opener, manifest))
}

/// Authenticates a whole file and summarizes it, without a database.
pub fn inspect<R: Read>(key: &BackupKey, input: R) -> Result<Summary, BackupError> {
    let (mut opener, manifest) = open_manifest(key, input)?;
    let mut rows = BTreeMap::new();
    let mut replay = ReplaySet::default();
    // Frames cut the replay text at arbitrary bytes: decode it once, whole.
    let mut replay_text = Vec::new();
    let mut tables = manifest.tables.iter();
    let mut current: Option<&String> = None;
    loop {
        let f = opener.frame()?;
        match f.tag {
            F_DATA => {
                if current != Some(&f.name) {
                    current = tables.next().map(|(t, _)| t);
                    if current != Some(&f.name) {
                        return Err(BackupError::Corrupt("table out of order"));
                    }
                }
            }
            F_TABLE_END => {
                if current != Some(&f.name) {
                    current = tables.next().map(|(t, _)| t);
                    if current != Some(&f.name) {
                        return Err(BackupError::Corrupt("table out of order"));
                    }
                }
                rows.insert(f.name.clone(), parse_count(&f.data)?);
                current = None;
            }
            F_REPLAY => replay_text.extend_from_slice(&f.data),
            F_END => break,
            _ => return Err(BackupError::Corrupt("unknown frame")),
        }
    }
    opener.finish()?;
    replay.decode_into(&replay_text)?;
    if rows.len() != manifest.tables.len() {
        return Err(BackupError::Corrupt("table missing"));
    }
    Ok(Summary {
        manifest,
        rows,
        tombstones: replay.tombstones(),
        revocations: replay.revocations(),
        live_ids: replay.live_ids(),
        requests: replay.requests(),
        consents: replay.consents(),
    })
}

fn parse_count(data: &[u8]) -> Result<u64, BackupError> {
    std::str::from_utf8(data)
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or(BackupError::Corrupt("row count"))
}

/// Reads the replay set of a full backup or a replay file (the whole file is authenticated first).
pub fn read_replay<R: Read>(key: &BackupKey, input: R) -> Result<ReplaySet, BackupError> {
    let (mut opener, manifest) = open_manifest(key, input)?;
    let mut replay = ReplaySet {
        captured_us: manifest.captured_us,
        schema_version: manifest.schema_version,
        ..ReplaySet::default()
    };
    // Frames cut the replay text at arbitrary bytes: decode it once, whole.
    let mut replay_text = Vec::new();
    loop {
        let f = opener.frame()?;
        match f.tag {
            F_DATA | F_TABLE_END => {}
            F_REPLAY => replay_text.extend_from_slice(&f.data),
            F_END => break,
            _ => return Err(BackupError::Corrupt("unknown frame")),
        }
    }
    opener.finish()?;
    replay.decode_into(&replay_text)?;
    if HARD_DELETE_TABLES
        .iter()
        .any(|t| !replay.live.contains_key(*t))
    {
        return Err(BackupError::Corrupt("replay set without live sets"));
    }
    Ok(replay)
}

/// What a restore did: counts only.
#[derive(Clone, Debug, Default)]
pub struct RestoreReport {
    /// Restored tables.
    pub tables: usize,
    /// Restored rows (before replay).
    pub rows: u64,
    /// Replay sets applied.
    pub replays: usize,
    /// Tombstones set again by a replay.
    pub tombstones_applied: u64,
    /// Revocations set again by a replay.
    pub revocations_applied: u64,
    /// Restored mailbox accounts deleted again (with the disconnect cascade).
    pub accounts_deleted: u64,
    /// Restored mailbox credentials deleted again.
    pub secrets_deleted: u64,
    /// Restored BYOK keys deleted again.
    pub byok_deleted: u64,
    /// Restored webhook endpoints deleted again (with their delivery log).
    pub webhooks_deleted: u64,
    /// Deletion requests made after the backup, inserted again.
    pub requests_restored: u64,
    /// Restored open deletion requests moved on to their newer state.
    pub requests_advanced: u64,
    /// Consent records made after the backup, inserted again.
    pub consents_restored: u64,
    /// Restored consent records a newer replay set no longer lists (deleted by an account erase), deleted again.
    pub consents_deleted: u64,
}

impl fmt::Display for RestoreReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "restored {} tables, {} rows; {} replay sets: {} tombstones and {} revocations re-applied, \
             {} mailbox accounts, {} credentials, {} BYOK keys and {} webhook endpoints deleted again; \
             {} deletion requests carried over, {} moved on; {} consent records carried over, {} deleted again",
            self.tables,
            self.rows,
            self.replays,
            self.tombstones_applied,
            self.revocations_applied,
            self.accounts_deleted,
            self.secrets_deleted,
            self.byok_deleted,
            self.webhooks_deleted,
            self.requests_restored,
            self.requests_advanced,
            self.consents_restored,
            self.consents_deleted
        )
    }
}

/// Restores a full backup into `pool`'s database (migrated here to the backup's schema version; every table must
/// be empty), then re-applies each replay set (oldest first) in the same transaction. The backup's own replay set
/// is implied by its rows; pass newer exports in `replays`.
pub async fn restore<R: Read>(
    pool: &PgPool,
    key: &BackupKey,
    input: R,
    replays: &[ReplaySet],
) -> Result<RestoreReport, BackupError> {
    let (mut opener, manifest) = open_manifest(key, input)?;
    if manifest.kind != Kind::Full {
        return Err(BackupError::Schema(
            "a replay file is not a backup: pass it with --replay".into(),
        ));
    }
    for r in replays {
        if r.captured_us < manifest.captured_us {
            return Err(BackupError::StaleReplay);
        }
        if r.schema_version != manifest.schema_version {
            return Err(BackupError::Schema(format!(
                "replay set schema {} differs from the backup's {}",
                r.schema_version, manifest.schema_version
            )));
        }
    }
    let embedded = embedded_schema_version();
    if manifest.schema_version != embedded {
        return Err(BackupError::Schema(format!(
            "backup schema {} but this binary migrates to {embedded}: restore with the release that wrote it",
            manifest.schema_version
        )));
    }
    {
        let mut conn = pool.acquire().await?;
        require_superuser(&mut conn).await?;
    }
    crate::migrate(pool).await?;

    let mut conn = pool.acquire().await?;
    let mut tx = conn.begin().await?;
    settings(&mut tx).await?;
    if schema_version(&mut tx).await? != manifest.schema_version {
        return Err(BackupError::Schema(
            "target schema version differs from the backup".into(),
        ));
    }
    let target = tables(&mut tx).await?;
    let want: BTreeMap<&str, BTreeSet<&str>> = manifest
        .tables
        .iter()
        .map(|(t, c)| (t.as_str(), c.iter().map(String::as_str).collect()))
        .collect();
    let have: BTreeMap<&str, BTreeSet<&str>> = target
        .iter()
        .map(|(t, c)| (t.as_str(), c.iter().map(String::as_str).collect()))
        .collect();
    if want != have {
        return Err(BackupError::Schema(
            "target tables or columns differ from the backup".into(),
        ));
    }
    for (t, _) in &target {
        let any: bool = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT EXISTS (SELECT 1 FROM public.\"{t}\")"
        )))
        .fetch_one(&mut *tx)
        .await?;
        if any {
            return Err(BackupError::TargetNotEmpty(t.clone()));
        }
    }

    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *tx)
        .await?;
    let mut report = RestoreReport {
        tables: manifest.tables.len(),
        ..RestoreReport::default()
    };
    report.rows = load_rows(&mut tx, &mut opener, &manifest).await?;
    let target_sequences: BTreeSet<String> = sequences(&mut tx)
        .await?
        .into_iter()
        .map(|(q, _, _)| q)
        .collect();
    let want_sequences: BTreeSet<String> = manifest
        .sequences
        .iter()
        .map(|(q, _, _)| q.clone())
        .collect();
    if target_sequences != want_sequences {
        return Err(BackupError::Schema(
            "target sequences differ from the backup".into(),
        ));
    }
    for (q, last, called) in &manifest.sequences {
        sqlx::query("SELECT setval(to_regclass('public.' || quote_ident($1)), $2, $3)")
            .bind(q)
            .bind(last)
            .bind(called)
            .execute(&mut *tx)
            .await?;
    }
    opener.finish()?;
    sqlx::query("SET LOCAL session_replication_role = origin")
        .execute(&mut *tx)
        .await?;

    let mut sorted: Vec<&ReplaySet> = replays.iter().collect();
    sorted.sort_by_key(|r| r.captured_us);
    for r in sorted {
        apply_replay(&mut tx, &target, r, &mut report).await?;
        report.replays += 1;
    }
    tx.commit().await?;
    Ok(report)
}

/// Streams every table of the backup into the target with `COPY … FROM STDIN`, in manifest order, checking each
/// table's row count against its end frame. Returns the number of rows loaded.
async fn load_rows<R: Read>(
    conn: &mut PgConnection,
    opener: &mut Opener<R>,
    manifest: &Manifest,
) -> Result<u64, BackupError> {
    let mut rows = 0;
    let mut order = manifest.tables.iter();
    let mut pending = opener.frame()?;
    loop {
        match pending.tag {
            F_DATA | F_TABLE_END => {
                let (t, cols) = order
                    .next()
                    .ok_or(BackupError::Corrupt("table out of order"))?;
                if *t != pending.name {
                    return Err(BackupError::Corrupt("table out of order"));
                }
                let stmt = format!("COPY public.\"{t}\" ({}) FROM STDIN", quoted(cols));
                let mut copy = conn.copy_in_raw(&stmt).await?;
                let end = loop {
                    if pending.name != *t {
                        return Err(BackupError::Corrupt("table out of order"));
                    }
                    match pending.tag {
                        F_DATA => copy.send(pending.data.as_slice()).await.map(|_| ())?,
                        F_TABLE_END => break parse_count(&pending.data)?,
                        _ => return Err(BackupError::Corrupt("table not ended")),
                    }
                    pending = opener.frame()?;
                };
                let loaded = copy.finish().await?;
                if loaded != end {
                    return Err(BackupError::Corrupt("row count differs from the table end"));
                }
                rows += loaded;
            }
            F_REPLAY => {}
            F_END => break,
            _ => return Err(BackupError::Corrupt("unknown frame")),
        }
        pending = opener.frame()?;
    }
    if order.next().is_some() {
        return Err(BackupError::Corrupt("table missing"));
    }
    Ok(rows)
}

async fn apply_replay(
    conn: &mut PgConnection,
    tables: &[(String, Vec<String>)],
    r: &ReplaySet,
    report: &mut RestoreReport,
) -> Result<(), BackupError> {
    for (t, rows) in &r.deleted {
        if !has(tables, t, "deleted_at") {
            return Err(BackupError::Schema(format!(
                "replay tombstones for {t}, which has no deleted_at"
            )));
        }
        let (ids, ats): (Vec<String>, Vec<String>) = rows.iter().cloned().unzip();
        report.tombstones_applied += sqlx::query(AssertSqlSafe(format!(
            "UPDATE public.\"{t}\" AS t SET deleted_at = v.at
               FROM unnest($1::text[]::uuid[], $2::text[]::timestamptz[]) AS v(id, at)
              WHERE t.id = v.id AND t.deleted_at IS NULL"
        )))
        .bind(&ids)
        .bind(&ats)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    }
    for ((t, col, comp), rows) in &r.revoked {
        if !has(tables, t, col) || (!comp.is_empty() && !has(tables, t, comp)) {
            return Err(BackupError::Schema(format!(
                "replay revocations for {t}.{col}, which it lacks"
            )));
        }
        let ids: Vec<String> = rows.iter().map(|(i, _, _)| i.clone()).collect();
        let ats: Vec<String> = rows.iter().map(|(_, a, _)| a.clone()).collect();
        let vals: Vec<String> = rows.iter().map(|(_, _, v)| v.clone()).collect();
        let companion = if comp.is_empty() {
            String::new()
        } else {
            format!(", \"{comp}\" = nullif(v.val, '')")
        };
        report.revocations_applied += sqlx::query(AssertSqlSafe(format!(
            "UPDATE public.\"{t}\" AS t SET \"{col}\" = v.at{companion}
               FROM unnest($1::text[]::uuid[], $2::text[]::timestamptz[], $3::text[]) AS v(id, at, val)
              WHERE t.id = v.id AND t.\"{col}\" IS NULL"
        )))
        .bind(&ids)
        .bind(&ats)
        .bind(&vals)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    }
    // Disconnected accounts first: their cascade removes their credential too.
    if let Some(live) = r.live.get("mailbox_accounts") {
        let live: Vec<String> = live.iter().cloned().collect();
        let gone: Vec<String> = sqlx::query_scalar(
            "SELECT id::text FROM mailbox_accounts WHERE NOT (id = ANY ($1::text[]::uuid[])) ORDER BY id",
        )
        .bind(&live)
        .fetch_all(&mut *conn)
        .await?;
        for account in &gone {
            disconnect_cascade(conn, account).await?;
        }
        report.accounts_deleted += gone.len() as u64;
    }
    if let Some(live) = r.live.get("provider_secrets") {
        let live: Vec<String> = live.iter().cloned().collect();
        report.secrets_deleted += vault::restore_purge(conn, &live).await?;
    }
    if let Some(live) = r.live.get("byok_secrets") {
        let live: Vec<String> = live.iter().cloned().collect();
        report.byok_deleted += vault::byok::restore_purge(conn, &live).await?;
    }
    // A deleted endpoint would resume deliveries to a removed URL with a removed signing secret; its delivery log
    // goes with it (`ON DELETE CASCADE`).
    if let Some(live) = r.live.get("webhook_endpoints") {
        let live: Vec<String> = live.iter().cloned().collect();
        report.webhooks_deleted +=
            sqlx::query("DELETE FROM webhook_endpoints WHERE NOT (id = ANY ($1::text[]::uuid[]))")
                .bind(&live)
                .execute(&mut *conn)
                .await?
                .rows_affected();
    }
    apply_requests(conn, &r.requests, report).await?;
    apply_consents(conn, r, report).await
}

/// SQL filter of a carried consent record (`v.id`, `v.org`, `v.usr` in scope) the restore can hold but lacks: its
/// organization and user exist, and no record has its ID.
macro_rules! consent_missing {
    () => {
        "EXISTS (SELECT 1 FROM organizations o WHERE o.id = v.org)
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = v.usr)
            AND NOT EXISTS (SELECT 1 FROM consent_records c WHERE c.id = v.id)"
    };
}

/// Carries consent records over (P17 review r1): a record the restored database lacks is inserted with its
/// original ID, time and idempotency digest, so the newest record of a user and purpose is the newest one the
/// replay set saw (a withdrawal after the backup stays a withdrawal). Skipped when its organization or user is not
/// restored. A replay set that lists every record first deletes the restored records it no longer lists: the
/// account erase deleted them after the backup or after an older replay set (P17 review r2).
async fn apply_consents(
    conn: &mut PgConnection,
    r: &ReplaySet,
    report: &mut RestoreReport,
) -> Result<(), BackupError> {
    let consents = &r.consents;
    if r.consents_listed {
        let ids: Vec<String> = consents.iter().map(|c| c.id.clone()).collect();
        report.consents_deleted +=
            sqlx::query("DELETE FROM consent_records WHERE NOT (id = ANY ($1::text[]::uuid[]))")
                .bind(&ids)
                .execute(&mut *conn)
                .await?
                .rows_affected();
    }
    if consents.is_empty() {
        return Ok(());
    }
    let col = |f: fn(&ConsentRecord) -> &String| -> Vec<String> {
        consents.iter().map(|c| f(c).clone()).collect()
    };
    report.consents_restored += sqlx::query(concat!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status, recorded_at,
                                      idempotency_digest)
         SELECT v.id, v.org, v.usr, v.purpose, v.version, v.status, v.at::timestamptz,
                decode(nullif(v.digest, ''), 'hex')
           FROM unnest($1::text[]::uuid[], $2::text[]::uuid[], $3::text[]::uuid[], $4::text[], $5::text[],
                       $6::text[], $7::text[], $8::text[]) AS v(id, org, usr, purpose, version, status, at, digest)
          WHERE ",
        consent_missing!(),
        " ON CONFLICT DO NOTHING"
    ))
    .bind(col(|c| &c.id))
    .bind(col(|c| &c.organization_id))
    .bind(col(|c| &c.user_id))
    .bind(col(|c| &c.purpose))
    .bind(col(|c| &c.policy_version))
    .bind(col(|c| &c.status))
    .bind(col(|c| &c.recorded_at))
    .bind(col(|c| &c.idempotency_digest))
    .execute(&mut *conn)
    .await?
    .rows_affected();
    Ok(())
}

/// SQL of the organization a carried deletion request is recorded in (`v.id`, `v.org`, `v.kind`, `v.target` in scope):
/// its own organization when the restore has it; for a user erase whose organization the restore lacks (created
/// after the backup) an organization the restored user still belongs to — their personal organization first, else
/// their oldest membership — so the erase they asked for is never dropped with that organization (P17 review r1).
/// A live membership wins; a user the restore holds only through removed or deleted memberships (left every
/// organization before the backup, joined a new one after it) still gets the request, in the organization of such a
/// membership (P17 review r2). A restored user without any membership row keeps the request's own organization:
/// [`apply_requests`] puts a tombstoned placeholder of it in place first (P17.17). `NULL` only when the restore
/// holds nothing the request could apply to (an organization or a user erase whose user the restore lacks).
macro_rules! request_home {
    () => {
        "CASE WHEN EXISTS (SELECT 1 FROM organizations o WHERE o.id = v.org) THEN v.org
                WHEN v.kind = 'user' AND EXISTS (SELECT 1 FROM users u WHERE u.id = v.target) THEN coalesce((
                    SELECT m.organization_id FROM memberships m JOIN organizations o ON o.id = m.organization_id
                     WHERE m.user_id = v.target
                     ORDER BY (m.status <> 'removed' AND m.deleted_at IS NULL AND o.deleted_at IS NULL) DESC,
                              (o.kind = 'personal' AND m.role = 'owner') DESC, m.created_at, m.organization_id
                     LIMIT 1), v.org)
           END"
    };
}

/// Carries deletion requests over (P17.04): a request the restored database lacks is inserted with its original
/// ID and times (into the organization `request_home!` picks; skipped only when there is none), and a restored
/// open request takes the newer state. A requester the restore lacks is recorded as none.
async fn apply_requests(
    conn: &mut PgConnection,
    requests: &[DeletionRequest],
    report: &mut RestoreReport,
) -> Result<(), BackupError> {
    if requests.is_empty() {
        return Ok(());
    }
    let col = |f: fn(&DeletionRequest) -> &String| -> Vec<String> {
        requests.iter().map(|r| f(r).clone()).collect()
    };
    let ids = col(|r| &r.id);
    let states = col(|r| &r.state);
    let done = col(|r| &r.completed_at);
    report.requests_advanced += sqlx::query(
        "UPDATE deletion_jobs d SET state = v.state, completed_at = nullif(v.done, '')::timestamptz
           FROM unnest($1::text[]::uuid[], $2::text[], $3::text[]) AS v(id, state, done)
          WHERE d.id = v.id AND d.state IN ('requested', 'running') AND d.state <> v.state",
    )
    .bind(&ids)
    .bind(&states)
    .bind(&done)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    // A user erase whose user the restore holds without any membership row (nothing links them to an organization
    // the restore has) keeps its own organization: a tombstoned placeholder (same ID, `deleting`, no members, the
    // deployment's region) that only carries the request, so the erase runner still claims and completes it
    // (P17.17). It is never live: no membership, tombstoned, and a tombstone is final.
    sqlx::query(
        "INSERT INTO organizations (id, kind, name, data_region, status, deleted_at)
         SELECT DISTINCT v.org, 'personal', 'Restored deletion request',
                coalesce((SELECT o.data_region FROM organizations o ORDER BY o.created_at, o.id LIMIT 1), 'unknown'),
                'deleting', now()
           FROM unnest($1::text[]::uuid[], $2::text[]::uuid[], $3::text[], $4::text[]::uuid[])
                AS v(id, org, kind, target)
          WHERE v.kind = 'user'
            AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = v.org)
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = v.target)
            AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = v.target)
            AND NOT EXISTS (SELECT 1 FROM deletion_jobs d WHERE d.id = v.id)",
    )
    .bind(&ids)
    .bind(col(|r| &r.organization_id))
    .bind(col(|r| &r.target_kind))
    .bind(col(|r| &r.target_id))
    .execute(&mut *conn)
    .await?;
    report.requests_restored += sqlx::query(concat!(
        "INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id, state,
                                    requested_at, completed_at)
         SELECT v.id, h.org, u.id, v.kind, v.target, v.state, v.at::timestamptz, nullif(v.done, '')::timestamptz
           FROM unnest($1::text[]::uuid[], $2::text[]::uuid[], $3::text[], $4::text[], $5::text[]::uuid[],
                       $6::text[], $7::text[], $8::text[]) AS v(id, org, by, kind, target, state, at, done)
           CROSS JOIN LATERAL (SELECT ",
        request_home!(),
        " AS org) h
           LEFT JOIN users u ON u.id = nullif(v.by, '')::uuid
          WHERE h.org IS NOT NULL AND NOT EXISTS (SELECT 1 FROM deletion_jobs d WHERE d.id = v.id)"
    ))
    .bind(&ids)
    .bind(col(|r| &r.organization_id))
    .bind(col(|r| &r.requested_by))
    .bind(col(|r| &r.target_kind))
    .bind(col(|r| &r.target_id))
    .bind(&states)
    .bind(col(|r| &r.requested_at))
    .bind(&done)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    Ok(())
}

/// The account part of the §9.2 disconnect cascade (`service::accounts` `remove_account`): drop the account from
/// agent grants (revoking a grant left with none) and webhook filters, then delete it; its metadata, jobs and
/// credential go with it through `ON DELETE CASCADE`.
async fn disconnect_cascade(conn: &mut PgConnection, account: &str) -> Result<(), BackupError> {
    sqlx::query(
        "UPDATE agent_grants
            SET allowed_accounts = array_remove(allowed_accounts, $1::uuid),
                revoked_at = CASE WHEN cardinality(array_remove(allowed_accounts, $1::uuid)) = 0
                                  THEN coalesce(revoked_at, now()) ELSE revoked_at END
          WHERE $1::uuid = ANY (allowed_accounts)",
    )
    .bind(account)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE webhook_endpoints w
            SET filters = jsonb_set(w.filters, '{account_ids}', rest.ids),
                enabled = w.enabled AND jsonb_array_length(rest.ids) > 0
           FROM (SELECT e.id,
                        coalesce((SELECT jsonb_agg(x) FROM jsonb_array_elements(e.filters -> 'account_ids') x
                                   WHERE x <> to_jsonb($1::text)), '[]'::jsonb) AS ids
                   FROM webhook_endpoints e
                  WHERE jsonb_typeof(e.filters -> 'account_ids') = 'array'
                    AND (e.filters -> 'account_ids') @> jsonb_build_array($1::text)) rest
          WHERE w.id = rest.id",
    )
    .bind(account)
    .execute(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM mailbox_accounts WHERE id = $1::uuid")
        .bind(account)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Checks a restored database against a replay set (the drill's last step): every tombstone and revocation is in
/// place (or its row is gone), no hard-delete table holds an ID the live set does not list, no deletion request or
/// consent record it carries is lost and no consent record it no longer lists is back. Returns readable
/// failures with counts only; empty = pass.
pub async fn verify(pool: &PgPool, r: &ReplaySet) -> Result<Vec<String>, BackupError> {
    let mut conn = pool.acquire().await?;
    require_reader(&mut conn).await?;
    let mut tx = conn.begin().await?;
    settings(&mut tx).await?;
    let mut failures = Vec::new();
    for (t, rows) in &r.deleted {
        let ids: Vec<String> = rows.iter().map(|(i, _)| i.clone()).collect();
        let live: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT count(*) FROM public.\"{t}\" WHERE id = ANY ($1::text[]::uuid[]) AND deleted_at IS NULL"
        )))
        .bind(&ids)
        .fetch_one(&mut *tx)
        .await?;
        if live > 0 {
            failures.push(format!("{t}: {live} deleted rows are live again"));
        }
    }
    for ((t, col, _), rows) in &r.revoked {
        let ids: Vec<String> = rows.iter().map(|(i, _, _)| i.clone()).collect();
        let open: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT count(*) FROM public.\"{t}\" WHERE id = ANY ($1::text[]::uuid[]) AND \"{col}\" IS NULL"
        )))
        .bind(&ids)
        .fetch_one(&mut *tx)
        .await?;
        if open > 0 {
            failures.push(format!("{t}.{col}: {open} revoked rows are active again"));
        }
    }
    let target = tables(&mut tx).await?;
    let current = collect_replay(&mut tx, &target, r.captured_us, r.schema_version).await?;
    for (t, ids) in &r.live {
        let extra = current
            .live
            .get(t)
            .map_or(0, |now| now.difference(ids).count());
        if extra > 0 {
            failures.push(format!(
                "{t}: {extra} rows the replay set no longer lists came back"
            ));
        }
    }
    if !r.requests.is_empty() {
        let ids: Vec<String> = r.requests.iter().map(|q| q.id.clone()).collect();
        let col = |f: fn(&DeletionRequest) -> &String| -> Vec<String> {
            r.requests.iter().map(|q| f(q).clone()).collect()
        };
        // The same home rule as the restore: a request is lost when the restore holds something it applies to.
        let lost: i64 = sqlx::query_scalar(concat!(
            "SELECT count(*)
               FROM unnest($1::text[]::uuid[], $2::text[]::uuid[], $3::text[], $4::text[]::uuid[])
                    AS v(id, org, kind, target)
              WHERE (",
            request_home!(),
            ") IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM deletion_jobs d WHERE d.id = v.id)"
        ))
        .bind(&ids)
        .bind(col(|q| &q.organization_id))
        .bind(col(|q| &q.target_kind))
        .bind(col(|q| &q.target_id))
        .fetch_one(&mut *tx)
        .await?;
        if lost > 0 {
            failures.push(format!("deletion_jobs: {lost} deletion requests are lost"));
        }
    }
    if !r.consents.is_empty() {
        let col = |f: fn(&ConsentRecord) -> &String| -> Vec<String> {
            r.consents.iter().map(|c| f(c).clone()).collect()
        };
        let lost: i64 = sqlx::query_scalar(concat!(
            "SELECT count(*)
               FROM unnest($1::text[]::uuid[], $2::text[]::uuid[], $3::text[]::uuid[]) AS v(id, org, usr)
              WHERE ",
            consent_missing!()
        ))
        .bind(col(|c| &c.id))
        .bind(col(|c| &c.organization_id))
        .bind(col(|c| &c.user_id))
        .fetch_one(&mut *tx)
        .await?;
        if lost > 0 {
            failures.push(format!("consent_records: {lost} consent records are lost"));
        }
    }
    if r.consents_listed {
        let listed: BTreeSet<&String> = r.consents.iter().map(|c| &c.id).collect();
        let back = current
            .consents
            .iter()
            .filter(|c| !listed.contains(&c.id))
            .count();
        if back > 0 {
            failures.push(format!(
                "consent_records: {back} consent records the replay set no longer lists came back"
            ));
        }
    }
    tx.rollback().await?;
    Ok(failures)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A replay set larger than one frame (many tombstones and live IDs) survives `inspect` and `read_replay`:
    /// a line cut by a frame boundary must not fail or decode as a truncated ID (P16 review r1).
    #[test]
    fn replay_set_larger_than_one_frame_round_trips() {
        let key = BackupKey::generate().expect("key");
        let mut set = ReplaySet {
            captured_us: 1_765_000_000_000_000,
            schema_version: 20_261_213_190_500,
            ..ReplaySet::default()
        };
        let uuid = |n: u32| format!("01900000-0000-7000-8000-{n:012x}");
        set.deleted.insert(
            "messages".into(),
            (0..20_000)
                .map(|n| (uuid(n), "2026-12-14 10:00:00.123456+00".to_owned()))
                .collect(),
        );
        for t in HARD_DELETE_TABLES {
            set.live.insert(
                (*t).to_owned(),
                (0..5_000).map(|n| uuid(n + 1_000_000)).collect(),
            );
        }
        set.revoked.insert(
            (
                "auth_sessions".into(),
                "revoked_at".into(),
                "revoke_reason".into(),
            ),
            (0..5_000)
                .map(|n| {
                    (
                        uuid(n + 2_000_000),
                        "2026-12-14 10:00:00+00".to_owned(),
                        "sign_out".to_owned(),
                    )
                })
                .collect(),
        );
        set.requests = (0..3)
            .map(|n| DeletionRequest {
                id: uuid(n + 3_000_000),
                organization_id: uuid(1),
                requested_by: if n == 0 { String::new() } else { uuid(2) },
                target_kind: "user".into(),
                target_id: uuid(2),
                state: if n == 2 { "completed" } else { "requested" }.into(),
                requested_at: "2026-12-14 10:00:00+00".into(),
                completed_at: if n == 2 {
                    "2026-12-15 10:00:00+00".into()
                } else {
                    String::new()
                },
            })
            .collect();
        set.consents_listed = true;
        set.consents = (0..2)
            .map(|n| ConsentRecord {
                id: uuid(n + 4_000_000),
                organization_id: uuid(1),
                user_id: uuid(2),
                purpose: "product_telemetry".into(),
                policy_version: "product-telemetry/1".into(),
                status: if n == 0 { "granted" } else { "withdrawn" }.into(),
                recorded_at: "2026-12-14 10:00:00+00".into(),
                idempotency_digest: if n == 0 {
                    String::new()
                } else {
                    "ab".repeat(32)
                },
            })
            .collect();
        let encoded = set.encode();
        assert!(encoded.len() > 2 * CHUNK, "the set spans several frames");

        let manifest = Manifest {
            kind: Kind::Replay,
            schema_version: set.schema_version,
            captured_at: "2026-12-14 10:00:00+00".into(),
            captured_us: set.captured_us,
            tables: Vec::new(),
            sequences: Vec::new(),
        };
        let mut sealer = Sealer::new(Vec::new(), &key, Kind::Replay).expect("sealer");
        put_frame(
            &mut sealer,
            F_MANIFEST,
            "manifest",
            manifest.encode().as_bytes(),
        )
        .expect("manifest");
        put_replay(&mut sealer, &set).expect("replay frames");
        put_frame(&mut sealer, F_END, "end", b"").expect("end");
        let file = sealer.finish().expect("finish");

        let summary = inspect(&key, file.as_slice()).expect("inspect a large replay file");
        assert_eq!(
            (summary.tombstones, summary.revocations, summary.live_ids),
            (20_000, 5_000, 5_000 * HARD_DELETE_TABLES.len())
        );
        let back = read_replay(&key, file.as_slice()).expect("read a large replay file");
        assert_eq!(back.deleted, set.deleted);
        assert_eq!(back.revoked, set.revoked);
        assert_eq!(back.live, set.live, "no live ID is truncated or lost");
        assert_eq!(
            back.requests, set.requests,
            "deletion requests round-trip, NULLs included"
        );
        assert_eq!(
            back.consents, set.consents,
            "consent records round-trip, a missing digest included"
        );
        assert!(
            back.consents_listed,
            "a complete consent list stays complete"
        );
    }
}
