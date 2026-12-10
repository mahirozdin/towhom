// SPDX-License-Identifier: AGPL-3.0-only
//! P7 fuzz smoke for the IMAP response path: a short, deterministic mutation run inside `cargo test` (so K1 for
//! the crate and K2 run it). Every server byte is untrusted (`.claude/rules/sync-send.md`), so the targets are
//! the code that reads it: response framing ([`crate::wire::Wire::read_response`]), the response grammar
//! ([`crate::parse::parse_response`], incl. literals, `COPYUID`/`APPENDUID`, `SEARCH`/`ESEARCH`, `VANISHED`,
//! `LIST`, `FETCH`), server UID sets ([`UidSet::parse`]) and the `COPYUID` expansion
//! ([`crate::mutate::expand`]); plus the command side, where a user-supplied string must never break out of
//! its argument ([`crate::wire::encode`]).
//!
//! Oracle per case: no panic; finishes within [`CASE_BOUND`]; a framed response never exceeds the configured
//! `max_response`; a parsed `COPYUID` holds only ascending non-zero ranges and expands to at most the number
//! of UIDs the command named; a parsed UID set round-trips through its text form and `highest` stays bounded
//! and ascending; an encoded string reads back byte-for-byte and leaves exactly one command line.

use std::time::{Duration, Instant};

use tokio::io::AsyncWriteExt;

use crate::error::ImapError;
use crate::parse::{Code, Response, Untagged, Value, parse_response};
use crate::uidset::UidSet;
use crate::wire::{Arg, Wire, encode};

/// Mutated cases per target in the short run.
const CASES: usize = 2000;

/// Time bound for one case (debug build; the grammar is linear, so a hit means a blow-up).
const CASE_BOUND: Duration = Duration::from_secs(1);

/// Frame bound used for the framing target (small, so the mutations reach it).
const MAX_FRAME: usize = 4096;

/// Deterministic xorshift mutator (fixed seed: a failure replays exactly).
struct Mutator {
    state: u64,
}

const DICT: &[&[u8]] = &[
    b"{",
    b"}",
    b"{4}\r\n",
    b"{4294967295}\r\n",
    b"{18446744073709551616}\r\n",
    b"{3+}\r\n",
    b"~{2}\r\n",
    b"\r\n",
    b"\n",
    b"\r",
    b"(",
    b")",
    b"[",
    b"]",
    b"\"",
    b"\\",
    b" ",
    b"*",
    b":",
    b",",
    b"0",
    b"4294967295",
    b"4294967296",
    b"99999999999999999999",
    b"1:4294967295",
    b"*:1",
    b"NIL",
    b"\x00",
    b"\xff",
    "ş".as_bytes(),
    b"COPYUID",
    b"APPENDUID",
    b"UIDVALIDITY",
    b"ESEARCH",
    b"SEARCH",
    b"VANISHED",
    b"(EARLIER)",
    b"FETCH",
    b"(TAG \"A1\")",
    b"UID",
    b"ALL",
    b"COUNT",
    b"(MODSEQ 7)",
];

impl Mutator {
    fn new(seed: u64) -> Self {
        Self { state: seed | 1 }
    }

    fn next(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        x
    }

    fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next() % n as u64) as usize
        }
    }

    fn mutate(&mut self, base: &[u8], other: &[u8]) -> Vec<u8> {
        let mut out = base.to_vec();
        for _ in 0..1 + self.below(6) {
            let at = self.below(out.len() + 1);
            match self.below(7) {
                0 if !out.is_empty() => {
                    let i = self.below(out.len());
                    out[i] ^= 1 << self.below(8);
                }
                1 if !out.is_empty() => {
                    let i = self.below(out.len());
                    out[i] = (self.next() & 0xff) as u8;
                }
                2 if !out.is_empty() => {
                    let end = (at + 1 + self.below(8)).min(out.len());
                    out.drain(at.min(end)..end);
                }
                3 => {
                    let tok = DICT[self.below(DICT.len())];
                    out.splice(at..at, tok.iter().copied());
                }
                4 if !out.is_empty() => {
                    // Duplicate a slice many times (amplification shapes: long sets, deep lists).
                    let start = self.below(out.len());
                    let end = (start + 1 + self.below(16)).min(out.len());
                    let piece = out[start..end].to_vec();
                    let times = 1 + self.below(200);
                    for _ in 0..times {
                        out.splice(at..at, piece.iter().copied());
                    }
                }
                5 => {
                    // Splice in part of another seed.
                    let start = self.below(other.len());
                    let end = (start + 1 + self.below(32)).min(other.len());
                    out.splice(at..at, other[start..end].iter().copied());
                }
                _ => {
                    out.truncate(at);
                }
            }
        }
        out
    }

    fn bytes(&mut self, max: usize) -> Vec<u8> {
        let n = self.below(max + 1);
        (0..n)
            .map(|_| match self.below(4) {
                0 => DICT[self.below(DICT.len())][0],
                _ => (self.next() & 0xff) as u8,
            })
            .collect()
    }
}

fn response_seeds() -> Vec<Vec<u8>> {
    let mut s: Vec<Vec<u8>> = [
        "* OK [CAPABILITY IMAP4rev1 UIDPLUS MOVE ESEARCH X-GM-EXT-1] ready\r\n",
        "A1 OK [COPYUID 38505 304,319:320 3956:3958] Done\r\n",
        "* OK [COPYUID 1 1:4294967295 1:4294967295] Moved\r\n",
        "* OK [COPYUID 7 5:1,9 10:14] Moved\r\n",
        "A2 OK [APPENDUID 38505 3955] APPEND completed\r\n",
        "A2 OK [APPENDUID 38505 3955:3957,3960] APPEND completed\r\n",
        "* OK [UIDVALIDITY 3857529045] UIDs valid\r\n",
        "* OK [HIGHESTMODSEQ 715194045007] Highest\r\n",
        "* SEARCH 2 84 882\r\n",
        "* SEARCH 2 84 (MODSEQ 917162500)\r\n",
        "* SEARCH\r\n",
        "* ESEARCH (TAG \"A3\") UID ALL 4:18,21,28 COUNT 17\r\n",
        "* ESEARCH (TAG \"A3\") UID COUNT 0\r\n",
        "* ESEARCH UID ALL 1:*\r\n",
        "* VANISHED (EARLIER) 41,43:116,118,120:211,214:540\r\n",
        "* VANISHED 1:4294967295\r\n",
        "* LIST (\\HasNoChildren \\Archive) \"/\" \"[Gmail]/All Mail\"\r\n",
        "* LIST () \"/\" {5}\r\nInbox\r\n",
        "* LIST () NIL ~{3}\r\nabc\r\n",
        "* 12 FETCH (UID 4827 FLAGS (\\Seen) MODSEQ (12121) X-GM-MSGID 1278455344230334865)\r\n",
        "* 1 FETCH (UID 9 BODY[HEADER.FIELDS (MESSAGE-ID)] {24}\r\nMessage-ID: <a@b.c>\r\n\r\n)\r\n",
        "* 3 EXISTS\r\n",
        "* 3 EXPUNGE\r\n",
        "* ENABLED QRESYNC CONDSTORE\r\n",
        "* BYE [UNAVAILABLE] bye\r\n",
        "A4 NO [TRYCREATE] no such mailbox\r\n",
        "A5 BAD [BADCHARSET (UTF-8)] charset\r\n",
        "+ go ahead\r\n",
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect();
    // Deep nesting and a long set (amplification shapes).
    let mut deep = b"* 1 FETCH ".to_vec();
    deep.extend(std::iter::repeat_n(b'(', 5000));
    deep.extend(std::iter::repeat_n(b')', 5000));
    deep.extend_from_slice(b"\r\n");
    s.push(deep);
    let mut long = b"* SEARCH".to_vec();
    for i in 1..=3000u32 {
        long.extend_from_slice(format!(" {}", i * 3).as_bytes());
    }
    long.extend_from_slice(b"\r\n");
    s.push(long);
    s
}

fn timed<T>(what: &str, case: &[u8], f: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let out = f();
    let took = started.elapsed();
    assert!(
        took < CASE_BOUND,
        "{what} case of {} bytes took {took:?}",
        case.len()
    );
    out
}

fn check_set(set: &UidSet) {
    // Round-trips through the text form a command would send.
    if !set.is_empty() {
        let text = set.chunks(usize::MAX).join(",");
        assert_eq!(&UidSet::parse(&text).expect("own text form parses"), set);
    }
    let top = set.highest(50);
    assert!(top.len() <= 50);
    assert!(top.windows(2).all(|w| w[0] < w[1]), "highest not ascending");
    assert!(top.iter().all(|u| set.contains(*u)));
    assert!(top.len() as u64 == set.len().min(50));
}

fn check_code(code: &Code) {
    if let Code::CopyUid { source, dest, .. } = code {
        for (a, b) in source.iter().chain(dest) {
            assert!(*a != 0 && a <= b, "COPYUID range ({a}, {b})");
        }
        // The expansion is bounded by what the command named, whatever the server claims.
        for named in [1u64, 4, 1000] {
            if let Ok(v) = crate::mutate::expand(source, named) {
                assert!(v.len() as u64 <= named);
            }
        }
    }
}

fn check_value(v: &Value, input_len: usize) {
    match v {
        Value::Str(s) => assert!(s.len() <= input_len, "literal longer than its response"),
        Value::List(items) => items.iter().for_each(|i| check_value(i, input_len)),
        Value::Atom(a) => assert!(!a.is_empty()),
        Value::Nil => {}
    }
}

/// The oracle for one framed response.
fn check_response(data: &[u8]) {
    let Ok(resp) = timed("parse", data, || parse_response(data)) else {
        return;
    };
    match resp {
        Response::Continuation => {}
        Response::Tagged { tag, code, .. } => {
            assert!(!tag.is_empty() && !tag.contains(['\r', '\n', ' ']));
            if let Some(c) = &code {
                check_code(c);
            }
        }
        Response::Untagged(u) => match u {
            Untagged::Status { code: Some(c), .. } => check_code(&c),
            Untagged::Search(set) | Untagged::Vanished { uids: set, .. } => check_set(&set),
            Untagged::Esearch { all: Some(set), .. } => check_set(&set),
            Untagged::Fetch { items, .. } => items.iter().for_each(|i| check_value(i, data.len())),
            Untagged::List { name, .. } => assert!(name.len() <= data.len()),
            _ => {}
        },
    }
}

#[test]
fn every_seed_satisfies_the_oracle() {
    for seed in response_seeds() {
        check_response(&seed);
    }
}

#[test]
fn mutated_responses_satisfy_the_oracle() {
    let seeds = response_seeds();
    let mut m = Mutator::new(0x7007_0001);
    for i in 0..CASES {
        let case = m.mutate(&seeds[i % seeds.len()], &seeds[(i * 7 + 3) % seeds.len()]);
        check_response(&case);
    }
}

#[test]
fn mutated_uid_sets_satisfy_the_oracle() {
    let seeds: Vec<&[u8]> = vec![
        b"1",
        b"1:4294967295",
        b"304,319:320,9",
        b"5:1,1:*",
        b"*",
        b"1,2,3,4,5,6,7,8,9,10",
    ];
    let mut m = Mutator::new(0x7007_0002);
    for i in 0..CASES {
        let case = m.mutate(seeds[i % seeds.len()], seeds[(i * 5 + 1) % seeds.len()]);
        let Ok(text) = std::str::from_utf8(&case) else {
            continue;
        };
        if let Ok(set) = timed("uidset", &case, || UidSet::parse(text)) {
            check_set(&set);
        }
    }
}

#[test]
fn mutated_frames_stay_within_the_bound() {
    let seeds = response_seeds();
    let mut m = Mutator::new(0x7007_0003);
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime");
    for i in 0..CASES {
        let case = m.mutate(&seeds[i % seeds.len()], &seeds[(i * 3 + 2) % seeds.len()]);
        rt.block_on(async {
            let (mut server, client) = tokio::io::duplex(1 << 20);
            server.write_all(&case).await.expect("write");
            drop(server);
            let mut wire = Wire::new(client, MAX_FRAME);
            let started = Instant::now();
            loop {
                match wire.read_response().await {
                    Ok(frame) => {
                        assert!(
                            frame.len() <= MAX_FRAME,
                            "frame of {} bytes over the {MAX_FRAME}-byte bound (case {i})",
                            frame.len()
                        );
                        assert!(frame.ends_with(b"\r\n"));
                        check_response(&frame);
                    }
                    Err(ImapError::ConnectionClosed | ImapError::ResponseTooLarge) => break,
                    Err(e) => panic!("unexpected framing error {e:?}"),
                }
            }
            assert!(started.elapsed() < CASE_BOUND);
        });
    }
}

#[test]
fn encoded_strings_read_back_and_never_inject_a_line() {
    let mut m = Mutator::new(0x7007_0004);
    for i in 0..CASES {
        let s = m.bytes(if i % 50 == 0 { 3000 } else { 64 });
        for literal_plus in [false, true] {
            let e = encode("A1", &[Arg::Raw("SELECT"), Arg::Str(&s)], literal_plus);
            // Synchronizing literal: one segment per literal plus the last; LITERAL+: a single segment.
            assert!(e.segments.len() <= 2);
            if literal_plus {
                assert_eq!(e.segments.len(), 1);
            }
            let wire: Vec<u8> = e.segments.concat();
            // Read it back through the response grammar: `* LIST () "/" <arg>`.
            let arg = &wire[b"A1 SELECT ".len()..];
            let mut resp = b"* LIST () \"/\" ".to_vec();
            resp.extend_from_slice(arg);
            match parse_response(&resp).expect("encoded argument parses") {
                Response::Untagged(Untagged::List { name, .. }) => {
                    assert_eq!(name, s, "argument changed on the wire")
                }
                other => panic!("not a LIST: {other:?}"),
            }
            // Framing sees exactly one response: the user's bytes never end the command early.
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .expect("runtime");
            rt.block_on(async {
                let (mut server, client) = tokio::io::duplex(1 << 16);
                server.write_all(&resp).await.expect("write");
                drop(server);
                let mut w = Wire::new(client, 1 << 16);
                assert_eq!(w.read_response().await.expect("one frame"), resp);
                assert_eq!(w.read_response().await, Err(ImapError::ConnectionClosed));
            });
        }
    }
}
